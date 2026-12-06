import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event as Signed,
} from 'nostr-tools/pure'

export type { Signed }
export { generateSecretKey, getPublicKey }
export const utf = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
export const now = () => Math.floor(Date.now() / 1000)
export const isKey = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
export const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
export function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
export function decode(value: string, max = 24000) {
  if (typeof value !== 'string' || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value))
    throw Error('Неверный формат данных')
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
    c.charCodeAt(0),
  )
}
export const parse = (data: ArrayBuffer | Uint8Array) => JSON.parse(decoder.decode(data))
export const digest = async (s: string) =>
  encode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf.encode(s))))
export const aes = (raw: string) =>
  crypto.subtle.importKey('raw', decode(raw), 'AES-GCM', false, ['encrypt', 'decrypt'])
export async function seal(key: CryptoKey, value: unknown, context: string) {
  const iv = random(12)
  const body = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf.encode(context) },
    key,
    utf.encode(JSON.stringify(value)),
  )
  return encode(iv) + '.' + encode(new Uint8Array(body))
}
export async function unseal(key: CryptoKey, value: string, context: string) {
  const parts = value.split('.')
  if (parts.length !== 2 || parts[0].length !== 16) throw Error('Повреждённый пакет')
  return parse(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(parts[0]), additionalData: utf.encode(context) },
      key,
      decode(parts[1]),
    ),
  )
}
export function sign(secret: Uint8Array, kind: number, tags: string[][], content: string) {
  return finalizeEvent({ kind, tags, created_at: now(), content }, secret)
}
export function validEvent(e: Signed, kind: number) {
  return (
    e &&
    e.kind === kind &&
    isKey(e.id) &&
    isKey(e.pubkey) &&
    typeof e.sig === 'string' &&
    /^[a-f0-9]{128}$/.test(e.sig) &&
    Array.isArray(e.tags) &&
    e.tags.length <= 4 &&
    e.tags.every(
      (t) =>
        Array.isArray(t) &&
        t.length === 2 &&
        t.every((x) => typeof x === 'string' && x.length <= 128),
    ) &&
    Number.isSafeInteger(e.created_at) &&
    typeof e.content === 'string' &&
    e.content.length <= 23000 &&
    verifyEvent(e)
  )
}
export function endpoint(value: string) {
  if (typeof value !== 'string' || value.length > 300) throw Error('Некорректный адрес узла')
  const u = new URL(value)
  if (
    u.username ||
    u.password ||
    u.hash ||
    u.search ||
    !(
      u.protocol === 'wss:' ||
      (u.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    )
  )
    throw Error('Укажите адрес wss:// (ws:// разрешён на localhost)')
  return u.href
}
export function stunUrls(list: string[]) {
  const re = /^stun:(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]{1,5})?$/i
  if (
    !Array.isArray(list) ||
    list.length > 6 ||
    !list.every((v) => typeof v === 'string' && v.length <= 255 && re.test(v))
  )
    throw Error('Некорректный список STUN')
  return list
}
export type Invitation = {
  v: 1
  room: string
  root: string
  key: string
  ticket: string
  name: string
  nodes: string[]
  code?: string
}
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
export async function roomCode(room: string, root: string, ticket: string) {
  const bytes = decode(await digest(JSON.stringify(['meshtalk-code-1', room, root, ticket])))
  return Array.from(bytes.slice(0, 12), (b) => alphabet[b & 31]).join('')
}
export const cleanCode = (s: string) => s.toUpperCase().replace(/[\s-]/g, '')
export const validCode = (s: unknown): s is string =>
  typeof s === 'string' && /^[2-9A-HJ-NP-Z]{12}$/.test(s)
export const printCode = (s: string) => s.match(/.{1,4}/g)!.join('-')
export const validRoomName = (name: unknown): name is string =>
  typeof name === 'string' && !!name.trim() && name.length <= 64
export function validateInvite(x: Invitation): Invitation {
  if (
    !x ||
    x.v !== 1 ||
    (x.code !== undefined && !validCode(x.code)) ||
    !isKey(x.root) ||
    !/^[a-f0-9-]{36}$/.test(x.room) ||
    !validRoomName(x.name) ||
    decode(x.key, 43).length !== 32 ||
    decode(x.ticket, 43).length !== 32 ||
    !Array.isArray(x.nodes) ||
    x.nodes.length > 5
  )
    throw Error('Приглашение повреждено')
  // Invitations from older versions may still carry a TURN server: it is no longer used.
  const { turn: _, ...rest } = x as Invitation & { turn?: unknown }
  return { ...rest, nodes: x.nodes.map(endpoint) }
}
async function passwordKey(password: string, salt: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey('raw', utf.encode(password), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
const prefix = 'meshtalk:1:'
export async function pack(inv: Invitation, password = '') {
  validateInvite(inv)
  if (!password) return prefix + 'u.' + encode(utf.encode(JSON.stringify(inv)))
  const salt = random(16)
  return (
    prefix +
    'p.' +
    encode(salt) +
    '.' +
    (await seal(await passwordKey(password, salt), inv, 'meshtalk-invite-1'))
  )
}
export async function unpack(value: string, password = '') {
  value = value.trim()
  if (value.length > 8000 || !value.startsWith(prefix))
    throw Error('Вставьте приглашение Mira целиком')
  const parts = value.slice(prefix.length).split('.')
  if (parts[0] === 'u' && parts.length === 2) return validateInvite(parse(decode(parts[1])))
  if (parts[0] !== 'p' || parts.length !== 4 || decode(parts[1], 22).length !== 16)
    throw Error('Приглашение повреждено')
  if (!password) throw Error('Для этого приглашения нужен пароль')
  try {
    return validateInvite(
      await unseal(
        await passwordKey(password, decode(parts[1])),
        parts.slice(2).join('.'),
        'meshtalk-invite-1',
      ),
    )
  } catch {
    throw Error('Неверный пароль или повреждённое приглашение')
  }
}
export async function joinProof(ticket: string, room: string, id: string, session: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    decode(ticket),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return encode(
    new Uint8Array(
      await crypto.subtle.sign('HMAC', key, utf.encode(JSON.stringify([room, id, session]))),
    ),
  )
}
