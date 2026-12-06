// Measure the digital path from a scheduled source pulse to decoded audio.
// Timing includes Web Audio scheduling and observer callbacks, excludes hardware.
import assert from 'node:assert/strict'
import { setup, connected, delay, result } from './harness.mjs'
for (const n of [2, 5, 10]) {
  const h = await setup(process.env.MESHTALK_NS ? { ns: true } : {}),
    report = { n }
  try {
    const a = await h.client('Источник')
    await a.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
        await ctx.resume()
        const tone = ctx.createOscillator(),
          gain = ctx.createGain(),
          dest = ctx.createMediaStreamDestination()
        tone.frequency.value = 547
        gain.gain.value = 0
        tone.connect(gain).connect(dest)
        tone.start()
        window.pulse = () => {
          const ts = ctx.currentTime + 0.18
          gain.gain.setValueAtTime(0.45, ts)
          gain.gain.setValueAtTime(0, ts + 0.16)
          return performance.timeOrigin + performance.now() + (ts - ctx.currentTime) * 1000
        }
        return dest.stream
      }
    })
    const invite = await h.create(a)
    for (let i = 1; i < n; i++) {
      const p = await h.client('Приёмник ' + i)
      await h.joinRoom(p, invite)
      await connected(p, i)
    }
    await Promise.all(h.pages.map((p) => connected(p, n - 1)))
    const b = h.pages[1]
    await b.evaluate(async () => {
      const track = window.observed[0].getReceivers().find((r) => r.track.kind === 'audio').track
      const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
      await ctx.resume()
      const source = ctx.createMediaStreamSource(new MediaStream([track])),
        probe = ctx.createScriptProcessor(256, 1, 1)
      const silent = ctx.createGain()
      silent.gain.value = 0
      source.connect(probe).connect(silent).connect(ctx.destination)
      let last = -1000
      window.rxPulses = []
      probe.onaudioprocess = (e) => {
        const samples = e.inputBuffer.getChannelData(0)
        let peak = 0
        for (const v of samples) peak = Math.max(peak, Math.abs(v))
        if (peak > 0.04) {
          const at = performance.now()
          if (at - last > 300) window.rxPulses.push(performance.timeOrigin + at)
          last = at
        }
      }
      window.latencyProbe = [ctx, source, probe, silent]
    })
    const ms = []
    for (let i = 0; i < 9; i++) {
      const sent = await a.evaluate(() => window.pulse())
      await delay(780)
      const received = await b.evaluate(() => window.rxPulses.at(-1))
      assert.ok(received >= sent && received < sent + 600, 'receiver detected a fresh pulse')
      if (i > 0) ms.push(received - sent)
    }
    ms.sort((a, b) => a - b)
    Object.assign(report, {
      samples: ms.map((x) => Math.round(x)),
      medianMs: Math.round((ms[3] + ms[4]) / 2),
      maxMs: Math.round(ms.at(-1)),
      pass: true,
    })
    console.log(report)
  } catch (e) {
    report.pass = false
    report.error = e.message
    console.error(e)
    process.exitCode = 1
  } finally {
    await result('latency-' + n, report)
    await h.close()
  }
}
