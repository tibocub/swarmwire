/**
 * Flushing a finished download to disk: asked for by size, or by the `sync` option, and a Destination does it
 * unless told not to.
 */

import test from 'brittle'
import path from 'path'

import { Swarmwire } from '../../lib/swarmwire.js'
import { Destination } from '../../lib/destination.js'
import { ContentSource } from '../../lib/source.js'
import { TestNetwork } from '../helpers/network.js'
import { tmpdir, writeSample } from '../helpers/tmp.js'

test('a Destination flushes when it finishes unless sync is false', async (t) => {
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 40000)
  const source = await ContentSource.open(file)
  t.teardown(() => source.close())

  for (const sync of [undefined, true, false]) {
    const destination = await Destination.open(path.join(dir, 'copy-' + sync), { root: source.root, size: source.size, ...(sync === undefined ? {} : { sync }) })
    let flushed = 0
    const original = destination._file.sync.bind(destination._file)
    destination._file.sync = () => { flushed++; return original() }

    for (let i = 0; i < source.groupCount; i++) assertTrue(t, await destination.put(i, await source.readGroup(i), source.proof(i)))
    await destination.finish()

    t.is(flushed, sync === false ? 0 : 1, `sync ${sync}`)
  }
})

test('a sync function is called with the root instead of the flush, before the file is renamed into place', async (t) => {
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 40000)
  const source = await ContentSource.open(file)
  t.teardown(() => source.close())

  const calls = []
  const destination = await Destination.open(path.join(dir, 'copy'), { root: source.root, size: source.size, sync: async (info) => { calls.push(info.root) } })
  let flushed = 0
  const original = destination._file.sync.bind(destination._file)
  destination._file.sync = () => { flushed++; return original() }
  for (let i = 0; i < source.groupCount; i++) await destination.put(i, await source.readGroup(i), source.proof(i))
  await destination.finish()
  t.alike([calls, flushed], [[source.root], 0], 'the function, not the flush')

  const refused = await Destination.open(path.join(dir, 'refused'), { root: source.root, size: source.size, sync: async () => { throw new Error('journal full') } })
  for (let i = 0; i < source.groupCount; i++) await refused.put(i, await source.readGroup(i), source.proof(i))
  await t.exception(refused.finish(), /journal full/)
  await refused.close()
})

test('a download asks for a flush by size unless the node says: 1 MiB and over, or always, or never', async (t) => {
  const dir = tmpdir(t)
  const small = writeSample(dir, 'small', 5000)
  const big = writeSample(dir, 'big', 1024 * 1024 + 5)

  for (const [option, expected] of [[null, [false, true]], [true, [true, true]], [false, [false, false]]]) {
    const net = new TestNetwork()
    const seeder = new Swarmwire({ swarm: net.peer('seeder') })
    const asked = []
    const leecher = new Swarmwire({ swarm: net.peer('leecher'), sync: option })
    t.teardown(() => seeder.destroy())
    t.teardown(() => leecher.destroy())

    const factory = (options) => { asked.push(options.sync); return Destination.open(path.join(dir, 'out-' + asked.length + String(option)), options) }
    for (const file of [small, big]) {
      const { link } = await seeder.serve(file)
      const download = leecher.download(link, path.join(dir, 'unused'), { destination: factory })
      for (const end = Date.now() + 20000; !download.complete && Date.now() < end;) await net.settle()
      await download
    }

    t.alike(asked, expected, `sync ${option}: small, then big`)
  }
})

function assertTrue (t, value) {
  t.ok(value, 'group accepted')
}
