// Many small files, the other end from one big one: native vs JS hashFile, one at a time and 8 at once.
//   node native/bench-small.mjs [count]      SWARMWIRE_NO_NATIVE=1 for the JavaScript side
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { hashFile } from '../index.js'
import { clearHashCache } from '../lib/source.js'
import native from '../lib/native.cjs'

const n = Number(process.argv[2] ?? 2000)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-small-'))
const sizes = [1024, 4096, 20000, 100000]
const files = Array.from({ length: n }, (_, i) => { const f = path.join(dir, 'f' + i); fs.writeFileSync(f, crypto.randomBytes(sizes[i % sizes.length])); return f })
const total = files.reduce((s, f) => s + fs.statSync(f).size, 0)
const label = native ? 'native' : 'JS    '
const time = async (name, fn) => { clearHashCache(); const t = performance.now(); await fn(); const ms = performance.now() - t; console.log(`${label} ${name.padEnd(12)} ${(ms / n).toFixed(2).padStart(7)} ms/file  ${ms.toFixed(0).padStart(6)} ms total  rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB`) }
await time('sequential', async () => { for (const f of files) await hashFile(f) })
await time('8 at once', async () => { for (let i = 0; i < files.length; i += 8) await Promise.all(files.slice(i, i + 8).map((f) => hashFile(f))) })
console.log(`(${n} files, ${(total / 1048576).toFixed(0)} MiB)`)
fs.rmSync(dir, { recursive: true })
