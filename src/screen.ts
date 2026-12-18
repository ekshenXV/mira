import type { Peer } from './peer'

// Screen sharing. One member shows a screen; everyone else in the room watches it.
// The sharer's graphics card compresses the picture once (WebCodecs), and the compressed frames
// travel over each call's own data connection. Viewers pass the very same bytes on to others, so
// the sharer sends one or two copies whatever the size of the room, nobody recompresses, and no
// server is involved. Each member picks whom it receives from (its "parent"), nearest to the
// sharer first; every link drops what it cannot carry in time, finest frames first.

declare const MediaStreamTrackProcessor: new (o: { track: MediaStreamTrack }) => {
  readable: ReadableStream<VideoFrame & AudioData>
}
declare const MediaStreamTrackGenerator: new (o: { kind: 'video' | 'audio' }) => MediaStreamTrack & {
  writable: WritableStream<VideoFrame | AudioData>
}

export type ShareOptions = { size: 'native' | '1080' | '720'; rate: 'native' | '60' | '30'; sound: boolean }
export type Host = { readonly self: string; readonly peers: Map<string, Peer> }
type Config = { codec: string; w: number; h: number; fps: number; ch: number; epoch: number; root: string }
type Advert = { root: string; path: string[]; free: number; at: number }
// A member this computer passes the picture to, and what it has had of it.
type Kid = { wait: boolean; cut: number; frame: number; sent: number; skipped: number; since: number }
type Link = {
  id: string; dc: RTCDataChannel; hi: boolean; av1: boolean; ad?: Advert; full: number; kid?: Kid; rtt: number; now: number
  /** Bytes handed to the link, what was waiting last time, and what it really carried a second. */
  out: number; buf: number; through: number
}

const AV1 = 'av01.0.12M.08'
const H264 = 'avc1.640033'
const PART = 60000 // bytes of a frame per message
const HEAD = 20
const VIDEO = 1
const AUDIO = 2

const isConfig = (c: any): c is Config =>
  !!c && typeof c.codec === 'string' && /^(av01|avc1)\.[0-9A-Za-z.]{4,20}$/.test(c.codec) &&
  [c.w, c.h, c.fps, c.ch, c.epoch].every((n) => Number.isInteger(n) && n >= 0 && n <= 8192) &&
  typeof c.root === 'string' && c.root.length <= 100

/** How often this screen redraws, measured over a few frames and rounded to a usual rate. */
async function refresh() {
  const t: number[] = []
  await new Promise<void>((done) => {
    const step = (now: number) => (t.push(now) < 24 ? requestAnimationFrame(step) : done())
    requestAnimationFrame(step)
  })
  const gaps = t.slice(1).map((v, i) => v - t[i]).sort((a, b) => a - b)
  const hz = 1000 / gaps[gaps.length >> 1]
  return [30, 60, 75, 90, 100, 120, 144].reduce((a, b) => (Math.abs(b - hz) < Math.abs(a - hz) ? b : a))
}

export class Screen {
  readonly video = document.createElement('video')
  /** Who shows a screen now: this member's id, someone else's, or '' for nobody. */
  root = ''
  cfg?: Config
  /** Frames a second actually shown (or, for the sharer, sent). */
  fps = 0
  private links = new Map<string, Link>()
  private seen = new WeakSet<RTCDataChannel>()
  private timer: ReturnType<typeof setInterval>
  private av1 = false
  private slots = 2
  private calmSince = Date.now()
  private lastShed = 0
  private told = false
  // Receiving.
  private parent = ''
  private path: string[] = []
  private asked = ''
  private askedAt = 0
  private orphanSince = 0
  private dec?: VideoDecoder
  private adec?: AudioDecoder
  private vw?: WritableStreamDefaultWriter<VideoFrame | AudioData>
  private aw?: WritableStreamDefaultWriter<VideoFrame | AudioData>
  private waitKey = true
  private got = false
  private parts: Uint8Array[] = []
  private partSeq = -1
  private partCount = 0
  private keyAt = 0
  private pending = 0
  private bytesIn = 0
  private rateIn = 250000
  private shown = 0
  private countAt = Date.now()
  // Sharing.
  private capture?: MediaStream
  private enc?: VideoEncoder
  private aenc?: AudioEncoder
  private live?: VideoEncoderConfig
  private epoch = Math.floor(Math.random() * 200)
  private seq = 0
  private aseq = 0
  private forceKey = false
  private lastKey = 0
  private noAv1 = false
  private target = 6e6
  private ceiling = 6e6
  private applied = 0
  private appliedAt = 0
  private corr = 1
  private rebuiltAt = 0
  private builtCorr = 1
  /** Average size of a compressed frame, so a link is judged by frames waiting, not bare bytes. */
  private frameAvg = 30000
  private downAt = 0
  private upAt = 0
  private captured = 0
  private encoded = 0
  private outBytes = 0
  private hz = 60
  private configuring = false

  constructor(private host: Host, private changed: () => void) {
    this.video.autoplay = true
    this.video.playsInline = true
    void VideoDecoder.isConfigSupported({ codec: AV1, hardwareAcceleration: 'prefer-hardware' })
      .then((r) => (this.av1 = !!r.supported), () => {})
    this.timer = setInterval(() => this.tick(), 500)
  }

  get sharing() {
    return !!this.capture
  }
  /** Steps between the sharer and this member (0 for the sharer), and how many it passes on to. */
  get hops() {
    return this.sharing ? 0 : this.path.length
  }
  get fanout() {
    return this.kids().length
  }
  /** Bits a second: what the sharer aims for, or what arrives here. */
  get rate() {
    return Math.round(this.sharing ? this.target : this.rateIn * 8)
  }
  /** Pieces of the computer's sound played here so far. */
  heard = 0
  /** Someone else's screen is being shown, so this member cannot start its own. */
  get busy() {
    return !!this.root && this.root !== this.host.self
  }

  // ---------- Links ----------
  private tick() {
    const now = Date.now()
    for (const [id, peer] of this.host.peers) {
      const dc = peer.screen
      if (this.seen.has(dc)) continue
      this.seen.add(dc)
      const old = this.links.get(id)
      if (old) this.drop(old)
      const link: Link = { id, dc, hi: false, av1: false, full: 0, rtt: 0, now: 0, out: 0, buf: 0, through: 0 }
      this.links.set(id, link)
      dc.binaryType = 'arraybuffer'
      const hello = () => this.post(link, { t: 'hi', av1: this.av1 })
      if (dc.readyState === 'open') hello()
      dc.addEventListener('open', hello)
      dc.addEventListener('message', (e) => this.receive(link, e.data))
      dc.addEventListener('close', () => this.drop(link))
    }
    for (const l of this.links.values()) {
      const peer = this.host.peers.get(l.id)
      if (peer?.screen !== l.dc) {
        this.drop(l)
        continue
      }
      if (l.ad && now - l.ad.at > 3500) l.ad = undefined
      const rtt = peer.metrics.rtt
      if (rtt !== undefined) l.rtt = l.rtt ? Math.min(l.rtt * 1.002, rtt) : rtt
      l.now = rtt ?? l.rtt
    }
    // Two members started at the same moment: the one whose id sorts first keeps showing.
    if (this.sharing && [...this.links.values()].some((l) => l.ad && l.ad.root < this.host.self)) this.stop()
    if ((window as any).SHARE_LOG && now - this.countAt >= 1000)
      console.log('[share]', now % 100000, this.sharing ? 'ROOT' : 'node', 'parent', this.parent.slice(0, 6), 'got', this.got, 'wait', this.waitKey, 'in', this.bytesIn, 'shown', this.shown, 'dec', this.dec?.state,
        this.kids().map((l) => l.id.slice(0, 6) + ' w' + +l.kid!.wait + ' s' + l.kid!.sent + '/' + l.kid!.skipped + ' b' + l.dc.bufferedAmount).join(', '))
    if (this.sharing) this.adapt(now)
    else {
      this.choose(now)
      this.shed(now)
      // Still waiting for a whole picture, here or for someone fed from here: ask again.
      if (this.parent && (this.waitKey || this.kids().some((l) => l.kid!.wait)) && now - this.keyAt > 1000) this.key()
    }
    this.advertise()
    if (now - this.countAt >= 1000) {
      const s = (now - this.countAt) / 1000
      const fps = Math.round((this.sharing ? this.encoded : this.shown) / s)
      this.rateIn = Math.max(125000, (this.bytesIn / s) * 0.5 + this.rateIn * 0.5)
      this.shown = this.bytesIn = 0
      this.countAt = now
      if (!this.sharing && fps !== this.fps) {
        this.fps = fps
        this.changed()
      }
    }
  }
  private drop(l: Link) {
    if (this.links.get(l.id) !== l) return
    this.links.delete(l.id)
    if (l.id === this.parent) this.lost()
    if (l.id === this.asked) this.asked = ''
  }
  private post(l: Link, m: object) {
    if (l.dc.readyState === 'open') l.dc.send(JSON.stringify(m))
  }
  private kids() {
    return [...this.links.values()].filter((l) => l.kid)
  }
  /** Tell neighbours whether this computer has the picture, how far from the sharer, and room left. */
  private advertise() {
    const ready = this.sharing ? !!this.cfg : !!this.parent && this.got && !!this.cfg
    // Below zero: more members receive from here than it can carry; they move when they can.
    const free = this.slots - this.kids().length
    const m = ready
      ? { t: 'have', root: this.sharing ? this.host.self : this.cfg!.root, path: [...(this.sharing ? [] : this.path), this.host.self], free }
      : undefined
    if (!m && !this.told) return
    this.told = !!m
    for (const l of this.links.values()) if (l.hi) this.post(l, m ?? { t: 'none' })
  }

  // ---------- Messages ----------
  private receive(l: Link, data: unknown) {
    if (typeof data === 'string') {
      let m: any
      try {
        m = JSON.parse(data)
      } catch {
        return
      }
      if (m && typeof m === 'object') this.control(l, m)
      return
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength < HEAD || l.id !== this.parent) return
    this.bytesIn += data.byteLength
    this.forward(data)
    this.consume(data)
  }
  private control(l: Link, m: any) {
    const now = Date.now()
    if ((window as any).SHARE_LOG && m.t !== 'have') console.log('[share]', Date.now() % 100000, 'from', l.id.slice(0, 6), JSON.stringify(m).slice(0, 80))
    switch (m.t) {
      case 'hi':
        // The first greeting may have gone out before the other side listened: answer it once.
        if (!l.hi) this.post(l, { t: 'hi', av1: this.av1 })
        l.hi = true
        l.av1 = m.av1 === true
        return
      case 'have': {
        const path = m.path
        if (typeof m.root !== 'string' || !Array.isArray(path) || path.length < 1 || path.length > 12 ||
          !path.every((p: unknown) => typeof p === 'string' && p.length <= 100) ||
          path[0] !== m.root || path[path.length - 1] !== l.id || typeof m.free !== 'number') return
        l.ad = { root: m.root, path, free: m.free, at: now }
        if (l.id === this.parent) this.path = path
        return
      }
      case 'none':
        l.ad = undefined
        if (l.id === this.parent) this.lost()
        return
      case 'sub': {
        const ready = this.sharing ? !!this.cfg : !!this.parent && this.got
        if (!ready || this.path.includes(l.id) || (!m.force && this.kids().length >= this.slots)) {
          this.post(l, { t: 'full' })
          return
        }
        l.kid = { wait: true, cut: 9, frame: -1, sent: 0, skipped: 0, since: now }
        this.post(l, { t: 'ok', cfg: this.cfg })
        this.key()
        if (m.av1 === false) this.needH264()
        return
      }
      case 'ok':
        if (l.id !== this.asked || !isConfig(m.cfg)) return
        this.asked = ''
        if (this.parent && this.parent !== l.id) {
          const old = this.links.get(this.parent)
          if (old) this.post(old, { t: 'unsub' })
        }
        this.parent = l.id
        this.path = l.ad?.path ?? [m.cfg.root, l.id]
        this.orphanSince = 0
        this.configure(m.cfg)
        return
      case 'full':
        l.full = now
        if (l.id === this.asked) this.asked = ''
        return
      case 'unsub':
        l.kid = undefined
        return
      case 'drop':
        if (l.id !== this.parent) return
        l.full = now + 10000
        this.post(l, { t: 'unsub' })
        this.lost()
        return
      case 'key':
        if (l.kid) this.key()
        return
      case 'h264':
        if (l.kid) this.needH264()
        return
      case 'cfg':
        if (l.id === this.parent && isConfig(m.cfg)) this.configure(m.cfg)
        return
      case 'end':
        if (l.id !== this.parent) return
        this.parent = ''
        this.stopWatching()
        return
    }
  }
  /** Ask for a whole picture: from the encoder when sharing, otherwise from upstream. */
  private key() {
    if (this.sharing) {
      this.forceKey = true
      return
    }
    const now = Date.now()
    const up = this.links.get(this.parent)
    if (!up || now - this.keyAt < 300) return
    this.keyAt = now
    this.post(up, { t: 'key' })
  }
  private needH264() {
    if (this.sharing) {
      if (this.noAv1 || !this.cfg?.codec.startsWith('av01')) return
      this.noAv1 = true
      this.live = undefined // the next frame sets up H.264
      return
    }
    const up = this.links.get(this.parent)
    if (up) this.post(up, { t: 'h264' })
  }

  // ---------- Receiving ----------
  /** Pick whom to receive from: the nearest member that has the picture and room for one more. */
  private choose(now: number) {
    const self = this.host.self
    if (this.asked && now - this.askedAt > 2000) this.asked = '' // no answer: ask again
    const ads = [...this.links.values()].filter((l) => l.hi && l.ad && !l.ad.path.includes(self))
    const roots = [...new Set(ads.map((l) => l.ad!.root))].sort()
    const root = roots[0] ?? ''
    if (root) {
      this.orphanSince = 0
      if (root !== this.root) {
        if (this.root) this.stopWatching()
        this.root = root
        this.changed()
      }
    } else {
      if (this.parent) this.lost()
      // The sharer is gone, or only out of reach for a moment: keep the last picture a little.
      if (this.root && now - (this.orphanSince ||= now) > 4000) {
        this.stopWatching()
        this.root = ''
        this.changed()
      }
      return
    }
    const up = this.links.get(this.parent)
    if (up?.ad?.root === root && !up.ad.path.includes(self)) {
      // Taken in over capacity: move to someone with room, no further from the sharer.
      if (up.ad.free >= 0 || this.asked || now - this.askedAt < 4000) return
      const better = ads.find((l) => l !== up && l.ad!.root === root && l.ad!.free > 0 && now > l.full + 1000 &&
        l.ad!.path.length <= up.ad!.path.length + 1)
      if (better) {
        this.asked = better.id
        this.askedAt = now
        this.post(better, { t: 'sub', av1: this.av1 })
      }
      return
    }
    if (this.parent) this.lost()
    if (this.asked && now - this.askedAt < 2000) return
    const open = ads
      .filter((l) => l.ad!.root === root)
      .sort((a, b) => a.ad!.path.length - b.ad!.path.length || a.rtt - b.rtt || (a.id < b.id ? -1 : 1))
    const free = open.filter((l) => l.ad!.free > 0 && now > l.full + 1000)
    const pick = free[0] ?? open.find((l) => now > l.full) ?? open[0]
    this.asked = pick.id
    this.askedAt = now
    if ((window as any).SHARE_LOG) console.log('[share]', Date.now() % 100000, 'ask', pick.id.slice(0, 6), 'force', !free.length, open.map((l) => l.id.slice(0, 6) + ':' + l.ad!.free + ':' + l.ad!.path.length).join(' '))
    this.post(pick, { t: 'sub', force: !free.length, av1: this.av1 })
  }
  private lost() {
    this.parent = ''
    this.got = false
    this.waitKey = true
    if (!this.orphanSince) this.orphanSince = Date.now()
  }
  private configure(cfg: Config) {
    const same = this.cfg?.epoch === cfg.epoch && this.cfg.codec === cfg.codec
    const sound = this.cfg?.ch
    this.cfg = cfg
    for (const k of this.kids()) this.post(k, { t: 'cfg', cfg })
    if (!this.vw) {
      const v = new MediaStreamTrackGenerator({ kind: 'video' })
      const a = new MediaStreamTrackGenerator({ kind: 'audio' })
      this.vw = v.writable.getWriter()
      this.aw = a.writable.getWriter()
      this.video.muted = false
      this.video.srcObject = new MediaStream([v, a])
      void this.video.play().catch(() => {})
    }
    if (cfg.ch && (cfg.ch !== sound || this.adec?.state !== 'configured')) {
      if (this.adec?.state === 'configured') this.adec.close()
      const adec = new AudioDecoder({
        output: (a) => {
          this.heard++
          void this.aw?.write(a).catch(() => a.close())
        },
        error: () => this.adec === adec && (this.adec = undefined),
      })
      adec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: cfg.ch })
      this.adec = adec
    }
    this.changed()
    if (same) return
    this.waitKey = true
    if (this.dec?.state === 'configured') this.dec.close()
    this.dec = undefined
  }
  private decoder() {
    if (this.dec?.state === 'configured') return this.dec
    const dec = new VideoDecoder({
      output: (f) => {
        // A frame still waiting to be painted is replaced, never queued behind: the picture stays live.
        if (this.pending > 1 || !this.vw) return f.close()
        this.pending++
        this.shown++
        void this.vw.write(f).catch(() => f.close()).finally(() => this.pending--)
      },
      error: () => {
        if (this.dec === dec) this.dec = undefined
        this.waitKey = true
        this.key()
      },
    })
    dec.configure({ codec: this.cfg!.codec, optimizeForLatency: true })
    return (this.dec = dec)
  }
  private consume(data: ArrayBuffer) {
    const v = new DataView(data)
    const cfg = this.cfg
    if (!cfg || v.getUint8(1) !== (cfg.epoch & 255)) return
    const kind = v.getUint8(0), ts = v.getFloat64(8)
    const body = new Uint8Array(data, HEAD)
    if (kind === AUDIO) {
      if (this.adec?.state === 'configured')
        this.adec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts, data: body }))
      return
    }
    if (kind !== VIDEO) return
    const seq = v.getUint32(4), part = v.getUint16(16), count = v.getUint16(18)
    if (part === 0) {
      this.partSeq = seq
      this.partCount = count
      this.parts = [body]
    } else if (seq === this.partSeq && part === this.parts.length) this.parts.push(body)
    else return
    if (this.parts.length !== this.partCount) return
    const key = (v.getUint8(2) & 1) === 1
    let frame = this.parts[0]
    if (this.parts.length > 1) {
      frame = new Uint8Array(this.parts.reduce((n, p) => n + p.byteLength, 0))
      let at = 0
      for (const p of this.parts) frame.set(p, (at += p.byteLength) - p.byteLength)
    }
    this.parts = []
    this.frameAvg = this.frameAvg * 0.95 + frame.byteLength * 0.05
    if (this.waitKey && !key) return this.key()
    const dec = this.decoder()
    // The decoder is behind: skip ahead to the next whole picture rather than show old ones.
    if (!key && dec.decodeQueueSize > 4) {
      this.waitKey = true
      return this.key()
    }
    this.waitKey = false
    this.got = true
    this.orphanSince = 0
    dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts, data: frame }))
  }
  private stopWatching() {
    for (const k of this.kids()) {
      this.post(k, { t: 'end' })
      k.kid = undefined
    }
    if (this.dec?.state !== 'closed') this.dec?.close()
    if (this.adec?.state !== 'closed') this.adec?.close()
    this.dec = this.adec = undefined
    void this.vw?.close().catch(() => {})
    void this.aw?.close().catch(() => {})
    this.vw = this.aw = undefined
    this.video.srcObject = null
    this.cfg = undefined
    this.got = false
    this.fps = 0
    this.path = []
  }

  // ---------- Passing on ----------
  /** Send one message of a frame to every member that receives from here, if its link keeps up. */
  private forward(data: ArrayBuffer) {
    const v = new DataView(data)
    const kind = v.getUint8(0), flags = v.getUint8(2), seq = v.getUint32(4), part = v.getUint16(16)
    const rate = this.sharing ? this.target / 8 : this.rateIn
    for (const l of this.links.values()) {
      const k = l.kid
      if (!k || l.dc.readyState !== 'open') continue
      if (kind === AUDIO) {
        if (!k.wait && l.dc.bufferedAmount < rate) l.dc.send(data)
        continue
      }
      if (part === 0) k.frame = this.allow(l, k, flags, rate, this.frameAvg) ? seq : -1
      if (k.frame !== seq) continue
      l.dc.send(data)
      l.out += data.byteLength
    }
  }
  // Frames come in layers: every 4th frame (layer 0) carries the picture, layer 1 sits between,
  // layer 2 fills the gaps. A slow link loses layer 2 first (half the frames), then layer 1; only
  // a link far behind waits for the next whole picture.
  private allow(l: Link, k: Kid, flags: number, rate: number, avg: number) {
    const key = (flags & 1) === 1, layer = (flags >> 1) & 3, backlog = l.dc.bufferedAmount
    k.sent++
    // Only frames dropped because the link is full count against it, not waiting for a whole picture.
    const skip = () => (k.skipped++, false)
    if (key) {
      // A member still waiting for its first picture always gets it; others skip it when far behind.
      if (!k.wait && backlog > Math.max(rate * 2, avg * 40)) return skip()
      k.wait = false
      k.cut = 9
      return true
    }
    if (k.wait) return false
    if (layer === 0) k.cut = 9
    if (layer >= k.cut) return skip()
    if (backlog > Math.max(rate * 0.5, avg * 16)) {
      k.wait = true
      this.key()
      return skip()
    }
    if (layer > 0 && backlog > Math.max(rate * (layer === 2 ? 0.1 : 0.2), avg * (layer === 2 ? 4 : 8))) {
      k.cut = layer
      return skip()
    }
    return true
  }
  /** A member passing the picture on, whose upload cannot carry all of it, hands someone off. */
  private shed(now: number) {
    const kids = this.kids()
    const late = kids.filter((l) => l.kid!.sent > 30 && l.kid!.skipped / l.kid!.sent > 0.1)
    for (const l of kids) if (now - l.kid!.since > 3000) Object.assign(l.kid!, { sent: 0, skipped: 0, since: now })
    if (!late.length) {
      if (now - this.calmSince > 30000 && this.slots < 3) {
        this.slots++
        this.calmSince = now
      }
      return
    }
    this.calmSince = now
    if (kids.length > 1 && now - this.lastShed > 8000) this.handOff(kids, now)
  }
  private handOff(kids: Link[], now: number) {
    const newest = kids.sort((a, b) => b.kid!.since - a.kid!.since)[0]
    this.post(newest, { t: 'drop' })
    newest.kid = undefined
    this.slots = Math.max(1, kids.length - 1)
    this.lastShed = now
  }

  // ---------- Sharing ----------
  async start(o: ShareOptions) {
    if (this.sharing || this.busy) return
    this.hz = o.rate === 'native' ? await refresh() : Number(o.rate)
    const tall = Math.round(screen.height * devicePixelRatio)
    const height = o.size === 'native' ? tall : Math.min(tall, Number(o.size))
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: this.hz, max: this.hz }, height: { max: height } },
      audio: o.sound
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true, suppressLocalAudioPlayback: false }
        : false,
      systemAudio: o.sound ? 'include' : 'exclude',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include',
    } as any)
    const track = stream.getVideoTracks()[0]
    if (!track || this.busy || this.sharing) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }
    track.contentHint = 'motion'
    track.addEventListener('ended', () => this.stop())
    this.capture = stream
    this.root = this.host.self
    this.parent = ''
    this.stopWatching()
    this.video.muted = true
    this.video.srcObject = new MediaStream([track])
    void this.video.play().catch(() => {})
    this.target = 6e6
    this.noAv1 = false
    this.live = undefined
    this.slots = 2
    void this.pump(track)
    const sound = stream.getAudioTracks()[0]
    if (sound) void this.pumpSound(sound)
    this.changed()
  }
  stop() {
    if (!this.capture) return
    this.capture.getTracks().forEach((t) => t.stop())
    this.capture = undefined
    if (this.enc?.state !== 'closed') this.enc?.close()
    if (this.aenc?.state !== 'closed') this.aenc?.close()
    this.enc = this.aenc = undefined
    this.live = undefined
    for (const k of this.kids()) {
      this.post(k, { t: 'end' })
      k.kid = undefined
    }
    this.video.srcObject = null
    this.cfg = undefined
    this.root = ''
    this.fps = 0
    this.changed()
  }
  private async pump(track: MediaStreamTrack) {
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader()
    while (this.capture?.getVideoTracks()[0] === track) {
      const { value: frame, done } = await reader.read()
      if (done) break
      this.captured++
      const w = frame.displayWidth & ~1, h = frame.displayHeight & ~1
      if (!this.live || this.live.width !== w || this.live.height !== h) {
        if (!this.configuring) void this.setup(w, h, track)
        frame.close()
        continue
      }
      const enc = this.enc!
      if (enc.state !== 'configured' || enc.encodeQueueSize > 2) {
        frame.close()
        continue
      }
      const now = performance.now()
      const key = this.forceKey || now - this.lastKey > 20000
      if (key) {
        this.forceKey = false
        this.lastKey = now
      }
      enc.encode(frame, { keyFrame: key })
      frame.close()
    }
    reader.releaseLock()
  }
  /** Choose the best way this computer can compress the picture at this size and rate. */
  private async setup(w: number, h: number, track: MediaStreamTrack) {
    this.configuring = true
    try {
      const hz = this.hz
      const viewers = [...this.links.values()].filter((l) => l.hi)
      const av1 = !this.noAv1 && viewers.every((l) => l.av1)
      const tries: [VideoEncoderConfig, boolean][] = []
      // AV1 only where the card keeps up at the full rate; H.264 with frame layers otherwise.
      if (av1) tries.push([{ codec: AV1, width: w, height: h }, true])
      tries.push([{ codec: H264, width: w, height: h, avc: { format: 'annexb' }, scalabilityMode: 'L1T3' }, false])
      tries.push([{ codec: H264, width: w, height: h, avc: { format: 'annexb' } }, false])
      let chosen: VideoEncoderConfig | undefined
      search: for (const [base, strict] of tries)
        for (const fps of strict ? [hz] : [...new Set([hz, 120, 60, 30])].filter((r) => r <= hz)) {
          const c: VideoEncoderConfig = { ...base, framerate: fps, bitrate: this.target, latencyMode: 'realtime', hardwareAcceleration: 'prefer-hardware' }
          if ((await VideoEncoder.isConfigSupported(c).catch(() => ({ supported: false }))).supported) {
            chosen = c
            break search
          }
        }
      if (!chosen) {
        // No hardware encoder: a smaller, calmer picture the processor can manage.
        if (h > 1080 || hz > 30) {
          this.hz = 30
          await track.applyConstraints({ height: { max: 1080 }, frameRate: { max: 30 } }).catch(() => {})
          return
        }
        chosen = { codec: H264, width: w, height: h, avc: { format: 'annexb' }, framerate: 30, bitrate: this.target, latencyMode: 'realtime' }
      }
      if (!this.sharing) return
      const bits = chosen.codec === AV1 ? 0.035 : 0.05
      this.ceiling = Math.min(30e6, Math.max(1.5e6, w * h * hz * bits))
      this.target = Math.min(this.target, this.ceiling)
      this.corr = 1
      this.live = chosen
      this.encoder(this.target)
      this.appliedAt = Date.now()
      this.epoch = (this.epoch + 1) & 255
      this.seq = 0
      const ch = this.aenc ? this.cfg?.ch ?? 0 : 0
      this.cfg = { codec: chosen.codec, w, h, fps: hz, ch, epoch: this.epoch, root: this.host.self }
      for (const k of this.kids()) this.post(k, { t: 'cfg', cfg: this.cfg })
      this.changed()
    } finally {
      this.configuring = false
    }
  }
  /**
   * Start the encoder at this many bits a second. Hardware encoders that were told a lower frame
   * rate than they get spend about that much more per frame, so they are asked for less. H.264 on
   * Windows keeps its first rate for good: a new one means a fresh encoder (and a whole picture).
   */
  private encoder(bits: number) {
    const live = this.live!
    const scale = (live.framerate ?? this.hz) / this.hz
    const want = Math.max(150000, Math.round(bits * scale * this.corr))
    if (this.enc?.state === 'configured' && live.codec === AV1) {
      this.enc.configure({ ...live, bitrate: want })
    } else {
      if (this.enc && this.enc.state !== 'closed') this.enc.close()
      const enc = new VideoEncoder({
        output: (chunk, meta) => this.enc === enc && this.sent(chunk, meta),
        error: () => {
          if (this.enc === enc) this.live = undefined
        },
      })
      enc.configure({ ...live, bitrate: want })
      this.enc = enc
      this.forceKey = true
      this.rebuiltAt = Date.now()
    }
    this.applied = bits
    this.builtCorr = this.corr
  }
  private sent(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) {
    const data = new Uint8Array(chunk.byteLength)
    chunk.copyTo(data)
    const layer = Math.min(2, (meta as any)?.svc?.temporalLayerId ?? 0)
    const flags = (chunk.type === 'key' ? 1 : 0) | (layer << 1)
    this.encoded++
    this.outBytes += data.byteLength
    this.frameAvg = this.frameAvg * 0.95 + data.byteLength * 0.05
    for (const p of pack(VIDEO, this.epoch, flags, this.seq++, chunk.timestamp, data)) this.forward(p)
  }
  private async pumpSound(track: MediaStreamTrack) {
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader()
    while (this.capture?.getAudioTracks()[0] === track) {
      const { value: a, done } = await reader.read()
      if (done) break
      if (!this.aenc && a.numberOfChannels <= 2 && this.cfg) {
        this.aenc = new AudioEncoder({
          output: (chunk) => {
            const data = new Uint8Array(chunk.byteLength)
            chunk.copyTo(data)
            for (const p of pack(AUDIO, this.epoch, 0, this.aseq++, chunk.timestamp, data)) this.forward(p)
          },
          error: () => {},
        })
        this.aenc.configure({ codec: 'opus', sampleRate: a.sampleRate, numberOfChannels: a.numberOfChannels, bitrate: 128000 })
        this.cfg = { ...this.cfg, ch: a.numberOfChannels }
        for (const k of this.kids()) this.post(k, { t: 'cfg', cfg: this.cfg })
      }
      if (this.aenc?.state === 'configured' && a.numberOfChannels === this.cfg?.ch) this.aenc.encode(a)
      a.close()
    }
    reader.releaseLock()
  }
  /** Find what the sharer's upload carries: back off fast when a link falls behind, creep up when calm. */
  private adapt(now: number) {
    const kids = this.kids()
    const rate = this.target / 8, avg = this.frameAvg
    let late = false, calm = true, carried = 0
    for (const l of kids) {
      const b = l.dc.bufferedAmount
      // What actually left on this link in the last half second.
      l.through = l.through * 0.7 + Math.max(0, l.out - (b - l.buf)) * 2 * 0.3
      l.out = 0
      l.buf = b
      carried += l.through
      // Upload queues fill before anything is lost: a ping well above its usual is the first sign.
      if (b > Math.max(rate * 0.15, avg * 6) || (l.rtt && l.now > l.rtt + 120)) late = true
      if (b > Math.max(rate * 0.03, avg * 2)) calm = false
    }
    if (late && now - this.downAt > 1500) {
      // Settle just under what the upload really carried per copy, not a blind step down.
      const fits = (carried * 8 * 0.85) / Math.max(1, kids.length)
      this.target = Math.max(1e6, Math.min(this.target * 0.85, fits || this.target * 0.8))
      this.downAt = now
      this.calmSince = now
      if (kids.length > 1 && this.target < this.ceiling * 0.5 && now - this.lastShed > 8000) this.handOff(kids, now)
    } else if (calm && kids.length && now - this.downAt > 4000 && now - this.upAt > 1500) {
      this.target = Math.min(this.ceiling, this.target * 1.06)
      this.upAt = now
    }
    if (now - this.calmSince > 30000 && this.slots < 3) {
      this.slots++
      this.calmSince = now
    }
    const span = (now - this.appliedAt) / 1000
    if (span < 2 || !this.enc || this.enc.state !== 'configured' || !this.live) return
    // Encoders told a lower frame rate than they get spend more per frame: steer by what came out.
    const out = (this.outBytes * 8) / span
    // What really came out steers the next setting (screens at rest cost almost nothing: skip those).
    if (this.encoded > 30 && out > this.applied * 0.5)
      this.corr = Math.min(3, Math.max(0.3, this.corr * Math.sqrt(this.applied / out)))
    // The card falls behind at this size and rate with AV1: switch to H.264.
    if (this.live.codec === AV1 && this.captured > 60 && this.encoded < this.captured * 0.8) this.needH264()
    const change = (this.target - this.applied) / this.applied
    const wait = this.live.codec === AV1 ? 2000 : change < 0 ? 1500 : 5000
    const drift = Math.abs(this.corr / this.builtCorr - 1)
    if ((Math.abs(change) > (this.live.codec === AV1 ? 0.12 : 0.25) || drift > 0.3) && now - this.rebuiltAt > wait)
      this.encoder(this.target)
    this.fps = Math.round(this.encoded / span)
    this.encoded = this.captured = this.outBytes = 0
    this.appliedAt = now
    this.changed()
  }

  close() {
    clearInterval(this.timer)
    this.stop()
    this.stopWatching()
    this.links.clear()
  }
}

function pack(kind: number, epoch: number, flags: number, seq: number, ts: number, data: Uint8Array) {
  const count = Math.max(1, Math.ceil(data.byteLength / PART))
  const out: ArrayBuffer[] = []
  for (let i = 0; i < count; i++) {
    const body = data.subarray(i * PART, (i + 1) * PART)
    const b = new ArrayBuffer(HEAD + body.byteLength)
    const v = new DataView(b)
    v.setUint8(0, kind)
    v.setUint8(1, epoch & 255)
    v.setUint8(2, flags)
    v.setUint32(4, seq >>> 0)
    v.setFloat64(8, ts)
    v.setUint16(16, i)
    v.setUint16(18, count)
    new Uint8Array(b, HEAD).set(body)
    out.push(b)
  }
  return out
}
