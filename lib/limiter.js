/**
 * An upload rate limit shared by all peers: each send takes its turn after the bytes sent before it, so peers
 * are served in the order they asked and none can starve the others.
 */

/** @typedef {import('./timers.js').Timers} Timers */

export class UploadLimit {
  /**
   * @param {object} opts
   * @param {number} opts.rate bytes per second; Infinity or 0 for none
   * @param {Timers} opts.timers
   * @param {() => number} [opts.now]
   */
  constructor ({ rate, timers, now = Date.now }) {
    this.rate = 0
    this.timers = timers
    this.now = now
    this.free = 0 // when the next send may start
    this.set(rate)
  }

  /** @param {number} rate bytes per second; Infinity or 0 for none */
  set (rate) {
    if (!(rate >= 0)) throw new TypeError('uploadLimit must be a number of bytes per second')
    this.rate = rate === Infinity ? 0 : rate
  }

  /**
   * Resolves when `bytes` may be sent.
   * @returns {Promise<void>}
   * @param {number} bytes
   */
  take (bytes) {
    if (!this.rate) return Promise.resolve()
    const now = this.now()
    const start = Math.max(now, this.free)
    this.free = start + (bytes / this.rate) * 1000
    const wait = start - now
    if (wait <= 0) return Promise.resolve()
    return /** @type {Promise<void>} */ (new Promise((resolve) => this.timers.setTimer(wait, resolve)))
  }
}
