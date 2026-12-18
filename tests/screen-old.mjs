// A call between this version and the previous release still works with screen sharing added:
// the older one simply never sees the share, and its voice and chat are unaffected.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { copyRoomLink } from './harness.mjs'
import { nativeClient, closeNative } from './webview.mjs'
const old = process.argv[2] || resolve('dist/github-1.1.121/Mira-1.1.121-win-x64-portable.exe')
const runs = []
try {
  const a = await nativeClient(runs, '', { tone: true })
  const b = await nativeClient(runs, '', { exe: old, tone: true })
  const errors = []
  b.on('pageerror', (e) => errors.push(e.message))
  await a.click('#addRoom')
  const invite = await copyRoomLink(a)
  await b.fill('#quickInvite', invite)
  for (const p of [a, b])
    await p.waitForFunction(() => [...document.querySelectorAll('#members .member:not(.is-self) small')].some((s) => s.textContent === 'На связи'), null, { timeout: 45000 })
  await a.click('#dockShare')
  await a.waitForSelector('#call[data-share]')
  await delay(5000)
  const heard = await b.evaluate(() => document.querySelector('#members .member:not(.is-self) small')?.textContent)
  assert.equal(heard, 'На связи')
  assert.deepEqual(errors, [])
  console.log('old version stays in the call with no errors while the new one shares')
} finally {
  await closeNative(runs)
}
