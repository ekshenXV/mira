// Two members who cannot reach each other directly hear each other through the third.
import assert from 'node:assert/strict'
import { setup, stats, delay, result } from './harness.mjs'

const report = { checks: [] }
const ok = (s) => {
  report.checks.push(s)
  console.log(s)
}
let h
// Waits until the page has `n` connected connections that all decode sound.
async function hearing(p, n, timeout = 60000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const rows = (await stats(p)).filter((r) => r.state === 'connected')
    if (rows.length === n && rows.every((r) => r.rx > 5 && r.energy > 0 && r.codec === 'audio/opus'))
      return rows
    await delay(400)
  }
  throw Error('relay check failed: ' + JSON.stringify(await stats(p)))
}
try {
  h = await setup()
  const a = await h.client('Алиса'),
    inv = await h.create(a)
  const b = await h.client('Борис'),
    c = await h.client('Вера')
  // Борис and Вера stand in for two networks with no route between them.
  await b.evaluate(() => (window.__meshtalkBlock = ['Вера']))
  await c.evaluate(() => (window.__meshtalkBlock = ['Борис']))
  await h.joinRoom(b, inv)
  await h.joinRoom(c, inv)
  const started = Date.now()
  // Each of them: the direct line to Алиса plus Алиса passing on the other's voice.
  await Promise.all([hearing(b, 2), hearing(c, 2)])
  report.relayMs = Date.now() - started
  ok('Борис and Вера hear each other through Алиса after ' + report.relayMs + ' ms')
  // Алиса: two direct lines and two voices passed on.
  const sent = (await stats(a)).filter((r) => r.state === 'connected')
  assert.equal(sent.length, 4)
  const before = sent.map((r) => r.bytes)
  await delay(3000)
  const after = (await stats(a)).filter((r) => r.state === 'connected').map((r) => r.bytes)
  assert.ok(after.every((x, i) => x > before[i]), 'every connection keeps sending')
  ok('Алиса keeps four connections busy: two calls and two relayed voices')
  for (const [p, other] of [[b, 'Вера'], [c, 'Борис']]) {
    const row = p.locator('#members .member', { hasText: other })
    await row.locator('small', { hasText: /^На связи$/ }).waitFor({ timeout: 10000 })
  }
  assert.equal(await b.isVisible('#callStatus'), false)
  ok('a relayed member simply shows as on the call, with no warning')
  // Алиса leaves: nobody is left to pass the voices on.
  await a.close()
  await b
    .locator('#callStatus', { hasText: 'Не удаётся связаться с «Вера»: роутер или провайдер не пропускает соединение' })
    .waitFor({ timeout: 45000 })
  await b.locator('#members .member', { hasText: 'Вера' }).getByText('Не удаётся связаться').waitFor()
  ok('with nobody to pass the voice on, Борис is told plainly that Вера cannot be reached')
  assert.deepEqual(h.errors, [])
  await result('relay', report)
} finally {
  await h?.close()
}
