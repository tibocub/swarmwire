import test from 'brittle'
import fs from 'fs'
import path from 'path'

import native from '../../lib/native.cjs'
import { hashFile } from '../../index.js'
import { clearHashCache } from '../../lib/source.js'
import { GroupTree } from '../../lib/tree.js'
import { tmpdir } from '../helpers/tmp.js'

const MiB = 1024 * 1024

test('hashing can be stopped: a signal looked at between batches, CANCELLED, and the same root when it is not', async (t) => {
  const dir = tmpdir(t)
  const file = path.join(dir, 'big.bin')
  const fd = fs.openSync(file, 'w') // more than one batch of 64 MiB (two), a short last group
  const chunk = Buffer.alloc(MiB)
  for (let i = 0; i < 100; i++) { chunk.writeUInt32LE(i * 2654435761 >>> 0, 0); fs.writeSync(fd, chunk) }
  fs.writeSync(fd, Buffer.alloc(12345, 9))
  fs.closeSync(fd)

  clearHashCache()
  const plain = await hashFile(file)
  clearHashCache()
  const signal = { aborted: false }
  t.is(await hashFile(file, { signal }), plain, native ? 'in batches: the same root as in one go' : 'no addon here: the JavaScript path, the same root')

  clearHashCache()
  signal.aborted = true
  const early = await hashFile(file, { signal }).then(() => null, (e) => e)
  t.is(early?.code, 'CANCELLED', 'already stopped: it does not start')

  // a signal that says no a few times and then yes: the hashing is already under way when it stops
  clearHashCache()
  let looks = 0
  const later = { get aborted () { return ++looks > 2 } }
  const err = await hashFile(file, { signal: later }).then(() => null, (e) => e)
  t.is(err?.code, 'CANCELLED', 'stopped in the middle of the file')
  t.ok(looks >= 3, `looked at ${looks} times: between batches, not once at the start`)

  const small = path.join(dir, 'small.bin')
  fs.writeFileSync(small, Buffer.alloc(100000, 3))
  clearHashCache()
  t.is(await hashFile(small, { signal: { aborted: false } }), GroupTree.fromContent(Buffer.alloc(100000, 3)).root, 'a small file with a signal: the same')
})

test('hashRange: the groups of a range, offset-aware, fewer at the end of the file', async (t) => {
  if (!native) return t.pass('no native hasher built here')
  const dir = tmpdir(t)
  const file = path.join(dir, 'f.bin')
  const data = Buffer.alloc(10 * 16384 + 500)
  for (let i = 0; i < data.length; i += 7) data[i] = (i * 31) & 255
  fs.writeFileSync(file, data)
  const whole = GroupTree.fromContent(data)
  const part = await native.hashRange(file, 4, 100, 4)
  t.is(part.size, data.length - 4 * 16384, 'what was read: to the end of the file')
  const groups = part.hashes.length / 32
  t.is(groups, 7, 'groups 4 to 10')
  for (let i = 0; i < groups; i++) t.alike(Buffer.from(part.hashes.subarray(i * 32, i * 32 + 32)), Buffer.from(whole.groupHashes[4 + i]), `group ${4 + i}`)
})
