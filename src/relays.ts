import { now } from './crypto'

type Listener = {
  receive(wire: string): void
  status(): void
  ready(): void
  accepted(): void
  error(reason: string): void
}
const pools = new Map<string, Set<Relay>>()

// One live subscription carries the topics of the call and the saved-room list.
class Relay {
  topics = new Map<string, Set<Listener>>()
  socket?: WebSocket
  private timer?: ReturnType<typeof setTimeout>
  private queued = false
  private attempts = 0
  constructor(readonly url: string) {}
  get open() {
    return this.socket?.readyState === WebSocket.OPEN
  }
  private each(fn: (listener: Listener) => void) {
    for (const group of this.topics.values()) for (const listener of group) fn(listener)
  }
  subscribe() {
    if (this.queued || !this.open) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      if (this.open && this.topics.size)
        this.socket!.send(
          JSON.stringify([
            'REQ',
            'room',
            // Wide enough for a client whose clock runs ahead. limit 0 asks for live events only.
            { kinds: [21947], '#t': [...this.topics.keys()], since: now() - 86400, limit: 0 },
          ]),
        )
    })
  }
  connect() {
    if (!this.topics.size || (this.socket && this.socket.readyState < WebSocket.CLOSING)) return
    clearTimeout(this.timer)
    const ws = (this.socket = new WebSocket(this.url))
    const timeout = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) ws.close()
    }, 9000)
    ws.onopen = () => {
      clearTimeout(timeout)
      this.subscribe()
      this.each((l) => l.status())
    }
    ws.onmessage = ({ data }) => {
      if (typeof data !== 'string' || data.length > 24776) return
      try {
        const [op, sub, event, reason] = JSON.parse(data)
        if (sub === 'room' && op === 'EVENT') {
          const group = this.topics.get(event?.tags?.[0]?.[1])
          if (group) {
            const wire = JSON.stringify(event)
            for (const l of group) l.receive(wire)
          }
        } else if (sub === 'room' && op === 'EOSE') {
          this.attempts = 0
          this.each((l) => l.ready())
        } else if (op === 'OK' && event === true) this.each((l) => l.accepted())
        else if (op === 'CLOSED' || (op === 'OK' && event === false))
          this.each((l) => l.error(String(reason ?? '')))
      } catch {}
    }
    ws.onerror = () => this.each((l) => l.error(''))
    ws.onclose = () => {
      clearTimeout(timeout)
      if (this.socket !== ws) return
      this.each((l) => l.status())
      if (this.topics.size)
        this.timer = setTimeout(
          () => this.connect(),
          Math.min(60000, 500 * 2 ** Math.min(7, this.attempts++)) + Math.random() * 500,
        )
    }
  }
  stop() {
    clearTimeout(this.timer)
    this.socket?.close()
    this.socket = undefined
  }
}

export function subscribe(url: string, topic: string, listener: Listener) {
  const pool = pools.get(url) ?? new Set<Relay>()
  pools.set(url, pool)
  const relay = [...pool].find((r) => r.topics.has(topic) || r.topics.size < 48) ?? new Relay(url)
  pool.add(relay)
  const group = relay.topics.get(topic) ?? new Set<Listener>()
  group.add(listener)
  relay.topics.set(topic, group)
  relay.connect()
  relay.subscribe()
  return {
    get open() {
      return relay.open
    },
    retry: () => relay.connect(),
    send(frame: string) {
      if (relay.open && relay.socket!.bufferedAmount < 65536) relay.socket!.send(frame)
    },
    close() {
      group.delete(listener)
      if (!group.size) relay.topics.delete(topic)
      if (relay.topics.size) relay.subscribe()
      else {
        relay.stop()
        pool.delete(relay)
        if (!pool.size) pools.delete(url)
      }
    },
  }
}
