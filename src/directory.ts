import { digest, roomCode, getPublicKey, pack, unpack, type Invitation } from './crypto'
import { Rendezvous } from './network'
import { sessionId, type Settings } from './storage'
import type { Member } from './authority'

type Watch = {
  bus?: Rendezvous
  started: number
  nodes: string
  people: Map<string, { member: Member; time: number }>
}
export class RoomDirectory {
  private watches = new Map<string, Watch>()
  private publisher?: Rendezvous
  private published?: Invitation
  private listenVersion = 0
  private active?: { id: string; member: Member }
  private tick = 0
  private readonly id: string
  constructor(
    private sk: Uint8Array,
    private prefs: Settings,
    private changed: () => void,
  ) {
    this.id = getPublicKey(sk)
    setInterval(() => {
      for (const w of this.watches.values())
        for (const [id, item] of w.people) if (Date.now() - item.time > 32000) w.people.delete(id)
      if (++this.tick % 5 === 0) void this.announce()
      this.changed()
    }, 2000)
  }
  private async channel(purpose: string, secret: string, nodes: string[]) {
    return Rendezvous.channel(
      await digest('meshtalk/v2/' + purpose + '/' + secret),
      this.sk,
      this.id,
      this.prefs,
      nodes,
    )
  }
  configure(prefs: Settings) {
    this.prefs = prefs
  }
  async watch(inv: Invitation) {
    const settings = JSON.stringify([
      inv.ticket,
      inv.nodes,
      this.prefs.nodes,
      this.prefs.lan,
      this.prefs.history,
    ])
    if (this.watches.get(inv.room)?.nodes === settings) return
    this.drop(inv.room)
    const w: Watch = { started: Date.now(), nodes: settings, people: new Map() }
    this.watches.set(inv.room, w)
    const bus = await this.channel('presence', inv.ticket, inv.nodes)
    if (this.watches.get(inv.room) !== w) {
      bus.close()
      return
    }
    w.bus = bus
    let lastReply = 0,
      lastProbe = 0
    bus.onready = () => {
      if (Date.now() - lastProbe < 750) return
      lastProbe = Date.now()
      void bus.send({ type: 'watch', nonce: sessionId() })
      if (this.active?.id === inv.room) void this.announce()
    }
    bus.onpacket = async (from, p) => {
      if (p.type === 'watch' && this.active?.id === inv.room && Date.now() - lastReply > 350) {
        lastReply = Date.now()
        await this.announce()
      }
      if (p.type === 'here' && p.member.id === from && (w.people.size < 16 || w.people.has(from)))
        w.people.set(from, { member: p.member, time: Date.now() })
      else if (p.type === 'away' && w.people.get(from)?.member.session === p.nonce)
        w.people.delete(from)
      else return
      this.changed()
    }
    await bus.start()
  }
  drop(id: string) {
    this.watches.get(id)?.bus?.close()
    this.watches.delete(id)
  }
  status(id: string) {
    const w = this.watches.get(id)
    const members = [...(w?.people.values() ?? [])].map((x) => x.member)
    const names = members.map((m) => m.name)
    const available = w?.bus?.localActive || w?.bus?.openCount
    const text = names.length
      ? names.join(', ')
      : !w || Date.now() - w.started < 3500
        ? 'Проверяем присутствие…'
        : available
          ? 'Никого не видно'
          : 'Нет связи с комнатой'
    return { members, text }
  }
  private async announce() {
    if (this.active)
      await this.watches
        .get(this.active.id)
        ?.bus?.send({ type: 'here', member: this.active.member })
  }
  async activeRoom(id?: string, member?: Member) {
    if (id === this.active?.id) return
    const previous = this.active
    this.active = id && member ? { id, member } : undefined
    if (previous)
      await this.watches
        .get(previous.id)
        ?.bus?.send({ type: 'away', nonce: previous.member.session })
    await this.announce()
  }
  async publish(inv?: Invitation, password = '') {
    if (this.published === inv) return
    this.published = inv
    const version = ++this.listenVersion
    this.publisher?.close()
    this.publisher = undefined
    if (!inv?.code) return
    const [bus, link] = await Promise.all([
      this.channel('code', inv.code, inv.nodes),
      pack(inv, password),
    ])
    if (version !== this.listenVersion) {
      bus.close()
      return
    }
    this.publisher = bus
    bus.onpacket = async (from, p) => {
      if (p.type === 'lookup') await bus.send({ type: 'found', nonce: p.nonce, link }, from)
    }
    await bus.start()
  }
  async resolve(code: string, password: string, signal: AbortSignal): Promise<Invitation> {
    const bus = await this.channel('code', code, [])
    const nonce = sessionId()
    let retry: ReturnType<typeof setInterval> | undefined,
      timeout: ReturnType<typeof setTimeout> | undefined
    let cancel: (() => void) | undefined
    try {
      signal.throwIfAborted()
      const found = new Promise<string>((ok, fail) => {
        cancel = () => fail(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        const ask = () => void bus.send({ type: 'lookup', nonce }).catch(fail)
        bus.onpacket = async (_, p) => {
          if (p.type === 'found' && p.nonce === nonce) ok(p.link)
        }
        bus.onready = ask
        // The room answers but every reply is outside the clock window: say so instead of a timeout.
        bus.onstatus = () => {
          if (bus.clockSkew)
            fail(
              Error(
                'Часы на компьютерах участников расходятся больше чем на минуту. Включите автоматическую установку времени в Windows.',
              ),
            )
        }
        timeout = setTimeout(
          () =>
            fail(
              Error('Комната не ответила. Проверьте код и попросите владельца открыть комнату.'),
            ),
          14000,
        )
        retry = setInterval(ask, 1200)
      })
      const [link] = await Promise.all([found, bus.start()])
      const inv = await unpack(link, password)
      if (inv.code !== code || (await roomCode(inv.room, inv.root, inv.ticket)) !== code)
        throw Error('Код приглашения изменился')
      return inv
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel)
      clearInterval(retry)
      clearTimeout(timeout)
      bus.close()
    }
  }
}
