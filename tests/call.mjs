import assert from 'node:assert/strict'
import { setup, connected, media, stats, delay, result, savedInvitation } from './harness.mjs'
const mode = process.argv[2] || 'group'
const n = Number(process.argv[3] || 3),
  seconds = Number(process.argv[4] || 4)
let h,
  report = { mode, n, seconds, checks: [] }
const ok = (s) => {
  report.checks.push(s)
  console.log(s)
}
try {
  h = await setup()
  const started = Date.now(),
    a = await h.client('Алиса'),
    inv = await h.create(a)
  for (let i = 1; i < n; i++) {
    const p = await h.client('Участник ' + i)
    await h.joinRoom(p, inv)
    await connected(p, i)
  }
  {
    await Promise.all(h.pages.map((p) => connected(p, n - 1)))
    let samples = await Promise.all(h.pages.map((p) => media(p, n - 1)))
    assert.ok(samples.flat().every((r) => r.route === 'Direct'))
    report.setupMs = Date.now() - started
    ok('all ' + n * (n - 1) + ' receivers decoded authenticated Opus via ' + samples[0][0].route)
    const before = samples[0],
      t = Date.now()
    await delay(seconds * 1000)
    samples = await Promise.all(h.pages.map((p) => stats(p)))
    report.observedSeconds = (Date.now() - t) / 1000
    report.aggregateOpusKbps =
      (samples[0].reduce((s, r, i) => s + r.bytes - before[i].bytes, 0) * 8) /
      1000 /
      report.observedSeconds
    report.links = samples[0].map(({ ice, ...r }) => r)
    if (mode === 'group') {
      await a.click('#mute')
      await delay(1800)
      const m1 = await stats(h.pages[1])
      await delay(1500)
      const m2 = await stats(h.pages[1])
      assert.ok(m1.some((v, i) => m2[i].energy - v.energy < 0.001))
      await a.click('#mute')
      ok('microphone mute gates decoded audio')
      await a.keyboard.press('Control+Alt+D')
      await a.click('#retry')
      await delay(4000)
      const restored = await media(a, n - 1)
      assert.ok(restored.some((r, i) => r.ice !== before[i].ice))
      ok('ICE credentials changed and decoded media resumed')
      await a.keyboard.press('Escape')
      const invitation = await savedInvitation(a)
      const next = invitation.code
      const guest = await h.client('Новый участник')
      await h.joinRoom(guest, next.match(/.{4}/g).join('-'))
      await media(guest, n)
      assert.equal((await savedInvitation(guest)).code, next)
      ok('a new participant joins by invitation code')
      const row = a.locator('.member').filter({ hasText: 'Новый участник' })
      await row.locator('.avatar').click()
      await row.locator('.member-options input[type=range]').waitFor()
      assert.equal(await row.locator('.member-options button').count(), 0)
      assert.equal(await a.locator('.member .identity small').filter({ hasText: 'Владелец' }).count(), 0)
      ok('everyone is equal in the interface: no ranks, no handoff, no removal')
    }
    if (mode === 'crash') {
      await a.context().close()
      h.rendezvous.close()
      const guest = h.pages[1]
      const before = await stats(guest)
      await delay(3500)
      const after = await stats(guest)
      assert.ok(after.some((r, i) => r.state === 'connected' && r.energy > before[i].energy))
      ok('media survives founder crash and rendezvous loss')
    }
  }
  assert.deepEqual(h.errors, [])
  ok('no unhandled browser errors')
  report.pass = true
} catch (e) {
  report.pass = false
  report.error = e.message
  console.error(e)
  if (h)
    for (const p of h.pages.filter((p) => !p.isClosed()))
      console.error(
        await p.locator('#alert,#callStatus,#roomNotice').allTextContents(),
        await stats(p).catch(() => []),
      )
  process.exitCode = 1
} finally {
  await result(mode + '-' + n, report)
  await h?.close()
}
