// RNNoise must cut steady noise hard while leaving a voiced signal intact.
import assert from 'node:assert/strict'
import { setup } from './harness.mjs'
const h = await setup()
try {
  const p = await h.client('Тест')
  const r = await p.evaluate(async () => {
    const wasm = await (await fetch('./rnnoise.wasm')).arrayBuffer()
    const run = async (kind, denoise) => {
      const sr = 48000, len = sr * 6
      const ctx = new OfflineAudioContext(1, len, sr)
      const buf = ctx.createBuffer(1, len, sr), d = buf.getChannelData(0)
      for (let i = 0; i < len; i++) {
        const t = i / sr
        if (kind === 'noise') d[i] = (Math.random() * 2 - 1) * 0.08
        else {
          // vowel-like voice: 130 Hz harmonics shaped by two formants, syllable envelope 4 Hz
          let v = 0
          for (let k = 1; k < 30; k++) { const f = 130 * k; const g = Math.exp(-((f - 700) ** 2) / 2e5) + 0.6 * Math.exp(-((f - 1200) ** 2) / 3e5); v += g * Math.sin(2 * Math.PI * f * t) / k ** 0.3 }
          d[i] = 0.12 * v * Math.max(0, Math.sin(2 * Math.PI * 4 * t)) + (Math.random() * 2 - 1) * 0.02
        }
      }
      const src = ctx.createBufferSource(); src.buffer = buf
      let node = null
      if (denoise) {
        await ctx.audioWorklet.addModule('./rnnoise.js')
        node = new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/rnnoise', { processorOptions: { maxChannels: 1, wasmBinary: wasm.slice(0) } })
        src.connect(node).connect(ctx.destination)
      } else src.connect(ctx.destination)
      src.start()
      ctx.suspend(128 / sr).then(() => setTimeout(() => ctx.resume(), 800))
      const out = (await ctx.startRendering()).getChannelData(0)
      const per = []
      for (let k = 0; k < 6; k++) { let s = 0; for (let i = k * sr; i < (k + 1) * sr; i++) s += out[i] ** 2; per.push(Math.sqrt(s / sr)) }
      return per
    }
    const res = {}
    for (const kind of ['noise', 'voice']) res[kind] = { raw: await run(kind, false), rnnoise: await run(kind, true) }
    return res
  })
  const db = (v, i) => 20 * Math.log10(v.rnnoise[i] / v.raw[i])
  for (const [k, v] of Object.entries(r)) console.log(k, v.rnnoise.map((_, i) => db(v, i).toFixed(1)).join(' dB, ') + ' dB')
  assert.ok(db(r.noise, 5) < -25, 'noise is suppressed by more than 25 dB once adapted')
  for (let i = 0; i < 6; i++) assert.ok(db(r.voice, i) > -1.5, 'voice passes within 1.5 dB')
  assert.deepEqual(h.errors, [])
  console.log('RNNoise removes steady noise and keeps a voiced signal')
} finally { await h.close() }
