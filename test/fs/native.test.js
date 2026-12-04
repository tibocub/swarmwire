import test from 'brittle'
import b4a from 'b4a'

import native from '../../lib/native.cjs'
import { ContentSource } from '../../lib/source.js'
import { GroupTree, groupLength } from '../../lib/tree.js'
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
