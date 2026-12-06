import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { closeNative, nativeClient } from './webview.mjs'
import { delay } from './harness.mjs'

const [previous, latest] = process.argv.slice(2, 4)
assert.match(previous ?? '', /^\d+\.\d+\.\d+$/)
assert.match(latest ?? '', /^\d+\.\d+\.\d+$/)
// Releases up to 1.1.37 were named MeshTalk-*, later ones Mira-*; the feed serves both names.
const file = version => ['Mira', 'MeshTalk'].map(prefix => prefix + '-' + version + '-win-x64-portable.exe')
  .find(name => existsSync(resolve('dist', name))) ?? 'Mira-' + version + '-win-x64-portable.exe'
const publicFeed = process.argv.includes('--public')
// --feed=<url> points the old version at another public feed, such as the GitHub releases.
const feedUrl = process.argv.find((a) => a.startsWith('--feed='))?.slice(7) ?? ''
const runs = []
const work = await mkdtemp(join(tmpdir(), 'MeshTalk-update-QA-'))
const profilePath = join(work, 'portable app')
await mkdir(profilePath)
const exe = join(profilePath, 'Тест MeshTalk.exe')
const original = await readFile(resolve('dist', file(previous)))
const expected = await readFile(resolve('dist', file(latest)))
const digest = value => createHash('sha256').update(value).digest('hex')
const runCommand = promisify(execFile)
let server, relaunched

try {
  await copyFile(resolve('dist', file(previous)), exe)
  let env
  if (!publicFeed) {
    const feed = join(work, 'feed')
    await runCommand('powershell.exe', ['-NoProfile', '-File', 'scripts/publish-update.ps1',
      '-Executable', resolve('dist', file(latest)), '-FeedDirectory', feed], { windowsHide: true })
    const manifest = await readFile(join(feed, 'latest.json'))
    let mode = 'bad-manifest'
    server = createServer((req, res) => {
      if (req.url === '/latest.json') {
        const signed = JSON.parse(manifest)
        if (mode === 'bad-manifest') signed.signature = Buffer.alloc(384).toString('base64')
        res.end(JSON.stringify(signed))
      } else if (['Mira', 'MeshTalk'].some(prefix => req.url === '/' + prefix + '-' + latest + '-win-x64-portable.exe')) {
        const packageBytes = Buffer.from(expected)
        if (mode === 'bad-package') packageBytes[packageBytes.length - 1] ^= 1
        res.end(packageBytes)
      } else res.writeHead(404).end()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    env = { MESHTALK_UPDATE_FEED: 'http://127.0.0.1:' + server.address().port + '/' }
    const page = await nativeClient(runs, '', { exe, env })
    await assert.rejects(page.evaluate(() => new Promise((ok, fail) => {
      const receive = ({ data }) => {
        if (data.id !== 58677) return
        chrome.webview.removeEventListener('message', receive)
        data.error ? fail(Error(data.error)) : ok()
      }
      chrome.webview.addEventListener('message', receive)
      chrome.webview.postMessage({ id: 58677, op: 'updateCheck' })
    })))
    assert.equal(await page.locator('#updateBanner').isVisible(), false)
    mode = 'bad-package'
    await page.reload()
    await page.locator('#updateBanner').waitFor()
    await page.click('#installUpdate')
    await page.locator('#updateStatus').filter({ hasText: 'Обновление не удалось' }).waitFor()
    assert.equal(digest(await readFile(exe)), digest(original))
    assert.equal(runs[0].child.exitCode, null)
    console.log('Invalid signature hides the update and modified EXE is rejected without replacing the original')
    mode = 'valid'
  }
  const page = publicFeed ? await nativeClient(runs, '', { exe, env: { MESHTALK_UPDATE_FEED: feedUrl } }) : runs[0].page
  await page.locator('#updateVersion').filter({ hasText: latest }).waitFor()
  await mkdir('tests/results', { recursive: true })
  await page.screenshot({ path: 'tests/results/update-available.png' })
  await page.click('#addRoom')
  // Releases before 1.1.48 still ask for a name in a dialog.
  if (await page.locator('#roomname').isVisible().catch(() => false)) {
    await page.fill('#roomname', 'Комната 1')
    await page.locator('#createForm button').click()
  }
  await page.locator('.room-link[aria-pressed=true]').waitFor()
  const old = runs[0]
  const exited = once(old.child, 'exit', { signal: AbortSignal.timeout(45000) })
  await page.click('#installUpdate')
  await exited
  for (let attempt = 0; attempt < 75; attempt++) {
    if (digest(await readFile(exe)) === digest(expected)) break
    await delay(200)
  }
  assert.equal(digest(await readFile(exe)), digest(expected))
  for (let attempt = 0; attempt < 75; attempt++) {
    try {
      const endpoint = await (await fetch('http://127.0.0.1:' + old.port + '/json/version')).json()
      relaunched = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl)
      const next = relaunched.contexts()[0]?.pages().find(p => p.url().startsWith('https://meshtalk.invalid/'))
      if (next) {
        await next.locator('.room-link strong').filter({ hasText: 'Комната 1' }).waitFor({ timeout: 5000 })
        assert.equal(await next.locator('.room-link[aria-pressed=true]').count(), 0)
        assert.equal(await next.locator('#updateBanner').isVisible(), false)
        break
      }
    } catch (error) {
      if (attempt === 74) throw error
    }
    if (attempt === 74) throw Error('Relaunched portable window did not appear')
    await delay(200)
  }
  for (let attempt = 0; attempt < 25 && (await readdir(profilePath)).length > 1; attempt++) await delay(200)
  assert.deepEqual(await readdir(profilePath), [basename(exe)])
  console.log(previous + ' → ' + latest + ': renamed EXE replaced and relaunched, saved room restored, no extra files')
} finally {
  await runCommand('powershell.exe', ['-NoProfile', '-Command',
    "Get-Process | Where-Object Path -EQ $env:MESHTALK_QA_EXE | Stop-Process"],
    { windowsHide: true, env: { ...process.env, MESHTALK_QA_EXE: exe } }).catch(() => {})
  await relaunched?.close().catch(() => {})
  await closeNative(runs)
  if (server) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  if (dirname(work).toLowerCase() === resolve(tmpdir()).toLowerCase() && /^MeshTalk-update-QA-[A-Za-z0-9]{6}$/.test(basename(work)))
    await rm(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
}
