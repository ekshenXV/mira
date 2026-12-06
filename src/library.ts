import { validateInvite, type Invitation } from './crypto'
import { readView, type View } from './authority'
import { host, native } from './storage'

export type SavedRoom = { inv: Invitation; current: View; receipt: View; password: string }
export async function loadRooms(id: string, unreadable: () => void) {
  const result = new Map<string, SavedRoom>()
  const keys = native
    ? await host<string[]>('roomList')
    : Object.keys(localStorage)
        .filter((k) => k.startsWith('room-'))
        .map((k) => k.slice(5))
  for (const room of keys) {
    try {
      const raw = native
        ? await host<string>('roomLoad', { room })
        : localStorage.getItem('room-' + room)
      if (!raw) continue
      const item: SavedRoom = JSON.parse(raw)
      const inv = validateInvite(item.inv)
      const current = readView(item.current, room, inv.root)
      if (
        inv.room === room &&
        current &&
        readView(item.receipt, room, inv.root)?.members.some((m) => m.id === id)
      ) {
        if (current.name && current.name !== inv.name) item.inv = { ...inv, name: current.name }
        result.set(room, item)
      } else unreadable()
    } catch {
      unreadable()
    }
  }
  return result
}
export async function writeRoom(item: SavedRoom) {
  const data = JSON.stringify(item),
    room = item.inv.room
  if (native) await host('roomSave', { room, data })
  else localStorage.setItem('room-' + room, data)
}
export async function forgetRoom(room: string) {
  if (native) await host('roomForget', { room })
  else {
    localStorage.removeItem('room-' + room)
    localStorage.removeItem('chat-' + room)
  }
}
