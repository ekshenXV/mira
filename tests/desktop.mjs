import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { listen } from '../bootstrap/server.mjs'
import assert from 'node:assert/strict'
import { copyRoomLink, result, version } from './harness.mjs'
import { nativeClient, closeNative, settingsSaved } from './webview.mjs'
const runs = [],
  report = { checks: [] }
const mode = process.argv[2] || 'native'
assert.ok(['native', 'compact'].includes(mode))
const compact = mode !== 'native'
let folder, exe, rendezvous
const ok = (m) => {
  report.checks.push(m)
  console.log(m)
}
try {
  if (compact) {
    folder = await mkdtemp(join(tmpdir(), 'MeshTalk Single EXE '))
    exe = join(folder, 'Голос.exe')
    await copyFile('dist/Mira-' + version + '-win-x64-portable.exe', exe)
  }
  const signal = ''
  const a = await nativeClient(runs, signal, { exe }),
    b = await nativeClient(runs, signal, { exe })
  await a.click('#addRoom')
  const invite = await copyRoomLink(a)
  await b.fill('#quickInvite', invite)
  await b.locator('#quickInvite').press('Enter')
  await Promise.all(
    [a, b].map(async (p) => {
      await p.waitForSelector('#call:visible')
      await p.keyboard.press('Control+Alt+D')
      await p.waitForSelector(`[data-route=Direct][data-codec="audio/opus"]`, { timeout: 30000 })
      await p.waitForFunction(
        () => Number(document.querySelector('[data-received]')?.dataset.received) > 25,
      )
      if (!signal) assert.match(await p.innerText('#summary'), /сигнализации: 0 · LAN: включено/)
    }),
  )
  ok('two release EXEs exchanged Opus over LAN with zero bootstrap or STUN servers')
  report.received = await Promise.all(
    [a, b].map((p) => p.locator('[data-received]').getAttribute('data-received')),
  )
  report.diagnostics = await a.innerText('#summary')
  await a.keyboard.press('Escape')
  await a.click('#mute')
  assert.equal(await a.getAttribute('#mute', 'aria-pressed'), 'true')
  await a.click('#deaf')
  assert.equal(await a.getAttribute('#deaf', 'aria-pressed'), 'true')
  ok('native mute and deafen controls')
  await mkdir('tests/results', { recursive: true })
  await a.screenshot({ path: `tests/results/${mode}-room.png` })
  const owner = runs.find(r => r.page === a)
  // The close button hides the window to the tray: the process and the call stay alive.
  const shell = (mode) => promisify(execFile)('python', ['tests/close_window.py', String(owner.child.pid), mode], { windowsHide: true })
  const visible = async () => (await shell('visible')).stdout.trim()
  await a.click('[data-window=close]')
  for (let i = 0; i < 20 && (await visible()) !== '0'; i++) await delay(150)
  assert.equal(await visible(), '0')
  await a.evaluate(() => document.title) // the page still answers while hidden
  await shell('close')
  await delay(1500)
  assert.equal(owner.child.exitCode, null)
  await b.keyboard.press('Escape')
  await b.locator('.member:not(.is-self)').waitFor()
  ok('window close and Alt+F4 hide to the tray while the call continues')
  await shell('quit')
  await b.locator('.member:not(.is-self)').waitFor({ state: 'detached' })
  ok('tray «Выйти» left the room and kept ownership with its owner')
  if (mode === 'compact') {
    if (owner.child.exitCode === null) await once(owner.child, 'exit', { signal: AbortSignal.timeout(12000) })
    const client = join(owner.profile, 'Client')
    const [version] = await readdir(client)
    const css = join(client, version, 'web', 'style.css')
    const original = await readFile(css)
    await writeFile(css, Buffer.alloc(original.length, 32))
    const identity = join(owner.profile, 'identity.dpapi')
    const before = await readFile(identity)
    await nativeClient(runs, '', { exe, profile: owner.profile })
    assert.deepEqual(await readFile(css), original)
    assert.deepEqual(await readFile(identity), before)
    ok('restart restored a damaged cached asset and retained the device identity')
  }
  if (compact) {
    assert.deepEqual(await readdir(folder), [basename(exe)])
    ok('the application directory still contains only the portable EXE')
  }
  report.pass = true
} catch (e) {
  report.pass = false
  report.error = e.message
  console.error(e)
  for (const r of runs) {
    if (r.page)
      console.error(
        await r.page
          .locator('#alert,#callStatus,#summary,#routes')
          .allTextContents()
          .catch(() => []),
      )
  }
  process.exitCode = 1
} finally {
  await closeNative(runs)
  rendezvous?.close()
  if (exe) await unlink(exe)
  if (folder) await rmdir(folder)
  await result(mode, report)
}
