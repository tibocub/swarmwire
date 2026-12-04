// Native group hashes must equal GroupTree's, byte for byte, then speed vs hashFile.  node check.mjs [bigfile]
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { createRequire } from 'module'
import { GroupTree } from '../lib/tree.js'
import { hashFile } from '../index.js'
import native from '../lib/native.cjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-native-'))
const G = 16384
let bad = 0
for (const size of [0, 1, 1023, 1024, 1025, G - 1, G, G + 1, 2 * G, 3 * G, 3 * G + 5, 5 * G, 7 * G + 1, 513 * G, 1025 * G + 77, 8 * 1024 * 1024 + 3]) {
  const f = path.join(dir, 'f' + size)
  fs.writeFileSync(f, crypto.randomBytes(size))
  const r = await native.hashGroups(f)
  const js = GroupTree.fromContent(fs.readFileSync(f))
  const n = r.hashes.length / 32
  const hs = Array.from({ length: n }, (_, i) => r.hashes.subarray(i * 32, i * 32 + 32))
  const root = GroupTree.fromGroupHashes(hs, { size: r.size }).root
  const ok = r.size === size && r.root === js.root && Buffer.concat(js.groupHashes).equals(r.hashes) && root === js.root
  if (!ok) bad++
  console.log(ok ? 'ok  ' : 'FAIL', size)
}
fs.rmSync(dir, { recursive: true })
try { await native.hashGroups('/nonexistent'); bad++ } catch (e) { console.log('ok   missing file rejects:', e.message) }

const big = process.argv[2]
if (big) {
  const MiB = 1 << 20, size = fs.statSync(big).size
  for (let i = 0; i < 3; i++) {
    const t = performance.now(); const r = await native.hashGroups(big); const ms = performance.now() - t
    console.log(`native hashGroups  ${(size / MiB / ms * 1000).toFixed(0).padStart(5)} MiB/s ${ms.toFixed(0).padStart(6)} ms`)
    if (i === 0) {
      const hs = Array.from({ length: r.hashes.length / 32 }, (_, k) => r.hashes.subarray(k * 32, k * 32 + 32))
      const t2 = performance.now(); const root = GroupTree.fromGroupHashes(hs, { size: r.size }).root
      console.log(`  root from ${hs.length} group hashes in JS: ${(performance.now() - t2).toFixed(0)} ms  ${root}`)
    }
  }
}
process.exit(bad ? 1 : 0)
