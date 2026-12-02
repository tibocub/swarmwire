import test from 'brittle'

import { UploadLimit } from '../../lib/limiter.js'
import { TestClock } from '../helpers/clock.js'

function limit (rate) {
  const clock = new TestClock()
  return { clock, limit: new UploadLimit({ rate, timers: clock, now: () => clock.now }) }
}

test('no limit: nothing waits', async (t) => {
  const { clock, limit: l } = limit(0)
  await l.take(1e9)
  t.is(clock.waiting, 0)
})

test('sends take turns at the rate, in the order asked', async (t) => {
  const { clock, limit: l } = limit(1000) // 1000 B/s
  const done = []
  const ask = (name, n) => l.take(n).then(() => done.push(name))
  ask('a', 500) // starts now
  ask('b', 500) // after 500 ms
  ask('c', 1000) // after 1000 ms
  await Promise.resolve()
  t.alike(done, ['a'])
  clock.advance(499)
  await Promise.resolve()
  t.alike(done, ['a'])
  clock.advance(1)
  await Promise.resolve()
  t.alike(done, ['a', 'b'])
  clock.advance(1000)
  await Promise.resolve()
  t.alike(done, ['a', 'b', 'c'])
})

test('idle time is not saved up', async (t) => {
  const { clock, limit: l } = limit(1000)
  await l.take(1000)
  clock.advance(60000)
  const start = clock.now
  l.take(1000).then(() => {})
  l.take(1000).then(() => {})
  t.is(clock.pending.filter((p) => !p.cancelled).length, 1)
  t.is(clock.pending.find((p) => !p.cancelled).at - start, 1000)
})

test('the rate can change while running; bad values are refused', async (t) => {
  const { clock, limit: l } = limit(1000)
  l.set(0)
  await l.take(1e6)
  t.is(clock.waiting, 0)
  l.set(Infinity)
  await l.take(1e6)
  t.is(clock.waiting, 0)
  for (const bad of [-1, NaN]) {
    try { l.set(bad); t.fail('accepted ' + bad) } catch (err) { t.ok(err instanceof TypeError, String(bad)) }
  }
})
