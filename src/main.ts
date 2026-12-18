import { Room, type ChatLine } from './room'
import type { Member } from './authority'
import type { AudioState } from './protocol'
import { Voice } from './audio'
import {
  cleanCode,
  validCode,
  roomCode,
  getPublicKey,
  printCode,
  endpoint,
  stunUrls,
} from './crypto'
import { host, native, settings, identity, save, lanEvents, themeValue, presenceValue, accountName, cleanName, type Settings, type Theme, type Presence } from './storage'
import { AVATAR_MAX } from './protocol'
import { play, prepare, type Cue } from './sounds'

import { loadRooms, writeRoom, forgetRoom, type SavedRoom } from './library'
import { HISTORY, byTime, loadHistory, saveHistory } from './chat-history'
import { RoomDirectory } from './directory'
import { Earth } from './earth'
import { ownZone } from './earth-zone'
import { Screen, type ShareOptions } from './screen'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const renameField = $<HTMLInputElement>('renameName')
const codeChip = $<HTMLButtonElement>('roomCode')
const roomGlyph = $<HTMLTemplateElement>('roomGlyph')
const input = (s: string) => $<HTMLInputElement>(s)
const val = (s: string) => input(s).value.trim()
const show = (s: string, visible: boolean) => {
  $(s).hidden = !visible
}
const label = (s: string, t: string) => {
  const node = $(s)
  if (node.textContent !== t) node.textContent = t
}
const el = (tag: string, t: string, cl = '') => {
  const e = document.createElement(tag)
  e.textContent = t
  e.className = cl
  return e
}
function warn(t: string) {
  label('alert', t)
  show('alert', !!t)
}
function message(e: unknown) {
  if (
    e instanceof DOMException &&
    ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError'].includes(
      e.name,
    )
  )
    return 'Микрофон недоступен. Проверьте выбранное устройство и разрешение на захват звука в Windows.'
  return e instanceof Error ? e.message : 'Не удалось выполнить операцию'
}
function action(id: string, fn: () => unknown) {
  $(id).addEventListener('click', async () => {
    try {
      warn('')
      await fn()
    } catch (e) {
      warn(message(e))
    }
  })
}
let prefs: Settings,
  sk: Uint8Array,
  room: Room | undefined,
  renamingRoom: Room | undefined,
  mic: Voice | undefined,
  view = 'lobby',
  busy = false
let saved = new Map<string, SavedRoom>(),
  directory: RoomDirectory,
  roomPassword = ''
let closingWindow = false
let inviteLookup: AbortController | undefined
let pendingWrite: Promise<void> = Promise.resolve()
let sidebarState = ''
let switchingTo: string | undefined
// Who the sounds already know about in the open call: `room` is the session the list belongs to.
// `up` once voice has flowed, `downAt` when every route dropped, `lost` once that was sounded.
let heard: { room: string; ids: Set<string>; up?: boolean; downAt?: number; lost?: boolean } | undefined
let lastSelf: { id: string; name: string } | undefined
let renderedRoom: string | undefined
const sidebarRows = new Map<string, HTMLElement>()
const localAudio: AudioState = { muted: false, deaf: false }
const audioControls = [
  { button: 'mute', key: 'muted', object: 'микрофон', off: 'Микрофон выключен', code: 'KeyM', shortcut: 'Ctrl+Shift+M' },
  { button: 'deaf', key: 'deaf', object: 'звук', off: 'Звук выключен', code: 'KeyD', shortcut: 'Ctrl+Shift+D' },
] as const
let levelTimer: ReturnType<typeof setInterval> | undefined
let copyTimer: ReturnType<typeof setTimeout> | undefined
let settingsRevision = 0
const reportError = (e: unknown) => warn(message(e))
async function setupUpdates() {
  if (!native || !await host<boolean>('updateSupported')) return
  const button = $<HTMLButtonElement>('installUpdate')
  const check = async () => {
    if (button.disabled || closingWindow) return
    try {
      const version = await host<string | null>('updateCheck')
      if (!button.disabled) {
        const title = version ? 'Доступна Mira ' + version : ''
        if ($('updateVersion').textContent !== title)
          label('updateStatus', 'Приложение перезапустится после обновления')
        label('updateVersion', title)
        show('updateBanner', !!version)
      }
    } catch {
      // Offline launches still open normally. Retry while the app stays open.
    }
  }
  button.onclick = async () => {
    if (closingWindow) return
    button.disabled = true
    label('updateStatus', 'Загрузка и проверка обновления…')
    try {
      await host('updateStart', null, 35000)
      label('updateStatus', 'Перезапускаем Mira…')
    } catch {
      label('updateStatus', 'Обновление не удалось. Попробуйте ещё раз.')
      button.disabled = false
      void check()
    }
  }
  void check()
  setInterval(check, 10 * 60 * 1000)
}
function checkpoint() {
  const r = room
  if (!r?.view || !r.receipt) return
  const old = saved.get(r.inv.room)
  if (old?.inv === r.inv && old.current === r.view && old.receipt === r.receipt) return
  const item = { inv: r.inv, current: r.view, receipt: r.receipt, password: roomPassword }
  saved.set(r.inv.room, item)
  pendingWrite = pendingWrite.catch(reportError).then(() => writeRoom(item))
  void pendingWrite.catch(reportError)
  void directory.watch(r.inv).catch(reportError)
}
function renderLibrary() {
  if (!directory) return
  // While switching, the tab you clicked is already the active one: no gap with nothing selected.
  const active = switchingTo ?? room?.inv.room
  const invites = [...saved.values()].map(entry => entry.inv)
  if (room && !saved.has(room.inv.room)) invites.push(room.inv)
  const items = invites.map(inv => {
    const current = inv.room === active && room?.inv.room === active ? room : undefined
    if (current) lastSelf = current.self
    // The room you are switching to already shows you, so both tabs resize in one motion.
    const arriving = !current && inv.room === switchingTo && lastSelf ? [lastSelf] : []
    return { id: inv.room, title: inv.name, people: current ? [...current.roster, ...fakes] : arriving }
  })
  // Nicknames and photos people set for themselves also redraw the list.
  const looks = room ? [...room.peers].map(([id, p]) => id + (p.profile?.revision ?? '')) : []
  const state = JSON.stringify([active, room?.admitted, prefs.name, prefs.avatar?.length, looks, items])
  if (state === sidebarState) return
  sidebarState = state
  const list = $('roomList'),
    focused = (document.activeElement as HTMLElement)?.dataset
  const previous = active === renderedRoom ? new Set(sidebarRows.keys()) : undefined
  renderedRoom = active
  // Widths before the redraw, so each tab can glide to its new size instead of snapping.
  const widths = new Map<string, number>(),
    clocks = new Map<string, string>()
  for (const entry of list.children) {
    widths.set((entry as HTMLElement).dataset.room!, entry.getBoundingClientRect().width)
    const time = entry.querySelector('.room-time:not(.is-leaving)')
    if (time) clocks.set((entry as HTMLElement).dataset.room!, time.textContent || '')
  }
  list.replaceChildren()
  sidebarRows.clear()
  for (const item of items) {
    const entry = el('div', '', 'room-entry')
    entry.dataset.room = item.id
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'room-link'
    button.dataset.room = item.id
    const current = item.id === active
    button.setAttribute('aria-pressed', String(current))
    const name = el('span', '', 'room-name')
    name.append(el('strong', item.title, 'room-label'))
    // The open room shows how long its call has been going.
    // The clock slides in under the name (and out again), so the name glides up instead of jumping.
    const clock = current && room?.inv.room === item.id && room.admitted
    if (clock) {
      const time = el('small', clockText(), 'room-time')
      if (widths.size && !clocks.has(item.id)) time.classList.add('is-entering')
      name.append(time)
    } else if (clocks.has(item.id)) {
      const ghost = el('small', clocks.get(item.id)!, 'room-time is-leaving')
      ghost.setAttribute('aria-hidden', 'true')
      ghost.addEventListener('animationend', () => ghost.remove())
      name.append(ghost)
    }
    button.append(roomGlyph.content.cloneNode(true), name)
    button.onclick = () => void toggleRoom(item.id).catch(reportError)
    entry.append(button)
    list.append(entry)
    if (focused?.room === item.id) button.focus({ preventScroll: true })
    if (item.people.length) {
      const group = el('div', '', 'side-members')
      group.setAttribute('role', 'list')
      group.setAttribute('aria-label', 'Участники комнаты «' + item.title + '»')
      for (const m of item.people) {
        const line = el('div', '', 'side-member')
        if (!previous?.has(m.id)) line.classList.add('is-entering')
        line.setAttribute('role', 'listitem')
        const shown = current ? nameOf(m.id, m.name) : m.name
        const av = el('span', '', 'mini-avatar')
        av.setAttribute('aria-hidden', 'true')
        tint(av, m.id)
        paintAvatar(av, shown, current ? photoOf(m.id) : undefined)
        const name = el('span', shown, 'side-member-name')
        line.append(av, name)
        const own = m.id === room?.self.id
        line.classList.toggle('is-self', own)
        line.append(audioMeta(false))
        updateAudioBadges(line, own ? localAudio : room?.peers.get(m.id)?.remoteAudio)
        sidebarRows.set(m.id, line)
        group.append(line)
      }
      entry.append(group)
    }
  }
  glideTabs(list, widths)
  show('emptyList', !items.length)
  list.querySelector('.room-link[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (room) document.body.dataset.room = ''
  else delete document.body.dataset.room
  paintProfile()
  paintPresence()
}
// Your nickname and photo: in the top bar, in the menu under it, and in the room.
function paintProfile() {
  label('profileName', prefs.name || 'Ваш профиль')
  paintAvatar($('profileAvatar'), prefs.name || 'Я', prefs.avatar)
  paintAvatar($('menuAvatar'), prefs.name || 'Я', prefs.avatar)
  label('menuName', prefs.name)
}
/** Initials, or the photo when there is one. */
function paintAvatar(node: HTMLElement, name: string, photo?: string) {
  const text = photo ? '' : initials(name)
  if (node.textContent !== text) node.textContent = text
  const value = photo ? `url("${photo}")` : ''
  if (node.style.getPropertyValue('--photo') !== value) {
    if (value) node.style.setProperty('--photo', value)
    else node.style.removeProperty('--photo')
    node.classList.toggle('has-photo', !!photo)
  }
}
// What the others chose for themselves wins over the name in the signed roster.
function nameOf(id: string, fallback: string) {
  if (id === (room?.self.id ?? lastSelf?.id)) return prefs.name
  return room?.peers.get(id)?.profile?.name ?? fallback
}
function photoOf(id: string) {
  // You stay you between rooms, even in the moment no room is open.
  if (id === (room?.self.id ?? lastSelf?.id)) return prefs.avatar
  return room?.peers.get(id)?.profile?.avatar
}
async function saveProfile(nick: string, avatar: string | undefined) {
  prefs = { ...prefs, nick, avatar, name: nick || accountName() }
  if (!avatar) delete prefs.avatar
  paintProfile()
  room?.setProfile(prefs.name, prefs.avatar)
  sidebarState = ''
  renderLibrary()
  await save(prefs)
}
// A picked image becomes a small square: centre-cropped, then compressed until it fits a packet.
async function photoFrom(file: File) {
  const bitmap = await createImageBitmap(file)
  try {
    for (const size of [128, 112, 96, 80]) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const g = canvas.getContext('2d')!
      g.imageSmoothingQuality = 'high'
      const side = Math.min(bitmap.width, bitmap.height)
      g.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size)
      for (const quality of [0.86, 0.74, 0.6, 0.46]) {
        const url = canvas.toDataURL('image/webp', quality)
        if (url.startsWith('data:image/webp') && url.length <= AVATAR_MAX) return url
        const jpeg = canvas.toDataURL('image/jpeg', quality)
        if (jpeg.length <= AVATAR_MAX) return jpeg
      }
    }
  } finally {
    bitmap.close()
  }
  throw Error('Не получилось сжать это изображение')
}
function fitNick() {
  const field = $<HTMLInputElement>('nickField')
  const room = (field.parentElement?.clientWidth ?? 200) + 6
  field.style.width = '0'
  field.style.width = Math.min(room, Math.max(+(field.dataset.min || 0), field.scrollWidth + 14)) + 'px'
}
function editNick(on: boolean, commit = false) {
  const field = $<HTMLInputElement>('nickField')
  if (!on && field.hidden) return
  if (on) {
    // The field takes exactly the place of the highlighted name and grows only as you type.
    const box = $('nickButton').getBoundingClientRect()
    field.value = prefs.name
    field.dataset.min = String(Math.ceil(box.width))
    field.style.width = box.width + 'px'
    field.style.height = box.height + 'px'
    show('nickButton', false)
    show('nickField', true)
    fitNick()
    field.focus()
    field.select()
    return
  }
  const value = cleanName(field.value)
  show('nickField', false)
  show('nickButton', true)
  // An empty nickname goes back to the account name.
  if (commit && value !== prefs.name) void saveProfile(value === accountName() ? '' : value, prefs.avatar).catch(reportError)
}
// Tabs change width when a room opens or closes (the clock, the faces); they ease to the new width
// together, so the tabs after them and the plus slide instead of jumping.
function glideTabs(list: HTMLElement, widths: Map<string, number>) {
  if (!widths.size || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  for (const node of list.children) {
    const entry = node as HTMLElement,
      to = entry.getBoundingClientRect().width,
      from = widths.get(entry.dataset.room!)
    const start = from ?? 0
    if (Math.abs(start - to) < 0.5) continue
    entry.style.overflow = 'clip'
    const frames: Keyframe[] = from === undefined
      ? [{ width: '0px', opacity: 0 }, { width: to + 'px', opacity: 1 }]
      : [{ width: start + 'px' }, { width: to + 'px' }]
    entry.animate(frames, { duration: 320, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }).onfinish = () => {
      entry.style.overflow = ''
    }
  }
}
// Your status: picked from the menu under your name, shown as the ring around your avatar.
const presenceNames: Record<Presence, string> = { online: 'В сети', away: 'Нет на месте', dnd: 'Не беспокоить', invisible: 'Невидимка' }
function paintPresence() {
  const value = presenceValue(prefs.presence)
  document.body.dataset.presence = value
  // The profile block glides to its new width instead of snapping when the status text changes.
  const button = $('presenceButton')
  const before = button.getBoundingClientRect().width
  label('presenceLabel', presenceNames[value])
  const after = button.getBoundingClientRect().width
  if (before && after && Math.abs(before - after) > 0.5 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    button.getAnimations().forEach((a) => a.cancel())
    button.animate([{ width: before + 'px' }, { width: after + 'px' }], { duration: 260, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' })
    $('presenceLabel').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' })
  }
  for (const b of $('presenceMenu').querySelectorAll<HTMLElement>('[data-presence]'))
    if (b.tagName === 'BUTTON') b.setAttribute('aria-checked', String(b.dataset.presence === value))
}
function presenceMenu(open: boolean) {
  show('presenceMenu', open)
  $('presenceButton').setAttribute('aria-expanded', String(open))
}
function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => [...w][0])
    .join('')
    .toUpperCase()
}
function tint(node: HTMLElement, id: string) {
  node.style.setProperty(
    '--hue',
    String([258, 165, 213, 323, 38, 195][parseInt(id.slice(0, 2), 16) % 6]),
  )
}
function levelBar() {
  const meter = el('span', '', 'level-track')
  meter.setAttribute('aria-hidden', 'true')
  meter.append(el('i', ''))
  return meter
}
function audioMeta(showLevel: boolean) {
  const meta = el('span', '', 'member-audio')
  if (showLevel) meta.append(levelBar())
  for (const control of audioControls) {
    const badge = el('span', '', 'voice-badge ' + control.key)
    badge.hidden = true
    badge.setAttribute('role', 'img')
    badge.setAttribute('aria-label', control.off)
    badge.append($(control.button).querySelector('svg')!.cloneNode(true))
    meta.append(badge)
  }
  return meta
}
function updateAudioBadges(row: HTMLElement, state: AudioState | undefined) {
  for (const { key } of audioControls) {
    const badge = row.querySelector<HTMLElement>('.voice-badge.' + key)!
    const hidden = !state?.[key]
    if (badge.hidden !== hidden) badge.hidden = hidden
  }
}
function updateLevels() {
  if (!room || document.hidden) return
  paintLevels()
  paintMicBars()
}
function paintLevels() {
  if (!room) return
  const { self, voice } = room
  const speaking = voice.speaking && !voice.muted && voice.level >= 3
  rows.get(self.id)?.classList.toggle('speaking', speaking)
  sidebarRows.get(self.id)?.classList.toggle('speaking', speaking)
  for (const [id, tile] of rows) {
    if (id === self.id) continue
    const level = room.peers.get(id)?.level() || fakeLevel(id)
    for (const node of [tile, sidebarRows.get(id)])
      if (node && node.dataset.level !== String(level)) {
        node.dataset.level = String(level)
        node.style.setProperty('--level', String(level / 100))
        node.classList.toggle('speaking', level >= 3)
      }
  }
}
let mem = '—',
  memAt = 0,
  memBusy = false
lanEvents.addEventListener('closing', async () => {
  try {
    closingWindow = true
    stopTest()
    await directory?.activeRoom()
    await room?.leave()
    await pendingWrite
  } finally {
    native?.postMessage({ id: 0, op: 'closeReady' })
  }
})
// Desktop: the window has no Windows caption; the top bar drags it and carries our own buttons.
if (native) {
  document.documentElement.dataset.shell = 'desktop'
  const bar = document.querySelector<HTMLElement>('.topbar')!
  const controls = $('windowControls')
  controls.hidden = false
  const interactive = 'button, a, input, select, textarea, [role="tab"], [tabindex], .profile'
  // The drag runs in Windows' own move loop, which swallows the mouse-up, so double clicks are timed here.
  let lastDown = 0
  document.addEventListener('pointerdown', (e) => {
    const target = e.target as Element
    const onBar = bar.contains(target) || ((target === document.body || target === document.documentElement) && e.clientY <= bar.getBoundingClientRect().bottom)
    if (e.button !== 0 || !onBar || target.closest(interactive)) return
    const double = e.timeStamp - lastDown < 450
    lastDown = double ? 0 : e.timeStamp
    native!.postMessage({ id: 0, op: 'window', value: double ? 'max' : 'drag' })
  })
  controls.addEventListener('click', (e) => {
    const action = (e.target as Element).closest<HTMLElement>('[data-window]')?.dataset.window
    if (action) native!.postMessage({ id: 0, op: 'window', value: action })
  })
  const maximized = (max: boolean) => {
    const button = $('windowMax')
    button.textContent = String.fromCharCode(max ? 0xe923 : 0xe922)
    button.setAttribute('aria-label', max ? 'Свернуть в окно' : 'Развернуть')
  }
  lanEvents.addEventListener('window', (event) => maximized(!!(event as CustomEvent).detail))
  void host<boolean>('window', 'state').then(maximized, () => {})
}
// The microphone test records up to five seconds of your voice exactly as others hear it
// (after noise suppression and automatic gain), then plays it back on the chosen output.
const RECORD_SECONDS = 5
let testRun = 0
let recorder: MediaRecorder | undefined
let recordTick: ReturnType<typeof setInterval> | undefined
let playUrl = ''
let playFrame = 0
const micTile = () => $('testMic').closest('.mic-tile')!
const monitor = new Audio()
monitor.id = 'micMonitor'
document.body.append(monitor)
function monitorTo(output: string, volume: number) {
  monitor.volume = Math.min(1, volume)
  const sink = monitor as HTMLAudioElement & { sinkId?: string; setSinkId?: (id: string) => Promise<void> }
  if (sink.setSinkId && sink.sinkId !== output) void sink.setSinkId(output).catch(reportError)
}
function stopTest() {
  testRun++
  clearInterval(recordTick)
  cancelAnimationFrame(playFrame)
  if (recorder?.state === 'recording') recorder.stop()
  recorder = undefined
  mic?.stop()
  mic = undefined
  monitor.onended = null
  monitor.pause()
  monitor.removeAttribute('src')
  monitor.srcObject = null
  if (playUrl) URL.revokeObjectURL(playUrl)
  playUrl = ''
  micTile().classList.remove('is-testing', 'is-playing')
  label('testMicLabel', 'Проверить микрофон')
  setMicLevel(0)
}
function setMicLevel(level: number) {
  const meter = $<HTMLMeterElement>('meter')
  if (meter.value === level) return
  meter.value = level
  $('micSignal').style.setProperty('--mic', String(Math.round(level)))
}
// Which page sits under the settings and diagnostics sheets: home or the open room.
let base: 'lobby' | 'call' = 'lobby'
const under = () => (base === 'call' && room ? 'call' : 'lobby')
function tab(screen: string) {
  if (screen === 'settings' && view === 'settings') return
  if (screen !== 'settings') stopTest()
  if (view === 'settings' && screen !== 'settings') paintTheme(prefs.theme)
  view = screen
  document.body.dataset.screen = screen
  // Settings and diagnostics slide over the room or lobby instead of replacing it.
  const sheet = screen === 'settings' || screen === 'diagnostics'
  if (!sheet) base = screen === 'call' ? 'call' : 'lobby'
  const page = under()
  for (const id of ['lobby', 'call']) {
    const el = $(id)
    // The page that comes forward fades in instead of appearing at once.
    if (page === id && el.hidden) reveal(el)
    show(id, page === id)
  }
  for (const id of ['settings', 'diagnostics']) show(id, screen === id)
  show('scrim', sheet)
  for (const [id, sel] of [
    ['homeNav', !sheet],
    ['settingsNav', screen === 'settings'],
  ] as const) {
    $(id).classList.toggle('selected', sel && id !== 'homeNav')
    if (sel) $(id).setAttribute('aria-current', 'page')
    else $(id).removeAttribute('aria-current')
  }
  if (screen === 'settings') void fillSettings().catch((e) => warn(message(e)))
  if (screen === 'diagnostics') diagnostics()
}
function reveal(el: HTMLElement) {
  el.animate(
    [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
    { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' },
  )
}
// New rooms get a plain numbered name; it can be renamed by clicking the title.
function nextRoomName() {
  const taken = new Set([...saved.values()].map((v) => v.inv.name))
  let n = 1
  while (taken.has('Комната ' + n)) n++
  return 'Комната ' + n
}
function cue(name: Cue) {
  play(name, prefs.volume, room?.prefs.output ?? prefs.output)
}
// Your arrival chimes once per call; after that each person coming or going gets a softer tone.
// With sound off (deafened) the call stays silent apart from your own buttons.
function announce(r: Room, members: { id: string }[]) {
  if (!r.admitted) return
  const key = r.inv.room + '/' + r.self.session
  const ids = new Set(members.map((m) => m.id).filter((id) => id !== r.self.id))
  if (heard?.room !== key) {
    heard = { room: key, ids }
    if (!localAudio.deaf) cue('join')
    return
  }
  let came = false,
    went = false
  for (const id of ids) if (!heard.ids.has(id)) came = true
  for (const id of heard.ids) if (!ids.has(id)) went = true
  heard.ids = ids
  const line = link(r, heard)
  if (localAudio.deaf) return
  if (came) cue('peerJoin')
  else if (went) cue('peerLeave')
  else if (line) cue(line)
}
// Your own line to the call. Once voice has flowed, losing every route for a few seconds while
// others are still in the room sounds a low falling tone, and getting it back a rising one.
function link(r: Room, h: NonNullable<typeof heard>): Cue | undefined {
  if (r.connected) {
    h.up = true
    h.downAt = undefined
    if (h.lost) return (h.lost = false), 'restored'
  } else if (r.roster.length < 2) {
    // Alone in the room there is nothing to lose; whoever comes next sounds as an arrival.
    h.up = h.lost = false
    h.downAt = undefined
  } else if (h.up && !h.lost) {
    h.downAt ??= Date.now()
    if (Date.now() - h.downAt >= 3000) return (h.lost = true), 'lost'
  }
}
function reset(reason = '', switching = false) {
  // Going home from a call sounds the way out; a switch sounds only the next room's arrival.
  if (room?.admitted && !switching) cue('leave')
  heard = undefined
  clearInterval(levelTimer)
  void directory.activeRoom().catch(reportError)
  void directory.publish().catch(reportError)
  room = undefined
  screenShare?.close()
  screenShare = undefined
  openShareMenu(false)
  clearCopyFeedback()
  finishRename(false)
  show('roomCode', false)
  editableTitle(false)
  show('roomNotice', false)
  show('callStatus', false)
  $('members').replaceChildren()
  rows.clear()
  fakes.length = 0
  resetChat()
  callSince = 0
  closeDeviceMenu()
  label('addFake', '+ Тестовый участник')
  $('orbitLinks').replaceChildren()
  links.clear()
  pings.clear()
  ends.clear()
  layoutOrbit()
  // Switching rooms goes straight from one call to the next without flashing home.
  if (switching) {
    // Keeps the faded-out stage hidden until the next room is ready.
  } else if (view === 'settings' || view === 'diagnostics') {
    show('call', false)
    show('lobby', true)
  } else tab('lobby')
  render()
  warn(reason)
}
async function toggleRoom(id: string) {
  if (busy || closingWindow) return
  if (room?.inv.room === id && under() !== 'call') {
    // From home, the room you are still in just comes back to the front.
    tab('call')
  } else if (room?.inv.room === id) {
    busy = true
    try {
      await room.leave()
    } finally {
      busy = false
      reset()
    }
  } else {
    const entry = saved.get(id)
    if (entry) {
      switchingTo = id
      renderLibrary()
      try {
        await enter(false, entry)
      } finally {
        switchingTo = undefined
        renderLibrary()
      }
    }
  }
}
async function enter(create: boolean, existing?: SavedRoom, raw = '') {
  if (busy || closingWindow) return
  busy = true
  warn('')
  const go = $<HTMLButtonElement>('startCreate'),
    add = $<HTMLButtonElement>('addRoom'),
    codeField = input('quickInvite')
  for (const b of [go, add]) b.disabled = true
  // While a code is looked up the field holds it and breathes; Escape still stops the search.
  codeField.readOnly = true
  let attempted: Room | undefined
  let lookup: AbortController | undefined
  try {
    const code = cleanCode(raw)
    if (!create && !existing && !validCode(code))
      throw Error('Введите код приглашения — 12 символов, например ABCD-EFGH-JKLM.')
    const known =
      existing ??
      (!create && validCode(code)
        ? [...saved.values()].find((v) => v.inv.code === code)
        : undefined)
    const password = known?.password ?? ''
    let inv = known?.inv
    if (!inv && !create && validCode(code)) {
      inviteLookup = lookup = new AbortController()
      label('joining', 'Ищем комнату…')
      show('joining', true)
      codeField.parentElement!.classList.add('is-busy')
      inv = await directory.resolve(code, password, lookup.signal)
      lookup.signal.throwIfAborted()
      inviteLookup = undefined
    }
    inv ??= await Room.newInvite(sk, nextRoomName(), prefs)
    if (!inv.code) inv = { ...inv, code: await roomCode(inv.room, inv.root, inv.ticket) }
    if (room) {
      // The old room fades out before its people disappear, the new one fades in.
      if (view === 'call')
        await $('call').animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-in', fill: 'forwards' }).finished
      try {
        await room.leave()
      } finally {
        reset('', true)
      }
      if (closingWindow) return
    }
    roomPassword = password
    await save(prefs)
    const r = new Room(inv, sk, { ...prefs })
    room = attempted = r
    screenShare?.close()
    screenShare = new Screen({ get self() { return r.self.id }, peers: r.peers }, () => room === r && render())
    r.setAudio(localAudio)
    r.onupdate = render
    r.onchat = (line) => {
      if (room !== r) return
      hearChat(line)
      if (line.sig) keepChat(r)
    }
    r.onhistory = (lines) => {
      if (room !== r) return
      hearHistory(lines)
      keepChat(r)
    }
    // The room's last messages from earlier visits are there as soon as you are in.
    const past = await loadHistory(inv.room)
    if (room !== r) return
    r.restore(past)
    chatLog = [...r.history]
    r.onexit = (reason) => {
      saved.delete(inv.room)
      directory.drop(inv.room)
      pendingWrite = pendingWrite.catch(reportError).then(() => forgetRoom(inv.room))
      reset(reason)
    }
    await r.start(create, known ?? saved.get(inv.room))
    clearInterval(levelTimer)
    levelTimer = setInterval(updateLevels, 110)
    input('quickInvite').value = ''
    paintCodeSlots()
    for (const a of $('call').getAnimations()) a.cancel()
    if (view === 'call') reveal($('call'))
    tab('call')
    render()
  } catch (e) {
    if (lookup?.signal.aborted) return
    attempted?.close()
    if (attempted && room === attempted) reset(message(e))
    else {
      if (!room && view === 'call') tab('lobby')
      warn(message(e))
    }
  } finally {
    for (const a of $('call').getAnimations()) if (a.effect?.getTiming().fill === 'forwards') a.cancel()
    inviteLookup = undefined
    busy = false
    show('joining', false)
    for (const b of [go, add]) b.disabled = false
    codeField.readOnly = false
    codeField.parentElement!.classList.remove('is-busy')
  }
}
// Removing a room only drops it from this computer's list; leaving it first if you are in it.
async function removeRoom(id: string) {
  if (busy || closingWindow) return
  if (room?.inv.room === id) {
    busy = true
    try {
      await room.leave()
    } finally {
      busy = false
      reset()
    }
  }
  saved.delete(id)
  directory.drop(id)
  pendingWrite = pendingWrite.catch(reportError).then(() => forgetRoom(id))
  await pendingWrite
  renderLibrary()
}
let menuRoom = ''
function openRoomMenu(id: string, x: number, y: number) {
  const menu = $('roomMenu')
  menuRoom = id
  menu.hidden = false
  const box = menu.getBoundingClientRect()
  menu.style.left = Math.min(x, innerWidth - box.width - 8) + 'px'
  menu.style.top = Math.min(y, innerHeight - box.height - 8) + 'px'
  menu.classList.remove('is-open')
  void menu.offsetWidth
  menu.classList.add('is-open')
  $('removeRoom').focus({ preventScroll: true })
}
function closeRoomMenu() {
  const menu = $('roomMenu')
  if (menu.hidden) return
  menu.hidden = true
  menu.classList.remove('is-open')
  menuRoom = ''
}
const rows = new Map<string, HTMLElement>()
// A design aid for developer mode: up to four fake participants who "talk" on a schedule. Local
// only, never sent. Developer mode is off for everyone until switched on with five clicks on the
// version line at the bottom of the settings; it is remembered on this computer only.
declare const __APP_VERSION__: string
const fakes: Member[] = []
const fakeNames = ['Алиса', 'Марк', 'Ника', 'Тимур']
const fakeZones = ['Europe/Prague', 'Asia/Tbilisi', 'Europe/Lisbon', 'Asia/Almaty']
const isFake = (id: string) => fakes.some((f) => f.id === id)
// TEMPORARY: a believable, slowly wandering ping for preview participants.
function fakePing(id: string) {
  const seed = [...id].reduce((h, c) => h + c.charCodeAt(0), 0)
  return 15 + ((seed * 37) % 300) + 6 * Math.sin(Date.now() / 1700 + seed)
}
function fakeLevel(id: string) {
  const i = fakes.findIndex((f) => f.id === id)
  if (i < 0) return 0
  const period = 2600 + i * 700,
    talk = 1300 + i * 200
  const t = (Date.now() + i * 900) % period
  if (t > talk) return 0
  return Math.round(25 + 35 * Math.abs(Math.sin(t / 90)) + 10 * Math.sin(t / 37))
}
function toggleFake() {
  if (!room?.admitted) return
  if (fakes.length >= fakeNames.length) fakes.length = 0
  else {
    const id = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')
    fakes.push({ id, name: fakeNames[fakes.length], session: 'fake-' + fakes.length })
  }
  label('addFake', fakes.length >= fakeNames.length ? 'Убрать тестовых' : '+ Тестовый участник')
  fakeChatter()
  render()
}
// TEMPORARY: test participants drop a line into the chat now and then. Local only, never sent.
const fakeLines = [
  'Всем привет!', 'Меня хорошо слышно?', 'Через пять минут начинаем', 'Кто с нами сегодня?',
  'Отойду на минутку', 'Вернулся', 'Звук отличный', 'Го ещё одну', 'Ха-ха, точно',
  'У меня всё готово', 'Немного лагает, сейчас поправлю', 'Отлично сыграли!', 'Слышу всех хорошо',
]
let fakeChat: ReturnType<typeof setTimeout> | undefined
function fakeChatter() {
  if (!fakes.length) {
    clearTimeout(fakeChat)
    fakeChat = undefined
    return
  }
  if (fakeChat) return
  fakeChat = setTimeout(() => {
    fakeChat = undefined
    const who = fakes[Math.floor(Math.random() * fakes.length)]
    if (who && room?.admitted) {
      const text = fakeLines[Math.floor(Math.random() * fakeLines.length)]
      hearChat({ id: crypto.randomUUID(), from: who.id, name: who.name, text, at: Date.now() })
    }
    fakeChatter()
  }, 5000 + Math.random() * 9000)
}

// Room chat, game style: the room's last hundred messages stay on every computer that was in it
// and are passed to whoever missed them. Closed, nothing shows on the scene: a sound and a count
// on the chat button. Open (Enter or the chat button), the history scrolls
// above a field, and lines that came in while it was closed carry a mark that fades out.
let chatLog: ChatLine[] = []
let chatOpen = false
let chatUnread = 0
const chatNew = new Set<string>()
const chatNodes = new Map<string, HTMLElement>()
const chatBlocks = new Map<string, HTMLElement>()
let keyboardFocus = false
function addChat(lines: ChatLine[]) {
  chatLog = [...chatLog, ...lines].sort(byTime).slice(-HISTORY)
  for (const line of lines)
    if (line.from !== room?.self.id && !chatOpen && chatLog.includes(line)) {
      chatUnread++
      chatNew.add(line.id)
    }
}
function hearChat(line: ChatLine) {
  addChat([line])
  if (line.from !== room?.self.id && !localAudio.deaf) cue('message')
  paintChat()
}
// Messages passed on by others when you come in: counted and marked like any, but without a sound.
function hearHistory(lines: ChatLine[]) {
  addChat(lines)
  paintChat()
}
function keepChat(r: Room) {
  const id = r.inv.room
  pendingWrite = pendingWrite.catch(reportError).then(() => saveHistory(id, r.history))
  void pendingWrite.catch(reportError)
}
// The name they have now if they are here, else the one they signed the message with.
function chatName(line: ChatLine) {
  const fake = fakes.find((f) => f.id === line.from)
  return fake ? fake.name : nameOf(line.from, room?.roster.find((m) => m.id === line.from)?.name ?? line.name)
}
// One block per run of lines from one person: the avatar, the name with the time of the first
// line, and under them a see-through bubble holding just the lines, with a copy icon in its corner.
function chatBlock(line: ChatLine) {
  const node = el('div', '', 'chat-msg')
  node.classList.toggle('is-self', line.from === room?.self.id)
  const name = chatName(line)
  const avatar = el('span', '', 'mini-avatar')
  avatar.setAttribute('aria-hidden', 'true')
  tint(avatar, line.from)
  paintAvatar(avatar, name, photoOf(line.from))
  const copy = el('button', '', 'chat-copy')
  copy.setAttribute('type', 'button')
  copy.setAttribute('aria-label', 'Копировать сообщение')
  copy.innerHTML = '<svg class="is-copy" aria-hidden="true"><use href="#icon-copy"/></svg><svg class="is-tick" aria-hidden="true"><use href="#icon-check"/></svg>'
  const head = el('div', '', 'chat-head')
  head.append(el('b', name), el('time', new Date(line.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })))
  const bubble = el('div', '', 'chat-bubble')
  bubble.append(el('div', '', 'chat-lines'), copy)
  const body = el('div', '', 'chat-body')
  body.append(head, bubble)
  node.append(avatar, body)
  return node
}
const linesOf = (block: HTMLElement) => block.querySelector<HTMLElement>('.chat-lines')!
// Links in a message become real links; the rest stays plain text, never markup. Trailing
// punctuation is left out of a link, except a closing bracket that pairs with one inside it.
const CHAT_LINK = /\b(?:https?:\/\/|www\.)[^\s<>"«»]+/giu
function linkHref(raw: string) {
  try {
    const url = new URL(/^www\./i.test(raw) ? 'https://' + raw : raw)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
}
function chatText(text: string) {
  const p = el('p', '', 'chat-text')
  let last = 0
  for (const m of text.matchAll(CHAT_LINK)) {
    let raw = m[0]
    const count = (s: string, ch: string) => s.split(ch).length - 1
    while (/[.,!?:;'")\]]$/.test(raw)) {
      const end = raw.slice(-1)
      if (end === ')' && count(raw, '(') >= count(raw, ')')) break
      if (end === ']' && count(raw, '[') >= count(raw, ']')) break
      raw = raw.slice(0, -1)
    }
    const href = linkHref(raw)
    if (!href) continue
    p.append(text.slice(last, m.index))
    const a = el('a', raw, 'chat-link') as HTMLAnchorElement
    a.href = href
    a.rel = 'noopener noreferrer'
    p.append(a)
    last = m.index! + raw.length
  }
  p.append(text.slice(last))
  return p
}
// A link opens in the default browser, never inside the app.
function openLink(href: string) {
  if (!linkHref(href)) return
  if (native) void host('openLink', href).catch(reportError)
  else window.open(href, '_blank', 'noopener')
}
async function copyText(text: string) {
  text = text.slice(0, 8000)
  if (native) await host('copy', text)
  else await navigator.clipboard.writeText(text)
}
function paintChat() {
  const feed = $('chatFeed')
  const shown = chatOpen ? chatLog.slice(-60) : []
  const stuck = chatOpen && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40
  // A run of lines from one person within three minutes is one block, keyed by its first line,
  // so the key stays put as old lines leave.
  const blockOf = new Map<string, string>()
  chatLog.forEach((line, i) => {
    const before = chatLog[i - 1]
    const key = i && before.from === line.from && line.at - before.at < 180000 ? blockOf.get(before.id)! : line.id
    blockOf.set(line.id, key)
  })
  const keepLines = new Set(shown.map((l) => l.id))
  for (const [id, node] of chatNodes)
    if (!keepLines.has(id)) {
      node.remove()
      chatNodes.delete(id)
    }
  const keepBlocks = new Set(shown.map((l) => blockOf.get(l.id)!))
  for (const [key, node] of chatBlocks)
    if (!keepBlocks.has(key)) {
      node.remove()
      chatBlocks.delete(key)
    }
  const fresh = new Set([...chatNew].map((id) => blockOf.get(id)))
  // Nodes already on screen stay put, so their animations carry on; new ones slot into place.
  let nextBlock: ChildNode | null = feed.firstChild
  let current: HTMLElement | undefined
  let nextLine: ChildNode | null = null
  for (const line of shown) {
    const key = blockOf.get(line.id)!
    let block = chatBlocks.get(key)
    if (!block) chatBlocks.set(key, (block = chatBlock(line)))
    if (block !== current) {
      current = block
      // A block with anything that came in while closed gets the dot on its avatar.
      if (fresh.has(key)) block.classList.add('is-new')
      if (block !== nextBlock) feed.insertBefore(block, nextBlock)
      nextBlock = block.nextSibling
      nextLine = linesOf(block).firstChild
    }
    let node = chatNodes.get(line.id)
    if (!node) chatNodes.set(line.id, (node = chatText(line.text)))
    if (node !== nextLine) linesOf(block).insertBefore(node, nextLine)
    nextLine = node.nextSibling
  }
  if (stuck) feed.scrollTop = feed.scrollHeight
  $('chat').classList.toggle('open', chatOpen)
  show('chatForm', chatOpen)
  $('dockChat').setAttribute('aria-expanded', String(chatOpen))
  label('chatBadge', chatUnread > 9 ? '9+' : String(chatUnread))
  show('chatBadge', !chatOpen && chatUnread > 0)
  if (chatOpen) chatNew.clear()
}
function openChat(on: boolean) {
  if (on && !room?.admitted) return
  if (on !== chatOpen) {
    chatOpen = on
    if (on) chatUnread = 0
    paintChat()
    if (on) fitChatInput()
    if (on) $('chatFeed').scrollTop = $('chatFeed').scrollHeight
  }
  if (on) input('chatInput').focus()
  else if (document.activeElement === input('chatInput')) input('chatInput').blur()
}
// The field is one line tall and grows with Shift+Enter or long text, up to a few lines.
function fitChatInput() {
  const field = input('chatInput')
  field.style.height = ''
  // A hidden field measures 0: leave it at its natural height until it shows.
  if (field.value && field.offsetParent) field.style.height = field.scrollHeight + 'px'
}
function resetChat() {
  chatLog = []
  chatNodes.clear()
  chatBlocks.clear()
  $('chatFeed').replaceChildren()
  input('chatInput').value = ''
  fitChatInput()
  chatOpen = false
  chatUnread = 0
  chatNew.clear()
  fakeChatter()
  paintChat()
}
function render() {
  const r = room
  checkpoint()
  if (r?.admitted && !closingWindow)
    void directory.activeRoom(r.inv.room, r.self).catch(reportError)
  void directory.publish(r?.manages ? r.inv : undefined, roomPassword).catch(reportError)
  renderLibrary()
  if (!r?.bus) {
    if (view === 'diagnostics') diagnostics()
    return
  }
  label('callName', r.inv.name)
  let status = ''
  if (r.bus.clockSkew)
    status =
      'Часы на компьютерах участников расходятся больше чем на минуту. Включите автоматическую установку времени в Windows.'
  else if (!r.admitted && !r.notice)
    status = r.waiting
      ? 'Не удаётся войти в комнату. Проверьте подключение к интернету.'
      : 'Поиск владельца и проверка приглашения…'
  else if (r.admitted && r.unreachable.length) {
    // Said plainly: who cannot be heard and the likely reason, no network terms.
    const names = r.unreachable.map((id) => '«' + nameOf(id, r.roster.find((m) => m.id === id)?.name ?? 'Участник') + '»')
    status =
      'Не удаётся связаться с ' +
      (names.length > 2 ? names.length + ' участниками' : names.join(' и ')) +
      ': роутер или провайдер не пропускает соединение'
  } else if (r.admitted && r.roster.length > 1 && !r.connected) status = 'Подключение к участникам…'
  label('callStatus', status)
  $('callStatus').title = status
  show('callStatus', !!status)
  const members = r.admitted ? [...r.roster, ...fakes] : []
  announce(r, members)
  for (const [id, row] of rows)
    if (!members.some((m) => m.id === id)) {
      row.remove()
      rows.delete(id)
      pings.delete(id)
    }
  for (const m of members) {
    const own = m.id === r.self.id,
      p = r.peers.get(m.id)
    let row = rows.get(m.id)
    if (!row) {
      row = el('div', '', own ? 'member is-self' : 'member')
      row.dataset.member = m.id
      tint(row, m.id)
      const avatar = el('span', '', 'avatar'),
        info = el('div', '', 'identity')
      info.append(el('strong', m.name), el('small', ''))
      // Round-trip time sits on its own line under the name.
      if (!own) {
        const ping = el('span', '', 'member-ping')
        ping.append(el('b', '···'), el('span', 'мс', 'unit'))
        info.append(ping)
        pings.set(m.id, ping)
      }
      row.append(avatar, info, audioMeta(!own))
      if (!own) {
        // Test participants get the same menu so it can be seen and tried; it changes nothing for them.
        const fake = isFake(m.id)
        const level = document.createElement('input')
        level.type = 'range'
        level.min = '0'
        level.max = '100'
        level.value = String(Math.round(r.volume(m.id) * 100))
        level.setAttribute('aria-label', 'Громкость ' + m.name)
        // One compact row: a speaker that reflects the level, the slider and the percentage.
        const speaker = el('span', '', 'volume-icon')
        speaker.setAttribute('aria-hidden', 'true')
        const readout = el('span', '', 'volume-value')
        const paintVolume = () => {
          const v = level.valueAsNumber
          paintRange(level)
          readout.textContent = v + '%'
          speaker.dataset.level = v === 0 ? 'off' : v < 50 ? 'low' : 'high'
        }
        speaker.innerHTML =
          '<svg viewBox="0 0 24 24"><path class="cone" d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z"/><path class="wave-1" d="M15.5 9.2a4 4 0 0 1 0 5.6"/><path class="wave-2" d="M18.3 6.6a7.6 7.6 0 0 1 0 10.8"/><path class="mute-x" d="m16 9.5 5 5m0-5-5 5"/></svg>'
        paintVolume()
        level.oninput = () => {
          paintVolume()
          if (!fake) r.setVolume(m.id, level.valueAsNumber / 100)
        }
        const controls = document.createElement('details')
        controls.className = 'member-menu'
        const summary = document.createElement('summary')
        summary.innerHTML =
          '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="13" cy="8" r="1.5"/></svg>'
        summary.setAttribute('aria-label', 'Громкость участника ' + m.name)
        const menu = el('div', '', 'member-options')
        menu.append(speaker, level, readout)
        controls.append(summary, menu)
        // Opens to the right of ⋯; flips to its left only when the window edge is too close.
        controls.addEventListener('toggle', () => {
          if (!controls.open) return
          const button = summary.getBoundingClientRect()
          controls.classList.toggle('flip', button.right + 8 + 216 > innerWidth - 12)
        })
        // A click on the circle itself opens the same menu as the ⋯ button.
        avatar.addEventListener('click', () => {
          controls.open = !controls.open
        })
        row.append(controls)
      }
      $('members').append(row)
      rows.set(m.id, row)
    }
    const name = row.querySelector('strong')!,
      shown = nameOf(m.id, m.name)
    if (name.textContent !== shown) name.textContent = shown
    paintAvatar(row.querySelector<HTMLElement>('.avatar')!, shown, photoOf(m.id))
    const audio = own ? localAudio : p?.remoteAudio
    updateAudioBadges(row, audio)
    const sidebar = sidebarRows.get(m.id)
    if (sidebar) updateAudioBadges(sidebar, audio)
    const parts = [
      own ? 'Вы' : isFake(m.id) ? 'Тестовый' : '',
      p
        ? p.heard
          ? 'На связи'
          : r.unreachable.includes(m.id)
            ? 'Не удаётся связаться'
            : 'Подключение…'
        : '',
    ].filter(Boolean)
    const detail = row.querySelector('small')!
    // Your own name needs no caption; the text stays for assistive technology only.
    if (detail.classList.contains('sr-only') !== own) detail.classList.toggle('sr-only', own)
    const showing = screenShare?.root === m.id
    if (row.hasAttribute('data-showing') !== showing) row.toggleAttribute('data-showing', showing)
    const description = showing ? 'Показывает экран' : parts.join(' · ')
    if (detail.textContent !== description) detail.textContent = description
  }
  paintShare()
  layoutOrbit()
  updateLevels()
  show('roomCode', r.admitted && !!r.inv.code)
  if (r.inv.code) {
    const printed = printCode(r.inv.code)
    if ($('roomCodeText').textContent !== printed) {
      label('roomCodeText', printed)
      if (!codeChip.hasAttribute('data-copied'))
        codeChip.setAttribute('aria-label', 'Код приглашения ' + printed + '. Нажмите, чтобы скопировать')
    }
  }
  show('addFake', !!prefs.dev && r.admitted)
  editableTitle(r.manages)
  if (!r.manages) finishRename(false)
  label('roomNotice', r.notice)
  show('roomNotice', !!r.notice)
  if (r.admitted && !callSince) callSince = Date.now()
  updatePings()
  updateSession()
  if (view === 'diagnostics') diagnostics()
}
// Orbit: members sit on an ellipse around the room core; each one is wired to it by a flowing spoke
// that carries the round-trip time between you and that person.
const SVG = 'http://www.w3.org/2000/svg'
const links = new Map<string, SVGPathElement>()
const pings = new Map<string, HTMLElement>()
// Spokes run from the edge of the avatar (clear of the name under it) to the person's node on the
// Earth. The Earth calls this every frame while the planet moves.
let spokeNode = 100
const seatOf = new Map<string, [number, number]>()
const ends = new Map<string, [number, number]>()
function spoke(id: string, tx?: number, ty?: number) {
  const seat = seatOf.get(id),
    line = links.get(id)
  if (!seat || !line) return
  if (tx === undefined || ty === undefined) {
    const end = ends.get(id)
    if (!end) return
    ;[tx, ty] = end
  }
  ends.set(id, [tx, ty])
  const [x, y] = seat
  const d = Math.hypot(tx - x, ty - y) || 1,
    ux = (tx - x) / d,
    uy = (ty - y) / d
  // Straight from the avatar's centre: it starts just off the circle's edge and runs to the node.
  const from = spokeNode / 2 + 6
  const sx = x + ux * from,
    sy = y + uy * from
  // Only touch the DOM when the line really moved: the Earth calls this on every frame.
  const path = `M${sx.toFixed(1)} ${sy.toFixed(1)}L${tx.toFixed(1)} ${ty.toFixed(1)}`
  if (line.getAttribute('d') !== path) line.setAttribute('d', path)
  const display = d - from < 16 ? 'none' : ''
  if (line.style.display !== display) line.style.display = display
}
// Each person's time zone puts them at their city on the globe (old versions don't send one).
function zoneOf(id: string) {
  if (id === room?.self.id) return ownZone()
  const fake = fakes.findIndex((f) => f.id === id)
  if (fake >= 0) return fakeZones[fake]
  return room?.peers.get(id)?.remoteAudio?.zone
}
const earth = new Earth(
  $<HTMLCanvasElement>('earth'),
  () => {
    const stage = $('stage')
    if (!room || !stage.checkVisibility()) return []
    earth.resize(stage.clientWidth, stage.clientHeight)
    return [...seatOf].map(([id, [x, y]]) => ({
      id,
      x,
      y,
      hue: Number(rows.get(id)?.style.getPropertyValue('--hue')) || 30,
      speaking: !!rows.get(id)?.classList.contains('speaking'),
      zone: zoneOf(id),
    }))
  },
  (id, x, y) => spoke(id, x, y),
)
function layoutOrbit() {
  const stage = $('stage')
  const nodes = [...rows.values()]
  const n = nodes.length
  const W = stage.clientWidth,
    H = stage.clientHeight
  stage.dataset.count = String(n)
  if (!W || !H) return
  const label = 66 // name, status and ping under the avatar
  const cx = W / 2,
    cy = H / 2
  // A loose constellation close to the core: every person gets a seat at their own angle and
  // distance, picked from their id (and the room's), so it looks random but never reshuffles.
  // Seats are then nudged apart until no two name cards touch and nobody covers the core.
  const seed = (text: string, salt: number) => {
    let h = 2166136261 ^ salt
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
    return ((h >>> 0) % 10007) / 10007
  }
  const ids = nodes.map((row) => row.dataset.member!)
  const turn = seed(room?.inv.room || '', 7) * 2 * Math.PI
  // Each person sits on the side of the planet where their city is. Neighbours are fanned out
  // just enough to fit, keeping their order round the planet, so no two spokes cross.
  const bearing = n > 1 ? Earth.bearings(ids.map((id) => [id, zoneOf(id)])) : new Map<string, number>()
  const facing = new Map<string, number>()
  if (bearing.size > 1) {
    const order = ids.filter((id) => bearing.has(id)).sort((a, b) => bearing.get(a)! - bearing.get(b)!)
    const at = order.map((id) => bearing.get(id)!)
    const gap = ((2 * Math.PI) / n) * 0.8
    const spread = () => {
      for (let round = 0; round < 400; round++) {
        let moved = false
        for (let i = 0; i < at.length; i++) {
          const j = (i + 1) % at.length,
            d = at[j] - at[i] + (j === 0 ? 2 * Math.PI : 0)
          if (d >= gap - 1e-4) continue
          const push = (gap - d) / 2
          at[i] -= push
          at[j] += push
          moved = true
        }
        if (!moved) break
      }
    }
    spread()
    // Anyone without a known city takes the widest free gap.
    for (const id of ids.filter((id) => !bearing.has(id))) {
      let best = 0,
        width = -1
      for (let i = 0; i < at.length; i++) {
        const j = (i + 1) % at.length,
          d = at[j] - at[i] + (j === 0 ? 2 * Math.PI : 0)
        if (d > width) {
          width = d
          best = i
        }
      }
      order.splice(best + 1, 0, id)
      at.splice(best + 1, 0, at[best] + width / 2)
      spread()
    }
    order.forEach((id, i) => facing.set(id, at[i]))
  }
  let node = n === 1 ? Math.min(120, (Math.min(W, H) - label) * 0.4) : Math.min(112, Math.min(W, H) * (n <= 2 ? 0.2 : n <= 4 ? 0.18 : n <= 6 ? 0.16 : 0.14))
  let seats: [number, number][] = []
  for (let attempt = 0; attempt < 6; attempt++) {
    node = Math.max(40, Math.round(node))
    const boxW = Math.max(node + 32, 150),
      boxH = node + label,
      core = Earth.radius(W, H) * 2
    const ry = Math.max(0, H / 2 - boxH / 2 - 10),
      rx = Math.max(0, Math.min(W / 2 - boxW / 2 - 10, ry * 1.45))
    seats = ids.map((id, i) => {
      if (n === 1) return [cx, cy - label / 2]
      const k = 0.58 + 0.34 * seed(id, 2)
      const towards = facing.get(id)
      if (towards !== undefined) {
        // The point of the oval that lies in that screen direction.
        const t = Math.atan2(rx * Math.sin(towards), ry * Math.cos(towards))
        return [cx + rx * k * Math.cos(t), cy + ry * k * Math.sin(t)]
      }
      const angle = turn + (2 * Math.PI * i) / n + (seed(id, 1) - 0.5) * (Math.PI / n) * 0.7
      return [cx + rx * k * Math.cos(angle), cy + ry * k * Math.sin(angle)]
    })
    // Rectangles of the name cards: centre x, centre y = avatar centre + half the label.
    const minX = boxW / 2 + 6,
      maxX = W - boxW / 2 - 6,
      minY = node / 2 + 6,
      maxY = H - node / 2 - label - 6
    let clash = false
    for (let round = 0; round < 90 && n > 1; round++) {
      clash = false
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const dx = seats[j][0] - seats[i][0],
            dy = seats[j][1] - seats[i][1]
          const ox = boxW + 16 - Math.abs(dx),
            oy = boxH + 16 - Math.abs(dy)
          if (ox <= 0 || oy <= 0) continue
          clash = true
          if (ox < oy * 1.4) {
            const push = (ox / 2) * (dx < 0 ? -1 : 1)
            seats[i][0] -= push
            seats[j][0] += push
          } else {
            const push = (oy / 2) * (dy < 0 ? -1 : 1)
            seats[i][1] -= push
            seats[j][1] += push
          }
        }
        // Keep the core and its spokes clear.
        const dx = seats[i][0] - cx,
          dy = seats[i][1] + label / 2 - cy
        const ox = boxW / 2 + core / 2 + 30 - Math.abs(dx),
          oy = boxH / 2 + core / 2 + 30 - Math.abs(dy)
        if (ox > 0 && oy > 0) {
          clash = true
          if (ox < oy * 1.4) seats[i][0] += ox * (dx < 0 ? -1 : 1)
          else seats[i][1] += oy * (dy < 0 ? -1 : 1)
        }
        seats[i][0] = Math.min(maxX, Math.max(minX, seats[i][0]))
        seats[i][1] = Math.min(maxY, Math.max(minY, seats[i][1]))
      }
      if (!clash) break
    }
    if (!clash || node <= 40) break
    node *= 0.88
  }
  stage.style.setProperty('--node', node + 'px')
  const points = new Map<string, [number, number]>()
  nodes.forEach((row) => {
    const [x, y] = seats[ids.indexOf(row.dataset.member!)]
    // Someone new appears on their own seat instead of sliding in from the corner.
    const fresh = !row.style.getPropertyValue('--x')
    if (fresh) row.style.transition = 'none'
    row.style.setProperty('--x', x.toFixed(1) + 'px')
    row.style.setProperty('--y', y.toFixed(1) + 'px')
    row.style.setProperty('--box-w', Math.round(Math.max(node + 32, 150)) + 'px')
    row.classList.toggle('edge-right', x > W * 0.62)
    row.classList.toggle('edge-left', x < W * 0.38)
    points.set(row.dataset.member!, [x, y])
    if (fresh) {
      void row.offsetWidth
      row.style.transition = ''
    }
  })
  const R = Earth.radius(W, H)
  const svg = $('orbitLinks')
  spokeNode = node
  seatOf.clear()
  for (const [id, [x, y]] of n > 1 ? points : []) {
    seatOf.set(id, [x, y])
    let line = links.get(id)
    if (!line) {
      line = document.createElementNS(SVG, 'path')
      line.style.setProperty('--hue', rows.get(id)?.style.getPropertyValue('--hue') || '30')
      links.set(id, line)
      svg.append(line)
    }
    // Until the Earth places this person on a node, aim the spoke at the planet's rim.
    if (!line.hasAttribute('d')) {
      const d = Math.hypot(cx - x, cy - y) || 1
      spoke(id, x + ((cx - x) / d) * (d - R), y + ((cy - y) / d) * (d - R))
    }
    spoke(id)
  }
  for (const [id, line] of links)
    if (n < 2 || !points.has(id)) {
      line.remove()
      links.delete(id)
      ends.delete(id)
    }
  updatePings()
  // While a screen is shown the planet is out of sight: it stops drawing.
  if (n > 1 && !$('call').hasAttribute('data-share')) earth.start()
  else earth.stop()
}
// Call bar: how long you have been in the room, who is here and the room's average ping.
let callSince = 0
function paintMicBars() {
  const own = room && !room.voice.muted ? room.voice.level : 0
  // What you hear: the loudest person in the room right now, silent while deafened.
  let heard = 0
  if (room && !localAudio.deaf)
    for (const id of rows.keys())
      if (id !== room.self.id) heard = Math.max(heard, room.peers.get(id)?.level() || fakeLevel(id))
  paintWave($('dockMute').querySelector<HTMLElement>('.mic-bars')!, own)
  paintWave($('hearBars'), heard)
}
function paintWave(bars: HTMLElement, level: number) {
  const talking = level >= 3
  if (bars.classList.contains('talking') !== talking) bars.classList.toggle('talking', talking)
  // Louder speech makes taller waves; the value is eased so the crest does not flicker.
  const last = Number(bars.dataset.amp || 0)
  const next = talking ? last + (Math.min(1, level / 55) - last) * 0.45 : 0
  bars.dataset.amp = next.toFixed(2)
  bars.style.setProperty('--amp', bars.dataset.amp)
}
function people(n: number) {
  const tail = n % 100 >= 11 && n % 100 <= 14 ? 'участников' : ['участников', 'участник', 'участника', 'участника', 'участника'][n % 10] || 'участников'
  return n + ' ' + tail
}
function clockText() {
  const seconds = callSince ? Math.floor((Date.now() - callSince) / 1000) : 0
  const h = Math.floor(seconds / 3600),
    m = Math.floor(seconds / 60) % 60,
    sec = String(seconds % 60).padStart(2, '0')
  return h ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec
}
function updateSession() {
  const clock = clockText()
  label('callClock', clock)
  const tabClock = document.querySelector('.room-link[aria-pressed=true] .room-time:not(.is-leaving)')
  if (tabClock && tabClock.textContent !== clock) tabClock.textContent = clock
  label('callPeople', String(rows.size))
  $('callPeople').setAttribute('aria-label', people(rows.size))
  // Your own ping: a guest sees the round trip to the room owner, who keeps the room
  // together; the owner has no hop to anyone in particular and sees 0.
  const r = room
  const info = $('pingInfo')
  const own = !r ? undefined : r.owner === r.self.id ? 0 : pingSmooth.get(r.owner)
  info.hidden = own === undefined
  if (own === undefined) return
  info.dataset.grade = pingGrade(own)
  rollDigits($('avgPing'), String(Math.min(999, Math.round(own))))
}
function pingGrade(ms: number | undefined) {
  return ms === undefined ? 'wait' : ms < 40 ? 'ideal' : ms < 80 ? 'good' : ms < 150 ? 'fair' : ms < 250 ? 'slow' : 'poor'
}
// Screen sharing: the button in the call bar starts or stops it, its chevron holds the choices.
let screenShare: Screen | undefined
const shareKey = 'mira.share'
function shareOptions(): ShareOptions {
  let o: Partial<ShareOptions> = {}
  try {
    o = JSON.parse(localStorage.getItem(shareKey) || '{}')
  } catch {}
  return {
    size: o.size === '1080' || o.size === '720' ? o.size : 'native',
    rate: o.rate === '60' || o.rate === '30' ? o.rate : 'native',
    sound: o.sound !== false,
  }
}
function paintShareMenu() {
  const o = shareOptions()
  for (const seg of $('shareMenu').querySelectorAll<HTMLElement>('.share-seg'))
    for (const b of seg.querySelectorAll('button'))
      b.setAttribute('aria-checked', String(b.dataset.value === o[seg.dataset.key as 'size' | 'rate']))
  input('shareSound').checked = o.sound
}
function openShareMenu(open: boolean) {
  if (open) {
    closeDeviceMenu()
    paintShareMenu()
  }
  $('shareMore').setAttribute('aria-expanded', String(open))
  show('shareMenu', open)
}
async function toggleShare() {
  const s = screenShare
  if (!s) return
  if (s.sharing) return s.stop()
  try {
    await s.start(shareOptions())
  } catch (e) {
    // Closing the window picker is not an error.
    if (e instanceof DOMException && e.name === 'NotAllowedError') return
    throw new Error('Не удалось показать экран')
  }
}
function paintShare() {
  const s = screenShare
  const on = !!s?.root
  const call = $('call')
  if (call.hasAttribute('data-share') !== on) call.toggleAttribute('data-share', on)
  show('shareView', on)
  const frame = $('shareFrame')
  if (s && s.video.parentElement !== frame) frame.prepend(s.video)
  const mine = !!s?.sharing
  const button = $<HTMLButtonElement>('dockShare')
  button.setAttribute('aria-pressed', String(mine))
  button.setAttribute('aria-label', mine ? 'Остановить показ экрана' : 'Показать экран')
  const who = s?.busy ? nameOf(s.root, room?.roster.find((m) => m.id === s.root)?.name || 'Участник') : ''
  button.disabled = !!who
  button.title = who ? who + ' показывает экран' : ''
  label('shareGoText', mine ? 'Остановить показ' : 'Показать экран')
  $<HTMLButtonElement>('shareGo').disabled = !!who
  if (!s || !on) return
  // For tests: how far the picture travelled to reach here, and to how many it is passed on.
  $('shareView').dataset.hops = String(s.hops)
  $('shareView').dataset.fanout = String(s.fanout)
  $('shareView').dataset.codec = s.cfg?.codec ?? ''
  $('shareView').dataset.rate = String(s.rate)
  $('shareView').dataset.heard = String(s.heard)
  label('shareWhoText', mine ? 'Ваш экран' : who + ' показывает экран')
  const cfg = s.cfg
  label('shareQuality', cfg ? `${cfg.w}×${cfg.h} · ${s.fps} к/с` : 'Подключение…')
  if (cfg) frame.style.setProperty('--aspect', cfg.w + ' / ' + cfg.h)
  show('shareSoundToggle', !mine)
  $('shareSoundToggle').setAttribute('aria-pressed', String(!s.video.muted))
  const sink = s.video as HTMLVideoElement & { sinkId?: string; setSinkId?: (id: string) => Promise<void> }
  const output = room?.prefs.output ?? prefs.output
  if (!mine && sink.setSinkId && sink.sinkId !== output) void sink.setSinkId(output).catch(() => {})
}
// Device picker in the call bar: the same lists as in settings, saved the same way.
let menuFor: 'input' | 'output' | undefined
function closeDeviceMenu() {
  if (!menuFor) return
  $(menuFor === 'input' ? 'micMore' : 'outMore').setAttribute('aria-expanded', 'false')
  menuFor = undefined
  show('deviceMenu', false)
}
async function openDeviceMenu(kind: 'input' | 'output') {
  if (menuFor === kind) return closeDeviceMenu()
  closeDeviceMenu()
  openShareMenu(false)
  menuFor = kind
  const trigger = $(kind === 'input' ? 'micMore' : 'outMore')
  trigger.setAttribute('aria-expanded', 'true')
  // The list opens at once from the devices already known; a fresh scan fills it in after.
  if ($<HTMLSelectElement>(kind).options.length) paintDeviceMenu(kind)
  await devices()
  if (menuFor === kind) paintDeviceMenu(kind)
}
function paintDeviceMenu(kind: 'input' | 'output') {
  const menu = $('deviceMenu')
  const current = room?.prefs[kind] ?? prefs[kind]
  const options = [...$<HTMLSelectElement>(kind).options]
  const signature = kind + options.map((o) => o.value + o.textContent).join() + current
  if (!menu.hidden && menu.dataset.signature === signature) return
  menu.dataset.signature = signature
  const items = options.map((option) => {
    const item = el('button', '') as HTMLButtonElement
    item.type = 'button'
    item.setAttribute('role', 'menuitemradio')
    item.setAttribute('aria-checked', String(option.value === current))
    item.dataset.value = option.value
    item.append(el('i', '', 'radio'), el('span', option.textContent || ''))
    item.onclick = () => void chooseDevice(kind, option.value).catch(reportError)
    return item
  })
  // Just the devices: no title and no settings shortcut.
  const list = el('div', '', 'device-list')
  list.append(...items)
  menu.setAttribute('aria-label', kind === 'input' ? 'Микрофон' : 'Вывод звука')
  menu.replaceChildren(list)
  show('deviceMenu', true)
}
async function chooseDevice(kind: 'input' | 'output', value: string) {
  // The list stays open: the choice is marked at once and the menu closes only on the
  // chevron or a click elsewhere.
  const items = [...$('deviceMenu').querySelectorAll<HTMLElement>('[role=menuitemradio]')]
  for (const item of items) item.setAttribute('aria-checked', String(item.dataset.value === value))
  await fillSettings()
  $<HTMLSelectElement>(kind).value = value
  await savePrefs()
}
// Round-trip time to each participant, refreshed with the once-a-second media statistics.
// The figure is smoothed and holds still through small jitter; a real change counts over softly.
const pingSmooth = new Map<string, number>()
function updatePings() {
  for (const [id, ping] of pings) {
    const peer = room?.peers.get(id)
    const ms = peer ? peer.metrics.rtt : isFake(id) ? fakePing(id) : undefined
    const grade = pingGrade(ms)
    if (ping.dataset.grade !== grade) ping.dataset.grade = grade
    const value = ping.firstElementChild as HTMLElement
    if (ms === undefined) {
      pingSmooth.delete(id)
      countTo(value, undefined)
      continue
    }
    const last = pingSmooth.get(id)
    const next = last === undefined ? ms : last + (ms - last) * 0.3
    pingSmooth.set(id, next)
    countTo(value, Math.min(999, Math.round(next)))
  }
  for (const id of pingSmooth.keys()) if (!pings.has(id)) pingSmooth.delete(id)
}
// The figure under a name counts from its old value to the new one with a slow ease, without any
// flash; a change of a couple of milliseconds is not worth moving the eye for.
const counting = new Map<HTMLElement, { from: number; to: number; start: number; shown: number }>()
let countFrame = 0
function countTo(box: HTMLElement, ms: number | undefined) {
  const state = counting.get(box)
  if (ms === undefined) {
    counting.delete(box)
    box.dataset.value = ''
    if (box.textContent !== '···') box.textContent = '···'
    return
  }
  if (!state) {
    counting.set(box, { from: ms, to: ms, start: 0, shown: ms })
    box.textContent = String(ms)
    return
  }
  if (Math.abs(ms - state.to) < Math.max(3, state.to * 0.06)) return
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    Object.assign(state, { from: ms, to: ms, shown: ms })
    box.textContent = String(ms)
    return
  }
  Object.assign(state, { from: state.shown, to: ms, start: performance.now() })
  if (!countFrame) countFrame = requestAnimationFrame(countTick)
}
function countTick(now: number) {
  countFrame = 0
  let busy = false
  for (const [box, s] of counting) {
    if (!box.isConnected) {
      counting.delete(box)
      continue
    }
    if (s.shown === s.to) continue
    const t = Math.min(1, (now - s.start) / 1100),
      k = 1 - Math.pow(1 - t, 3)
    const value = t >= 1 ? s.to : Math.round(s.from + (s.to - s.from) * k)
    if (value !== s.shown) {
      s.shown = value
      box.textContent = String(value)
    }
    if (t < 1) busy = true
    else s.shown = s.to
  }
  if (busy) countFrame = requestAnimationFrame(countTick)
}
function rollDigits(box: HTMLElement, text: string) {
  if (box.dataset.value === text) return
  box.dataset.value = text
  let wheels = [...box.querySelectorAll<HTMLElement>('.wheel')]
  if (wheels.length !== text.length) {
    box.replaceChildren(
      ...[...text].map(() => {
        const wheel = el('span', '', 'wheel')
        wheel.append(el('span', [...'0123456789'].join('\n'), 'reel'))
        return wheel
      }),
    )
    wheels = [...box.querySelectorAll<HTMLElement>('.wheel')]
  }
  wheels.forEach((wheel, i) => wheel.style.setProperty('--d', text[i]))
}
new ResizeObserver(layoutOrbit).observe($('stage'))
// An open participant menu closes on a click anywhere else or on Escape.
function closeMemberMenus(except?: Element | null) {
  for (const menu of document.querySelectorAll<HTMLDetailsElement>('.member-menu[open]'))
    if (menu !== except) menu.open = false
}
document.addEventListener('pointerdown', (event) => {
  const target = event.target as Element
  closeMemberMenus(target.closest?.('.member')?.querySelector('.member-menu'))
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeMemberMenus()
})
function clearCopyFeedback() {
  clearTimeout(copyTimer)
  if (!codeChip.hasAttribute('data-copied')) return
  codeChip.removeAttribute('data-copied')
  const printed = $('roomCodeText').textContent || ''
  codeChip.setAttribute('aria-label', 'Код приглашения ' + printed + '. Нажмите, чтобы скопировать')
}
// Owners and admins rename the room by clicking its title; nobody else gets the affordance.
function editableTitle(on: boolean) {
  const title = $('callTitle')
  if (title.hasAttribute('data-editable') === on) return
  title.toggleAttribute('data-editable', on)
  title.tabIndex = on ? 0 : -1
  if (on) title.setAttribute('aria-label', 'Переименовать комнату ' + (room?.inv.name ?? ''))
  else title.removeAttribute('aria-label')
}
// Invitation codes are typed in groups: XXXX-XXXX-XXXX, upper case, only characters a code can contain.
function formatCodeField(field: HTMLInputElement) {
  const keep = (s: string) => cleanCode(s).replace(/[^2-9A-HJ-NP-Z]/g, '')
  const caret = keep(field.value.slice(0, field.selectionStart ?? field.value.length)).length
  const raw = keep(field.value).slice(0, 12)
  const next = raw ? printCode(raw) : ''
  if (next === field.value) return
  field.value = next
  const at = Math.min(next.length, caret + Math.floor(Math.max(0, caret - 1) / 4))
  if (document.activeElement === field) field.setSelectionRange(at, at)
}
// The invitation field shows the code the way it is written: three groups of four places and a
// caret under the place being typed into. The real field over them takes the keys, pasting and
// Ctrl+A; the editing itself is done here. A click or the arrows put the caret on any place, a
// typed character replaces what is there and moves on, Backspace takes the character back.
const codeSlots: HTMLElement[] = []
let codePos = 0
const codeKeep = (s: string) => cleanCode(s).replace(/[^2-9A-HJ-NP-Z]/g, '')
const codeChars = () => input('quickInvite').value.replace(/-/g, '')
function buildCodeSlots() {
  const box = $('codeSlots')
  for (let g = 0; g < 3; g++) {
    if (g) box.append(el('span', '', 'code-dash'))
    const group = el('span', '', 'code-group')
    for (let i = 0; i < 4; i++) codeSlots.push(group.appendChild(el('span', '', 'code-slot')))
    box.append(group)
  }
}
function codeAllSelected() {
  const field = input('quickInvite')
  return !!field.value && field.selectionStart === 0 && field.selectionEnd === field.value.length
}
function paintCodeSlots() {
  const field = input('quickInvite')
  const chars = codeChars()
  codePos = Math.min(codePos, chars.length)
  const focused = document.activeElement === field
  const all = focused && codeAllSelected()
  const caret = focused && !all && codePos < 12 ? codePos : -1
  const box = field.parentElement!
  box.classList.toggle('is-active', focused || !!chars)
  box.classList.toggle('is-complete', chars.length === 12)
  box.classList.toggle('is-all', all)
  codeSlots.forEach((slot, i) => {
    const ch = chars[i] ?? ''
    if (slot.textContent !== ch) slot.textContent = ch
    slot.classList.toggle('is-filled', !!ch)
    slot.classList.toggle('is-caret', i === caret)
  })
  for (const [g, group] of [...$('codeSlots').querySelectorAll('.code-group')].entries())
    group.classList.toggle('is-current', caret >= 0 && caret >> 2 === g)
}
// Puts the code and caret in place; a whole new code starts the search.
function setCode(chars: string, pos: number) {
  const field = input('quickInvite')
  const before = codeChars()
  chars = chars.slice(0, 12)
  field.value = chars ? printCode(chars) : ''
  codePos = Math.max(0, Math.min(pos, chars.length))
  field.setSelectionRange(field.value.length, field.value.length)
  paintCodeSlots()
  if (chars !== before && validCode(chars)) $<HTMLFormElement>('quickJoin').requestSubmit()
}
function codeCaretToEnd() {
  const field = input('quickInvite')
  const end = field.value.length
  if (!codeAllSelected() && (field.selectionStart !== end || field.selectionEnd !== end)) field.setSelectionRange(end, end)
  paintCodeSlots()
}
function finishRename(accept: boolean, keepOpenOnError = false) {
  const current = renamingRoom
  if (!current) return
  if (accept && current === room && current.manages) {
    try {
      current.rename(renameField.value.trim())
    } catch (e) {
      if (keepOpenOnError) {
        label('renameError', message(e))
        show('renameError', true)
        renameField.setAttribute('aria-invalid', 'true')
        return
      }
      warn(message(e))
    }
  }
  renamingRoom = undefined
  show('renameName', false)
  show('callTitle', true)
  show('renameError', false)
  renameField.removeAttribute('aria-invalid')
}
function diagnostics() {
  const r = room,
    logOpen = !!document.querySelector<HTMLDetailsElement>('#netLog')?.open
  $('summary').replaceChildren(el('h2', r ? r.inv.name : 'Вне комнаты'))
  if (r?.bus) {
    $('summary').append(
      el(
        'p',
        'Подключено узлов сигнализации: ' +
          r.bus.openCount +
          ' · LAN: ' +
          (r.bus.localActive ? 'включено' : 'выключено'),
      ),
      el('p', r.bus.message),
    )
  }
  if (native) {
    if (!memBusy && Date.now() - memAt > 5000) {
      memBusy = true
      memAt = Date.now()
      void host<{ mib: number; cpu: number | null }>('resources')
        .then((v) => {
          mem = v.mib + ' МиБ · CPU ' + (v.cpu === null ? '—' : v.cpu.toFixed(1) + ' %')
          if (view === 'diagnostics') diagnostics()
        })
        .catch(() => {})
        .finally(() => (memBusy = false))
    }
    $('summary').append(el('p', 'Процессы приложения: ' + mem))
  }
  if (r?.events.length) {
    const events = el('details', '', 'event-log') as HTMLDetailsElement
    events.open = logOpen
    events.id = 'netLog'
    events.append(el('summary', 'События текущего сеанса'))
    const names: Record<string, string> = {
      discovery: 'Узлы сигнализации',
      media: 'Медиамаршрут',
      members: 'Участники',
    }
    for (const item of r.events.slice(-12))
      events.append(
        el(
          'p',
          new Date(item.at).toLocaleTimeString() + ' · ' + names[item.event] + ' · ' + item.value,
        ),
      )
    $('summary').append(events)
  }
  $('routes').replaceChildren()
  show('retry', !!r?.bus)
  if (!r) return
  const fmt = (x: number | undefined, unit: string) =>
    x === undefined ? '—' : x.toFixed(1) + ' ' + unit
  for (const [id, p] of r.peers) {
    const panel = el('div', '', 'panel'),
      m = p.metrics
    panel.dataset.route = m.route
    panel.dataset.received = String(m.received)
    panel.dataset.codec = m.codec
    panel.append(el('h2', r.roster.find((x) => x.id === id)?.name || ''))
    const grid = el('div', '', 'metrics')
    for (const [k, v] of [
      ['Маршрут', m.route],
      ['Транспорт', m.transport],
      ['RTT', fmt(m.rtt, 'мс')],
      ['Jitter', fmt(m.jitter, 'мс')],
      ['Потери', fmt(m.loss, '%')],
      ['Отправка', fmt(m.rate, 'кбит/с')],
      ['Предел Opus', p.bitrateCap ? p.bitrateCap / 1000 + ' кбит/с' : '—'],
      ['Принято RTP', String(m.received)],
      ['Кодек', m.codec],
    ]) {
      const cell = el('span', k)
      cell.append(el('b', v))
      grid.append(cell)
    }
    panel.append(
      grid,
      el(
        'p',
        'ICE: ' +
          p.pc.iceConnectionState +
          ' · DTLS/WebRTC: ' +
          p.pc.connectionState +
          ' · Попытки восстановления: ' +
          p.attempt,
      ),
    )
    if (p.error) panel.append(el('p', p.error))
    $('routes').append(panel)
  }
}
const lines = (id: string) =>
  val(id)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
// Windows labels carry USB ids such as "(35bb:0101)"; people only need the device name.
function deviceName(label: string) {
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)/gi, '').trim()
}
async function devices(inputId = prefs.input, outputId = prefs.output) {
  const all = await navigator.mediaDevices.enumerateDevices()
  for (const [id, kind, selected] of [
    ['input', 'audioinput', inputId],
    ['output', 'audiooutput', outputId],
  ]) {
    const sel = $<HTMLSelectElement>(id)
    for (const option of [...sel.options]) option.remove()
    sel.add(new Option('По умолчанию', ''))
    for (const [i, d] of all
      .filter((x) => x.kind === kind && x.deviceId && x.deviceId !== 'default')
      .entries())
      sel.add(new Option(deviceName(d.label) || 'Устройство ' + (i + 1), d.deviceId))
    sel.value = selected
    if (sel.selectedIndex < 0) sel.selectedIndex = 0
  }
}
function paintRange(range: HTMLInputElement) {
  const min = Number(range.min), max = Number(range.max)
  range.style.setProperty('--range-progress', (100 * (range.valueAsNumber - min) / (max - min)) + '%')
}
function updateSettingsRanges() {
  paintRange(input('volume'))
  label('volumeReadout', val('volume') + '%')
  if (playUrl) {
    const { output, volume } = audioPrefs()
    monitorTo(output, volume)
  }
}
function paintTheme(theme: Theme) {
  document.body.dataset.theme = theme
}
function selectedTheme() {
  return themeValue($('themeSettings').querySelector<HTMLInputElement>('input[name=theme]:checked')?.value)
}
async function fillSettings() {
  label('settingHint', room ? 'Сетевые параметры можно изменить после выхода из комнаты.' : '')
  show('settingHint', !!room)
  show('settingsSaveStatus', false)
  // Network details are for people who run their own nodes: developer mode only.
  show('networkSettings', !!prefs.dev)
  for (const id of ['ns', 'agc', 'lan'] as const) input(id).checked = prefs[id]
  input('history').checked = !!prefs.history
  input('history').disabled = !!room
  $('themeSettings').querySelector<HTMLInputElement>(`[value="${prefs.theme}"]`)!.checked = true
  input('volume').value = String(Math.round(prefs.volume * 100))
  updateSettingsRanges()
  for (const id of ['nodes', 'stun'] as const) input(id).value = prefs[id].join('\n')
  for (const id of ['nodes', 'stun', 'lan']) input(id).disabled = !!room
  await devices()
}
function audioPrefs() {
  return {
    input: val('input'),
    output: val('output'),
    volume: Number(val('volume')) / 100,
    ns: input('ns').checked,
    agc: input('agc').checked,
    ptt: false,
    pttKey: 0,
  }
}
async function savePrefs() {
  const audio = audioPrefs()
  const newPrefs = {
    ...prefs,
    ...audio,
    lan: input('lan').checked,
    nodes: lines('nodes').map(endpoint),
    stun: stunUrls(lines('stun')),
    theme: selectedTheme(),
  }
  if (newPrefs.nodes.length > 5) throw Error('Можно задать до пяти узлов сигнализации')
  if (room) {
    const r = room
    if (audio.input !== r.prefs.input || audio.ns !== r.prefs.ns || audio.agc !== r.prefs.agc) {
      const replacement = new Voice({ ...r.prefs, ...audio })
      replacement.muted = true
      await replacement.start()
      if (r.ended) {
        replacement.stop()
        throw Error('Комната закрыта')
      }
      try {
        await Promise.all(
          [...r.peers.values()].map((p) =>
            p.pc
              .getSenders()
              .find((x) => x.track?.kind === 'audio')!
              .replaceTrack(replacement.stream!.getAudioTracks()[0]),
          ),
        )
      } catch (e) {
        await Promise.allSettled(
          [...r.peers.values()].map((p) =>
            p.pc
              .getSenders()
              .find((x) => x.track?.kind === 'audio')!
              .replaceTrack(r.voice.stream!.getAudioTracks()[0]),
          ),
        )
        replacement.stop()
        throw e
      }
      r.voice.stop()
      replacement.muted = r.voice.muted
      r.voice = replacement
    }
    Object.assign(r.prefs, audio)
    r.voice.prefs = r.prefs
    r.voice.update()
    for (const p of r.peers.values()) p.playback()
  }
  Object.assign(newPrefs, { history: input('history').checked })
  await save(newPrefs)
  prefs = newPrefs
  if (view !== 'settings') paintTheme(prefs.theme)
  directory.configure(prefs)
  await Promise.all([...saved.values()].map((item) => directory.watch(item.inv)))
  render()
}
// Settings save themselves: every change is applied at once, saves never overlap, and a
// burst of changes (a dragged slider) ends in one write. Only a problem is ever shown.
let saving = Promise.resolve()
let saveTimer: ReturnType<typeof setTimeout> | undefined
function autosave(delay = 0) {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    const revision = settingsRevision
    saving = saving
      .then(async () => {
        if (revision !== settingsRevision) return
        await savePrefs()
        if (revision === settingsRevision) show('settingsSaveStatus', false)
      })
      .catch((e) => {
        label('settingsSaveStatus', message(e))
        show('settingsSaveStatus', true)
      })
    document.body.dataset.saving = ''
    void saving.finally(() => {
      if (revision === settingsRevision) delete document.body.dataset.saving
    })
  }, delay)
}
function submit(id: string, fn: () => Promise<void>) {
  $(id).addEventListener('submit', async (e) => {
    e.preventDefault()
    try {
      warn('')
      await fn()
    } catch (err) {
      warn(message(err))
    }
  })
}
async function init() {
  ;[prefs, sk] = await Promise.all([settings(), identity()])
  paintTheme(prefs.theme)
  let missingRoom = false
  saved = await loadRooms(getPublicKey(sk), () => {
    missingRoom = true
  })
  directory = new RoomDirectory(sk, prefs, renderLibrary)
  for (const item of saved.values()) void directory.watch(item.inv).catch(reportError)
  // The brand leads home; the room you are in keeps going in the background.
  action('homeNav', () => tab('lobby'))
  action('addRoom', () => enter(true))
  action('removeRoom', () => {
    const id = menuRoom
    closeRoomMenu()
    if (id) void removeRoom(id).catch(reportError)
  })
  $('roomList').addEventListener('contextmenu', (e) => {
    const link = (e.target as HTMLElement).closest<HTMLElement>('.room-link')
    if (!link?.dataset.room) return
    e.preventDefault()
    const box = link.getBoundingClientRect()
    // The keyboard menu key opens it under the tab; a right click opens it at the pointer.
    const keyboard = e.button !== 2 || (!e.clientX && !e.clientY)
    openRoomMenu(link.dataset.room, keyboard ? box.left : e.clientX, keyboard ? box.bottom + 6 : e.clientY)
  })
  document.addEventListener('pointerdown', (e) => {
    if (!(e.target as HTMLElement).closest?.('#roomMenu')) closeRoomMenu()
  })
  window.addEventListener('blur', closeRoomMenu)
  window.addEventListener('resize', closeRoomMenu)
  $('roomMenu').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') return
    e.preventDefault()
    const id = menuRoom
    closeRoomMenu()
    document.querySelector<HTMLElement>(`.room-link[data-room="${CSS.escape(id)}"]`)?.focus()
  })
  // Diagnostics has no button any more: Ctrl+Alt+D opens and closes it.
  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || !e.altKey || e.shiftKey || e.code !== 'KeyD') return
    e.preventDefault()
    tab(view === 'diagnostics' ? under() : 'diagnostics')
  })
  action('settingsNav', () => tab(view === 'settings' ? under() : 'settings'))
  $('prefsForm').addEventListener('submit', (e) => e.preventDefault())
  // Sliders save shortly after they stop moving; everything else saves when it changes
  // (text fields once they lose focus).
  $('prefsForm').addEventListener('input', (e) => {
    settingsRevision++
    const target = e.target as HTMLInputElement
    if (target.type === 'range') {
      updateSettingsRanges()
      autosave(250)
    }
  })
  $('prefsForm').addEventListener('change', (e) => {
    if ((e.target as HTMLInputElement).type === 'range') return
    settingsRevision++
    autosave()
  })
  for (const id of ['input', 'ns', 'agc']) $(id).addEventListener('change', stopTest)
  $('output').addEventListener('change', () => {
    if (playUrl) monitorTo(val('output'), audioPrefs().volume)
  })
  $('themeSettings').addEventListener('input', () => paintTheme(selectedTheme()))
  action('testMic', async () => {
    // A click while recording ends it early and plays it back; any other click stops the test.
    if (recorder?.state === 'recording') {
      recorder.stop()
      return
    }
    if (mic || playUrl) {
      stopTest()
      return
    }
    const run = ++testRun
    const test = new Voice({ ...prefs, ...audioPrefs() })
    mic = test
    label('testMicLabel', 'Подключаем…')
    test.onlevel = () => {
      if (mic === test && recorder) setMicLevel(test.level)
    }
    try {
      await test.start()
      if (run !== testRun) {
        test.stop()
        return
      }
      const chunks: Blob[] = []
      const rec = new MediaRecorder(test.stream!, { mimeType: 'audio/webm;codecs=opus' })
      recorder = rec
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data)
      const started = performance.now()
      rec.onstop = () => {
        if (run !== testRun) return
        const seconds = Math.max(0.3, (performance.now() - started) / 1000)
        void playRecording(new Blob(chunks, { type: rec.mimeType }), seconds, run).catch((e) => {
          if (run === testRun) stopTest()
          reportError(e)
        })
      }
      rec.start()
      micTile().classList.add('is-testing')
      const countdown = () => {
        const left = Math.max(0, Math.ceil(RECORD_SECONDS - (performance.now() - started) / 1000))
        label('testMicLabel', 'Остановить запись · ' + left)
        if (!left && rec.state === 'recording') rec.stop()
      }
      countdown()
      recordTick = setInterval(countdown, 200)
      await devices(test.prefs.input, test.prefs.output)
    } catch (e) {
      if (run === testRun) {
        stopTest()
        throw e
      }
    }
  })
  async function playRecording(blob: Blob, seconds: number, run: number) {
    clearInterval(recordTick)
    recorder = undefined
    mic?.stop()
    mic = undefined
    playUrl = URL.createObjectURL(blob)
    monitor.srcObject = null
    monitor.src = playUrl
    const { output, volume } = audioPrefs()
    monitorTo(output, volume)
    const tile = micTile()
    tile.classList.remove('is-testing')
    tile.classList.add('is-playing')
    label('testMicLabel', 'Остановить прослушивание')
    setMicLevel(0)
    // Recorded WebM has no duration of its own, so progress uses the measured recording time.
    const progress = () => {
      if (run !== testRun) return
      setMicLevel(Math.min(100, (100 * monitor.currentTime) / seconds))
      playFrame = requestAnimationFrame(progress)
    }
    monitor.onended = () => {
      if (run === testRun) stopTest()
    }
    await monitor.play()
    progress()
  }
  const toggleAudio = (control: (typeof audioControls)[number]) => {
    const { key, object, shortcut } = control
    localAudio[key] = !localAudio[key]
    cue(key === 'muted' ? (localAudio.muted ? 'mute' : 'unmute') : localAudio.deaf ? 'deafen' : 'undeafen')
    for (const button of document.querySelectorAll<HTMLElement>(`[data-audio="${key}"]`)) {
      // The icon never moves or scales; only colour and the slash change (see .audio-off).
      button.setAttribute('aria-pressed', String(localAudio[key]))
    }
    room?.setAudio(localAudio)
  }
  for (const control of audioControls)
    for (const button of document.querySelectorAll<HTMLElement>(`[data-audio="${control.key}"]`))
      button.addEventListener('click', () => toggleAudio(control))
  $('micMore').onclick = () => void openDeviceMenu('input').catch(reportError)
  $('outMore').onclick = () => void openDeviceMenu('output').catch(reportError)
  $('presenceButton').addEventListener('click', () => presenceMenu($('presenceMenu').hidden))
  $('photoButton').addEventListener('click', () => $<HTMLInputElement>('photoFile').click())
  $('photoFile').addEventListener('change', () => {
    const field = $<HTMLInputElement>('photoFile'),
      file = field.files?.[0]
    field.value = ''
    if (file) void photoFrom(file).then((url) => saveProfile(prefs.nick || '', url)).catch(reportError)
  })
  $('nickButton').addEventListener('click', () => editNick(true))
  $('nickField').addEventListener('input', fitNick)
  $('nickField').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') editNick(false, true)
    else if (e.key === 'Escape') {
      e.stopPropagation()
      editNick(false)
    }
  })
  $('nickField').addEventListener('blur', () => editNick(false, true))
  $('presenceMenu').addEventListener('click', (e) => {
    const choice = (e.target as Element).closest<HTMLElement>('button[data-presence]')?.dataset.presence
    if (!choice) return
    prefs = { ...prefs, presence: presenceValue(choice) }
    paintPresence()
    presenceMenu(false)
    void save(prefs).catch((err) => warn(message(err)))
  })
  document.addEventListener('pointerdown', (e) => {
    if (!$('presenceMenu').hidden && !(e.target as Element).closest('#presenceMenu, #presenceButton')) presenceMenu(false)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('presenceMenu').hidden) presenceMenu(false)
  })
  document.addEventListener('pointerdown', (e) => {
    if (menuFor && !(e.target as Element).closest('#deviceMenu, .split-more')) closeDeviceMenu()
    if (!$('shareMenu').hidden && !(e.target as Element).closest('#shareMenu, #shareMore')) openShareMenu(false)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menuFor) closeDeviceMenu()
    if (e.key === 'Escape') openShareMenu(false)
  })
  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.repeat) return
    const control = audioControls.find((c) => e.code === c.code)
    if (!control) return
    e.preventDefault()
    toggleAudio(control)
  })
  action('startCreate', () => enter(true))
  action('addFake', toggleFake)
  label('appVersion', 'Mira ' + __APP_VERSION__)
  let devClicks: number[] = []
  let devTimer: ReturnType<typeof setTimeout> | undefined
  $('appVersion').addEventListener('click', () => {
    const now = Date.now()
    devClicks = [...devClicks.filter((t) => now - t < 2000), now]
    if (devClicks.length < 5) return
    devClicks = []
    prefs = { ...prefs, dev: !prefs.dev }
    show('networkSettings', !!prefs.dev)
    if (!prefs.dev) $<HTMLDetailsElement>('networkSettings').open = false
    void save(prefs).catch(reportError)
    // Leaving developer mode takes the test participants away with it.
    if (!prefs.dev && fakes.length) {
      fakes.length = 0
      label('addFake', '+ Тестовый участник')
      fakeChatter()
    }
    const line = $('appVersion')
    line.classList.add('is-said')
    label('appVersion', prefs.dev ? 'Режим разработчика включён' : 'Режим разработчика выключен')
    clearTimeout(devTimer)
    devTimer = setTimeout(() => {
      line.classList.remove('is-said')
      label('appVersion', 'Mira ' + __APP_VERSION__)
    }, 1800)
    if (room) render()
  })
  // Chat: Enter anywhere in the call opens it, and it stays open until you close it. In the field
  // Enter sends, Shift+Enter starts a new line, and Enter on an empty field or Escape closes it.
  // The field grows with its text.
  action('dockChat', () => openChat(!chatOpen))
  action('dockShare', () => {
    openShareMenu(false)
    return toggleShare()
  })
  action('shareMore', () => openShareMenu($('shareMenu').hidden))
  action('shareGo', () => {
    openShareMenu(false)
    return toggleShare()
  })
  $('shareMenu').addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('.share-seg button')
    const key = b?.parentElement?.dataset.key
    if (!b || !key) return
    localStorage.setItem(shareKey, JSON.stringify({ ...shareOptions(), [key]: b.dataset.value }))
    paintShareMenu()
  })
  input('shareSound').addEventListener('change', () => {
    localStorage.setItem(shareKey, JSON.stringify({ ...shareOptions(), sound: input('shareSound').checked }))
  })
  action('shareSoundToggle', () => {
    if (!screenShare) return
    screenShare.video.muted = !screenShare.video.muted
    paintShare()
  })
  const fullScreen = () =>
    document.fullscreenElement ? document.exitFullscreen() : $('shareFrame').requestFullscreen()
  action('shareFull', fullScreen)
  $('shareFrame').addEventListener('dblclick', () => void fullScreen().catch(() => {}))
  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault()
    const text = input('chatInput').value.trim()
    if (!text) return openChat(false)
    room?.say(text)
    input('chatInput').value = ''
    fitChatInput()
  })
  input('chatInput').addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      openChat(false)
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault()
      $<HTMLFormElement>('chatForm').requestSubmit()
    }
  })
  input('chatInput').addEventListener('input', fitChatInput)
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.repeat || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return
    if (e.defaultPrevented || view !== 'call' || !room?.admitted) return
    // Checked against where focus is now: a handler before this one may already have moved it
    // (Enter on the room title opens the rename field).
    const target = (document.activeElement ?? document.body) as Element
    // Anything focused keeps its own Enter (fields, menus, the editable room title), except a
    // button that was just clicked with the mouse: there Enter means the chat, not a second press.
    const button = target.closest?.('button, a, summary')
    if (target !== document.body && (!button || keyboardFocus || button.closest('dialog, [role=menu]'))) return
    // Open already, Enter just puts you back in the field.
    e.preventDefault()
    openChat(true)
  })
  // The chat stays open while you click around the call; only you close it (the chat button,
  // Escape in the field, or Enter on an empty field).
  // Text selected in the chat clears on a click anywhere off the message text: the rest of the
  // app is not selectable, so the browser would otherwise leave the highlight in place.
  document.addEventListener('pointerdown', (e) => {
    keyboardFocus = false
    const picked = getSelection()
    if (e.button !== 0 || !picked?.rangeCount || (e.target as Element).closest?.('.chat-text')) return
    if ($('chatFeed').contains(picked.anchorNode)) picked.removeAllRanges()
  })
  // Links open in the browser; text can be selected and copied with Ctrl+C. Typing after a
  // click in the feed goes straight back into the field.
  window.addEventListener('keydown', (e) => {
    if (!chatOpen || e.ctrlKey || e.altKey || e.metaKey || e.key.length !== 1) return
    if (document.activeElement === document.body || $('chatFeed').contains(document.activeElement)) input('chatInput').focus({ preventScroll: true })
  })
  $('chatFeed').addEventListener('click', (e) => {
    const link = (e.target as Element).closest<HTMLAnchorElement>('a.chat-link')
    if (!link) return
    e.preventDefault()
    openLink(link.href)
  })
  $('chatFeed').addEventListener('auxclick', (e) => {
    if ((e.target as Element).closest('a.chat-link')) e.preventDefault()
  })
  // A right click on a link copies it; the copy button copies the whole block.
  $('chatFeed').addEventListener('contextmenu', (e) => {
    const link = (e.target as Element).closest<HTMLAnchorElement>('a.chat-link')
    e.preventDefault()
    if (!link) return
    void copyText(link.href)
      .then(() => {
        link.classList.remove('is-copied')
        void link.offsetWidth
        link.classList.add('is-copied')
        setTimeout(() => link.classList.remove('is-copied'), 1500)
      })
      .catch(reportError)
  })
  $('chatFeed').addEventListener('click', (e) => {
    const copy = (e.target as Element).closest<HTMLElement>('.chat-copy')
    if (!copy) return
    const lines = [...copy.closest('.chat-msg')!.querySelectorAll('.chat-text')].map((p) => p.textContent)
    void copyText(lines.join('\n'))
      .then(() => {
        // The icon turns into a tick for a moment, then the tick melts straight back into the icon.
        clearTimeout(Number(copy.dataset.timer))
        copy.classList.add('is-done')
        input('chatInput').focus({ preventScroll: true })
        copy.dataset.timer = String(setTimeout(() => copy.classList.remove('is-done'), 900))
      })
      .catch(reportError)
  })
  // A vertical wheel scrolls the room tabs sideways.
  $('roomList').addEventListener(
    'wheel',
    (e) => {
      const list = $('roomList')
      if (!e.deltaY || list.scrollWidth <= list.clientWidth) return
      e.preventDefault()
      list.scrollLeft += e.deltaY
    },
    { passive: false },
  )
  submit('quickJoin', async () => {
    const value = val('quickInvite')
    if (!value) {
      input('quickInvite').focus()
      return
    }
    await enter(false, undefined, value)
  })
  // Escape while a code is being looked up stops the search.
  input('quickInvite').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && inviteLookup) inviteLookup.abort()
  })
  const closeSheet = () => tab(under())
  for (const button of document.querySelectorAll<HTMLElement>('[data-close-sheet]'))
    button.addEventListener('click', closeSheet)
  $('scrim').addEventListener('click', closeSheet)
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || (view !== 'settings' && view !== 'diagnostics')) return
    // Escape first closes an open dropdown or dialog; only a second press closes the sheet.
    if (document.querySelector('dialog[open]') || (e.target as HTMLElement).closest?.('select')) return
    closeSheet()
  })
  action('leaveRoom', async () => {
    const current = room
    if (!current) return
    const button = $<HTMLButtonElement>('leaveRoom')
    button.disabled = true
    try {
      await toggleRoom(current.inv.room)
    } finally {
      button.disabled = false
    }
  })
  const startRename = () => {
    if (!room?.manages || busy || renamingRoom) return
    renamingRoom = room
    renameField.value = room.inv.name
    show('callTitle', false)
    show('renameName', true)
    renameField.focus({ preventScroll: true })
    renameField.select()
  }
  $('callTitle').addEventListener('click', startRename)
  $('callTitle').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    startRename()
  })
  for (const field of document.querySelectorAll<HTMLInputElement>('.code-input'))
    field.addEventListener('input', () => formatCodeField(field))
  buildCodeSlots()
  const codeField = input('quickInvite')
  // No button: the last character of a code, typed or pasted, starts the search; Enter tries again.
  codeField.addEventListener('beforeinput', (e) => {
    if (codeField.readOnly) return
    e.preventDefault()
    const all = codeAllSelected()
    let chars = all ? '' : codeChars(),
      pos = all ? 0 : codePos
    if (e.inputType.startsWith('insert')) {
      const add = codeKeep(e.data ?? e.dataTransfer?.getData('text/plain') ?? '')
      if (!add) return
      // A whole code pasted anywhere replaces the old one; otherwise characters go over the old ones.
      if (add.length >= 12) setCode(add, 12)
      else setCode(chars.slice(0, pos) + add + chars.slice(pos + add.length), pos + add.length)
    } else if (e.inputType.startsWith('delete')) {
      if (all) setCode('', 0)
      // Backspace takes the character before the caret, Delete the one on it.
      else if (e.inputType.includes('Forward')) setCode(chars.slice(0, pos) + chars.slice(pos + 1), pos)
      else if (pos > 0) setCode(chars.slice(0, pos - 1) + chars.slice(pos), pos - 1)
    }
  })
  // Anything that still gets through (an input method, say) is tidied up the old way.
  codeField.addEventListener('input', () => setCode(codeChars(), codeChars().length))
  codeField.addEventListener('blur', () => {
    codePos = codeChars().length
    paintCodeSlots()
  })
  for (const type of ['focus', 'click', 'keyup', 'select'])
    codeField.addEventListener(type, () => requestAnimationFrame(codeCaretToEnd))
  codeField.addEventListener('keydown', (e) => {
    const last = codeChars().length
    const all = codeAllSelected()
    const to = ({ ArrowLeft: (all ? 0 : codePos) - 1, ArrowRight: (all ? last : codePos) + 1, Home: 0, End: last, ArrowUp: codePos, ArrowDown: codePos } as Record<string, number>)[e.key]
    if (to === undefined || e.ctrlKey || e.altKey || e.metaKey) return
    e.preventDefault()
    codePos = Math.max(0, Math.min(to, last))
    codeField.setSelectionRange(codeField.value.length, codeField.value.length)
    paintCodeSlots()
  })
  // A click puts the caret on the place under the pointer, as far as the code goes so far.
  codeField.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    let best = 0
    codeSlots.forEach((slot, i) => {
      const at = (b: DOMRect) => Math.abs(e.clientX - (b.left + b.width / 2))
      if (at(slot.getBoundingClientRect()) < at(codeSlots[best].getBoundingClientRect())) best = i
    })
    codePos = Math.min(best, codeChars().length)
    codeField.focus()
    codeField.setSelectionRange(codeField.value.length, codeField.value.length)
    paintCodeSlots()
  })
  renameField.addEventListener('input', () => {
    show('renameError', false)
    renameField.removeAttribute('aria-invalid')
  })
  renameField.addEventListener('blur', () => finishRename(true))
  renameField.addEventListener('keydown', (event) => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    finishRename(event.key === 'Enter', true)
    if (!renamingRoom && room?.manages) $('callTitle').focus({ preventScroll: true })
  })
  // A click copies the code; the chip itself answers with a short «Скопировано», no toast.
  action('roomCode', async () => {
    const code = room?.admitted ? room.inv.code : undefined
    if (!code) return
    const printed = printCode(code)
    try {
      if (native) await host('copy', printed)
      else await navigator.clipboard.writeText(printed)
    } catch {
      // No clipboard: select the code so Ctrl+C works.
      const range = document.createRange()
      range.selectNodeContents($('roomCodeText'))
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(range)
      return
    }
    clearTimeout(copyTimer)
    codeChip.setAttribute('data-copied', '')
    codeChip.setAttribute('aria-label', 'Код скопирован')
    copyTimer = setTimeout(clearCopyFeedback, 1600)
  })
  action('retry', () => {
    room?.bus?.retry()
    for (const p of room?.peers.values() || []) p.recover()
  })
  tab('lobby')
  renderLibrary()
  if (missingRoom)
    warn('Одну из сохранённых комнат не удалось прочитать. Остальные комнаты доступны.')
  document.body.dataset.ready = 'yes'
  void setupUpdates().catch(() => {})
  // The device lists are ready before anyone opens them from the call bar, the sounds before the first call.
  void devices().catch(() => {})
  void prepare().catch(() => {})
}
void init().catch((e) => warn(message(e)))
