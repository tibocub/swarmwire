/**
 * The native hasher (`native/`, Rust; built by `npm run build:native` or CI into `native/prebuilds/`), or null: not built for this platform, not loadable by this
 * runtime, or switched off with SWARMWIRE_NO_NATIVE. Callers fall back to the JavaScript hashing.
 */

/** @type {{ hashGroups: (path: string, groupLog?: number) => Promise<{ size: number, hashes: Uint8Array, root: string }>, hashRange: (path: string, first: number, count: number, groupLog: number) => Promise<{ size: number, hashes: Uint8Array }>, hashGroup: (data: Uint8Array, index: number, groupLog: number, only: boolean) => Uint8Array, verifyGroup: (data: Uint8Array, index: number, groupLog: number, only: boolean, proof: Uint8Array, goesLeft: Uint8Array, root: Uint8Array) => boolean } | null} */
let native = null

try {
  // Bare has no `process` global: it has `Bare`
  const rt = /** @type {{ platform: string, arch: string }} */ (/** @type {any} */ (globalThis).Bare ?? process) // any: Bare has no type here
  const off = typeof process !== 'undefined' && process.env && process.env.SWARMWIRE_NO_NATIVE
  if (!off) native = require(`../native/prebuilds/${rt.platform}-${rt.arch}/swarmwire-native.node`)
  // a prebuild older than this code lacks a function it calls: JavaScript then, not a crash on the first group
  if (native && ['hashGroups', 'hashRange', 'hashGroup', 'verifyGroup'].some((name) => typeof (/** @type {Record<string, unknown>} */ (native))[name] !== 'function')) native = null
} catch {
  native = null
}

module.exports = native
