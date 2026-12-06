import { RnnoiseWorkletNode } from '@sapphi-red/web-noise-suppressor'
import type { Settings } from './storage'
// RNNoise (a small neural network from the Opus authors) replaces the browser's DSP suppressor.
let rnnoiseBinary: Promise<ArrayBuffer> | undefined
function loadRnnoise() {
  rnnoiseBinary ??= fetch('./rnnoise.wasm').then((r) => {
    if (!r.ok) throw Error('rnnoise ' + r.status)
    return r.arrayBuffer()
  })
  rnnoiseBinary.catch(() => (rnnoiseBinary = undefined))
  return rnnoiseBinary
}
export class Voice {
  private mic?: MediaStream
  private ctx?: AudioContext
  private gate?: AudioWorkletNode
  private denoise?: RnnoiseWorkletNode
  stream?: MediaStream
  muted = false
  level = 0
  speaking = false
  onlevel = () => {}
  constructor(public prefs: Settings) {}
  async start() {
    try {
      const neural = this.prefs.ns ? await loadRnnoise().catch(() => undefined) : undefined
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: this.prefs.input ? { exact: this.prefs.input } : undefined,
          sampleRate: 48000,
          channelCount: 1,
          echoCancellation: true,
          // The browser suppressor stays as a fallback only if the neural model failed to load.
          noiseSuppression: this.prefs.ns && !neural,
          autoGainControl: this.prefs.agc,
        },
        video: false,
      })
      this.ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
      await this.ctx.audioWorklet.addModule('./gate.js')
      if (neural) {
        await this.ctx.audioWorklet.addModule('./rnnoise.js')
        this.denoise = new RnnoiseWorkletNode(this.ctx, { maxChannels: 1, wasmBinary: neural.slice(0) })
      }
      this.gate = new AudioWorkletNode(this.ctx, 'voice-gate', {
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      })
      const dest = this.ctx.createMediaStreamDestination()
      dest.channelCount = 1
      const source = this.ctx.createMediaStreamSource(this.mic)
      if (this.denoise) source.connect(this.denoise).connect(this.gate).connect(dest)
      else source.connect(this.gate).connect(dest)
      this.gate.port.onmessage = (e) => {
        this.level = e.data.level
        this.speaking = e.data.open
        this.onlevel()
      }
      this.stream = dest.stream
      this.update()
      await this.ctx.resume()
    } catch (e) {
      this.stop()
      throw e
    }
  }
  update() {
    const track = this.stream?.getAudioTracks()[0]
    if (track) track.enabled = !this.muted
    this.gate?.port.postMessage({ muted: this.muted })
  }
  stop() {
    this.mic?.getTracks().forEach((t) => t.stop())
    this.stream?.getTracks().forEach((t) => t.stop())
    if (this.gate) {
      this.gate.port.close()
      this.gate.disconnect()
    }
    if (this.denoise) {
      this.denoise.destroy()
      this.denoise.disconnect()
    }
    if (this.ctx && this.ctx.state !== 'closed') void this.ctx.close()
    this.stream = undefined
    this.mic = undefined
    this.gate = undefined
    this.denoise = undefined
    this.ctx = undefined
  }
}
// Direct routes only: STUN finds the address a router shows outside. There is no TURN server;
// members who cannot reach each other hear each other through a third member (see relay.ts).
export function iceConfig(s: Settings): RTCConfiguration {
  return {
    bundlePolicy: 'max-bundle',
    iceServers: s.stun.length ? [{ urls: s.stun }] : [],
  }
}
export function tune(sdp: string) {
  const fmt = sdp.match(/^a=rtpmap:(\d+) opus\/48000\/2\r?$/im)
  if (!fmt) throw Error('На устройстве недоступен Opus')
  const id = fmt[1]
  return sdp
    .split('\r\n')
    .map((line) => {
      if (!line.startsWith('a=fmtp:' + id + ' ')) return line
      const opts = line
        .slice(line.indexOf(' ') + 1)
        .split(';')
        .filter((x) => !/^\s*(usedtx|useinbandfec|maxaveragebitrate|stereo)=/.test(x))
      return (
        'a=fmtp:' +
        id +
        ' ' +
        [...opts, 'useinbandfec=1', 'usedtx=1', 'stereo=0', 'maxaveragebitrate=40000'].join(';')
      )
    })
    .join('\r\n')
}
