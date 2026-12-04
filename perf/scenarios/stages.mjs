// Where one 16 KiB group's time goes, each stage alone (µs per group, lower is better), so a change to
// the transfer path can be read against the stage it touches. The whole transfer is transfer.mjs.
//   stage.read            the sender reading a group (one at a time / 16 at once / 16 groups in one read)
//   stage.proof           the sender making a group's proof
//   stage.verify          the receiver checking a group against the root and its proof
//   stage.put             the receiver's Destination.put: check, write, part-file record (one at a time / 16 at once)
//   stage.write           a bare 16 KiB write to disk, for comparison

import fs from 'fs'
import path from 'path'

import { context, record, now } from '../harness.mjs'
import { ContentSource } from '../../lib/source.js'
import { Destination } from '../../lib/destination.js'
import { verifyGroup } from '../../lib/tree.js'
import { tmpdir, writeSample } from '../../test/helpers/tmp.js'

const MiB = 1024 * 1024
const G = 16384
const GROUPS = 4096 // 64 MiB
const SAMPLE = 512 // groups the receiver stages handle

const t = context()
try {
  const dir = tmpdir(t)
  const file = writeSample(dir, 'src', GROUPS * G)
  const src = await ContentSource.open(file)
  t.teardown(() => src.close())
  const idx = [...Array(GROUPS).keys()]

  const per = async (name, n, fn, reps = 3) => {
    const samples = []
    for (let r = 0; r < reps; r++) {
      const start = now()
      await fn()
      samples.push(((now() - start) * 1000) / n)
    }
    record(name, 16, 'us/group', samples)
  }

  await per('stage.read.one', GROUPS, async () => { for (const i of idx) await src.readGroup(i) })
  await per('stage.read.16-at-once', GROUPS, async () => { for (let i = 0; i < GROUPS; i += 16) await Promise.all(idx.slice(i, i + 16).map((j) => src.readGroup(j))) })
  await per('stage.read.16-in-one', GROUPS, async () => { for (let i = 0; i < GROUPS; i += 16) await src._file.read(i * G, 16 * G) })
  await per('stage.proof', GROUPS, async () => { for (const i of idx) src.proof(i) })

  const datas = []
  const proofs = []
  for (const i of idx.slice(0, SAMPLE)) { datas.push(await src.readGroup(i)); proofs.push(src.proof(i)) }
  await per('stage.verify', SAMPLE * 20, async () => { for (let k = 0; k < 20; k++) for (let i = 0; i < SAMPLE; i++) verifyGroup({ root: src.root, size: src.size, index: i, data: datas[i], proof: proofs[i] }) })

  let n = 0
  const fresh = async () => { const d = await Destination.open(path.join(dir, 'out' + n++), { root: src.root, size: src.size }); t.teardown(() => d.close()); return d }
  await per('stage.put.one', SAMPLE, async () => { const d = await fresh(); for (let i = 0; i < SAMPLE; i++) await d.put(i, datas[i], proofs[i]) })
  await per('stage.put.16-at-once', SAMPLE, async () => { const d = await fresh(); for (let i = 0; i < SAMPLE; i += 16) await Promise.all([...Array(16).keys()].map((k) => d.put(i + k, datas[i + k], proofs[i + k]))) })
  await per('stage.write', SAMPLE, async () => {
    const h = await fs.promises.open(path.join(dir, 'raw' + n++), 'w')
    try { for (let i = 0; i < SAMPLE; i++) await h.write(datas[i], 0, G, i * G) } finally { await h.close() }
  })
} finally {
  await t.close()
}
