/**
 * Where a download lands. Groups are verified before they are written; each accepted group
 * appends records to the part file (so a resume rehashes nothing), and those records keep the
 * group hashes that let a half-finished download serve what it holds.
 */

import { bao } from './blake3.js'
import b4a from 'b4a'

import { GroupTree, groupHash, verifyGroup, groupCount, groupRange, DEFAULT_GROUP_LOG } from './tree.js'
import { NodeStore } from './nodes.js'
import { PartFile, SUFFIX } from './partfile.js'
import * as fsx from './fs.js'

export const SIDECAR_SUFFIX = SUFFIX

/** The most bytes one write holds: 1 MiB. */
const MAX_WRITE = 1024 * 1024

/** Queued bytes that are written at once: 256 KiB. */
const FLUSH_BYTES = 256 * 1024

/** The longest a verified group waits for its neighbours, ms. */
const WRITE_DELAY = 2

/**
 * Where a `Download` puts what it receives: a `Destination`, or what the `destination` option of
 * `Swarmwire.download` makes instead.
 *
 * @typedef {object} DestinationLike
 * @property {number} groupCount
 * @property {number} have - groups held
 * @property {boolean} complete
 * @property {GroupTree} tree - the finished tree, once every group is held
 * @property {(index: number) => boolean} has
 * @property {() => Uint8Array} bitfield - the groups held
 * @property {(index: number, data: Uint8Array, proof: Uint8Array[]) => Promise<boolean>} put -
 *   false when the group does not verify
 * @property {(index: number) => Uint8Array[]|null} proof - null when it cannot be proved yet
 * @property {(index: number) => Promise<Uint8Array|null>} readGroup - null when not held
 * @property {() => Promise<void>} finish - every group is held
 * @property {() => Promise<void>} close - stopped before the end
 */

/**
 * A file being downloaded, with its resume record (`<path>.swarmwire-part`) beside it.
 * Properties: `path`, `root`, `size`, `groupLog`, `groupCount`, `have`, `complete`.
 */
export class Destination {
  /**
   * @param {string} path - where the content is being written
   * @param {{root: string, size: number, groupLog?: number}} opts
   * @returns {Promise<Destination>}
   */
  static async open (path, { root, size, groupLog = DEFAULT_GROUP_LOG }) {
    const count = groupCount(size, groupLog)
    const { part, nodes } = await PartFile.open(path, { root, size, groupLog })

    try {
      const file = await fsx.openWrite(path, { size })
      return new Destination(path, file, part, { root, size, groupLog, count, nodes })
    } catch (err) {
      await part.close()
      throw err
    }
  }

  /**
   * @param {string} path
   * @param {import('./fs.js').WriteHandle} file
   * @param {PartFile} part
   * @param {{root: string, size: number, groupLog: number, count: number,
   *   nodes: import('./partfile.js').NodeRecord[]}} opts
   */
  constructor (path, file, part, { root, size, groupLog, count, nodes }) {
    this.path = path
    this.root = root
    this.size = size
    this.groupLog = groupLog
    this.groupCount = count

    this._file = file
    this._part = part
    /** @type {{offset: number, data: Uint8Array, resolve: () => void, reject: (err: unknown) => void}[]} */
    this._queued = [] // verified groups waiting for the next flush
    this._queuedBytes = 0
    /** @type {ReturnType<typeof setTimeout>|null} */
    this._timer = null
    /** @type {Set<number>} */
    this._writing = new Set()
    /** @type {Set<Promise<boolean>>} */
    this._pending = new Set() // puts still running, which must land before anything closes
    this._closed = false

    this._bitfield = bao.createBitfield(count)
    this._nodes = new NodeStore(count)
    this._have = 0

    for (const { start, end, hash, held } of nodes) {
      if (start >= count || end > count || end <= start) continue

      this._nodes.set(start, end, hash)

      // A hash learned from someone's proof says nothing about whether we hold the bytes.
      if (held && !bao.getBit(this._bitfield, start)) {
        bao.setBit(this._bitfield, start)
        this._have++
      }
    }
  }

  /**
   * Groups held so far.
   *
   * @returns {number}
   */
  get have () {
    return this._have
  }

  /** @returns {boolean} */
  get complete () {
    return this._have === this.groupCount
  }

  /**
   * @param {number} index
   * @returns {boolean} whether group `index` is held
   */
  has (index) {
    return bao.getBit(this._bitfield, index)
  }

  /** @returns {number[]} indices still wanted */
  missing () {
    const out = []
    for (let i = 0; i < this.groupCount; i++) {
      if (!this.has(i)) out.push(i)
    }
    return out
  }

  /**
   * The bitfield as advertised to peers.
   *
   * @returns {Uint8Array}
   */
  bitfield () {
    return this._bitfield
  }

  /**
   * Offer a group. Returns false if it does not verify — in which case nothing is written and
   * nothing is recorded, so a lying peer makes no progress by trying again.
   *
   * @param {number} index
   * @param {Uint8Array} data
   * @param {Uint8Array[]} proof
   * @returns {Promise<boolean>}
   */
  async put (index, data, proof) {
    if (this._closed) throw new Error('destination is closed')

    const op = this._put(index, data, proof)
    this._pending.add(op)

    try {
      return await op
    } finally {
      this._pending.delete(op)
    }
  }

  /**
   * @param {number} index
   * @param {Uint8Array} data
   * @param {Uint8Array[]} proof
   * @returns {Promise<boolean>}
   */
  async _put (index, data, proof) {
    if (!Number.isInteger(index) || index < 0 || index >= this.groupCount) return false
    if (this.has(index)) return true

    const ok = verifyGroup({
      root: this.root,
      size: this.size,
      index,
      data,
      proof,
      groupLog: this.groupLog
    })
    if (!ok) return false

    // Two peers may answer one request: count it once, or `have` overshoots past a hole.
    if (this._writing.has(index)) return true
    this._writing.add(index)

    try {
      const { offset } = groupRange(index, this.size, this.groupLog)
      await this._write(offset, data)
    } finally {
      this._writing.delete(index)
    }

    if (this.has(index)) return true

    const hash = groupHash(data, index, {
      groupLog: this.groupLog,
      only: this.groupCount === 1
    })

    // Keep the proof's sibling hashes: they prove this group to the next peer that asks.
    const learned = this._nodes.learn(index, hash, proof)

    bao.setBit(this._bitfield, index)
    this._have++

    // The group itself is marked as held; the proof hashes are knowledge, not data.
    const records = learned.map((node) => ({ ...node, held: node.start === index && node.end === index + 1 }))
    if (!records.some((node) => node.held)) {
      records.push({ start: index, end: index + 1, hash, held: true })
    }

    await this._part.record(records)

    return true
  }

  /**
   * Write a group. Groups that lie side by side go in one write, held for at most `WRITE_DELAY` ms to catch their
   * neighbours: messages arrive two or three to an event-loop turn, and a write per group is most of a receiver's time
   * (16 KiB writes: 290 MiB/s; 256 KiB: 2 GiB/s). Resolves when this group's bytes are written.
   *
   * @param {number} offset
   * @param {Uint8Array} data
   * @returns {Promise<void>}
   */
  _write (offset, data) {
    return new Promise((resolve, reject) => {
      this._queued.push({ offset, data, resolve, reject })
      this._queuedBytes += data.length
      if (this._queuedBytes >= FLUSH_BYTES) this._flushWrites()
      else this._timer ??= setTimeout(() => this._flushWrites(), WRITE_DELAY)
    })
  }

  async _flushWrites () {
    if (this._timer) clearTimeout(this._timer)
    this._timer = null
    const queued = this._queued.sort((a, b) => a.offset - b.offset)
    this._queued = []
    this._queuedBytes = 0

    for (let i = 0; i < queued.length;) {
      let j = i + 1
      let end = queued[i].offset + queued[i].data.length
      while (j < queued.length && queued[j].offset === end && end - queued[i].offset < MAX_WRITE) end += queued[j++].data.length
      const run = queued.slice(i, j)
      try {
        await this._file.write(run[0].offset, run.length === 1 ? run[0].data : b4a.concat(run.map((q) => q.data)))
        for (const q of run) q.resolve()
      } catch (err) {
        for (const q of run) q.reject(err)
      }
      i = j
    }
  }

  async _drain () {
    while (this._pending.size > 0) {
      await Promise.allSettled([...this._pending])
    }
  }

  /**
   * The finished tree. Only meaningful once every group is held.
   *
   * @returns {GroupTree}
   */
  get tree () {
    return new GroupTree(this._nodes.leaves(), { size: this.size, groupLog: this.groupLog })
  }

  /**
   * Can this group be served with a proof right now?
   *
   * @param {number} index
   * @returns {boolean}
   */
  canProve (index) {
    return this._nodes.canProve(index)
  }

  /**
   * @param {number} index
   * @returns {Uint8Array[]|null} null when some hash the proof needs was never learned
   */
  proof (index) {
    return this.has(index) ? this._nodes.proof(index) : null
  }

  /**
   * Read a group back out of the destination file.
   *
   * @param {number} index
   * @returns {Promise<Uint8Array|null>} null when not held
   */
  async readGroup (index) {
    if (!this.has(index)) return null

    const { offset, length } = groupRange(index, this.size, this.groupLog)
    return this._file.read(offset, length)
  }

  /**
   * Complete the download: flush, drop the resume state, close.
   *
   * @returns {Promise<void>}
   */
  async finish () {
    if (!this.complete) throw new Error('download is not complete')

    // Close first, so a group arriving now is refused instead of writing into a closing handle.
    this._closed = true
    await this._drain()

    await this._file.sync()
    await this._file.close()
    await this._part.close()
    await PartFile.remove(this.path)
  }

  /**
   * Stop for now, keeping the resume state.
   *
   * @returns {Promise<void>}
   */
  async close () {
    if (this._closed) return
    this._closed = true

    await this._drain()

    try {
      await this._part.close()
    } finally {
      await this._file.close() // never leak the handle, whatever else fails
    }
  }
}
