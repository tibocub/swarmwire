import test from 'brittle'
import b4a from 'b4a'
import fs from 'fs'
import path from 'path'

import { Swarmwire } from '../../lib/swarmwire.js'
import { ContentSource } from '../../lib/source.js'
import { discoveryTopic, parseLink, formatLink } from '../../lib/address.js'
import { TestNetwork } from '../helpers/network.js'
import { attachLiar, attachSilent } from '../helpers/liar.js'
import { tmpdir, writeSample, read, exists } from '../helpers/tmp.js'

test('a file moves from one peer to another', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 70000)

  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))

  await settleUntil(net, () => download.complete)
  await download

  t.alike(read(path.join(dir, 'copy')), read(file), 'byte for byte')
})

test('a range of groups per request gives the same bytes at any range size, the short last group included', async (t) => {
  for (const range of [1, 3, 16, 64]) {
    const net = new TestNetwork()
    const dir = tmpdir(t)
    const file = writeSample(dir, 'original', 40 * 16384 + 1234) // 41 groups, the last one short
    const seeder = node(t, net, 'seeder')
    const leecher = new Swarmwire({ swarm: net.peer('leecher'), range })
    t.teardown(() => leecher.destroy())

    const { link } = await seeder.serve(file)
    const download = leecher.download(link, path.join(dir, 'copy'))
    await settleUntil(net, () => download.complete)
    await download

    t.alike(read(path.join(dir, 'copy')), read(file), `range ${range}`)
    t.alike(seeder.traffic, { up: 40 * 16384 + 1234, down: 0 }, `range ${range}: each group sent once`)
  }
})

test('groups are asked for in runs, and a peer that predates ranges is asked one at a time', async (t) => {
  for (const version of [1, 0]) {
    const net = new TestNetwork()
    const dir = tmpdir(t)
    const file = writeSample(dir, 'original', 100 * 16384)
    const source = await ContentSource.open(file)
    t.teardown(() => source.close())

    const silent = attachSilent(net.peer('silent').join(discoveryTopic(source.root, parseLink(formatLink({ root: source.root, size: source.size })).secret)), { size: source.size, version })
    const leecher = new Swarmwire({ swarm: net.peer('leecher'), range: 8 })
    t.teardown(() => leecher.destroy())
    leecher.download(formatLink({ root: source.root, size: source.size }), path.join(dir, 'copy'))
    await settleUntil(net, () => silent.requests > 0)

    if (version) t.ok(silent.ranged > 0 && silent.longest > 1 && silent.longest <= 8, `asked in runs of up to 8: ${silent.ranged} runs, longest ${silent.longest}`)
    else t.is(silent.ranged, 0, 'a version 0 peer gets plain requests only')
  }
})

test('a range asks for nothing past the end and a refused range is refused group by group', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 5 * 16384 + 10)
  const { link, root } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  const sent = []
  const peer = [...seeder.peers.values()][0]
  peer.send = new Proxy(peer.send, { get: (target, name) => (message) => { sent.push([name, message.index]); return target[name](message) } })
  await seeder._onRequestRange(peer.id, { root: b4a.from(root, 'hex'), index: 4, count: 64 })
  t.alike(sent.map(([name, index]) => name + index), ['data4', 'data5'], 'two groups left, two sent')
  sent.length = 0
  await seeder._onRequestRange(peer.id, { root: b4a.from(root, 'hex'), index: 9, count: 3 })
  t.alike(sent.map(([name, index]) => name + index), ['reject9'], 'past the end: refused')
})

test('traffic counts the bytes sent and the bytes received', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 70000)

  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  t.alike(seeder.traffic, { up: 70000, down: 0 })
  t.alike(leecher.traffic, { up: 0, down: 70000 })
})

test('the receiver only needs the link', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 40000)

  const { link } = await seeder.serve(file)
  t.ok(link.startsWith('swarmwire://'), link)

  // No topic joined by hand, no peer named, no metadata exchanged out of band.
  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  t.alike(read(path.join(dir, 'copy')), read(file))
})

test('a link given as fields needs only the root: the size comes from a peer', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 40000)

  const { root } = await seeder.serve(file)
  const download = leecher.download({ root }, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  t.alike(read(path.join(dir, 'copy')), read(file))
})

test('nothing is copied on the sending side', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 40000)
  const before = listing(dir)

  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  t.alike(listing(dir).filter((n) => n !== 'copy'), before, 'only the destination appeared')
})

test('progress is reported as it goes', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 200000)

  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))

  const seen = []
  download.on('progress', ({ have, total }) => seen.push(have / total))

  await settleUntil(net, () => download.complete)
  await download

  t.ok(seen.length > 1, `progress fired ${seen.length} times`)
  t.is(seen[seen.length - 1], 1)
})

test('the resume sidecar is gone once the download completes', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 40000)
  const out = path.join(dir, 'copy')

  const { link } = await seeder.serve(file)
  const download = leecher.download(link, out)
  await settleUntil(net, () => download.complete)
  await download

  t.absent(exists(out + '.swarmwire-part'))
})

test('two seeders both contribute', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 300000)

  const one = node(t, net, 'one')
  const two = node(t, net, 'two')
  const leecher = node(t, net, 'leecher')

  const { link } = await one.serve(file)
  await two.serve(file)

  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  t.alike(read(path.join(dir, 'copy')), read(file))
  t.is(download.peersUsed.size, 2, 'groups came from both')
})

test('a peer that does not have the content is simply not used', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 70000)

  const seeder = node(t, net, 'seeder')
  const bystander = node(t, net, 'bystander')
  const leecher = node(t, net, 'leecher')

  const { link } = await seeder.serve(file)
  await bystander.serve(writeSample(dir, 'something-else', 50000))

  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete)
  await download

  t.alike(read(path.join(dir, 'copy')), read(file))
  t.alike([...download.peersUsed], [idOf(seeder.swarm)])
})

test('a lying peer cannot corrupt the download, and the honest one finishes it', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 300000)

  const honest = node(t, net, 'honest')
  const leecher = node(t, net, 'leecher')

  const { link } = await honest.serve(file)

  // Claims to have it, answers every request with rubbish of exactly the right shape.
  const liarPeer = net.peer('liar').join(discoveryTopic(parseLink(link).root, parseLink(link).secret))
  const liar = attachLiar(liarPeer, { size: 300000 })

  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete, { info: () => stateOf(download) })
  await download

  t.alike(read(path.join(dir, 'copy')), read(file), 'the file is correct')
  t.ok(liar.requests > 0, `the liar was asked ${liar.requests} times`)
  t.ok(download.rejected > 0, `${download.rejected} bad groups refused`)
  t.absent(download.peersUsed.has(idOf(liarPeer)), 'nothing it sent was used')
})

test('a liar is dropped rather than retried forever', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 300000)

  const honest = node(t, net, 'honest')
  const leecher = node(t, net, 'leecher')
  const { link } = await honest.serve(file)

  const liarPeer = net.peer('liar').join(discoveryTopic(parseLink(link).root, null))
  const liar = attachLiar(liarPeer, { size: 300000 })

  const download = leecher.download(link, path.join(dir, 'copy'))
  await settleUntil(net, () => download.complete, { info: () => stateOf(download) })
  await download

  // 19 groups: a liar that kept being asked would rack up far more than a window's worth.
  t.ok(liar.requests <= 8, `asked ${liar.requests} times, then dropped`)
})

test('a seeder that vanishes mid-transfer does not corrupt anything', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 300000)
  const out = path.join(dir, 'copy')

  const seeder = node(t, net, 'seeder')
  const leecher = node(t, net, 'leecher')

  const { link } = await seeder.serve(file)
  const download = leecher.download(link, out)

  // Step rather than settle: settling runs the transfer to a standstill, and the point here
  // is to pull the plug while it is still going.
  await stepUntil(net, () => download.have > 0 && download.have < download.total)
  const partial = download.have
  seeder.swarm.destroy()
  await net.settle()

  t.ok(partial > 0 && !download.complete, `stopped with ${partial}/${download.total} groups`)

  t.ok(exists(out + '.swarmwire-part'))
  t.is(read(out).length, 300000)
})

test('a download resumes from what is already on disk', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 300000)
  const out = path.join(dir, 'copy')

  const seeder = node(t, net, 'seeder')
  const leecher = node(t, net, 'leecher')
  const { link } = await seeder.serve(file)

  const first = leecher.download(link, out)
  await stepUntil(net, () => first.have > 0 && first.have < first.total)
  const got = first.have
  await first.stop()

  const second = leecher.download(link, out)
  await second.ready()

  // At least what it had: stopping drains writes that were already in flight rather than
  // discarding a group that verified, so the resumed download may hold one or two more.
  t.ok(second.have >= got, `picked up ${second.have} groups, having stopped with ${got}`)
  t.ok(second.have < second.total, 'and it is genuinely a resume, not a finished download')

  await settleUntil(net, () => second.complete)
  await second

  t.alike(read(out), read(file))
  t.ok(second.received < second.total, 'and did not re-download what it had')
})

test('stopping a download leaves the topic only for itself', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 50000)

  const both = node(t, net, 'both')
  const { link, root } = await both.serve(file)
  const key = b4a.toString(discoveryTopic(root, null), 'hex')

  const download = both.download(link, path.join(dir, 'copy'))
  await download.stop()

  t.ok(net.peers.get('both').serves(key), 'still announcing what it serves')

  await both.unserve(root)
  t.absent(net.peers.get('both').topics.has(key), 'and unserving is what ends it')
})

test('a stopped download says nothing more', async (t) => {
  const { net, dir, seeder, leecher, file } = await twoPeers(t, 500000)
  const { link } = await seeder.serve(file)
  const download = leecher.download(link, path.join(dir, 'copy'))

  // Groups still being written when it stops must not report progress or stall afterwards.
  let stopped = null
  let after = 0
  const late = () => { if (stopped) after++ }
  download.on('progress', () => { late(); stopped ??= download.stop() })
  download.on('stalled', late)

  await settleUntil(net, () => stopped !== null)
  await stopped
  seeder.destroy()
  await net.settle()

  t.is(after, 0)
})

test('uploadLimit slows what a seeder sends, and setUploadLimit lifts it', async (t) => {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', 160000)
  const seeder = new Swarmwire({ swarm: net.peer('seeder'), window: 2, uploadLimit: 100000 }) // 100 KB/s
  const leecher = node(t, net, 'leecher')
  t.teardown(() => seeder.destroy())

  const { link } = await seeder.serve(file)
  const started = Date.now()
  const download = leecher.download(link, path.join(dir, 'copy'))
  while (!download.complete) {
    await net.settle()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await download
  t.ok(Date.now() - started >= 1100, 'about 1.6 s of data at 100 KB/s took at least 1.1 s')
  t.alike(read(path.join(dir, 'copy')), read(file))

  seeder.setUploadLimit(0)
  const again = leecher2(t, net)
  const second = again.download(link, path.join(dir, 'copy2'))
  const quick = Date.now()
  await settleUntil(net, () => second.complete)
  t.ok(Date.now() - quick < 1000, 'without the limit it is fast again')
})

function leecher2 (t, net) {
  return node(t, net, 'leecher2')
}

function node (t, net, name) {
  const peer = net.peer(name)

  // A small window keeps transfers gradual, so tests that act in the middle of one have a
  // middle to act in. The window adapts upwards in real use; here that would race.
  const sw = new Swarmwire({ swarm: peer, window: 2 })

  t.teardown(() => sw.destroy())
  return sw
}

async function twoPeers (t, size) {
  const net = new TestNetwork()
  const dir = tmpdir(t)
  const file = writeSample(dir, 'original', size)

  return { net, dir, file, seeder: node(t, net, 'seeder'), leecher: node(t, net, 'leecher') }
}

/**
 * Run the network until `done()`, by time and not by rounds: a round is one event-loop turn, and the real file
 * reads a transfer waits on can outlast thousands of them (a slow runner gave up at 400 with reads pending).
 */
async function settleUntil (net, done, { ms = 20000, info = () => null } = {}) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (done()) return
    await net.settle()
  }
  throw new Error('transfer did not finish: ' + JSON.stringify(info()))
}

/** What a stalled download was doing, for the message of a test that gave up on it. */
const stateOf = (/** @type {import('../../lib/swarmwire.js').Download} */ d) => ({
  have: d.have, total: d.total, inflight: d.inflight, rejected: d.rejected, timedOut: d.timedOut, peersUsed: [...d.peersUsed]
})

/** Deliver one batch at a time, so the test can act in the middle of a transfer. */
async function stepUntil (net, done) {
  for (const end = Date.now() + 20000; Date.now() < end;) {
    if (done()) return
    await net.step()
  }
  throw new Error('condition never held while stepping')
}

function idOf (peer) {
  return b4a.toString(b4a.from(peer.publicKey), 'hex')
}

function listing (dir) {
  return fs.readdirSync(dir).sort()
}
