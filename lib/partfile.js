/**
 * The `.swarmwire-part` file: what a half-finished download knows.
 *
 * A fixed header, then one 41-byte record per tree node learned, appended as groups arrive, so
 * a crash loses at most the last group. A leaf is the range [i, i+1); proof hashes are wider.
 *
 *   header   "SWPT" | version u8 | groupLog u8 | size u64 | root 32B
 *   record   start u32 | end u32 | held u8 | hash 32B
 *
 * `held` separates the two things a record can mean. A hash learned from somebody's proof
 * tells you what a group *would* hash to; only a group you actually received is on disk.
 * Confusing the two would have a resumed download claim data it never had.
 *
 * A trailing partial record is ignored: a crash mid-append costs that one node.
 */

import b4a from 'b4a'

import * as fsx from './fs.js'

export const SUFFIX = '.swarmwire-part'

const MAGIC = 'SWPT'
const VERSION = 2
const HEADER_SIZE = 4 + 1 + 1 + 8 + 32
const RECORD_SIZE = 4 + 4 + 1 + 32

/**
 * A tree node as the part file records it.
 *
 * @typedef {object} NodeRecord
 * @property {number} start - first group covered
 * @property {number} end - one past the last
 * @property {Uint8Array} hash
 * @property {boolean} held - the group's bytes are on disk, not only its hash
 */

export class PartFile {
  /**
   * Open the part file for this download, reusing it only if it describes the same content.
   *
   * @param {string} path - the destination path (the suffix is added here)
   * @param {{root: string, size: number, groupLog: number}} content
   * @returns {Promise<{part: PartFile, nodes: NodeRecord[]}>}
   */
  static async open (path, { root, size, groupLog }) {
    const file = await fsx.openAppend(path + SUFFIX)
    const part = new PartFile(file)

    try {
      const header = file.size >= HEADER_SIZE ? decodeHeader(await file.read(0, HEADER_SIZE)) : null
      const matches = header &&
        header.root === root &&
        header.size === size &&
        header.groupLog === groupLog

      if (!matches) {
        // Someone else's progress, or ours from before the content changed. Never merge it.
        await file.truncate(0)
        await file.append(encodeHeader({ root, size, groupLog }))
        return { part, nodes: [] }
      }

      return { part, nodes: await readRecords(file) }
    } catch (err) {
      await file.close()
      throw err
    }
  }

  /** @param {import('./fs.js').AppendHandle} file */
  constructor (file) {
    this._file = file
    /** @type {Uint8Array[]} */
    this._queued = [] // encoded records waiting for the next flush
    /** @type {Promise<void>|null} */
    this._flush = null
  }

  /**
   * Append the nodes learned from one verified group. The groups of one burst of messages share one append:
   * resolves once the append holding these nodes is done.
   *
   * @param {{start: number, end: number, hash: Uint8Array, held?: boolean}[]} nodes
   * @returns {Promise<void>}
   */
  record (nodes) {
    if (nodes.length === 0) return Promise.resolve()

    const batch = b4a.alloc(RECORD_SIZE * nodes.length)

    nodes.forEach(({ start, end, hash, held = false }, i) => {
      const at = i * RECORD_SIZE
      writeUint32(batch, at, start)
      writeUint32(batch, at + 4, end)
      batch[at + 8] = held ? 1 : 0
      b4a.copy(b4a.from(hash), batch, at + 9)
    })

    this._queued.push(batch)
    this._flush ??= new Promise((resolve, reject) => {
      setImmediate(() => {
        const all = this._queued.length === 1 ? this._queued[0] : b4a.concat(this._queued)
        this._queued = []
        this._flush = null
        this._file.append(all).then(resolve, reject)
      })
    })
    return this._flush
  }

  /** @returns {Promise<void>} */
  async close () {
    await this._flush?.catch(() => {}) // records already promised are written first; their callers see any failure
    return this._file.close()
  }

  /**
   * @param {string} path - the destination path
   * @returns {Promise<void>}
   */
  static remove (path) {
    return fsx.unlink(path + SUFFIX)
  }
}

/**
 * @param {import('./fs.js').AppendHandle} file
 * @returns {Promise<NodeRecord[]>}
 */
async function readRecords (file) {
  /** @type {NodeRecord[]} */
  const nodes = []
  const count = Math.floor((file.size - HEADER_SIZE) / RECORD_SIZE)
  if (count <= 0) return nodes

  const body = await file.read(HEADER_SIZE, count * RECORD_SIZE)

  for (let i = 0; i < count; i++) {
    const at = i * RECORD_SIZE
    nodes.push({
      start: readUint32(body, at),
      end: readUint32(body, at + 4),
      held: body[at + 8] === 1,
      hash: b4a.from(body.subarray(at + 9, at + RECORD_SIZE))
    })
  }

  return nodes
}

/** @param {{root: string, size: number, groupLog: number}} header */
function encodeHeader ({ root, size, groupLog }) {
  const header = b4a.alloc(HEADER_SIZE)

  b4a.write(header, MAGIC, 0, 'ascii')
  header[4] = VERSION
  header[5] = groupLog
  writeUint64(header, 6, size)
  b4a.copy(b4a.from(root, 'hex'), header, 14)

  return header
}

/** @param {Uint8Array} bytes */
function decodeHeader (bytes) {
  if (bytes.length < HEADER_SIZE) return null
  if (b4a.toString(bytes.subarray(0, 4), 'ascii') !== MAGIC) return null
  if (bytes[4] !== VERSION) return null

  return {
    groupLog: bytes[5],
    size: readUint64(bytes, 6),
    root: b4a.toString(bytes.subarray(14, 46), 'hex')
  }
}

/**
 * @param {Uint8Array} buffer
 * @param {number} offset
 * @param {number} value
 */
function writeUint32 (buffer, offset, value) {
  buffer[offset] = value & 0xff
  buffer[offset + 1] = (value >>> 8) & 0xff
  buffer[offset + 2] = (value >>> 16) & 0xff
  buffer[offset + 3] = (value >>> 24) & 0xff
}

/**
 * @param {Uint8Array} buffer
 * @param {number} offset
 */
function readUint32 (buffer, offset) {
  return buffer[offset] |
    (buffer[offset + 1] << 8) |
    (buffer[offset + 2] << 16) |
    (buffer[offset + 3] << 24)
}

/**
 * Sizes stay well inside 2^53, so splitting into two 32-bit halves is enough.
 *
 * @param {Uint8Array} buffer
 * @param {number} offset
 * @param {number} value
 */
function writeUint64 (buffer, offset, value) {
  writeUint32(buffer, offset, value >>> 0)
  writeUint32(buffer, offset + 4, Math.floor(value / 0x100000000))
}

/**
 * @param {Uint8Array} buffer
 * @param {number} offset
 */
function readUint64 (buffer, offset) {
  return (readUint32(buffer, offset) >>> 0) + (readUint32(buffer, offset + 4) >>> 0) * 0x100000000
}
