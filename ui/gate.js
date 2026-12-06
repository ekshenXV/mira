// Passes the microphone through untouched unless muted: nothing is cut at the start or end of
// words. Noise is removed earlier by RNNoise, and Opus sends almost nothing during silence.
// The level and a fixed speech threshold only drive the "speaking" indicator.
const SPEECH = 0.012
class VoiceGate extends AudioWorkletProcessor {
  constructor() {
    super()
    this.muted = false
    this.hold = 0
    this.samples = 0
    this.peak = 0
    this.lastLevel = -1
    this.open = false
    this.port.onmessage = ({ data }) => {
      this.muted = !!data.muted
    }
  }
  process(inputs, outputs) {
    const input = inputs[0][0],
      out = outputs[0][0]
    if (!input || !out) return true
    let energy = 0
    for (let i = 0; i < input.length; i++) energy += input[i] * input[i]
    const rms = Math.sqrt(energy / input.length)
    if (rms >= SPEECH) this.hold = sampleRate * 0.22
    else this.hold = Math.max(0, this.hold - input.length)
    if (!this.muted) out.set(input)
    const open = !this.muted && this.hold > 0
    this.samples += input.length
    this.peak = Math.max(this.peak, rms)
    if (this.samples >= sampleRate / 10) {
      const level = Math.min(100, Math.round(this.peak * 350))
      if (level !== this.lastLevel || open !== this.open) this.port.postMessage({ level, open })
      this.lastLevel = level
      this.open = open
      this.samples = 0
      this.peak = 0
    }
    return true
  }
}
registerProcessor('voice-gate', VoiceGate)
