import test from 'brittle'
import fs from 'fs'
import native from '../../lib/native.cjs'

const PLATFORMS = ['android-arm64', 'darwin-arm64', 'darwin-x64', 'freebsd-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']
const root = new URL('../../native/prebuilds/', import.meta.url)

test('a prebuild is committed for every supported platform', (t) => {
  for (const p of PLATFORMS) t.ok(fs.statSync(new URL(`${p}/swarmwire-native.node`, root)).size > 100_000, p)
})

test('the native hasher is the default where there is a prebuild', (t) => {
  const rt = globalThis.Bare ?? process
  const has = PLATFORMS.includes(`${rt.platform}-${rt.arch}`)
  const off = typeof process !== 'undefined' && process.env && process.env.SWARMWIRE_NO_NATIVE
  if (has && !off) t.ok(native, `${rt.platform}-${rt.arch} loads native`)
  else t.pass('no prebuild, or switched off')
})
