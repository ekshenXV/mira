import { ZONES } from './earth-data'
import { validZone } from './protocol'

// Where on Earth someone is, roughly: the main city of their time zone. It needs no IP lookup
// and no permission, and it is as precise as a globe this size can show anyway.
let table: Map<string, [number, number]> | undefined

export function ownZone() {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone
    return validZone(z) ? z : undefined
  } catch {
    return undefined
  }
}

/** Latitude and longitude in degrees, or nothing if the zone says nothing about a place. */
export function place(zone?: string): [number, number] | undefined {
  if (!zone || !validZone(zone)) return
  if (!table) {
    table = new Map()
    for (const block of ZONES.split('|')) {
      const [area, list] = block.split(':')
      for (const item of list.split(',')) {
        const [city, lat, lon] = item.split(' ')
        table.set(area + '/' + city, [+lat, +lon])
      }
    }
  }
  const hit = table.get(zone)
  if (hit) return hit
  // An unknown name: the UTC offset still gives the longitude.
  try {
    const name = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value
    const m = /GMT([+-])(\d+)(?::(\d+))?/.exec(name || '')
    if (!m) return
    const hours = (m[1] === '-' ? -1 : 1) * (+m[2] + (m[3] ? +m[3] / 60 : 0))
    return [35, hours * 15]
  } catch {
    return
  }
}
