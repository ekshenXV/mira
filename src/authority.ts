import { sign, validEvent, isKey, validRoomName, type Signed } from './crypto'
export type Member = { id: string; name: string; session: string }
export type State = { rev: number; members: Member[]; name?: string }
export type View = { chain: Signed[]; head: Signed }
export const validSession = (x: unknown): x is string =>
  typeof x === 'string' && /^[a-zA-Z0-9_-]{22}$/.test(x)
export function validMember(m: Member) {
  return (
    m &&
    isKey(m.id) &&
    validSession(m.session) &&
    typeof m.name === 'string' &&
    !!m.name.trim() &&
    m.name.length <= 32 &&
    !/[\p{Cc}\p{Cf}]/u.test(m.name)
  )
}
const STATE = 21948,
  DELEGATE = 21949
export const anchor = (chain: Signed[], root: string) => chain.at(-1)?.id || root
export function grant(sk: Uint8Array, room: string, parent: string, to: string) {
  return sign(
    sk,
    DELEGATE,
    [
      ['r', room],
      ['e', parent],
    ],
    to,
  )
}
export function snapshot(
  sk: Uint8Array,
  room: string,
  parent: string,
  rev: number,
  members: Member[],
  name?: string,
) {
  return sign(
    sk,
    STATE,
    [
      ['r', room],
      ['e', parent],
    ],
    JSON.stringify({ rev, members, name }),
  )
}
function bound(e: Signed, room: string, parent: string) {
  return (
    e?.tags?.length === 2 &&
    e.tags[0]?.[0] === 'r' &&
    e.tags[0][1] === room &&
    e.tags[1]?.[0] === 'e' &&
    e.tags[1][1] === parent
  )
}
export function readView(view: View, room: string, root: string, current?: View): State | null {
  if (
    !view ||
    !Array.isArray(view.chain) ||
    view.chain.length > 12 ||
    (current &&
      (current.chain.length > view.chain.length ||
        current.chain.some((e, i) => view.chain[i]?.id !== e.id)))
  )
    return null
  let owner = root,
    parent = root
  for (const e of view.chain) {
    if (
      !bound(e, room, parent) ||
      e.pubkey !== owner ||
      !isKey(e.content) ||
      !validEvent(e, DELEGATE)
    )
      return null
    parent = e.id
    owner = e.content
  }
  const h = view.head
  if (!bound(h, room, parent) || h.pubkey !== owner || !validEvent(h, STATE)) return null
  let s: State
  try {
    s = JSON.parse(h.content)
  } catch {
    return null
  }
  if (
    !s ||
    !Number.isSafeInteger(s.rev) ||
    s.rev < 1 ||
    (s.name !== undefined && !validRoomName(s.name)) ||
    !Array.isArray(s.members) ||
    s.members.length < 1 ||
    s.members.length > 10 ||
    !s.members.every(validMember) ||
    new Set(s.members.map((m) => m.id)).size !== s.members.length ||
    !s.members.some((m) => m.id === owner)
  )
    return null
  if (
    current &&
    current.chain.length === view.chain.length &&
    JSON.parse(current.head.content).rev >= s.rev
  )
    return null
  return s
}
