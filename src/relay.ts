import { iceConfig, tune } from './audio'
import type { Settings } from './storage'
import { sessionId } from './storage'

/** What the two ends of a leg tell each other: the offer or answer, candidates, or that it ended. */
export type LegSignal = { id: string; sdp?: string; list?: RTCIceCandidateInit[]; end?: boolean }

/**
 * One member's voice passed on by a third member of the room. When two members cannot reach each
 * other directly, the listener asks someone connected to both; that member sends the voice it
 * already receives on a separate one-way connection. The forwarder offers, the listener answers.
 */
export class Leg {
  readonly pc: RTCPeerConnection
  readonly audio = new Audio()
  readonly born = Date.now()
  private receiver?: RTCRtpReceiver
  private candidates: RTCIceCandidateInit[] = []
  private early: RTCIceCandidateInit[] = []
  private flush?: ReturnType<typeof setTimeout>
  private serial = Promise.resolve()
  private closed = false
  constructor(
    readonly forward: boolean,
    s: Settings,
    private send: (sig: LegSignal) => void,
    readonly id = sessionId(),
    track?: MediaStreamTrack,
  ) {
    this.pc = new RTCPeerConnection(iceConfig(s))
    if (forward) {
      const tx = this.pc.addTransceiver(track!, {
        direction: 'sendonly',
        sendEncodings: [{ maxBitrate: 40000 }],
      })
      const opus = RTCRtpSender.getCapabilities('audio')?.codecs.filter(
        (c) => c.mimeType.toLowerCase() === 'audio/opus',
      )
      if (opus?.length) tx.setCodecPreferences(opus)
    }
    this.audio.autoplay = true
    this.pc.ontrack = (e) => {
      this.receiver = e.receiver
      this.audio.srcObject = e.streams[0] || new MediaStream([e.track])
      void this.audio.play().catch(() => {})
    }
    this.pc.onicecandidate = (e) => {
      if (!e.candidate || this.candidates.length >= 48) return
      this.candidates.push(e.candidate.toJSON())
      this.flush ??= setTimeout(() => {
        this.flush = undefined
        const list = this.candidates.splice(0)
        if (!this.closed) this.send({ id: this.id, list })
      }, 110)
    }
    if (forward)
      this.queue(async () => {
        const offer = await this.pc.createOffer()
        await this.pc.setLocalDescription(offer)
        this.send({ id: this.id, sdp: tune(offer.sdp!) })
      })
  }
  /** Connected and carrying sound. */
  get live() {
    return this.pc.connectionState === 'connected'
  }
  private queue(task: () => Promise<void>) {
    this.serial = this.serial
      .then(() => (this.closed ? undefined : task()))
      .catch(() => this.close())
    return this.serial
  }
  signal(sig: LegSignal) {
    if (sig.id !== this.id) return
    return this.queue(async () => {
      if (sig.sdp !== undefined) {
        const media = sig.sdp.match(/^m=\S+/gm) || []
        if (media.length !== 1 || media[0] !== 'm=audio') return
        if (!this.forward && !this.pc.remoteDescription) {
          await this.pc.setRemoteDescription({ type: 'offer', sdp: sig.sdp })
          const answer = await this.pc.createAnswer()
          await this.pc.setLocalDescription(answer)
          this.send({ id: this.id, sdp: tune(answer.sdp!) })
        } else if (this.forward && this.pc.signalingState === 'have-local-offer')
          await this.pc.setRemoteDescription({ type: 'answer', sdp: sig.sdp })
        else return
        for (const c of this.early.splice(0)) await this.pc.addIceCandidate(c)
      }
      for (const c of sig.list ?? []) {
        if (typeof c?.candidate !== 'string' || c.candidate.length >= 1200) continue
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(c)
        else if (this.early.length < 48) this.early.push(c)
      }
    })
  }
  playback(volume: number, muted: boolean, output: string) {
    this.audio.volume = Math.min(1, volume)
    this.audio.muted = muted
    const sink = this.audio as HTMLAudioElement & {
      sinkId?: string
      setSinkId?: (id: string) => Promise<void>
    }
    if (sink.setSinkId && sink.sinkId !== output) void sink.setSinkId(output).catch(() => {})
  }
  level() {
    if (!this.live) return 0
    const source = this.receiver?.getSynchronizationSources?.()[0]
    if (!source || source.audioLevel === undefined) return 0
    return performance.now() - source.timestamp < 400
      ? Math.min(100, Math.round(source.audioLevel * 350))
      : 0
  }
  close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.flush)
    this.pc.close()
    this.audio.pause()
    this.audio.srcObject = null
  }
}
