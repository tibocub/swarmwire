/**
 * Build the native hasher and put it where lib/native.cjs looks: native/prebuilds/<platform>-<arch>/.
 * `node scripts/build-native.js [rust target triple]`; the host's by default.
 *
 * Node-only dev tooling: it is not part of the package.
 */

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'native')

/** @type {Record<string, string>} */
const OS = { linux: 'linux', darwin: 'darwin', windows: 'win32', freebsd: 'freebsd', android: 'android' }
/** @type {Record<string, string>} */
const ARCH = { x86_64: 'x64', aarch64: 'arm64', i686: 'ia32', armv7: 'arm' }

const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)?.[1] ?? ''
const triple = process.argv[2] ?? host
const [arch, , ...rest] = triple.split('-')
const system = Object.keys(OS).find((name) => rest.some((part) => part.startsWith(name)))
if (!system || !(arch in ARCH)) throw new Error(`don't know the platform of ${triple}`)

const args = ['build', '--release', ...(process.argv[2] ? ['--target', triple] : [])]
execFileSync('cargo', args, { cwd: root, stdio: 'inherit' })

const built = path.join(root, 'target', ...(process.argv[2] ? [triple] : []), 'release')
const lib = system === 'windows' ? 'swarmwire_native.dll' : system === 'darwin' ? 'libswarmwire_native.dylib' : 'libswarmwire_native.so'
const out = path.join(root, 'prebuilds', `${OS[system]}-${ARCH[arch]}`)
fs.mkdirSync(out, { recursive: true })
fs.copyFileSync(path.join(built, lib), path.join(out, 'swarmwire-native.node'))
console.log(`${triple} → ${path.relative(process.cwd(), out)}`)
