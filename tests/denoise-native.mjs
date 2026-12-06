// The packaged client must load the RNNoise worklet and model under its own CSP.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { nativeClient, closeNative } from './webview.mjs'
import { version } from './harness.mjs'
const runs = []
try {
  const exe = resolve('dist/Mira-' + version + '-win-x64-portable.exe')
  const page = await nativeClient(runs, '', { exe, configure: false, tone: true })
  const result = await page.evaluate(async () => {
    const wasm = await (await fetch('./rnnoise.wasm')).arrayBuffer()
    const ctx = new AudioContext({ sampleRate: 48000 })
    await ctx.audioWorklet.addModule('./rnnoise.js')
    const node = new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/rnnoise', { processorOptions: { maxChannels: 1, wasmBinary: wasm } })
    const failed = await new Promise(done => { node.onprocessorerror = () => done(true); setTimeout(() => done(false), 1500) })
    await ctx.close()
    return { bytes: wasm.byteLength, failed }
  })
  assert.ok(result.bytes > 100000 && !result.failed, JSON.stringify(result))
  console.log('packaged client loads RNNoise (' + result.bytes + ' bytes) without CSP or worklet errors')
} finally {
  await closeNative(runs)
}
