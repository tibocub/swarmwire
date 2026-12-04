/**
 * The native hasher (`native/`, Rust; built by `npm run build:native` or CI into `native/prebuilds/`), or null: not built for this platform, not loadable by this
 * runtime, or switched off with SWARMWIRE_NO_NATIVE. Callers fall back to the JavaScript hashing.
 */

/** @type {{ hashGroups: (path: string, groupLog?: number) => Promise<{ size: number, hashes: Uint8Array, root: string }> } | null} */
let native = null

try {
  if (!(typeof process !== 'undefined' && process.env && process.env.SWARMWIRE_NO_NATIVE)) native = require(`../native/prebuilds/${process.platform}-${process.arch}/swarmwire-native.node`)
} catch {
  native = null
}

module.exports = native
