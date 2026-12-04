/**
 * Content served only when a peer asks: `resolve` maps a root to a path for that peer, and the
 * file is served only if it still hashes to that root, and only to peers `resolve` said yes to.
 * At most `max` files stay open; one unread for `idle` ms is closed too, because on Windows an
 * open file keeps its folder from being renamed, moved or deleted.
 */

import { ContentSource } from './source.js'
import { systemTimers } from './timers.js'

/**
 * Requests in a transfer come milliseconds apart, so this never closes a file mid-transfer,
 * and a reopen is cheap (the hashes are remembered).
 */
export const IDLE_CLOSE = 5000

export class OnDemand {
  /**
   * @param {{resolve: import('./swarmwire.js').Resolve, max: number, groupLog: number,
   *   timers?: import('./timers.js').Timers, idle?: number}} opts
   */
  constructor ({ resolve, max, groupLog, timers = systemTimers, idle = IDLE_CLOSE }) {
    this.resolve = resolve
    this.max = max
    this.groupLog = groupLog
    this.timers = timers
    this.idle = idle
    /** @type {Map<string, ContentSource>} */
    this.open = new Map() // root → ContentSource, least recently used first
    /** @type {Map<string, Promise<ContentSource|null>>} */
    this._loading = new Map()
    /** @type {WeakMap<import('./swarmwire.js').PeerIdentity, Set<string>>} */
    this._allowed = new WeakMap() // peer → roots resolve granted it; forgotten with the peer
    /** @type {Map<string, () => void>} */
    this._timers = new Map()
    /** @type {Map<import('./swarmwire.js').Source, number>} */
    this._reading = new Map()
  }

  /**
   * @param {string} root
   * @param {import('./swarmwire.js').PeerIdentity} peer who asks: the same object for the
   *   whole connection
   * @returns {Promise<ContentSource|null>} null when the application does not hold it, no
   *   longer holds what it recorded, or will not give it to this peer
   */
  get (root, peer) {
    const source = this.open.get(root)
    if (source && this._allowed.get(peer)?.has(root)) {
      this.open.delete(root)
      this.open.set(root, source)
      this._arm(root, source)
      return Promise.resolve(source)
    }

    const key = root + ' ' + peer.id
    let loading = this._loading.get(key)
    if (!loading) {
      loading = this._load(root, peer).finally(() => this._loading.delete(key))
      this._loading.set(key, loading)
    }
    return loading
  }

  /**
   * Read a group, keeping the source open until the read is done and then for `idle` more.
   *
   * @param {string} root
   * @param {import('./swarmwire.js').Source} source
   * @param {number} index
   * @returns {Promise<Uint8Array>}
   */
  async read (root, source, index) {
    return this._whileReading(root, source, () => source.readGroup(index))
  }

  /**
   * `count` consecutive groups, with the same keeping open as `read`.
   *
   * @param {string} root
   * @param {import('./swarmwire.js').Source} source
   * @param {number} index
   * @param {number} count
   * @returns {Promise<Uint8Array[]>}
   */
  async readGroups (root, source, index, count) {
    return this._whileReading(root, source, () => source.readGroups(index, count))
  }

  /**
   * @template T
   * @param {string} root
   * @param {import('./swarmwire.js').Source} source
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async _whileReading (root, source, fn) {
    this._reading.set(source, (this._reading.get(source) ?? 0) + 1)
    try {
      return await fn()
    } finally {
      const left = /** @type {number} */ (this._reading.get(source)) - 1 // counted up above
      if (left > 0) this._reading.set(source, left)
      else this._reading.delete(source)
      if (this.open.get(root) === source) this._arm(root, source)
    }
  }

  /**
   * @param {string} root
   * @param {import('./swarmwire.js').PeerIdentity} peer
   * @returns {Promise<ContentSource|null>}
   */
  async _load (root, peer) {
    let source
    try {
      const path = await this.resolve(root, peer)
      if (path === null || path === undefined) return null
      if (!this._allowed.has(peer)) this._allowed.set(peer, new Set())
      this._allowed.get(peer)?.add(root)
      if (this.open.has(root)) return this.get(root, peer) // already open for another peer
      source = await ContentSource.open(path, { groupLog: this.groupLog })
    } catch {
      return null // a resolver that fails, or a file that is gone: not held
    }

    // The file changed since the application recorded it. Serving it would be wrong bytes.
    if (source.root !== root) {
      await source.close()
      return null
    }

    this.add(root, source)
    return /** @type {ContentSource} */ (this.open.get(root)) // add() left one open for it
  }

  /**
   * Keep a source open for `root`, closing the least recently used past `max`.
   *
   * @param {string} root
   * @param {ContentSource} source
   */
  add (root, source) {
    const existing = this.open.get(root)
    if (existing && existing !== source) source.close().catch(() => {})
    else {
      this.open.set(root, source)
      this._arm(root, source)
    }

    for (const [oldest, old] of this.open) {
      if (this.open.size <= this.max) break
      this._drop(oldest)
      old.close().catch(() => {}) // a read still running on it fails, and is answered as a refusal
    }
  }

  /**
   * Forget a source without closing it.
   *
   * @param {string} root
   */
  _drop (root) {
    this._timers.get(root)?.()
    this._timers.delete(root)
    this.open.delete(root)
  }

  /**
   * (Re)start the idle countdown. A source with a read in flight is rearmed when it ends.
   *
   * @param {string} root
   * @param {ContentSource} source
   */
  _arm (root, source) {
    this._timers.get(root)?.()
    this._timers.set(root, this.timers.setTimer(this.idle, () => {
      this._timers.delete(root)
      if (this.open.get(root) !== source || this._reading.has(source)) return
      this.open.delete(root)
      source.close().catch(() => {})
    }))
  }

  /** @returns {Promise<void>} */
  async close () {
    const sources = [...this.open.values()]
    for (const root of [...this.open.keys()]) this._drop(root)
    for (const source of sources) await source.close().catch(() => {})
  }
}
