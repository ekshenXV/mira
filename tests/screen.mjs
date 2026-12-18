// Screen sharing between real EXEs: one member shows its screen, four watch. The picture reaches
// everyone, the sharer sends at most two copies, and the rest arrive through other viewers.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { copyRoomLink, result } from './harness.mjs'
import { nativeClient, closeNative } from './webview.mjs'

const N = Number(process.argv[2] || 5)
const report = { checks: [] }
const ok = (m) => {
  report.checks.push(m)
  console.log(m)
}
const runs = []
const flags = process.argv.includes('real') ? ['--auto-select-desktop-capture-source="Entire screen"'] : []
const state = (p) => p.evaluate(() => {
  const v = document.querySelector('#shareFrame video')
  const view = document.getElementById('shareView')
  return {
    on: document.getElementById('call').hasAttribute('data-share'),
    text: document.getElementById('shareQuality').textContent,
    who: document.getElementById('shareWhoText').textContent,
    hops: Number(view.dataset.hops), fanout: Number(view.dataset.fanout), codec: view.dataset.codec, rate: Math.round(Number(view.dataset.rate) / 1e5) / 10, heard: Number(view.dataset.heard),
    w: v?.videoWidth || 0, h: v?.videoHeight || 0,
  }
})
// Frames painted by the page's video element in one second.
const painted = (p) => p.evaluate(() => new Promise((done) => {
  const v = document.querySelector('#shareFrame video')
  let n = 0
  const t0 = performance.now()
  const step = () => (performance.now() - t0 < 2000 ? (n++, v.requestVideoFrameCallback(step)) : done(n / 2))
  v.requestVideoFrameCallback(step)
  setTimeout(() => done(n / 2), 3000)
}))
try {
  const all = []
  for (let i = 0; i < N; i++) all.push(await nativeClient(runs, '', { flags }))
  const [a, ...viewers] = all
  await a.click('#addRoom')
  const invite = await copyRoomLink(a)
  for (const p of viewers) {
    await p.fill('#quickInvite', invite)
    await p.waitForSelector('#call:visible')
  }
  for (const p of all)
    await p.waitForFunction((n) => [...document.querySelectorAll('#members .member:not(.is-self) small')].filter((s) => s.textContent === 'На связи').length === n, N - 1, { timeout: 60000 })
  ok(`${N} EXEs in one call`)

  // `motion`: instead of the real desktop, a 1440p picture that changes every frame at 144 Hz,
  // the hardest case for the encoder and the links, and nothing of the user's screen is used.
  if (process.argv.includes('motion'))
    await a.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const track = new MediaStreamTrackGenerator({ kind: 'video' })
        const w = track.writable.getWriter()
        const c = new OffscreenCanvas(2560, 1440), g = c.getContext('2d')
        let n = 0
        const t0 = performance.now()
        const draw = async () => {
          if (track.readyState === 'ended') return
          const due = t0 + (n * 1000) / 144
          if (performance.now() >= due) {
            g.fillStyle = `hsl(${(n * 2) % 360} 45% 30%)`
            g.fillRect(0, 0, 2560, 1440)
            for (let i = 0; i < 60; i++) {
              g.fillStyle = `hsl(${(i * 37 + n) % 360} 65% 60%)`
              g.fillRect((i * 97 + n * (i % 7 + 2) * 3) % 2560, (i * 53 + n * 4) % 1440, 140, 140)
            }
            g.fillStyle = '#fff'
            g.font = '120px sans-serif'
            g.fillText(String(n), 80, 200)
            await w.write(new VideoFrame(c, { timestamp: Math.round((n * 1e6) / 144) }))
            n++
          }
          setTimeout(draw, 0)
        }
        draw()
        // And a tone, standing in for the computer's own sound.
        const tone = new MediaStreamTrackGenerator({ kind: 'audio' })
        const tw = tone.writable.getWriter()
        let at = 0
        const beep = setInterval(() => {
          if (tone.readyState === 'ended') return clearInterval(beep)
          const pcm = new Float32Array(480 * 2)
          for (let i = 0; i < 480; i++) pcm[i] = pcm[i + 480] = 0.2 * Math.sin(((at + i) / 48000) * 2 * Math.PI * 440)
          void tw.write(new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: 480, numberOfChannels: 2, timestamp: (at / 48) * 1000, data: pcm }))
          at += 480
        }, 10)
        return new MediaStream([track, tone])
      }
    })
  const shots = process.argv.find((x) => x.startsWith('shots='))?.slice(6)
  if (shots) {
    await a.click('#shareMore')
    await delay(500)
    await a.screenshot({ path: shots + '/menu.png' })
    await a.keyboard.press('Escape')
  }
  // `limit=8`: the sharer's upload carries only 8 Mbit/s, like a home line, so it must adapt.
  const limit = Number(process.argv.find((x) => x.startsWith('limit='))?.slice(6) || 0)
  if (limit)
    await a.evaluate((mbps) => {
      const queues = new WeakMap()
      const send = RTCDataChannel.prototype.send
      const buffered = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'bufferedAmount').get
      const state = (dc) => {
        if (!queues.has(dc)) queues.set(dc, { list: [], bytes: 0 })
        return queues.get(dc)
      }
      Object.defineProperty(RTCDataChannel.prototype, 'bufferedAmount', { get() { return buffered.call(this) + (this.label === 'screen' ? state(this).bytes : 0) } })
      // One shared uplink for all channels, drained at the line's speed.
      const line = []
      let credit = 0, last = performance.now()
      setInterval(() => {
        const now = performance.now()
        credit = Math.min(credit + ((now - last) / 1000) * (mbps * 125000), 64000)
        last = now
        while (line.length && credit > 0) {
          const [dc, data] = line.shift()
          const q = state(dc)
          q.bytes -= data.byteLength ?? data.length
          credit -= data.byteLength ?? data.length
          if (dc.readyState === 'open') send.call(dc, data)
        }
      }, 2)
      RTCDataChannel.prototype.send = function (data) {
        if (this.label !== 'screen') return send.call(this, data)
        state(this).bytes += data.byteLength ?? data.length
        line.push([this, data])
      }
    }, limit)
  if (process.argv.includes('log'))
    for (const [i, p] of all.entries()) {
      await p.evaluate(() => (window.SHARE_LOG = true))
      p.on('console', (m) => m.text().startsWith('[share]') && console.log('#' + i, m.text()))
    }
  const started = Date.now()
  await a.click('#dockShare')
  await a.waitForSelector('#call[data-share]', { timeout: 15000 })
  report.each = await Promise.all(viewers.map((p) => p.waitForFunction(() => document.querySelector('#shareFrame video')?.videoWidth > 0, null, { timeout: 30000 }).then(() => Date.now() - started)))
  report.firstPicture = Math.max(...report.each)
  console.log('first picture per viewer, ms:', report.each.join(' '))
  ok(`every viewer sees the screen (${report.firstPicture} ms until the last one)`)
  // `watch=30`: print how it settles, every 3 s for that many seconds.
  const watch = Number(process.argv.find((x) => x.startsWith('watch='))?.slice(6) || 0)
  for (let t = 0; t < watch; t += 3) {
    await delay(3000)
    const now = await Promise.all(all.map(state))
    console.log(`${t + 3}s sharer ${now[0].rate} Mbit/s to ${now[0].fanout} | ` + now.slice(1).map((v) => `${v.text.split('· ')[1]} via ${v.hops}`).join(' | '))
  }
  await delay(6000)
  const s = await Promise.all(all.map(state))
  report.sharer = s[0]
  report.viewers = s.slice(1)
  console.log(JSON.stringify(s))
  assert.ok(s.slice(1).every((v) => v.on && v.w > 0 && /показывает экран/.test(v.who)))
  assert.ok(s[0].fanout <= 2 && s[0].fanout >= 1, 'the sharer sends one or two copies')
  if (N > 3) assert.ok(s.slice(1).some((v) => v.hops >= 2), 'some viewers receive through another viewer')
  ok(`the sharer sends ${s[0].fanout} copies; the picture travels up to ${Math.max(...s.slice(1).map((v) => v.hops))} steps`)
  if (shots) {
    await viewers[0].screenshot({ path: shots + '/viewer.png' })
    await a.screenshot({ path: shots + '/sharer.png' })
  }
  const rates = await Promise.all(viewers.map(painted))
  report.paintedFps = rates
  console.log('painted fps', rates)
  assert.ok(rates.every((r) => r >= 5), 'pictures keep moving everywhere')
  ok('the picture moves on every screen')
  if (process.argv.includes('motion')) {
    assert.ok(s.slice(1).every((v) => v.heard > 50), 'the computer\'s sound reached every viewer')
    ok('the computer\'s sound plays for every viewer')
  }
  if (limit) {
    assert.ok(s[0].rate <= limit * 1.1, 'the sharer stays within its upload: ' + s[0].rate)
    ok(`with ${limit} Mbit/s upload the sharer settled at ${s[0].rate} Mbit/s`)
  }
  // Full screen covers the whole monitor and comes back.
  const v0 = viewers[0]
  await v0.hover('#shareFrame')
  await v0.click('#shareFull')
  await delay(1200)
  const full = await v0.evaluate(() => [!!document.fullscreenElement, innerWidth === screen.width && innerHeight === screen.height])
  await v0.evaluate(() => document.exitFullscreen())
  await delay(1200)
  const back = await v0.evaluate(() => !document.fullscreenElement && innerWidth < screen.width + 1)
  report.fullScreen = { full, back }
  assert.deepEqual(full, [true, true], 'full screen fills the monitor')
  assert.ok(back)
  ok('full screen fills the monitor and the window comes back after')

  // A viewer leaves: whoever received through it finds another way within seconds.
  const middle = viewers.find((p, i) => s[i + 1].fanout > 0 && s[i + 1].hops === 1)
  if (middle && N > 3) {
    await middle.click('#leaveRoom')
    const rest = viewers.filter((p) => p !== middle)
    await delay(8000)
    const again = await Promise.all(rest.map(painted))
    report.afterLeave = again
    assert.ok(again.every((r) => r >= 5), 'the picture came back after a forwarding viewer left: ' + again)
    ok('a forwarding viewer left; the others kept watching')
  }

  await a.click('#dockShare')
  for (const p of viewers.filter((p) => p !== middle))
    await p.waitForFunction(() => !document.getElementById('call').hasAttribute('data-share'), null, { timeout: 10000 })
  ok('stopping the share clears it for everyone')
  await result('screen', report)
} finally {
  await closeNative(runs)
}
