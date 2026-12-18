import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, mkdir, copyFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { createServer } from 'node:net'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { delay, voiceTone } from './harness.mjs'
// Release EXEs from dist/ run from one fixed path, so Windows Firewall asks about MeshTalk once
// and remembers the answer instead of asking again for every new version's file name.
const stableExe = join(process.env.LOCALAPPDATA || tmpdir(), 'MeshTalk.QA', 'MeshTalk-QA.exe')
let staged
async function stage(exe) {
  if (dirname(exe) !== resolve('dist')) return exe
  staged ??= (async () => {
    const [from, to] = await Promise.all([stat(exe), stat(stableExe).catch(() => undefined)])
    if (!to || to.size !== from.size || to.mtimeMs < from.mtimeMs) {
      await mkdir(dirname(stableExe), { recursive: true })
      await copyFile(exe, stableExe)
    }
    return stableExe
  })()
  return staged
}
export async function nativeClient(runs, signal = '', options = {}) {
  const tone = options.tone ?? false
  const exe = await stage(options.exe ?? resolve('build/portable/MeshTalk.exe'))
  const profile = options.profile ?? await mkdtemp(join(tmpdir(), 'MeshTalk-QA-'))
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise((r) => s.close(r))
  const flags = [
    '--remote-debugging-port=' + port,
    '--remote-debugging-address=127.0.0.1',
    '--allow-loopback-in-peer-connection',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    ...(tone ? ['--use-file-for-fake-audio-capture="' + await voiceTone(join(profile, 'test-voice.wav')) + '"'] : []),
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    // Windows behind other apps would count as occluded and stop painting; keep them live.
    '--disable-features=CalculateNativeWinOcclusion',
    ...(options.flags ?? []),
  ]
  const child = spawn(exe, [], {
    cwd: dirname(exe),
    env: {
      ...process.env,
      MESHTALK_UPDATE_FEED: 'http://127.0.0.1:1/',
      MESHTALK_QA_BACKGROUND: '1',
      ...options.env,
      MESHTALK_DATA_DIR: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: flags.join(' '),
    },
    windowsHide: true,
    stdio: 'ignore',
  })
  const run = { child, profile, port }
  runs.push(run)
  let endpoint
  for (let i = 0; i < 80; i++) {
    try {
      endpoint = (await (await fetch('http://127.0.0.1:' + port + '/json/version')).json())
        .webSocketDebuggerUrl
      break
    } catch {
      await delay(150)
    }
  }
  if (!endpoint) throw Error('Native WebView2 debugging endpoint did not open')
  const browser = await chromium.connectOverCDP(endpoint)
  run.browser = browser
  const ctx = browser.contexts()[0]
  let p
  for (let i = 0; i < 80; i++) {
    p = ctx.pages().find((p) => p.url().startsWith('https://meshtalk.invalid/'))
    if (p) break
    await delay(150)
  }
  assert.ok(p, 'packaged assets loaded')
  run.page = p
  await p.waitForSelector('body[data-ready=yes]', { timeout: 18000 })
  if (options.configure === false) return p
  await p.click('#settingsNav')
  // Network settings are a developer-mode section: five clicks on the version line show them.
  if (!(await p.locator('#networkSettings').isVisible()))
    for (let i = 0; i < 5; i++) await p.click('#appVersion')
  await p.locator('#networkSettings summary').click()
  await p.fill('#nodes', signal)
  if (signal) await p.uncheck('#lan')
  if (signal || tone) {
    await p.uncheck('#ns')
    await p.uncheck('#agc')
  }
  await p.fill('#stun', '')
  await p.uncheck('#history')
  await settingsSaved(p)
  await p.keyboard.press('Escape')
  await p.waitForSelector('body[data-screen=lobby]')
  return p
}
// Settings save themselves. Leaving the focused field commits it; then wait for the write.
export async function settingsSaved(p) {
  await p.evaluate(() => document.activeElement?.blur())
  await p.waitForTimeout(400)
  await p.waitForFunction(() => !('saving' in document.body.dataset))
}

export async function closeNative(runs) {
  for (const r of runs) {
    try {
      await r.browser?.close()
    } catch {}
    if (r.child.exitCode === null) {
      const ended = once(r.child, 'exit').catch(() => {})
      r.child.kill()
      await Promise.race([ended, delay(1500)])
    }
  }
  for (const path of new Set(runs.map(r => resolve(r.profile)))) {
    if (
      dirname(path).toLowerCase() === resolve(tmpdir()).toLowerCase() &&
      /^MeshTalk-QA-[A-Za-z0-9]{6}$/.test(basename(path))
    ) {
      await rm(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(
        () => {},
      )
    }
  }
}
