/**
 * Serving content that already exists somewhere on disk.
 *
 * No import step and no store: the only state kept is each file's group hashes, remembered while
 * its size and mtime are unchanged. Those can lie, so every group is checked again as it is read.
 */

import b4a from 'b4a'
import { GroupTree, GroupTreeBuilder, groupRange, groupLength, groupHash, DEFAULT_GROUP_LOG } from './tree.js'
import * as fsx from './fs.js'
import native from './native.cjs'

/**
 * path+size+mtime → group hashes and root, least recently used first. Process-local.
 *
 * @type {Map<string, {groups: Uint8Array[], root: string|null}>}
 */
const hashes = new Map()

/** `limit` bounds the bytes of group hashes kept: 32 MiB is 32 GiB of content at the default group size. */
export const hashCache = { limit: 32 * 1024 * 1024, bytes: 0 }

/** Forget every remembered file's hashes. */
export function clearHashCache () {
  hashes.clear()
  hashCache.bytes = 0
}

/**
 * @param {string} key
 * @param {Uint8Array[]} groupHashes
 * @param {string|null} root
 */
function remember (key, groupHashes, root) {
  forget(key)
  if (groupHashes.length * 32 > hashCache.limit) return // would push out everything else
  hashes.set(key, { groups: groupHashes, root })
  hashCache.bytes += groupHashes.length * 32

  for (const oldest of hashes.keys()) {
    if (hashCache.bytes <= hashCache.limit) break
    forget(oldest)
  }
}

/** @param {string} key */
function forget (key) {
  const old = hashes.get(key)
  if (!old) return
  hashes.delete(key)
  hashCache.bytes -= old.groups.length * 32
}

/**
 * The content address of a file: its plain BLAKE3 hash, hex encoded, read a group at a time.
 *
 * @param {string} path
 * @param {{ signal?: { aborted: boolean } }} [opts] - `aborted` is looked at between batches of 64 MiB: the hashing stops with `CANCELLED`
 * @returns {Promise<string>}
 */
export async function hashFile (path, { signal } = {}) {
  const source = await ContentSource.open(path, { hold: false, signal })
  await source.close()
  return source.root
}

/**
 * A file on disk, served in place: its group tree, and reads checked against it.
 * Properties: `path`, `tree`, `root`, `size`, `groupLog`, `groupCount`, and `cached` (true
 * when the hashes came from memory rather than reading the file).
 */
export class ContentSource {
  /**
   * Open and hash a file, or reuse its remembered hashes if its size and mtime are unchanged.
   *
   * @param {string} path - a file path, or `fd:N` for an already-open descriptor
   * @param {{groupLog?: number, hold?: boolean, signal?: { aborted: boolean }}} [opts] - `hold: false`: no handle is kept, so the source can't be read (a hash only needs none when the addon does the reading); `signal`: see `hashFile`
   * @returns {Promise<ContentSource>}
   */
  static async open (path, { groupLog = DEFAULT_GROUP_LOG, hold = true, signal } = {}) {
    const info = await fsx.stat(path)
    if (info === null) throw new Error(`no such file: ${path}`)

    /** @type {import('./fs.js').ReadHandle | null} */
    let file = hold ? await fsx.openRead(path) : null

    try {
      const key = `${path}\u0000${info.size}\u0000${info.mtimeMs}\u0000${groupLog}`
      const remembered = hashes.get(key)

      const tree = remembered
        ? GroupTree.fromGroupHashes(remembered.groups, { size: info.size, groupLog, root: remembered.root })
        : (await nativeTree(path, groupLog, info.size, signal)) ?? (await buildTree(file ??= await fsx.openRead(path), info.size, groupLog, signal))

      remember(key, /** @type {Uint8Array[]} */ (tree.groupHashes), tree.root) // a tree of a whole file has every hash; again on a hit: it is now the most recently used

      return new ContentSource(path, file, tree, { cached: !!remembered, key })
    } catch (err) {
      await file?.close()
      throw err
    }
  }

  /**
   * Take over a file whose tree is already known — a download that just finished. Re-hashing
   * it would be pointless work: every group was hashed on the way in.
   *
   * @param {string} path
   * @param {import('./tree.js').GroupTree} tree
   * @returns {Promise<ContentSource>}
   */
  static async adopt (path, tree) {
    return new ContentSource(path, await fsx.openRead(path), tree, { cached: true })
  }

  /**
   * @param {string} path
   * @param {import('./fs.js').ReadHandle | null} file
   * @param {GroupTree} tree - complete
   * @param {{cached: boolean, key?: string|null}} opts
   */
  constructor (path, file, tree, { cached, key = null }) {
    this.path = path
    this.tree = tree
    this.cached = cached

    this._file = file
    this._key = key
  }

  /**
   * The content address: the plain BLAKE3 hash, hex encoded.
   *
   * @returns {string}
   */
  get root () {
    return /** @type {string} */ (this.tree.root) // the tree is complete
  }

  /** @returns {number} bytes */
  get size () {
    return this.tree.size
  }

  /** @returns {number} */
  get groupLog () {
    return this.tree.groupLog
  }

  /** @returns {number} */
  get groupCount () {
    return this.tree.groupCount
  }

  /**
   * Read one group straight from the file, checked against the tree first: a file changed on
   * disk (even keeping its size and mtime) fails with code `CHANGED` rather than give wrong
   * bytes, and its remembered hashes are forgotten.
   *
   * @param {number} index
   * @returns {Promise<Uint8Array>}
   */
  async readGroup (index) {
    const { offset, length } = groupRange(index, this.size, this.groupLog)
    const data = await (/** @type {import('./fs.js').ReadHandle} */ (this._file)).read(offset, length) // null only after open(..., { hold: false })
    return this._checked(data, index, length)
  }

  /**
   * `count` consecutive groups with one read of the file, each checked as `readGroup` does.
   *
   * @param {number} index
   * @param {number} count
   * @returns {Promise<Uint8Array[]>}
   */
  async readGroups (index, count) {
    const first = groupRange(index, this.size, this.groupLog)
    const last = groupRange(index + count - 1, this.size, this.groupLog)
    const bytes = await (/** @type {import('./fs.js').ReadHandle} */ (this._file)).read(first.offset, last.offset + last.length - first.offset)

    const out = []
    for (let k = 0; k < count; k++) {
      const { offset, length } = groupRange(index + k, this.size, this.groupLog)
      out.push(this._checked(bytes.subarray(offset - first.offset, offset - first.offset + length), index + k, length))
    }
    return out
  }

  /**
   * @param {Uint8Array} data
   * @param {number} index
   * @param {number} length
   * @returns {Uint8Array}
   */
  _checked (data, index, length) {
    const only = this.groupCount === 1
    if (data.length !== length || !b4a.equals(groupHash(data, index, { groupLog: this.groupLog, only }), /** @type {Uint8Array} */ (this.tree.groupHashes[index]))) {
      if (this._key) forget(this._key)
      throw Object.assign(new Error(`changed on disk: ${this.path}`), { code: 'CHANGED' })
    }

    return data
  }

  /**
   * The hashes proving a group belongs to this root.
   *
   * @param {number} index
   * @returns {Uint8Array[]}
   */
  proof (index) {
    return /** @type {Uint8Array[]} */ (this.tree.proof(index)) // a complete tree proves every group
  }

  /** @returns {Promise<void>} */
  close () {
    return this._file?.close() ?? Promise.resolve()
  }
}

/**
 * Content held in memory rather than on disk, with the same shape as a ContentSource.
 *
 * A collection's manifest is content like any other and has to be served, but writing it
 * beside the folder it describes would mean the act of sharing a folder changed it.
 */
export class MemorySource {
  /**
   * @param {Uint8Array} bytes
   * @param {{groupLog?: number}} [opts]
   * @returns {MemorySource}
   */
  static from (bytes, { groupLog = DEFAULT_GROUP_LOG } = {}) {
    return new MemorySource(bytes, GroupTree.fromContent(bytes, { groupLog }))
  }

  /**
   * @param {Uint8Array} bytes
   * @param {GroupTree} tree - of `bytes`
   */
  constructor (bytes, tree) {
    /** @type {string|null} */
    this.path = null // held in memory, not at a path
    this.tree = tree
    this.cached = true

    this._bytes = bytes
  }

  /** @returns {string} */
  get root () {
    return /** @type {string} */ (this.tree.root) // the tree is complete
  }

  /** @returns {number} bytes */
  get size () {
    return this.tree.size
  }

  /** @returns {number} */
  get groupLog () {
    return this.tree.groupLog
  }

  /** @returns {number} */
  get groupCount () {
    return this.tree.groupCount
  }

  /**
   * @param {number} index
   * @returns {Promise<Uint8Array>}
   */
  async readGroup (index) {
    const { offset, length } = groupRange(index, this.size, this.groupLog)
    return this._bytes.subarray(offset, offset + length)
  }

  /**
   * @param {number} index
   * @param {number} count
   * @returns {Promise<Uint8Array[]>}
   */
  async readGroups (index, count) {
    return Promise.all(Array.from({ length: count }, (_, k) => this.readGroup(index + k)))
  }

  /**
   * @param {number} index
   * @returns {Uint8Array[]}
   */
  proof (index) {
    return /** @type {Uint8Array[]} */ (this.tree.proof(index)) // a complete tree proves every group
  }

  /** @returns {Promise<void>} */
  async close () {}
}

/**
 * The tree of a file hashed by the native addon, or null when there is none (or `path` is a descriptor).
 * The size is what was read: a file that changed while hashed is for the caller's re-stat to notice.
 *
 * @param {string} path
 * @param {number} groupLog
 * @param {number} size the file's, from the stat before
 * @param {{ aborted: boolean }} [signal]
 * @returns {Promise<GroupTree|null>}
 */
async function nativeTree (path, groupLog, size, signal) {
  if (!native || path.startsWith('fd:')) return null
  throwIfAborted(signal)
  if (!signal || size <= BATCH_BYTES) {
    const { size, hashes, root } = await native.hashGroups(path, groupLog)
    const groups = []
    for (let i = 0; i < hashes.length; i += 32) groups.push(hashes.subarray(i, i + 32))
    return GroupTree.fromGroupHashes(groups, { size, groupLog, root })
  }

  // A big file for a caller that may stop: hashed in batches, the signal looked at between them. The root is merged from the
  // groups' hashes in JavaScript, about 125 ms for 2 GiB.
  const unit = groupLength(groupLog)
  const per = Math.floor(BATCH_BYTES / unit)
  /** @type {Uint8Array[]} */
  const groups = []
  let bytes = 0
  for (let first = 0; ; first += per) {
    throwIfAborted(signal)
    const part = await native.hashRange(path, first, per, groupLog)
    for (let i = 0; i < part.hashes.length; i += 32) groups.push(part.hashes.subarray(i, i + 32))
    bytes += part.size
    if (part.size < per * unit) break
  }
  return GroupTree.fromGroupHashes(groups, { size: bytes, groupLog })
}

/** Batches of this many bytes between looks at a signal: 64 MiB, a few tens of ms of hashing. */
const BATCH_BYTES = 64 * 1024 * 1024

/** @param {{ aborted: boolean } | undefined} signal */
function throwIfAborted (signal) {
  if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' })
}

/**
 * @param {import('./fs.js').ReadHandle} file
 * @param {number} size
 * @param {number} groupLog
 * @param {{ aborted: boolean }} [signal]
 */
async function buildTree (file, size, groupLog, signal) {
  const builder = new GroupTreeBuilder({ groupLog })
  const len = groupLength(groupLog)

  for (let offset = 0; offset < size; offset += len) {
    if ((offset / len) % 256 === 0) throwIfAborted(signal) // every 4 MiB
    builder.push(await file.read(offset, Math.min(len, size - offset)))
  }

  return builder.finalize()
}
