import {
  generateSecretKey,
  roomCode,
  getPublicKey,
  random,
  encode,
  joinProof,
  validRoomName,
  type Invitation,
} from './crypto'
import {
  anchor,
  grant,
  readView,
  snapshot,
  validMember,
  type View,
  type Member,
  type State,
} from './authority'
import { Rendezvous } from './network'
import { validChat, type AudioState, type Packet } from './protocol'
import { sessionId, lanEvents, type Settings } from './storage'
import { Voice, iceConfig } from './audio'
import { Peer } from './peer'
import { Leg, type LegSignal } from './relay'
import { ownZone } from './earth-zone'

import type { SavedRoom } from './library'
import { HISTORY, signLine, verifyLine, byTime, type ChatLine, type SignedLine } from './chat-history'

export type { ChatLine }
const utf8 = new TextEncoder()

// How long peers keep their media while a restarted owner readmits them one by one.
const REBUILD_MS = 20000
// Relaying through another member: how long a direct route may fail before asking, how long to
// wait for an answer, how long a relayed connection may take to come up, and how many voices one
// computer passes on at once.
const STUCK_MS = 12000
const ASK_MS = 6000
const LEG_MS = 15000
const LEGS_MAX = 16
// After this long without any way to hear someone, the room says it cannot reach them.
const UNREACHABLE_MS = 30000

export class Room {
  self: Member
  readonly peers = new Map<string, Peer>()
  roster: Member[] = []
  view?: View
  receipt?: View
  private confirmed = false
  private departure?: Promise<void>
  public voice: Voice
  bus!: Rendezvous
  admitted = false
  ended = false
  deaf = false
  private audioRevision = 0
  private profileRevision = 0
  notice = ''
  readonly events: { at: number; event: string; value: string }[] = []
  private observed = new Map<string, string>()
  onupdate = () => {}
  onexit = (reason: string) => {}
  private pendingTransfer = ''
  private transferAck?: () => void
  private heartbeat?: ReturnType<typeof setInterval>
  private timer?: ReturnType<typeof setTimeout>
  private lastSeen = new Map<string, number>()
  private announce?: ReturnType<typeof setTimeout>
  private lastHello = 0
  private joinedAt = Date.now()
  private lastReply = new Map<string, number>()
  private proof = ''
  private networkChange = () => {
    for (const peer of this.peers.values()) peer.recover()
    void this.hello(true)
  }
  get owner() {
    return this.view?.head.pubkey || this.inv.root
  }
  get manages() {
    return this.admitted && this.owner === this.self.id && !this.pendingTransfer
  }
  get connected() {
    return [...this.peers.values()].filter((p) => p.heard).length
  }
  /** Members this computer has not been able to hear for a while, by any route. */
  get unreachable() {
    const now = Date.now()
    return [...this.peers].filter(([, p]) => !p.heard && p.stuckFor(now) > UNREACHABLE_MS).map(([id]) => id)
  }
  get waiting() {
    return Date.now() - this.joinedAt > 19000
  }
  constructor(
    public inv: Invitation,
    private sk: Uint8Array,
    public prefs: Settings,
  ) {
    this.self = { id: getPublicKey(sk), session: sessionId(), name: prefs.name.trim() }
    this.avatar = prefs.avatar
    if (!validMember(this.self)) throw Error('Введите имя от 1 до 32 символов')
    this.voice = new Voice(this.prefs)
  }
  static async newInvite(sk: Uint8Array, name: string, prefs: Settings): Promise<Invitation> {
    if (!validRoomName(name.trim())) throw Error('Введите название комнаты')
    const room = crypto.randomUUID(),
      root = getPublicKey(sk),
      ticket = encode(generateSecretKey())
    return {
      v: 1,
      room,
      root,
      ticket,
      code: await roomCode(room, root, ticket),
      key: encode(random(32)),
      name: name.trim(),
      nodes: prefs.nodes.slice(0, 5),
    }
  }
  async start(creator: boolean, saved?: SavedRoom) {
    iceConfig(this.prefs)
    try {
      await this.voice.start()
      this.bus = await Rendezvous.create(this.inv, this.sk, this.self.id, this.prefs)
      this.proof = await joinProof(this.inv.ticket, this.inv.room, this.self.id, this.self.session)
      this.bus.onpacket = (from, p) => this.packet(from, p)
      this.bus.onready = () => {
        clearTimeout(this.announce)
        this.announce = setTimeout(() => void this.hello(true), 250)
      }
      this.bus.onstatus = () => {
        this.record('discovery', String(this.bus.openCount))
        this.onupdate()
      }
      this.bus.ongossip = (w, to) => {
        if (to) this.peers.get(to)?.gossip(w)
        else for (const peer of this.peers.values()) peer.gossip(w)
      }
      if (saved) {
        this.view = saved.current
        this.receipt = saved.receipt
      }
      if (creator || (saved && this.owner === this.self.id)) this.commit([this.self])
      else if (saved) {
        this.admitted = true
        this.roster = [this.self]
      }
      await this.bus.start()
      this.heartbeat = setInterval(() => {
        void this.hello(true)
        this.prune()
      }, 12500)
      window.addEventListener('online', this.networkChange)
      lanEvents.addEventListener('network', this.networkChange)
      this.sample()
    } catch (e) {
      this.close()
      throw e
    }
  }
  private record(event: string, value: string, scope = event) {
    if (this.observed.get(scope) === value) return
    this.observed.set(scope, value)
    if (this.observed.size > 48) this.observed.delete(this.observed.keys().next().value!)
    this.events.push({ at: Date.now(), event, value })
    if (this.events.length > 60) this.events.shift()
  }
  private async sample() {
    if (this.ended) return
    await Promise.allSettled([...this.peers.values()].map((p) => p.stats()))
    if (this.ended) return
    for (const [id, p] of this.peers)
      this.record('media', p.pc.connectionState + ' / ' + p.metrics.route, id)
    this.steer()
    this.onupdate()
    this.timer = setTimeout(() => void this.sample(), 1000)
  }
  private async hello(force = false) {
    if (this.ended || !this.bus || (!force && Date.now() - this.lastHello < 600)) return
    this.lastHello = Date.now()
    if (this.receipt && !this.manages && !this.confirmed)
      await this.bus.send({
        type: 'resume',
        member: this.self,
        proof: this.proof,
        view: this.receipt,
      })
    await this.bus.send({
      type: 'hello',
      member: this.self,
      proof: this.proof,
      head: this.view?.head.id || '',
    })
  }
  private commit(
    members: Member[],
    {
      chain = this.view?.chain || [],
      rev = (this.view ? JSON.parse(this.view.head.content).rev : 0) + 1,
      name = this.inv.name,
    } = {},
  ) {
    const head = snapshot(this.sk, this.inv.room, anchor(chain, this.inv.root), rev, members, name)
    const view = { chain, head }
    this.apply(view, { rev, members, name })
    void this.bus.send({ type: 'view', view }).catch(() => {})
  }
  rename(name: string) {
    if (!this.manages || this.ended || this.departure) throw Error('Переименование доступно владельцу комнаты')
    if (!validRoomName(name)) throw Error('Введите название комнаты от 1 до 64 символов')
    if (name !== this.inv.name) this.commit(this.roster, { name })
  }
  private apply(view: View, s: State) {
    const included = s.members.some((m) => m.id === this.self.id && m.session === this.self.session)
    this.view = view
    this.trackOwner(s)
    if (s.name && s.name !== this.inv.name) this.inv = { ...this.inv, name: s.name }
    if (this.confirmed && !included) {
      if (this.departure) return
      // An owner restarting has a new session and initially advertises only itself.
      // Reauthenticate the saved device before treating absence as an eviction.
      this.confirmed = false
    }
    if (included) {
      this.receipt = view
      this.confirmed = this.admitted = true
      this.syncPeers(this.withRejoining(s.members))
    } else if (this.receipt) void this.hello()
    if (this.pendingTransfer && this.owner === this.pendingTransfer) {
      this.pendingTransfer = ''
      this.transferAck?.()
    }
    this.onupdate()
  }
  private trackOwner(s: State) {
    const run = this.owner + '/' + s.members.find((m) => m.id === this.owner)!.session
    if (run !== this.ownerRun) {
      this.ownerRun = run
      this.listed.clear()
      this.rebuildUntil = Date.now() + REBUILD_MS
      clearTimeout(this.rebuildTimer)
      this.rebuildTimer = setTimeout(() => this.finishRebuild(), REBUILD_MS)
    }
    for (const m of s.members) this.listed.add(m.id)
  }
  // A restarted owner's first rosters omit peers it has not readmitted yet. Keep their live
  // media for a short while. A member this owner run has already listed was removed on purpose.
  private withRejoining(members: Member[]) {
    if (Date.now() >= this.rebuildUntil) return members
    const held = this.roster.filter(
      (m) => !this.listed.has(m.id) && this.peers.get(m.id)?.pc.connectionState === 'connected',
    )
    return [...members, ...held].slice(0, 10)
  }
  private finishRebuild() {
    if (this.ended || !this.confirmed || !this.view) return
    this.syncPeers((JSON.parse(this.view.head.content) as State).members)
  }
  volume(id: string) {
    return this.volumes.get(id) ?? 1
  }
  setVolume(id: string, value: number) {
    this.volumes.set(id, value)
    const peer = this.peers.get(id)
    if (!peer) return
    peer.volume = value
    peer.playback()
  }
  private syncPeers(members: Member[]) {
    this.roster = members
    this.record('members', String(members.length))
    for (const [id, p] of this.peers) {
      const m = members.find((x) => x.id === id)
      if (!m || this.sessions.get(id) !== m.session) {
        for (const [key, f] of this.legs) if (f.to === id || f.source === id) this.endLeg(key, true)
        for (const [other, q] of this.peers) if (q.relayVia === id) this.dropRelay(other, false)
        this.asks.delete(id)
        p.close()
        this.peers.delete(id)
        this.sessions.delete(id)
        this.lastSeen.delete(id)
      }
    }
    for (const m of members)
      if (m.id !== this.self.id && !this.peers.has(m.id)) {
        this.lastSeen.set(m.id, Date.now())
        let channelOpen = false
        const p = new Peer(
          this.self.id < m.id,
          this.voice.stream!,
          this.prefs,
          (p) =>
            this.bus.send({ ...p, fromSession: this.self.session, toSession: m.session }, m.id),
          (w) => this.bus.receive(w),
          () => {
            const open = p.dc?.readyState === 'open'
            if (open && !channelOpen) {
              this.sendAudio(m.id, m.session)
              this.sendProfile(m.id, m.session)
              this.sendHave(m.id, m.session)
            }
            channelOpen = open
            this.onupdate()
          },
          ((globalThis as { __meshtalkBlock?: string[] }).__meshtalkBlock ?? []).includes(m.name),
        )
        p.volume = this.volume(m.id)
        p.muted = this.deaf
        p.playback()
        this.peers.set(m.id, p)
        this.sessions.set(m.id, m.session)
        p.start()
      }
    this.onupdate()
  }
  private sessions = new Map<string, string>()
  /** Voices this computer passes on, by listener and source: `to/source`. */
  private legs = new Map<string, { to: string; source: string; leg: Leg }>()
  /** Whom this computer asked to pass on a member's voice, and who already could not. */
  private asks = new Map<string, { via: string; at: number; tried: Set<string> }>()
  private upSince = new Map<string, number>()
  // Once a second: ask for relays where a direct route is stuck, drop them once it works again,
  // and stop passing on voices whose source or listener went away.
  private steer() {
    const now = Date.now()
    for (const [id, p] of this.peers) {
      const ask = this.asks.get(id)
      if (p.relay) {
        p.playback()
        // Back to the direct route once it has carried sound for a few seconds in a row.
        if (p.direct) {
          if (!this.upSince.has(id)) this.upSince.set(id, now)
          if (now - this.upSince.get(id)! > 5000) this.dropRelay(id, true)
        } else if (!p.relay.live && now - p.relay.born > LEG_MS) {
          const via = p.relayVia
          this.dropRelay(id, true)
          this.asks.set(id, { via, at: 0, tried: new Set([...(ask?.tried ?? []), via]) })
        }
        if (!p.direct) this.upSince.delete(id)
        continue
      }
      this.upSince.delete(id)
      if (p.direct || p.stuckFor(now) < STUCK_MS) {
        this.asks.delete(id)
        continue
      }
      if (ask && now - ask.at < (ask.via ? ASK_MS : 30000)) continue
      const tried = new Set(ask?.tried)
      if (ask?.at) tried.add(ask.via)
      const via = [...this.peers].find(
        ([v, q]) => v !== id && !tried.has(v) && q.direct && q.dc?.readyState === 'open',
      )?.[0]
      if (!via) {
        // Everyone was asked: start over a little later, someone may have reached them since.
        this.asks.set(id, { via: '', at: now, tried: new Set() })
        continue
      }
      this.asks.set(id, { via, at: now, tried })
      void this.bus.send({
        type: 'relayAsk', fromSession: this.self.session, toSession: this.sessions.get(via)!,
        source: id, sourceSession: this.sessions.get(id)!,
      }, via).catch(() => {})
    }
    for (const [key, f] of this.legs) {
      const source = this.peers.get(f.source), to = this.peers.get(f.to)
      if (!source?.track || !to || to.pc.connectionState === 'failed' || source.pc.connectionState === 'failed' ||
        (!f.leg.live && now - f.leg.born > LEG_MS))
        this.endLeg(key, true)
    }
  }
  private dropRelay(id: string, tell: boolean) {
    const p = this.peers.get(id)
    if (!p?.relay) return
    const via = p.relayVia
    p.relay.close()
    p.relay = undefined
    p.relayVia = ''
    this.record('relay', 'off', id)
    const session = this.sessions.get(via)
    if (tell && session)
      void this.bus.send({ type: 'relayStop', fromSession: this.self.session, toSession: session, source: id }, via).catch(() => {})
  }
  private endLeg(key: string, tell: boolean) {
    const f = this.legs.get(key)
    if (!f) return
    f.leg.close()
    this.legs.delete(key)
    const session = this.sessions.get(f.to)
    if (tell && session)
      void this.bus.send({ type: 'leg', fromSession: this.self.session, toSession: session, source: f.source, id: f.leg.id, end: true }, f.to).catch(() => {})
  }
  private legSender(to: string, source: string) {
    return (sig: LegSignal) => {
      const session = this.sessions.get(to)
      if (session)
        void this.bus.send({ type: 'leg', fromSession: this.self.session, toSession: session, source, ...sig }, to).catch(() => {})
    }
  }
  // Someone asked this computer to pass on a member's voice it receives.
  private forward(from: string, source: string, sourceSession: string) {
    const key = from + '/' + source
    this.endLeg(key, false)
    const track = this.peers.get(source)?.track
    if (source === from || source === this.self.id || !track || this.sessions.get(source) !== sourceSession ||
      !this.peers.get(source)!.direct || this.legs.size >= LEGS_MAX) {
      this.legSender(from, source)({ id: sessionId(), end: true })
      return
    }
    const leg = new Leg(true, this.prefs, this.legSender(from, source), sessionId(), track)
    this.legs.set(key, { to: from, source, leg })
    this.record('forward', 'on', key)
  }
  // The other end of a relay: answers and candidates for a voice this computer passes on, or
  // the offer, candidates and end of one passed on to it.
  private legSignal(from: string, p: LegSignal & { source: string }) {
    const out = this.legs.get(from + '/' + p.source)
    if (out) {
      if (out.leg.id === p.id) void out.leg.signal(p)
      return
    }
    const peer = this.peers.get(p.source), ask = this.asks.get(p.source)
    if (!peer || p.source === from) return
    if (p.end) {
      if (peer.relayVia === from && peer.relay?.id === p.id) this.dropRelay(p.source, false)
      if (ask?.via === from) ask.at = 0
      if (ask) ask.tried.add(from)
      return
    }
    if (peer.relayVia === from && peer.relay?.id === p.id) {
      void peer.relay.signal(p)
      return
    }
    if (ask?.via !== from || p.sdp === undefined || peer.direct) return
    peer.relay?.close()
    peer.relay = new Leg(false, this.prefs, this.legSender(from, p.source), p.id)
    peer.relayVia = from
    peer.playback()
    this.record('relay', 'via ' + from.slice(0, 8), p.source)
    void peer.relay.signal(p)
  }
  private volumes = new Map<string, number>()
  private ownerRun = ''
  private rebuildUntil = 0
  private listed = new Set<string>()
  private rebuildTimer?: ReturnType<typeof setTimeout>
  setAudio({ muted, deaf }: AudioState) {
    if (muted === this.voice.muted && deaf === this.deaf) return
    this.voice.muted = muted
    this.voice.update()
    this.deaf = deaf
    this.audioRevision++
    for (const [id, peer] of this.peers) {
      if (peer.muted !== deaf) {
        peer.muted = deaf
        peer.playback()
      }
      this.sendAudio(id, this.sessions.get(id)!)
    }
    this.onupdate()
  }
  /** A new nickname or photo: everyone in the call sees it at once. */
  setProfile(name: string, avatar?: string) {
    if (name === this.self.name && avatar === this.avatar) return
    this.self = { ...this.self, name }
    this.avatar = avatar
    this.profileRevision++
    for (const [id, session] of this.sessions) this.sendProfile(id, session)
    this.onupdate()
  }
  private avatar?: string
  private heardChat = new Set<string>()
  private answeredHave = new Map<string, number>()
  /** The room's last signed messages, oldest first: what this computer keeps and passes on. */
  history: SignedLine[] = []
  onchat = (line: ChatLine) => {}
  /** Messages someone passed on that this computer had missed, already in `history`. */
  onhistory = (lines: SignedLine[]) => {}
  /** What this computer kept on disk from earlier visits. */
  restore(lines: SignedLine[]) {
    this.remember(lines)
  }
  // Adds what is new to the history, keeps the newest hundred, and says which of them stayed.
  private remember(lines: SignedLine[]) {
    const fresh = lines.filter((l) => !this.heardChat.has(l.id))
    for (const l of fresh) this.heardChat.add(l.id)
    if (fresh.length) this.history = [...this.history, ...fresh].sort(byTime).slice(-HISTORY)
    return fresh.filter((l) => this.history.includes(l))
  }
  /** A chat line goes to everyone in the call, each copy sealed for its recipient like the rest. */
  say(text: string) {
    text = text.replace(/\r\n?/g, '\n').trim()
    if (!this.admitted || !validChat(text)) return
    const line = signLine(this.sk, this.inv.room, sessionId(), this.self.name, text)
    this.remember([line])
    const { id: lineId, name, at, sig } = line
    for (const [id, session] of this.sessions)
      void this.bus.send({ type: 'chat', fromSession: this.self.session, toSession: session, id: lineId, text, name, at, sig }, id).catch(() => {})
    this.onchat(line)
  }
  private sendHave(id: string, session: string) {
    if (this.sessions.get(id) !== session) return
    void this.bus.send({ type: 'chatHave', fromSession: this.self.session, toSession: session, have: this.history.map((l) => l.id) }, id).catch(() => {})
  }
  // What the other side lacks goes back in parts that each fit a room packet, oldest first.
  private sendMissing(id: string, session: string, have: Set<string>) {
    let part: SignedLine[] = [],
      size = 0
    const flush = () => {
      if (part.length)
        void this.bus.send({ type: 'chatLines', fromSession: this.self.session, toSession: session, lines: part }, id).catch(() => {})
      part = []
      size = 0
    }
    for (const l of this.history.filter((l) => !have.has(l.id))) {
      const bytes = utf8.encode(JSON.stringify(l)).length
      if (size + bytes > 7000) flush()
      part.push(l)
      size += bytes
    }
    flush()
  }
  private sendProfile(id: string, session: string) {
    if (this.sessions.get(id) !== session) return
    void this.bus.send({
      type: 'profile', fromSession: this.self.session, toSession: session,
      name: this.self.name, avatar: this.avatar, revision: this.profileRevision,
    }, id).catch(() => {})
  }
  private sendAudio(id: string, session: string) {
    if (this.sessions.get(id) !== session) return
    void this.bus.send({
      type: 'audio', fromSession: this.self.session, toSession: session,
      muted: this.voice.muted, deaf: this.deaf, revision: this.audioRevision, zone: ownZone(),
    }, id).catch(() => {})
  }
  private async packet(from: string, p: Packet) {
    if (this.ended) return
    if (
      p.type === 'lookup' ||
      p.type === 'found' ||
      p.type === 'watch' ||
      p.type === 'here' ||
      p.type === 'away'
    )
      return
    if (p.type === 'resume') {
      if (!this.receipt || this.owner === this.self.id || p.member.id !== from || !this.view) return
      if (this.peers.get(this.owner)?.pc.connectionState === 'connected') return
      const known = this.roster.find((m) => m.id === from)
      if (known?.session === p.member.session) {
        this.lastSeen.set(from, Date.now())
        return
      }
      if (!known && this.roster.length >= 10) return
      const certificate = readView(p.view, this.inv.room, this.inv.root)
      if (
        !certificate?.members.some((m) => m.id === from) ||
        p.view.chain
          .slice(0, this.view.chain.length)
          .some((e, i) => e.id !== this.view!.chain[i]?.id) ||
        p.proof !== (await joinProof(this.inv.ticket, this.inv.room, from, p.member.session))
      )
        return
      this.syncPeers([...this.roster.filter((m) => m.id !== from), p.member])
      await this.bus.send({
        type: 'resume',
        member: this.self,
        proof: this.proof,
        view: this.receipt,
      })
      return
    }
    if (p.type === 'view') {
      if (p.view?.head?.id === this.view?.head.id) return
      const s = readView(p.view, this.inv.room, this.inv.root, this.view)
      if (s) this.apply(p.view, s)
      return
    }
    if (p.type === 'hello') {
      const m = p.member
      if (!validMember(m) || m.id !== from) return
      const known = this.roster.find((x) => x.id === from && x.session === m.session)
      if (known) {
        this.lastSeen.set(from, Date.now())
        if (
          this.view &&
          p.head !== this.view.head.id &&
          (this.manages || this.owner !== this.self.id)
        )
          await this.bus.send({ type: 'view', view: this.view }, from)
        return
      }
      if (!this.manages || !this.view) return
      const last = this.lastReply.get(from) || 0
      if (Date.now() - last < 2500) return
      if (this.lastReply.size >= 64) this.lastReply.delete(this.lastReply.keys().next().value!)
      this.lastReply.set(from, Date.now())
      if (p.proof !== (await joinProof(this.inv.ticket, this.inv.room, from, m.session))) {
        await this.bus.send(
          { type: 'denied', session: m.session, why: 'ticket', view: this.view },
          from,
        )
        return
      }
      if (this.roster.length >= 10 && !this.roster.some((x) => x.id === from)) {
        await this.bus.send(
          { type: 'denied', session: m.session, why: 'capacity', view: this.view },
          from,
        )
        return
      }
      this.commit([...this.roster.filter((x) => x.id !== from), m])
      return
    }
    if (p.type === 'denied') {
      if (p.session !== this.self.session) return
      const s = readView(p.view, this.inv.room, this.inv.root)
      if (
        s &&
        p.view.head.pubkey === from &&
        (!this.view ||
          this.view.head.id === p.view.head.id ||
          readView(p.view, this.inv.room, this.inv.root, this.view))
      ) {
        if (
          this.confirmed &&
          s.members.some((m) => m.id === this.self.id && m.session === this.self.session)
        )
          return
        if (this.receipt && p.why === 'ticket') {
          this.onexit('Доступ к комнате отозван. Запросите новый код.')
          this.close()
          return
        }
        this.notice =
          p.why === 'capacity'
            ? 'В комнате уже 10 участников'
            : 'Приглашение отозвано. Запросите новое у владельца'
        this.onupdate()
      }
      return
    }
    if (!this.admitted) return
    const peer = this.peers.get(from)
    if (!peer || p.fromSession !== this.sessions.get(from)) return
    this.lastSeen.set(from, Date.now())
    if (p.type === 'audio') {
      if (p.toSession === this.self.session && p.revision > (peer.remoteAudio?.revision ?? -1)) {
        const { muted, deaf, revision, zone } = p
        peer.remoteAudio = { muted, deaf, revision, zone }
        this.onupdate()
      }
      return
    }
    if (p.type === 'profile') {
      if (p.toSession === this.self.session && p.revision >= (peer.profile?.revision ?? -1)) {
        peer.profile = { name: p.name, avatar: p.avatar, revision: p.revision }
        this.onupdate()
      }
      return
    }
    if (p.type === 'chat') {
      if (p.toSession !== this.self.session || this.heardChat.has(p.id)) return
      const { id, text, name, at, sig } = p
      if (sig !== undefined) {
        const line = { id, from, text, name: name!, at: at!, sig }
        if (!verifyLine(this.inv.room, line)) return
        this.remember([line])
        this.onchat(line)
      } else {
        // An older version sends unsigned lines: they show, but are not kept or passed on.
        this.heardChat.add(id)
        this.onchat({ id, from, text, name: this.roster.find((m) => m.id === from)?.name ?? 'Участник', at: Date.now() })
      }
      return
    }
    // Someone just met us and listed what they have: send back what they missed, at most every few seconds.
    if (p.type === 'chatHave') {
      if (p.toSession === this.self.session && Date.now() - (this.answeredHave.get(p.fromSession) ?? 0) > 5000) {
        this.answeredHave.set(p.fromSession, Date.now())
        this.sendMissing(from, p.fromSession, new Set(p.have))
      }
      return
    }
    if (p.type === 'chatLines') {
      if (p.toSession !== this.self.session) return
      const soon = Date.now() + 75000
      const lines = p.lines.filter((l) => !this.heardChat.has(l.id) && l.at <= soon && verifyLine(this.inv.room, l))
      const added = this.remember(lines)
      if (added.length) this.onhistory(added)
      return
    }
    if (p.type === 'access') {
      if (from === this.owner && p.toSession === this.self.session) {
        this.inv = { ...this.inv, ticket: p.ticket, code: p.code }
        this.proof = await joinProof(p.ticket, this.inv.room, this.self.id, this.self.session)
        this.onupdate()
      }
      return
    }
    if (
      p.type === 'handoff' &&
      from === this.owner &&
      p.grant?.content === this.self.id &&
      p.base?.head?.id === this.view?.head.id
    ) {
      const chain = [...this.view!.chain, p.grant]
      const head = snapshot(this.sk, this.inv.room, anchor(chain, this.inv.root), 1, this.roster, this.inv.name)
      const s = readView({ chain, head }, this.inv.room, this.inv.root, this.view)
      if (s) {
        if (!this.inv.code) this.inv = { ...this.inv, ticket: encode(random(32)) }
        this.commit(this.roster, { chain, rev: 1 })
      }
      return
    }
    if (p.type === 'bye') {
      if (this.manages) this.commit(this.roster.filter((m) => m.id !== from))
      else if (this.receipt) {
        this.syncPeers(this.roster.filter((m) => m.id !== from))
        if (from === this.owner) this.confirmed = false
      }
      return
    }
    if (p.type === 'relayAsk' || p.type === 'relayStop' || p.type === 'leg') {
      if (p.toSession !== this.self.session || !this.sessions.has(p.source)) return
      if (p.type === 'relayAsk') this.forward(from, p.source, p.sourceSession)
      else if (p.type === 'relayStop') this.endLeg(from + '/' + p.source, false)
      else this.legSignal(from, p)
      return
    }
    if (p.type !== 'handoff' && p.toSession === this.self.session) await peer.signal(p)
  }
  private prune() {
    if (!this.admitted) return
    const remaining = this.roster.filter(
      (m) =>
        m.id === this.self.id ||
        this.peers.get(m.id)?.pc.connectionState === 'connected' ||
        Date.now() - (this.lastSeen.get(m.id) || 0) < 120000,
    )
    if (remaining.length !== this.roster.length) {
      if (this.manages) this.commit(remaining)
      else this.syncPeers(remaining)
    }
  }
  async revoke(exclude = '') {
    if (!this.manages) return
    const ticket = encode(random(32)),
      code = await roomCode(this.inv.room, this.inv.root, ticket)
    this.inv = { ...this.inv, ticket, code }
    this.proof = await joinProof(ticket, this.inv.room, this.self.id, this.self.session)
    await Promise.all(
      this.roster
        .filter((m) => m.id !== this.self.id && m.id !== exclude)
        .map((m) =>
          this.bus.send(
            { type: 'access', code, ticket, fromSession: this.self.session, toSession: m.session },
            m.id,
          ),
        ),
    )
    this.notice = 'Старые приглашения отозваны'
    this.onupdate()
  }
  async kick(id: string) {
    if (!this.manages || id === this.self.id) return
    const target = this.roster.find((m) => m.id === id)
    if (!target) return
    await this.revoke(id)
    this.commit(this.roster.filter((m) => m.id !== id))
    await this.bus.send(
      { type: 'denied', session: target.session, why: 'ticket', view: this.view! },
      id,
    )
  }
  async transfer(to: string) {
    if (!this.manages || !this.peers.has(to) || !this.view)
      throw Error('Передача управления недоступна')
    if (this.view.chain.length >= 12)
      throw Error('Права в этой комнате уже передавали 12 раз. Для новой передачи создайте комнату заново.')
    const base = this.view
    const g = grant(this.sk, this.inv.room, anchor(base.chain, this.inv.root), to)
    this.pendingTransfer = to
    const ack = new Promise<boolean>((ok) => {
      const t = setTimeout(() => {
        this.transferAck = undefined
        ok(false)
      }, 4500)
      this.transferAck = () => {
        clearTimeout(t)
        this.transferAck = undefined
        ok(true)
      }
    })
    const message: Packet = { type: 'handoff', base, grant: g, fromSession: this.self.session }
    await this.bus.send(message, to)
    const repeat = setTimeout(() => {
      if (!this.ended && this.pendingTransfer === to) void this.bus.send(message, to)
    }, 1500)
    const ok = await ack
    clearTimeout(repeat)
    if (!ok) {
      this.notice = 'Подтверждение преемника не получено. Выданное полномочие остаётся в силе'
      this.onupdate()
    }
    return ok
  }
  leave() {
    return this.departure ??= this.disconnect()
  }
  private async disconnect() {
    if (this.ended) return
    try {
      if (this.admitted) await this.bus.send({ type: 'bye', fromSession: this.self.session })
    } finally {
      this.close()
    }
  }
  close() {
    if (this.ended) return
    this.ended = true
    clearInterval(this.heartbeat)
    clearTimeout(this.timer)
    clearTimeout(this.announce)
    clearTimeout(this.rebuildTimer)
    window.removeEventListener('online', this.networkChange)
    lanEvents.removeEventListener('network', this.networkChange)
    this.bus?.close()
    this.legs.forEach((f) => f.leg.close())
    this.legs.clear()
    this.peers.forEach((p) => p.close())
    this.peers.clear()
    this.voice.stop()
  }
}
