import { isKey, validCode, type Signed } from './crypto'
import { validMember, validSession, type Member, type View } from './authority'

export type MediaSignal =
  | { type: 'restart' }
  | { type: 'offer' | 'answer'; id: string; sdp: string }
  | { type: 'ice'; id: string; list: RTCIceCandidateInit[] }
// `zone` is the sender's IANA time zone: it only places them on the room's globe.
export type AudioState = { muted: boolean; deaf: boolean; zone?: string }
export const validZone = (z: unknown): z is string =>
  typeof z === 'string' && z.length <= 40 && /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(z)
// Your nickname and photo, sent to each peer: the signed roster keeps the name you joined with.
export type Profile = { name: string; avatar?: string }
export const validNick = (n: unknown): n is string =>
  typeof n === 'string' && !!n.trim() && n.length <= 32 && !/[\p{Cc}\p{Cf}]/u.test(n)
// A small square picture as a data URL, kept well under the room's packet size.
export const AVATAR_MAX = 9000
export const validAvatar = (a: unknown): a is string =>
  typeof a === 'string' && a.length <= AVATAR_MAX && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(a)
// A room chat message: plain text up to 500 characters. Line breaks (Shift+Enter) are fine, up to
// 20 lines; no other control or invisible formatting characters.
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
export const CHAT_MAX = 500
export const CHAT_LINES = 20
export const validChat = (t: unknown): t is string =>
  typeof t === 'string' &&
  !!t.trim() &&
  t.length <= CHAT_MAX &&
  !/\p{Cf}|(?!\n)\p{Cc}/u.test(t) &&
  t.split('\n').length <= CHAT_LINES
// A chat message as kept in a room's history: its author, their name then, the time to the
// second and the author's signature over all of it for this room.
export type ChatLine = { id: string; from: string; name: string; text: string; at: number; sig?: string }
export type SignedLine = ChatLine & { sig: string }
const validTime = (t: unknown): t is number =>
  typeof t === 'number' && Number.isSafeInteger(t) && t > 0 && t % 1000 === 0
const validSig = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{128}$/.test(s)
export const validLine = (l: unknown): l is SignedLine =>
  record(l) && validSession(l.id) && isKey(l.from) && validNick(l.name) && validChat(l.text) &&
  validTime(l.at) && validSig(l.sig)
export type Packet =
  | { type: 'lookup'; nonce: string }
  | { type: 'watch'; nonce: string }
  | { type: 'away'; nonce: string }
  | { type: 'found'; nonce: string; link: string }
  | { type: 'here'; member: Member }
  | { type: 'resume'; member: Member; proof: string; view: View }
  | { type: 'access'; code: string; ticket: string; fromSession: string; toSession: string }
  | { type: 'hello'; member: Member; head: string; proof: string }
  | { type: 'view'; view: View }
  | { type: 'denied'; session: string; why: 'ticket' | 'capacity'; view: View }
  | { type: 'handoff'; base: View; grant: Signed; fromSession: string }
  | { type: 'bye'; fromSession: string }
  | (AudioState & { type: 'audio'; fromSession: string; toSession: string; revision: number })
  | (Profile & { type: 'profile'; fromSession: string; toSession: string; revision: number })
  | { type: 'chat'; fromSession: string; toSession: string; id: string; text: string; name?: string; at?: number; sig?: string }
  // On meeting, each side lists the messages it has; the other sends back what is missing.
  | { type: 'chatHave'; fromSession: string; toSession: string; have: string[] }
  | { type: 'chatLines'; fromSession: string; toSession: string; lines: SignedLine[] }
  // A member who cannot reach `source` directly asks one who can to pass its voice on (relay.ts).
  | { type: 'relayAsk'; fromSession: string; toSession: string; source: string; sourceSession: string }
  | { type: 'relayStop'; fromSession: string; toSession: string; source: string }
  | {
      type: 'leg'; fromSession: string; toSession: string; source: string
      id: string; sdp?: string; list?: RTCIceCandidateInit[]; end?: boolean
    }
  | (MediaSignal & { fromSession: string; toSession: string })

const viewShape = (v: unknown) =>
  record(v) && Array.isArray(v.chain) && v.chain.length <= 12 && record(v.head)
export function validPacket(p: unknown, targeted: boolean): p is Packet {
  if (!record(p)) return false
  switch (p.type) {
    case 'lookup':
    case 'watch':
    case 'away':
      return !targeted && validSession(p.nonce)
    case 'found':
      return (
        targeted && validSession(p.nonce) && typeof p.link === 'string' && p.link.length <= 8000
      )
    case 'here':
      return !targeted && record(p.member) && validMember(p.member as Member)
    case 'resume':
      return (
        !targeted &&
        record(p.member) &&
        validMember(p.member as Member) &&
        viewShape(p.view) &&
        typeof p.proof === 'string' &&
        /^[A-Za-z0-9_-]{43}$/.test(p.proof)
      )
    case 'access':
      return (
        targeted &&
        validSession(p.fromSession) &&
        validSession(p.toSession) &&
        validCode(p.code) &&
        typeof p.ticket === 'string' &&
        /^[A-Za-z0-9_-]{43}$/.test(p.ticket)
      )
    case 'view':
      return viewShape(p.view)
    case 'hello':
      return (
        !targeted &&
        record(p.member) &&
        validMember(p.member as Member) &&
        (p.head === '' || isKey(p.head)) &&
        typeof p.proof === 'string' &&
        /^[A-Za-z0-9_-]{43}$/.test(p.proof)
      )
    case 'denied':
      return (
        targeted &&
        validSession(p.session) &&
        (p.why === 'ticket' || p.why === 'capacity') &&
        viewShape(p.view)
      )
    case 'handoff':
      return targeted && validSession(p.fromSession) && viewShape(p.base) && record(p.grant)
    case 'bye':
      return !targeted && validSession(p.fromSession)
  }
  if (!targeted || !validSession(p.fromSession) || !validSession(p.toSession)) return false
  if (p.type === 'audio')
    return typeof p.muted === 'boolean' && typeof p.deaf === 'boolean' &&
      typeof p.revision === 'number' && Number.isSafeInteger(p.revision) && p.revision >= 0 &&
      (p.zone === undefined || validZone(p.zone))
  if (p.type === 'profile')
    return validNick(p.name) && (p.avatar === undefined || validAvatar(p.avatar)) &&
      typeof p.revision === 'number' && Number.isSafeInteger(p.revision) && p.revision >= 0
  if (p.type === 'chat')
    return validSession(p.id) && validChat(p.text) &&
      (p.sig === undefined || (validNick(p.name) && validTime(p.at) && validSig(p.sig)))
  if (p.type === 'chatHave')
    return Array.isArray(p.have) && p.have.length <= 100 && p.have.every(validSession)
  if (p.type === 'chatLines')
    return Array.isArray(p.lines) && p.lines.length > 0 && p.lines.length <= 100 && p.lines.every(validLine)
  if (p.type === 'relayAsk') return isKey(p.source) && validSession(p.sourceSession)
  if (p.type === 'relayStop') return isKey(p.source)
  if (p.type === 'leg')
    return (
      isKey(p.source) &&
      validSession(p.id) &&
      (p.sdp === undefined || (typeof p.sdp === 'string' && p.sdp.length <= 14000)) &&
      (p.list === undefined || validCandidates(p.list)) &&
      (p.end === undefined || p.end === true)
    )
  if (p.type === 'restart') return true
  if (!validSession(p.id)) return false
  if (p.type === 'offer' || p.type === 'answer')
    return typeof p.sdp === 'string' && p.sdp.length <= 14000
  return p.type === 'ice' && validCandidates(p.list)
}
const validCandidates = (list: unknown) =>
  Array.isArray(list) &&
  list.length <= 48 &&
  list.every(
    (c) =>
      record(c) &&
      typeof c.candidate === 'string' &&
      c.candidate.length < 1200 &&
      (c.sdpMid === '0' || c.sdpMid === '1'),
  )
