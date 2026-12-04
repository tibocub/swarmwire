import test from 'brittle'
import path from 'path'

import { Swarmwire } from '../../lib/swarmwire.js'
import { TestNetwork } from '../helpers/network.js'
import { tmpdir, writeSample, read } from '../helpers/tmp.js'

const GROUP = 16384

function node (t, net, name) {
  const sw = new Swarmwire({ swarm: net.peer(name), window: 2 })
  t.teardown(() => sw.destroy())
  return sw
}

async function until (net, done) {
  // By time, not rounds: a round is one event-loop turn, and real disk I/O can outlast thousands.
  for (const end = Date.now() + 20000; Date.now() < end;) {
    if (done()) return
    await net.settle()
  }
  throw new Error('did not happen')
}

async function setup (t) {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', GROUP * 10)
  const seeder = node(t, net, 'seeder')
  const { link } = await seeder.serve(file)
  return { net, dir, file, seeder, link }
}

test('only the groups asked for are fetched, and the download resolves', async (t) => {
  const { net, dir, link } = await setup(t)
  const a = node(t, net, 'a')

  const download = a.download(link, path.join(dir, 'a'), { groups: [[2, 5]] })
  let done = false
  download.then(() => { done = true })
  await until(net, () => done)

  t.is(download.have, 3)
  t.is(download.complete, false)
  t.is(download.stopped, false, 'it stays, to serve them')
  for (const i of [2, 3, 4]) t.ok(download._destination.has(i), 'group ' + i)
  t.absent(download._destination.has(0))
})

test('a device holding some groups serves them when the original is gone', async (t) => {
  const { net, dir, file, seeder, link } = await setup(t)
  const a = node(t, net, 'a')
  const first = a.download(link, path.join(dir, 'a'), { groups: [[2, 5]] })
  let done = false
  first.then(() => { done = true })
  await until(net, () => done)
  await seeder.destroy()

  const c = node(t, net, 'c')
  const second = c.download(link, path.join(dir, 'c'), { groups: [[3, 5]] })
  done = false
  second.then(() => { done = true })
  await until(net, () => done)
  t.is(second.have, 2)
  t.alike(read(path.join(dir, 'c')).subarray(3 * GROUP, 5 * GROUP), read(file).subarray(3 * GROUP, 5 * GROUP), 'verified bytes')
})

test('more groups can be asked for later; holders counts who has a group', async (t) => {
  const { net, dir, link } = await setup(t)
  const a = node(t, net, 'a')
  const download = a.download(link, path.join(dir, 'a'), { groups: [] })
  await download
  await until(net, () => download.holders(0) === 1)
  t.is(download.holders(9), 1)
  t.is(download.have, 0)

  let done = false
  download.fetchGroups([[0, 2]]).then(() => { done = true })
  await until(net, () => done)
  t.is(download.have, 2)

  done = false
  download.fetchGroups([[1, 4]]).then(() => { done = true })
  await until(net, () => done)
  t.is(download.have, 4)
})

test('a restarted device serves its part file again with groups: []', async (t) => {
  const { net, dir, file, seeder, link } = await setup(t)
  const out = path.join(dir, 'a')
  const a = node(t, net, 'a')
  const first = a.download(link, out, { groups: [[6, 8]] })
  let done = false
  first.then(() => { done = true })
  await until(net, () => done)
  await a.destroy() // the process ends
  await seeder.destroy()

  const again = node(t, net, 'a2')
  const reopened = again.download(link, out, { groups: [] })
  await reopened
  t.is(reopened.have, 2, 'what was on disk is held again, nothing rehashed')

  const c = node(t, net, 'c')
  const got = c.download(link, path.join(dir, 'c'), { groups: [[6, 8]] })
  done = false
  got.then(() => { done = true })
  await until(net, () => done)
  t.alike(read(path.join(dir, 'c')).subarray(6 * GROUP, 8 * GROUP), read(file).subarray(6 * GROUP, 8 * GROUP))
})

test('asking for every group completes the file as before', async (t) => {
  const { net, dir, file, link } = await setup(t)
  const a = node(t, net, 'a')
  const download = a.download(link, path.join(dir, 'a'))
  await until(net, () => download.complete)
  await download
  t.alike(read(path.join(dir, 'a')), read(file))
})
