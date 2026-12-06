import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setup, connected, media, stats, delay, result } from './harness.mjs'
const exec = promisify(execFile)
async function snapshot(cdp) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  const ids = processInfo.map((p) => Number(p.id)).filter(Number.isSafeInteger)
  const { stdout } = await exec(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      '(Get-Process -Id ' +
        ids.join(',') +
        ' -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum',
    ],
    { windowsHide: true },
  )
  return {
    cpu: processInfo.reduce((s, p) => s + p.cpuTime, 0),
    mib: Number(stdout.trim()) / 1048576,
    time: performance.now(),
  }
}
for (const n of [2, 5, 10]) {
  const h = await setup(),
    cdp = await h.browser.newBrowserCDPSession()
  const report = { n }
  try {
    const a = await h.client('Узел 1'),
      inv = await h.create(a)
    for (let i = 1; i < n; i++) {
      const p = await h.client('Узел ' + (i + 1))
      await h.joinRoom(p, inv)
      await connected(p, i)
    }
    await Promise.all(h.pages.map((p) => media(p, n - 1)))
    if (n === 10) {
      const extra = await h.client('Одиннадцатый')
      await h.joinRoom(extra, inv)
      await extra.waitForFunction(
        () => document.querySelector('#roomNotice').textContent.includes('10 участников'),
        {},
        { timeout: 20000 },
      )
      await extra.context().close()
      report.capacityEnforced = true
    }
    const start = await snapshot(cdp),
      s1 = await stats(a)
    await delay(15000)
    const end = await snapshot(cdp),
      s2 = await stats(a),
      sec = (end.time - start.time) / 1000
    Object.assign(report, {
      sampleSeconds: sec,
      decodedReceivers: n * (n - 1),
      workingSetTotalMiB: end.mib,
      cpuOneCorePercentTotal: (100 * (end.cpu - start.cpu)) / sec,
      meanClientTxKbps: (s2.reduce((s, r, i) => s + r.bytes - s1[i].bytes, 0) * 8) / 1000 / sec,
      rttMs: s2.map((r) => r.rtt * 1000),
      jitterMs: s2.map((r) => r.jitter * 1000),
      pass: true,
    })
    if (h.errors.length) throw Error(h.errors.join('; '))
    console.log(JSON.stringify(report))
  } catch (e) {
    report.pass = false
    report.error = e.message
    console.error(e)
    process.exitCode = 1
  } finally {
    await result('bench-' + n, report)
    await h.close()
  }
}
