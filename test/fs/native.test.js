import test from 'brittle'
import b4a from 'b4a'

import native from '../../lib/native.cjs'
import { ContentSource } from '../../lib/source.js'
import { GroupTree, groupLength, groupHash } from '../../lib/tree.js'
import { bao } from '../../lib/blake3.js'
import { tmpdir, writeSample, sample } from '../helpers/tmp.js'

const G = groupLength()

test('the native hasher gives the groups and root the JS tree gives, at every group boundary', async (t) => {
  if (!native) return t.pass('no native hasher built here: the JS path is what runs')

  const dir = tmpdir(t)
  for (const size of [0, 1, 1024, G - 1, G, G + 1, 2 * G, 3 * G + 5, 5 * G, 513 * G + 1]) {
    const file = writeSample(dir, 'f' + size, size)
    const expected = GroupTree.fromContent(sample(size))
    const source = await ContentSource.open(file)
    await source.close()

    t.is(source.root, expected.root, `root, ${size} bytes`)
    const got = source.tree.groupHashes
    t.ok(got.length === expected.groupHashes.length && got.every((h, i) => b4a.equals(h, expected.groupHashes[i])), `groups, ${size} bytes`) // bytes, not the array type
    t.is(source.size, size)
  }
})

test('the native hasher rejects a missing file', async (t) => {
  if (!native) return t.pass('no native hasher built here')
  await t.exception(native.hashGroups('/no/such/file'), /not found|no such/i)
})

test('native groupHash equals the JS one for any group, in any order, lone group and tail included', async (t) => {
  if (!native) return t.pass('no native hasher built here')

  const data = sample(5 * G + 123)
  const tree = GroupTree.fromContent(data)
  for (const i of [3, 0, 5, 1, 4, 2]) {
    const part = data.subarray(i * G, (i + 1) * G)
    t.ok(b4a.equals(groupHash(part, i), /** @type {Uint8Array} */ (tree.groupHashes[i])), `group ${i}`) // bytes, not the array type
  }
  t.ok(b4a.equals(groupHash(data.subarray(0, 0), 0), bao.chunkGroupCV(data.subarray(0, 0), 0, true)), 'empty: the hash of nothing, not a panic')
  t.ok(b4a.equals(groupHash(data.subarray(0, 100), 0, { only: true }), bao.chunkGroupCV(data.subarray(0, 100), 0, true)), 'a lone group')
  t.ok(b4a.equals(groupHash(data.subarray(0, G), 7, { groupLog: 4 }), bao.chunkGroupCV(data.subarray(0, G), 7 << 4, false)), 'an offset (bao counts in 1 KiB chunks)')
})
