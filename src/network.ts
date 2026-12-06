import {
  aes,
  digest,
  seal,
  unseal,
  sign,
  validEvent,
  now,
  endpoint,
  isKey,
  type Signed,
  type Invitation,
} from './crypto'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { host, native, knownNodes, remember, lanEvents, type Settings } from './storage'
export const KIND = 21947
export const MAX_WIRE = 24576
import { validPacket, type Packet } from './protocol'
import { subscribe } from './relays'
type Link = ReturnType<typeof subscribe>
const lanTopics = new Map<string, Set<Rendezvous>>()
lanEvents.addEventListener('lan', (event) => {
  const wire: unknown = (event as CustomEvent).detail
  if (typeof wire !== 'string' || wire.length > MAX_WIRE) return
  try {
    const topic = JSON.parse(wire)?.tags?.[0]?.[1]
    for (const bus of lanTopics.get(topic) ?? []) bus.receive(wire)
  } catch {}
})
export class Rendezvous {
  private links: Link[] = []
  private pairs = new Map<string, Uint8Array>()
  private pairKey(id: string) {
    const hit = this.pairs.get(id)
    if (hit) return hit
    if (this.pairs.size >= 20) this.pairs.delete(this.pairs.keys().next().value!)
    const key = nip44.utils.getConversationKey(this.sk, id)
    this.pairs.set(id, key)
    return key
  }
  private seen = new Map<string, number>()
  private credit = 240
  private stamp = performance.now()
  private closed = false
  private pending = 0
  private chain = Promise.resolve()
  private lan = false
  private drift = new Map<string, { offset: number; at: number; sure: boolean }>()
  private refused = false
  private online = () => {
    for (const link of this.links) link.retry()
    this.onready()
  }
  onpacket: (from: string, p: Packet) => Promise<void> = async () => {}
  onready = () => {}
  ongossip: (wire: string, to: string) => void = () => {}
  onstatus = () => {}
  message = ''
  get openCount() {
    return this.links.filter((l) => l.open).length
  }
  // True when this clock and another participant's clock disagree too much to exchange messages.
  get clockSkew() {
    return this.refused || [...this.drift.values()].some((d) => d.sure && performance.now() - d.at < 40000)
  }
  get localActive() {
    return this.lan
  }
  constructor(
    private inv: Pick<Invitation, 'nodes'>,
    private sk: Uint8Array,
    private id: string,
    private prefs: Settings,
    private topic: string,
    private key: CryptoKey,
  ) {}
  static async create(inv: Invitation, sk: Uint8Array, id: string, prefs: Settings) {
    return new Rendezvous(
      inv,
      sk,
      id,
      prefs,
      await digest('meshtalk-1/' + inv.room + '/' + inv.key),
      await aes(inv.key),
    )
  }
  static async channel(
    secret: string,
    sk: Uint8Array,
    id: string,
    prefs: Settings,
    nodes: string[],
  ) {
    return new Rendezvous(
      { nodes },
      sk,
      id,
      prefs,
      await digest('meshtalk-channel/' + secret),
      await aes(secret),
    )
  }
  async start() {
    if (this.closed) return
    const cached = this.prefs.history ? knownNodes() : []
    this.links = [...new Set([...this.inv.nodes, ...this.prefs.nodes, ...cached].map(endpoint))]
      .slice(0, 8)
      .map((url) =>
        subscribe(url, this.topic, {
          receive: (w) => this.receive(w),
          ready: () => {
            if (this.prefs.history) remember(url)
            this.onready()
          },
          status: () => this.onstatus(),
          accepted: () => {
            if (!this.refused) return
            this.refused = false
            this.onstatus()
          },
          error: (reason) => {
            if (/created_at|expired|too (?:early|late|old)|future/i.test(reason)) this.refused = true
            this.message = 'Некоторые узлы обнаружения недоступны'
            this.onstatus()
          },
        }),
      )
    if (native && this.prefs.lan) {
      const group = lanTopics.get(this.topic) ?? new Set<Rendezvous>()
      group.add(this)
      lanTopics.set(this.topic, group)
      try {
        await host('lanStart')
        if (this.closed) {
          native.postMessage({ id: 0, op: 'lanStop' })
          return
        }
        this.lan = true
      } catch {
        this.message = 'Локальное обнаружение недоступно'
      }
    }
    window.addEventListener('online', this.online)
    lanEvents.addEventListener('network', this.online)
    this.onstatus()
    this.onready()
  }
  async send(p: Packet, to = '') {
    if (this.closed) return
    const tags = [['t', this.topic]]
    if (to) tags.push(['p', to])
    const content = to ? { pair: nip44.encrypt(JSON.stringify(p), this.pairKey(to)) } : p
    const event = sign(this.sk, KIND, tags, await seal(this.key, content, this.topic))
    if (this.closed) return
    const wire = JSON.stringify(event)
    if (wire.length > MAX_WIRE) throw Error('Превышен размер сообщения комнаты')
    const frame = JSON.stringify(['EVENT', event])
    for (const l of this.links) l.send(frame)
    if (this.lan) native?.postMessage({ id: 0, op: 'lanSend', value: wire })
    this.ongossip(wire, to)
  }
  receive(wire: unknown) {
    if (this.closed || typeof wire !== 'string' || wire.length > MAX_WIRE || this.pending >= 96)
      return
    const time = performance.now()
    this.credit = Math.min(240, this.credit + (time - this.stamp) * 0.1)
    this.stamp = time
    if (this.credit < 1) return
    this.credit--
    let e: Signed
    try {
      e = JSON.parse(wire)
    } catch {
      return
    }
    if (
      !e ||
      e.pubkey === this.id ||
      !isKey(e.id) ||
      this.seen.has(e.id) ||
      e.kind !== KIND ||
      e.tags?.[0]?.[1] !== this.topic ||
      (e.tags.length !== 1 &&
        (e.tags.length !== 2 || e.tags[1]?.[0] !== 'p' || e.tags[1][1] !== this.id)) ||
      e.tags[0][0] !== 't' ||
      !Number.isSafeInteger(e.created_at)
    )
      return
    const offset = now() - e.created_at
    if (Math.abs(offset) > 75) {
      if (validEvent(e, KIND)) this.measure(e, offset)
      return
    }
    if (!validEvent(e, KIND)) return
    // A burst must not evict still-fresh IDs and reopen their replay window.
    while (this.seen.size && this.seen.values().next().value! < time)
      this.seen.delete(this.seen.keys().next().value!)
    if (this.seen.size >= 8192) return
    this.seen.set(e.id, time + 151000)
    this.pending++
    this.chain = this.chain
      .then(async () => {
        if (this.closed) return
        if (this.drift.delete(e.pubkey)) this.onstatus()
        const decoded = await unseal(this.key, e.content, this.topic)
        const p =
          e.tags.length === 2
            ? JSON.parse(nip44.decrypt(decoded.pair, this.pairKey(e.pubkey)))
            : decoded
        if (!this.closed && validPacket(p, e.tags.length === 2)) await this.onpacket(e.pubkey, p)
      })
      .catch(() => {})
      .finally(() => {
        this.pending--
      })
  }
  // Replayed events drift or arrive in one burst. A wrong clock keeps the same offset over time.
  private measure(e: Signed, offset: number) {
    const last = this.drift.get(e.pubkey)
    if (last && Math.abs(last.offset - offset) <= 15 && performance.now() - last.at < 10000) return
    this.pending++
    void unseal(this.key, e.content, this.topic)
      .then(() => {
        if (this.closed) return
        const sure = !!last && Math.abs(last.offset - offset) <= 15
        if (!last && this.drift.size >= 16) return
        this.drift.set(e.pubkey, { offset, at: performance.now(), sure })
        if (sure) this.onstatus()
      })
      .catch(() => {})
      .finally(() => {
        this.pending--
      })
  }
  retry() {
    if (!this.closed) this.online()
  }
  close() {
    this.closed = true
    window.removeEventListener('online', this.online)
    lanEvents.removeEventListener('network', this.online)
    const group = lanTopics.get(this.topic)
    group?.delete(this)
    if (group?.size === 0) lanTopics.delete(this.topic)
    if (this.lan) native?.postMessage({ id: 0, op: 'lanStop' })
    this.lan = false
    for (const l of this.links) l.close()
    this.links = []
    this.seen.clear()
    this.drift.clear()
    this.pairs.clear()
  }
}
