import { finalizeEvent, getEventHash, verifyEvent } from 'nostr-tools/pure'
import { validLine, type ChatLine, type SignedLine } from './protocol'
import { host, native } from './storage'

// A room keeps its last 100 chat messages on every computer that was in it, sealed on disk like
// the room itself. Each message is signed by its author for this room, so when people pass the
// history to someone who missed it, nobody can put words in someone else's mouth.
export const HISTORY = 100
// The signed record never travels as an event of its own: only its fields and signature do.
const LINE_KIND = 21948
export type { ChatLine, SignedLine }

const template = (room: string, l: Omit<ChatLine, 'from' | 'sig'>) => ({
  kind: LINE_KIND,
  tags: [['r', room], ['i', l.id], ['n', l.name]],
  created_at: Math.floor(l.at / 1000),
  content: l.text,
})
export function signLine(sk: Uint8Array, room: string, id: string, name: string, text: string): SignedLine {
  const at = Math.floor(Date.now() / 1000) * 1000
  const e = finalizeEvent(template(room, { id, name, text, at }), sk)
  return { id, from: e.pubkey, name, text, at, sig: e.sig }
}
// The signature check, for lines that came from someone else.
export function verifyLine(room: string, l: SignedLine) {
  try {
    const e = { ...template(room, l), pubkey: l.from }
    return verifyEvent({ ...e, id: getEventHash(e), sig: l.sig })
  } catch {
    return false
  }
}
// Oldest first; the same moment keeps the order they came in.
export const byTime = (a: ChatLine, b: ChatLine) => a.at - b.at

// Bounded on disk too: a full history of long messages is dropped from the oldest end.
const DISK_MAX = 200000
export async function loadHistory(room: string): Promise<SignedLine[]> {
  try {
    const raw = native ? await host<string>('chatLoad', { room }) : localStorage.getItem('chat-' + room)
    if (!raw) return []
    const list: unknown = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.filter(validLine).sort(byTime).slice(-HISTORY)
  } catch {
    return []
  }
}
export async function saveHistory(room: string, lines: SignedLine[]) {
  let keep = lines.slice(-HISTORY)
  let data = JSON.stringify(keep)
  while (data.length > DISK_MAX && keep.length) data = JSON.stringify((keep = keep.slice(1)))
  if (native) await host('chatSave', { room, data })
  else localStorage.setItem('chat-' + room, data)
}
