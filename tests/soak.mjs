import assert from 'node:assert/strict'
import { setup, media, stats, delay, result } from './harness.mjs'
const minutes = Number(process.argv[2] || 10),
  h = await setup()
const report = { minutes, intervals: 0, minPacketsPerInterval: Infinity, maxRttMs: 0 }
try {
  const a = await h.client('A'),
    b = await h.client('B')
  await h.joinRoom(b, await h.create(a))
  await Promise.all(h.pages.map((p) => media(p, 1)))
  const cdp = await a.context().newCDPSession(a)
  await cdp.send('Performance.enable')
  const start = Date.now()
  async function heap() {
    return (
      (await cdp.send('Performance.getMetrics')).metrics.find((x) => x.name === 'JSHeapUsedSize')
        .value / 1048576
    )
  }
  report.firstPageHeapStartMiB = await heap()
  let prev = (await Promise.all(h.pages.map((p) => stats(p)))).flat()
  while (Date.now() - start < minutes * 60000) {
    await delay(5000)
    const current = (await Promise.all(h.pages.map((p) => stats(p)))).flat()
    for (let i = 0; i < 2; i++) {
      const n = current[i].rx - prev[i].rx
      assert.ok(
        n > 0 && current[i].energy > prev[i].energy && current[i].dtls === 'connected',
        'no decoded audio in monitoring interval',
      )
      report.minPacketsPerInterval = Math.min(report.minPacketsPerInterval, n)
      report.maxRttMs = Math.max(report.maxRttMs, 1000 * (current[i].rtt || 0))
    }
    prev = current
    report.intervals++
  }
  report.firstPageHeapEndMiB = await heap()
  report.actualSeconds = (Date.now() - start) / 1000
  report.pass = true
  console.log(report)
} catch (e) {
  report.pass = false
  report.error = e.message
  process.exitCode = 1
  console.error(e)
} finally {
  await h.close()
  await result('monitored-soak-'+minutes, report)
}
