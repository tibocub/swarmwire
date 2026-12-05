/**
 * Reading a download while it arrives: the bytes asked for come first, then the file in order from there, so a player can
 * start anywhere and a seek is just another read.
 */

import test from 'brittle'
import path from 'path'

import { Swarmwire } from '../../lib/swarmwire.js'
import { TestNetwork } from '../helpers/network.js'
import { tmpdir, writeSample, read } from '../helpers/tmp.js'

const GROUP = 1024 // groupLog 0

async function setup (t, size) {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', size)
  const seeder = new Swarmwire({ swarm: net.peer('seeder'), groupLog: 0 })
  const leecher = new Swarmwire({ swarm: net.peer('leecher'), groupLog: 0 })
  t.teardown(() => seeder.destroy())
  t.teardown(() => leecher.destroy())
  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))
  download.catch(() => {}) // a rejection nobody awaits is the test's to see, not the process's
  return { net, dir, file, seeder, leecher, download, original: read(file) }
}

/** The error a promise rejects with (null: it did not). */
const failure = (promise) => promise.then(() => null, (err) => err)

/** Run the network until `promise` settles (by time, not rounds: real disk I/O can outlast thousands). */
async function driven (net, promise) {
  let done = false
  const result = promise.then((v) => { done = true; return v }, (e) => { done = true; throw e })
  result.catch(() => {})
  for (const end = Date.now() + 20000; !done && Date.now() < end;) await net.settle()
  return result
}

test('a read gives the bytes of that range, whatever else has arrived', async (t) => {
  const { net, download, original } = await setup(t, 80 * GROUP + 300)
  for (const [offset, length] of [[0, 10], [5 * GROUP - 3, 9], [40 * GROUP, 3 * GROUP], [original.length - 50, 50], [original.length - 50, 500], [7, 0], [0, original.length]]) {
    const got = await driven(net, download.read(offset, length))
    t.alike(got, original.subarray(offset, offset + length), `${length} bytes at ${offset}`)
  }
  t.is((await driven(net, download.read(original.length, 10))).length, 0, 'at the end: nothing')
  t.ok(/outside/.test((await failure(download.read(original.length + 1, 1)))?.message), 'past the end')
  t.ok(/outside/.test((await failure(download.read(-1, 1)))?.message), 'before the start')
  t.ok(/8 MiB/.test((await failure(download.read(0, 9 * 1024 * 1024)))?.message), 'a read is bounded')
})

test('what is read is fetched before the rest: the end of a big file without the middle', async (t) => {
  const { net, download, original } = await setup(t, 600 * GROUP)
  const got = await driven(net, download.read(original.length - 2 * GROUP, GROUP))
  t.alike(got, original.subarray(original.length - 2 * GROUP, original.length - GROUP))
  t.ok(download.have < 400, `the end came first: ${download.have} of ${download.total} groups held`)

  // a seek back is a read somewhere else
  t.alike(await driven(net, download.read(10 * GROUP, 100)), original.subarray(10 * GROUP, 10 * GROUP + 100), 'a seek')
  await driven(net, download)
  t.alike(read(download.path), original, 'the download went on to the whole file behind the reads')
})

test('a read made after the download finished still works', async (t) => {
  const { net, download, original } = await setup(t, 30 * GROUP + 5)
  await driven(net, download)
  t.alike(await download.read(2 * GROUP + 1, 4000), original.subarray(2 * GROUP + 1, 2 * GROUP + 4001))
})

test('a read stops when its signal aborts, and when the download stops', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 50 * GROUP)
  const seeder = new Swarmwire({ swarm: net.peer('seeder'), groupLog: 0 })
  const leecher = new Swarmwire({ swarm: net.peer('leecher'), groupLog: 0 })
  t.teardown(() => seeder.destroy())
  t.teardown(() => leecher.destroy())
  const { link } = await seeder.serve(file)
  // no network step is taken: nothing arrives, so the reads wait
  const download = leecher.download(link, path.join(dir, 'copy'))
  download.catch(() => {})
  await download.ready()

  let aborted = false
  const signal = { get aborted () { return aborted }, addEventListener: (_, fn) => { signal.fn = fn }, removeEventListener: () => {} }
  const waiting = download.read(0, GROUP).then(() => 'read', (e) => e.code)
  const cancelled = download.read(10 * GROUP, GROUP, { signal }).then(() => 'read', (e) => e.code)
  await new Promise((resolve) => setTimeout(resolve, 20)) // the reads are waiting by now
  aborted = true
  signal.fn()
  t.is(await cancelled, 'CANCELLED', 'abort')
  await download.stop()
  t.is(await waiting, undefined, 'stop ends the wait')
})

test('a read made before any peer is known waits, and does not make the download say it is stalled', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 20 * GROUP)
  const seeder = new Swarmwire({ swarm: net.peer('seeder'), groupLog: 0 })
  const leecher = new Swarmwire({ swarm: net.peer('leecher'), groupLog: 0 })
  t.teardown(() => seeder.destroy())
  t.teardown(() => leecher.destroy())
  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))
  download.catch(() => {})
  let stalled = 0
  download.on('stalled', () => stalled++)
  await download.ready()
  const reading = download.read(5 * GROUP, 100) // no step of the network yet: nobody has said what they hold
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(stalled, 0, 'a waiting reader is not a stall')
  t.alike(await driven(net, reading), read(file).subarray(5 * GROUP, 5 * GROUP + 100), 'and it is answered once the peer arrives')
})
