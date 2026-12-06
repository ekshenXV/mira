import assert from 'node:assert/strict'
import { setup, connected, media, delay, result } from './harness.mjs'
import { nativeClient, closeNative } from './webview.mjs'
const runs = [],
  h = await setup(),
  report = []
async function resources(page) {
  return page.evaluate(
    () =>
      new Promise((ok, fail) => {
        const w = window.chrome.webview,
          id = 500000 + Math.floor(Math.random() * 900000)
        const timer = setTimeout(() => {
          w.removeEventListener('message', reply)
          fail(Error('resource timeout'))
        }, 6000)
        function reply(e) {
          if (e.data.id !== id) return
          clearTimeout(timer)
          w.removeEventListener('message', reply)
          if (e.data.error) fail(Error(e.data.error))
          else ok(e.data.value)
        }
        w.addEventListener('message', reply)
        w.postMessage({ id, op: 'resources' })
      }),
  )
}
try {
  const native = await nativeClient(runs, h.ws, { tone: true })
  const invite = await h.create(native)
  for (let n = 2; n <= 10; n++) {
    const p = await h.client('Гость ' + n)
    await h.joinRoom(p, invite)
    await connected(p, n - 1)
    if (![2, 5, 10].includes(n)) continue
    await Promise.all(h.pages.map((p) => media(p, n - 1)))
    await resources(native)
    await delay(10000)
    const measured = await resources(native)
    assert.ok(measured.mib > 0 && typeof measured.cpu === 'number')
    report.push({ participants: n, ...measured })
    console.log(n, measured)
  }
  await result('native-benchmark', { pass: true, rows: report })
} catch (e) {
  console.error(e)
  await result('native-benchmark', { pass: false, error: e.message, rows: report })
  process.exitCode = 1
} finally {
  await closeNative(runs)
  await h.close()
}
