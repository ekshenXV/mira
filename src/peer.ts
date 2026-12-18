import { iceConfig, tune } from './audio'
import type { Settings } from './storage'
import { sessionId } from './storage'
import type { AudioState, MediaSignal, Profile } from './protocol'
import type { Leg } from './relay'
import { closePort, openPort } from './portmap'
export type Metrics = {
  route: string
  transport: string
  rtt?: number
  jitter?: number
  loss?: number
  rate?: number
  received: number
  speaking: boolean
  level: number
  codec: string
}
const empty = (): Metrics => ({
  route: '—',
  transport: '—',
  received: 0,
  speaking: false,
  level: 0,
  codec: '—',
})
export class Peer {
  readonly pc: RTCPeerConnection
  dc?: RTCDataChannel
  /** Screen sharing (screen.ts): frames and their small talk, on the same connection as the call. */
  readonly screen: RTCDataChannel
  audio = new Audio()
  metrics = empty()
  volume = 1
  muted = false
  remoteAudio?: AudioState & { revision: number }
  profile?: Profile & { revision: number }
  attempt = 0
  error = ''
  bitrateCap = 0
  /** This member's voice passed on by another member while no direct route works. */
  relay?: Leg
  relayVia = ''
  private lastUp = Date.now()
  private receiver?: RTCRtpReceiver
  private lastReduction = 0
  private id = ''
  private backlog = new Map<string, RTCIceCandidateInit[]>()
  private candidates: RTCIceCandidateInit[] = []
  private ports = new Set<number>() // opened on the home router for this connection
  private flush?: ReturnType<typeof setTimeout>
  private retry?: ReturnType<typeof setTimeout>
  private last = { bytes: 0, time: 0, loss: 0, received: 0 }
  private serial = Promise.resolve()
  private closed = false
  private offerAt = 0
  constructor(
    readonly lead: boolean,
    stream: MediaStream,
    private s: Settings,
    private send: (p: MediaSignal) => Promise<void>,
    private wire: (w: unknown) => void,
    private changed: () => void,
    blocked = false,
  ) {
    // Tests stand in for two networks that cannot reach each other by offering no candidates.
    this.pc = new RTCPeerConnection(
      blocked ? { iceTransportPolicy: 'relay', iceServers: [] } : iceConfig(s),
    )
    const track = stream.getAudioTracks()[0]
    // JSEP can match an unassociated addTrack transceiver to the incoming m-line.
    // Preallocating a second explicit transceiver on the answerer yields recvonly.
    const tx = lead
      ? this.pc.addTransceiver(track, {
          direction: 'sendrecv',
          streams: [stream],
          sendEncodings: [{ maxBitrate: 40000 }],
        })
      : this.attachAnswerTrack(track, stream)
    const codecs = RTCRtpReceiver.getCapabilities('audio')?.codecs.filter(
      (c) => c.mimeType.toLowerCase() === 'audio/opus',
    )
    if (codecs?.length) tx.setCodecPreferences(codecs)
    this.audio.autoplay = true
    this.playback()
    this.pc.ontrack = (e) => {
      this.receiver = e.receiver
      this.audio.srcObject = e.streams[0] || new MediaStream([e.track])
      void this.audio.play().catch(() => {
        this.error = 'Воспроизведение приостановлено'
        this.changed()
      })
    }
    this.pc.onicecandidate = (e) => {
      if (!e.candidate) return
      this.share(e.candidate.toJSON())
      void this.openPort(e.candidate)
    }
    this.pc.onicecandidateerror = (e) => {
      if (!this.closed && this.pc.connectionState !== 'connected') {
        this.error = 'ICE ' + e.errorCode + ' · ' + (e.errorText || 'сервер недоступен')
        this.changed()
      }
    }
    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState
      if (state === 'connected') {
        clearTimeout(this.retry)
        this.retry = undefined
        this.attempt = 0
        this.error = ''
      }
      if (state === 'failed' || state === 'disconnected') this.schedule()
      this.changed()
    }
    // Both ends open it by number, so it needs no new offer and older versions simply never answer.
    this.screen = this.pc.createDataChannel('screen', { negotiated: true, id: 1000 })
    if (lead) this.channel(this.pc.createDataChannel('control', { ordered: true }))
    else
      this.pc.ondatachannel = (e) => {
        if (e.channel.label === 'control' && !this.dc) this.channel(e.channel)
        else e.channel.close()
      }
  }
  private share(c: RTCIceCandidateInit) {
    if (this.candidates.length >= 48) return
    this.candidates.push(c)
    if (!this.flush)
      this.flush = setTimeout(() => {
        this.flush = undefined
        const list = this.candidates.splice(0)
        if (this.id && !this.closed)
          void this.send({ type: 'ice', id: this.id, list }).catch(() => {})
      }, 110)
  }
  // Asks the home router to open this socket, and offers its public address as one more way in.
  private async openPort(c: RTCIceCandidate) {
    if (this.ports.has(c.port!)) return
    const session = this.id
    const extra = await openPort(c)
    if (!extra) return
    this.ports.add(c.port!)
    if (this.closed) return closePort(c.port!)
    if (this.id === session) this.share(extra)
  }
  private attachAnswerTrack(track: MediaStreamTrack, stream: MediaStream) {
    const sender = this.pc.addTrack(track, stream)
    return this.pc.getTransceivers().find((t) => t.sender === sender)!
  }
  private channel(dc: RTCDataChannel) {
    this.dc = dc
    dc.onmessage = (e) => this.wire(e.data)
    dc.onclose = () => this.changed()
    dc.onopen = () => this.changed()
  }
  /** The direct connection works and carries sound. */
  get direct() {
    return this.pc.connectionState === 'connected' && this.metrics.received > 0
  }
  /** Reachable at all: directly or through another member. */
  get heard() {
    return this.direct || !!this.relay?.live
  }
  /** How long the direct connection has been down. */
  stuckFor(now: number) {
    if (this.pc.connectionState === 'connected') this.lastUp = now
    return now - this.lastUp
  }
  /** The voice arriving on the direct connection, which this computer can pass on to others. */
  get track() {
    const t = this.receiver?.track
    return t && t.readyState === 'live' ? t : undefined
  }
  playback() {
    this.audio.volume = Math.min(1, this.volume * this.s.volume)
    this.audio.muted = this.muted
    // While the direct route carries sound the relayed copy stays silent, so nobody is heard twice.
    this.relay?.playback(this.volume * this.s.volume, this.muted || this.direct, this.s.output)
    const sink = this.audio as HTMLAudioElement & {
      sinkId?: string
      setSinkId?: (id: string) => Promise<void>
    }
    if (sink.setSinkId && sink.sinkId !== this.s.output)
      void sink.setSinkId(this.s.output).catch(() => {
        this.error = 'Устройство вывода недоступно'
        this.changed()
      })
  }
  gossip(wire: string) {
    if (this.dc?.readyState === 'open' && this.dc.bufferedAmount < 65536) this.dc.send(wire)
  }
  private queue(task: () => Promise<void>) {
    this.serial = this.serial
      .then(async () => {
        if (!this.closed) await task()
      })
      .catch(() => {
        if (!this.closed) {
          this.error = 'Ошибка согласования WebRTC'
          this.schedule()
          this.changed()
        }
      })
    return this.serial
  }
  start() {
    if (this.lead) this.offer(false)
    this.schedule()
  }
  private offer(restart: boolean) {
    return this.queue(async () => {
      if (!this.lead || (performance.now() - this.offerAt < 900 && this.id)) return
      this.offerAt = performance.now()
      this.id = sessionId()
      this.candidates = []
      const desc = await this.pc.createOffer({ iceRestart: restart })
      // Set the implementation's original description locally; advertise Opus receiver preferences to the remote encoder.
      await this.pc.setLocalDescription(desc)
      await this.send({ type: 'offer', id: this.id, sdp: tune(desc.sdp!) })
    })
  }
  // Recovery never gives up while the participant is still in the room: after the first quick
  // attempts it keeps trying every 30 s, so a call comes back after a long outage too.
  private schedule() {
    if (this.closed || this.retry) return
    this.retry = setTimeout(
      () => {
        this.retry = undefined
        if (this.closed || this.pc.connectionState === 'connected') return
        this.attempt++
        if (this.lead) this.offer(true)
        else void this.send({ type: 'restart' }).catch(() => {})
        this.changed()
        this.schedule()
      },
      Math.min(30000, 4500 * 1.65 ** this.attempt),
    )
  }
  recover() {
    this.attempt = 0
    if (this.lead) this.offer(true)
    else void this.send({ type: 'restart' }).catch(() => {})
    this.schedule()
  }
  async signal(p: MediaSignal) {
    if (p.type === 'restart') {
      if (this.lead) this.offer(true)
      return
    }
    if (typeof p.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(p.id)) return
    await this.queue(async () => {
      if (p.type === 'ice') {
        if (!Array.isArray(p.list) || p.list.length > 48) return
        const list = p.list.filter(
          (c) =>
            c && typeof c.candidate === 'string' && c.candidate.length < 1200 && c.sdpMid === '0',
        )
        if (
          this.id === p.id &&
          this.pc.remoteDescription &&
          this.pc.signalingState !== 'have-local-offer'
        ) {
          for (const c of list) await this.pc.addIceCandidate(c)
        } else if (this.backlog.size < 4 || this.backlog.has(p.id))
          this.backlog.set(p.id, [...(this.backlog.get(p.id) || []), ...list].slice(0, 48))
        return
      }
      if (typeof p.sdp !== 'string' || p.sdp.length > 14000) return
      const media = p.sdp.match(/^m=\S+/gm) || []
      if (media.length !== 2 || !media.includes('m=audio') || !media.includes('m=application'))
        return
      if (p.type === 'offer' && !this.lead) {
        this.id = p.id
        this.candidates = []
        await this.pc.setRemoteDescription({ type: 'offer', sdp: p.sdp })
        const answer = await this.pc.createAnswer()
        await this.pc.setLocalDescription(answer)
        await this.send({ type: 'answer', id: p.id, sdp: tune(answer.sdp!) })
      } else if (
        p.type === 'answer' &&
        this.lead &&
        p.id === this.id &&
        this.pc.signalingState === 'have-local-offer'
      ) {
        await this.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp })
      } else return
      for (const c of this.backlog.get(p.id) || []) await this.pc.addIceCandidate(c)
      this.backlog.delete(p.id)
    })
  }
  private async adaptBitrate(loss: number | undefined, available: number | undefined) {
    if (this.pc.connectionState !== 'connected' || this.pc.signalingState !== 'stable') return
    const rateByLoss =
      loss === undefined
        ? this.bitrateCap || 40000
        : loss >= 0.12
          ? 16000
          : loss >= 0.06
            ? 24000
            : loss >= 0.03
              ? 32000
              : 40000
    const budget =
      available && available > 0
        ? Math.max(16000, Math.floor((available * 0.7) / 4000) * 4000)
        : 40000
    const target = Math.min(rateByLoss, budget)
    const now = performance.now()
    if (this.bitrateCap && target < this.bitrateCap) this.lastReduction = now
    if (
      target === this.bitrateCap ||
      (target > this.bitrateCap && this.bitrateCap && now - this.lastReduction < 12000)
    )
      return
    const sender = this.pc.getSenders().find((s) => s.track?.kind === 'audio')
    if (!sender) return
    const params = sender.getParameters()
    if (!params.encodings.length) return
    params.encodings[0].maxBitrate = target
    try {
      await sender.setParameters(params)
      this.bitrateCap = target
    } catch {
      /* Retry after the next stable negotiation. */
    }
  }
  async stats() {
    const report = await this.pc.getStats()
    if (this.closed) return
    let inbound: any, outbound: any, pair: any
    report.forEach((row) => {
      if (row.type === 'transport' && row.selectedCandidatePairId)
        pair = report.get(row.selectedCandidatePairId)
      if (row.type === 'inbound-rtp' && row.kind === 'audio') inbound = row
      if (row.type === 'outbound-rtp' && row.kind === 'audio') outbound = row
    })
    const local = pair && report.get(pair.localCandidateId),
      remote = pair && report.get(pair.remoteCandidateId)
    const m = empty()
    if (local && remote) {
      m.route = 'Direct'
      m.transport = String(local.protocol || '').toUpperCase()
    }
    if (pair?.currentRoundTripTime !== undefined) m.rtt = pair.currentRoundTripTime * 1000
    if (inbound) {
      m.jitter = inbound.jitter * 1000
      m.received = inbound.packetsReceived
      m.speaking = inbound.audioLevel > 0.016
      m.level = Math.min(100, Math.round((inbound.audioLevel || 0) * 350))
      m.codec = report.get(inbound.codecId)?.mimeType || '—'
      const dl = Math.max(0, inbound.packetsLost - this.last.loss),
        dr = m.received - this.last.received
      if (dl + dr > 0) m.loss = (100 * dl) / (dl + dr)
      this.last.loss = inbound.packetsLost
      this.last.received = m.received
    }
    if (outbound) {
      if (this.last.time && outbound.timestamp > this.last.time)
        m.rate =
          (8 * (outbound.bytesSent - this.last.bytes)) / (outbound.timestamp - this.last.time)
      this.last.time = outbound.timestamp
      this.last.bytes = outbound.bytesSent
    }
    if (this.relay?.live && this.pc.connectionState !== 'connected') m.route = 'Через участника'
    this.metrics = m
    if (outbound)
      await this.adaptBitrate(
        report.get(outbound.remoteId)?.fractionLost,
        pair?.availableOutgoingBitrate,
      )
  }
  level() {
    if (this.pc.connectionState !== 'connected') return this.relay?.level() ?? 0
    const source = this.receiver?.getSynchronizationSources?.()[0]
    if (!source || source.audioLevel === undefined) return this.metrics.level
    return performance.now() - source.timestamp < 400
      ? Math.min(100, Math.round(source.audioLevel * 350))
      : 0
  }
  close() {
    this.closed = true
    this.relay?.close()
    clearTimeout(this.retry)
    clearTimeout(this.flush)
    this.dc?.close()
    this.pc.close()
    for (const port of this.ports) closePort(port)
    this.ports.clear()
    this.audio.pause()
    this.audio.srcObject = null
  }
}
