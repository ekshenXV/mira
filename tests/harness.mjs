import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { readFile, mkdir, writeFile, access } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { listen } from '../bootstrap/server.mjs'

export const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
export const delay = (ms) => new Promise((r) => setTimeout(r, ms))
export async function copyRoomLink(page) {
  await page.click('#roomCode', { timeout: 15000 })
  await page.locator('#roomCode[data-copied]').waitFor()
  if (!(await page.evaluate(() => !!window.chrome?.webview))) return page.evaluate(() => navigator.clipboard.readText())
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], {
    windowsHide: true,
  })
  return stdout.trim()
}
export async function savedInvitation(page) {
  return page.locator('.room-link[aria-pressed=true]').evaluate(async button => {
    const room = button.dataset.room
    const bridge = window.chrome?.webview
    const record = bridge ? await new Promise((resolve, reject) => {
      const receive = ({ data }) => {
        if (data.id !== 58412) return
        bridge.removeEventListener('message', receive)
        if (data.error) reject(Error(data.error))
        else resolve(data.value)
      }
      bridge.addEventListener('message', receive)
      bridge.postMessage({ id: 58412, op: 'roomLoad', value: { room } })
    }) : localStorage.getItem('room-' + room)
    return JSON.parse(record).inv
  })
}
export async function voiceTone(path) {
  const n = 48000 * 2,
    pcm = Buffer.alloc(44 + n * 2)
  pcm.write('RIFF')
  pcm.writeUInt32LE(pcm.length - 8, 4)
  pcm.write('WAVEfmt ', 8)
  pcm.writeUInt32LE(16, 16)
  pcm.writeUInt16LE(1, 20)
  pcm.writeUInt16LE(1, 22)
  pcm.writeUInt32LE(48000, 24)
  pcm.writeUInt32LE(96000, 28)
  pcm.writeUInt16LE(2, 32)
  pcm.writeUInt16LE(16, 34)
  pcm.write('data', 36)
  pcm.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++)
    pcm.writeInt16LE(
      Math.round(
        9000 *
          Math.sin((i * 2 * Math.PI * 347) / 48000) *
          (0.65 + 0.35 * Math.sin((i * 2 * Math.PI * 3) / 48000)),
      ),
      44 + 2 * i,
    )
  await writeFile(path, pcm)
  return path
}
export async function setup(settings = {}, countLimit = 12) {
  const rendezvous = listen({ port: 0 })
  await once(rendezvous.srv, 'listening')
  const ws = 'ws://127.0.0.1:' + rendezvous.srv.address().port
  const server = createServer(async (req, res) => {
    const name = req.url.split('?')[0].replace(/^\//, '') || 'index.html'
    if (!['index.html', 'style.css', 'gate.js', 'rnnoise.js', 'rnnoise.wasm', 'app.js', 'theme-harbor.webp', 'theme-forest.webp', 'theme-sunset.webp', 'theme-synthwave.webp', 'theme-hangar.webp', 'theme-castle.webp'].includes(name)) {
      res.writeHead(404)
      return res.end()
    }
    res.setHeader(
      'Content-Type',
      name.endsWith('.js')
        ? 'text/javascript'
        : name.endsWith('.css')
          ? 'text/css'
          : name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.webp') ? 'image/webp' : name.endsWith('.avif') ? 'image/avif' : 'text/html; charset=utf-8',
    )
    res.end(await readFile(join('build/web', name)))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const tone = await voiceTone(resolve('build/test-voice.wav'))
  let exe = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  try {
    await access(exe)
  } catch {
    exe = chromium.executablePath()
  }
  const browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: [
      '--allow-loopback-in-peer-connection',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--use-file-for-fake-audio-capture=' + tone,
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--mute-audio',
    ],
  })
  const pages = [],
    errors = []
  async function client(name, extra = {}) {
    if (pages.length >= countLimit) throw Error('test client limit')
    const ctx = await browser.newContext({
      permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
      viewport: { width: 1050, height: 780 },
    })
    const p = await ctx.newPage()
    p.on('pageerror', (e) => errors.push(e.message))
    await p.addInitScript(
      ({ prefs }) => {
        localStorage.setItem('preferences', JSON.stringify(prefs))
        const Base = window.RTCPeerConnection
        window.observed = []
        window.RTCPeerConnection = class extends Base {
          constructor(...args) {
            super(...args)
            window.observed.push(this)
          }
        }
      },
      {
        prefs: {
          name,
          stun: [],
          nodes: [ws],
          ns: false,
          dev: true,
          agc: false,
          ...settings,
          ...extra,
        },
      },
    )
    await p.goto('http://127.0.0.1:' + server.address().port)
    await p.waitForSelector('body[data-ready=yes]')
    p.on('dialog', (d) => d.accept())
    pages.push(p)
    return p
  }
  async function create(p) {
    await p.click('#addRoom')
    await p.waitForSelector('#call:visible')
    await renameRoom(p, 'Проверка связи')
    return copyRoomLink(p)
  }
  async function joinRoom(p, invite) {
    if (!(await p.locator('#lobby').isVisible())) await p.click('#homeNav')
    await p.fill('#quickInvite', invite)
    await p.locator('#quickInvite').press('Enter')
  }
  async function close() {
    await browser.close()
    rendezvous.close()
    server.close()
  }
  return { browser, client, create, joinRoom, close, pages, errors, rendezvous, ws }
}
export async function renameRoom(p, name) {
  await p.click('#callTitle[data-editable]')
  await p.fill('#renameName', name)
  await p.locator('#renameName').press('Enter')
  await p.locator('#callName').filter({ hasText: name }).waitFor()
}
export async function connected(p, n, timeout = 50000) {
  await p.waitForFunction(
    (n) => window.observed.filter((c) => c.connectionState === 'connected').length === n,
    n,
    { timeout },
  )
}
export async function stats(p) {
  return p.evaluate(async () => {
    const pcs = window.observed.filter((c) => c.connectionState !== 'closed')
    return Promise.all(
      pcs.map(async (pc) => {
        const rows = await pc.getStats(),
          all = [...rows.values()]
        const r = all.find((v) => v.type === 'inbound-rtp'),
          o = all.find((v) => v.type === 'outbound-rtp'),
          t = all.find((v) => v.type === 'transport')
        const pair = rows.get(t?.selectedCandidatePairId),
          a = rows.get(pair?.localCandidateId),
          b = rows.get(pair?.remoteCandidateId)
        return {
          state: pc.connectionState,
          route: [a?.candidateType, b?.candidateType].includes('relay')
            ? 'Relay'
            : pair
              ? 'Direct'
              : null,
          protocol: a?.relayProtocol || a?.protocol,
          rx: r?.packetsReceived || 0,
          lost: r?.packetsLost || 0,
          energy: r?.totalAudioEnergy || 0,
          codec: rows.get(r?.codecId)?.mimeType,
          bytes: o?.bytesSent || 0,
          rtt: pair?.currentRoundTripTime,
          jitter: r?.jitter,
          dtls: t?.dtlsState,
          ice: pc.localDescription?.sdp?.match(/a=ice-ufrag:(\S+)/)?.[1],
        }
      }),
    )
  })
}
export async function media(p, n, timeout = 45000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const rows = await stats(p)
    if (
      rows.length === n &&
      rows.every(
        (r) => r.energy > 0 && r.rx > 5 && r.codec === 'audio/opus' && r.dtls === 'connected',
      )
    )
      return rows
    await delay(350)
  }
  throw Error('Decoded Opus check failed: ' + JSON.stringify(await stats(p)))
}
export async function result(name, data) {
  await mkdir('tests/results', { recursive: true })
  await writeFile('tests/results/' + name + '.json', JSON.stringify(data, null, 2))
}
