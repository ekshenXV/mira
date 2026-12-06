import assert from 'node:assert/strict'
import { setup, media, stats, delay, result } from './harness.mjs'
const h = await setup(),
  report = { checks: [] }
try {
  const a = await h.client('A'),
    b = await h.client('B')
  await a.click('#settingsNav')
  await a.click('#testMic')
  await a.waitForFunction(() => document.querySelector('#meter').value > 5)
  await a.click('#testMic')
  assert.equal(await a.inputValue('#volume'), '100')
  report.checks.push('microphone meter responds to audio')
  await a.keyboard.press('Escape')
  await h.joinRoom(b, await h.create(a))
  await a.waitForFunction(() => window.observed[0]?.connectionState === 'connected')
  await media(b, 1)
  await a.click('#mute')
  await delay(1200)
  const s1 = (await stats(b))[0]
  await delay(2400)
  const s2 = (await stats(b))[0]
  assert.ok(s2.energy - s1.energy < 0.0001, 'mute blocks audio')
  assert.ok(s2.rx - s1.rx < 45, 'DTX reduces packets during silence')
  report.silentPacketsIn2_4s = s2.rx - s1.rx
  report.checks.push('mute and DTX')
  await a.click('#mute')
  await delay(700)
  const live = (await stats(b))[0]
  assert.ok(live.energy > s2.energy)
  report.checks.push('voice resumes after unmute without rejoining')
  await h.pages[0].click('#deaf')
  assert.equal(await a.getAttribute('#deaf', 'aria-pressed'), 'true')
  report.pass = true
  console.log(report)
} catch (e) {
  report.pass = false
  report.error = e.message
  console.error(e)
  process.exitCode = 1
} finally {
  await h.close()
  await result('audio', report)
}
