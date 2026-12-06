import { encode, decode, generateSecretKey } from './crypto'
import { validAvatar } from './protocol'
type Native = {
  postMessage(m: unknown): void
  addEventListener(t: 'message', fn: (event: MessageEvent) => void): void
}
export const native = (window as Window & { chrome?: { webview?: Native } }).chrome?.webview
let next = 0
const requests = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
export const lanEvents = new EventTarget()
native?.addEventListener('message', (e) => {
  const m = e.data
  if (m?.kind === 'lan' || m?.kind === 'network' || m?.kind === 'ptt' || m?.kind === 'closing' || m?.kind === 'window') {
    lanEvents.dispatchEvent(new CustomEvent(m.kind, { detail: m.value }))
    return
  }
  const r = requests.get(m?.id)
  if (!r) return
  requests.delete(m.id)
  if (m.error) r.fail(Error(m.error))
  else r.ok(m.value)
})
export function host<T>(op: string, value: unknown = null, timeout = 7000): Promise<T> {
  if (!native) return Promise.reject(Error('Нужна настольная версия'))
  const id = ++next
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => {
      requests.delete(id)
      fail(Error('Оболочка не ответила'))
    }, timeout)
    requests.set(id, {
      ok: (v) => {
        clearTimeout(timer)
        ok(v)
      },
      fail: (e) => {
        clearTimeout(timer)
        fail(e)
      },
    })
    native.postMessage({ id, op, value })
  })
}
export async function identity() {
  if (native) return decode(await host<string>('identity'))
  const saved = localStorage.getItem('device')
  if (saved) return decode(saved)
  const key = generateSecretKey()
  localStorage.setItem('device', encode(key))
  return key
}
export const defaultNodes = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net']
export type Theme = 'harbor' | 'forest' | 'sunset' | 'synthwave' | 'hangar' | 'castle' | 'plain'
export const themeValue = (x: unknown): Theme =>
  x === 'forest' || x === 'sunset' || x === 'synthwave' || x === 'hangar' || x === 'castle' || x === 'plain' ? x : 'harbor'
export type Settings = {
  name: string
  input: string
  output: string
  ns: boolean
  agc: boolean
  ptt: boolean
  pttKey: number
  sensitivity: number
  volume: number
  nodes: string[]
  stun: string[]
  lan: boolean
  history?: boolean
  theme: Theme
  presence?: Presence
  nick?: string // a nickname of your own; empty means the account name
  avatar?: string // your photo, a small square data URL
  dev?: boolean // developer mode: test participants; switched on by hand, never by default
}
export type Presence = 'online' | 'away' | 'dnd' | 'invisible'
export const presenceValue = (x: unknown): Presence =>
  x === 'away' || x === 'dnd' || x === 'invisible' ? x : 'online'
export const defaults: Settings = {
  name: '',
  input: '',
  output: '',
  ns: true,
  agc: true,
  ptt: false,
  pttKey: 0,
  sensitivity: 0.012,
  volume: 1,
  nodes: defaultNodes,
  stun: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'],
  lan: true,
  history: true,
  theme: 'harbor',
}
export async function settings(): Promise<Settings> {
  const [raw, account] = await Promise.all([
    native ? host<string>('load') : localStorage.getItem('preferences'),
    native ? host<string>('accountName').catch(() => '') : '',
  ])
  const prefs: Settings = { ...defaults, ...(raw ? JSON.parse(raw) : {}) }
  // TURN was removed from the app: settings saved by older versions drop what is left of it.
  for (const old of ['turn', 'user', 'password', 'only', 'shareTurn']) delete (prefs as Record<string, unknown>)[old]
  prefs.theme = themeValue(prefs.theme)
  prefs.presence = presenceValue(prefs.presence)
  // Push-to-talk was removed from the app; an old saved setting must not gate the microphone.
  prefs.ptt = false
  prefs.pttKey = 0
  // Your own nickname if you set one, otherwise the account's local name.
  baseName = cleanName(native ? account.split('\\').pop()!.split('@')[0] : prefs.name) || 'Участник'
  prefs.nick = cleanName(prefs.nick || '')
  if (!validAvatar(prefs.avatar)) delete prefs.avatar
  prefs.dev = prefs.dev === true
  prefs.name = prefs.nick || baseName
  return prefs
}
let baseName = 'Участник'
/** The name you go by when you have not set a nickname. */
export const accountName = () => baseName
export const cleanName = (s: string) =>
  s.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 32).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()
export async function save(s: Settings) {
  if (native) await host('save', JSON.stringify(s))
  else localStorage.setItem('preferences', JSON.stringify(s))
}
export function knownNodes(): string[] {
  try {
    return JSON.parse(localStorage.getItem('known') || '[]').slice(0, 5)
  } catch {
    return []
  }
}
export function remember(url: string) {
  localStorage.setItem(
    'known',
    JSON.stringify([url, ...knownNodes().filter((x) => x !== url)].slice(0, 5)),
  )
}
export const sessionId = () => encode(crypto.getRandomValues(new Uint8Array(16)))
