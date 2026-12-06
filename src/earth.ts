import { LAND, LAND_LEVELS } from './earth-data'
import { BORDERS, COAST } from './earth-lines'
import { mesh } from './earth-mesh'
import { place } from './earth-zone'

// The room core: the Earth drawn as a network mesh with the real continents. Every person in the
// call is plugged into a node at their own city (from their time zone); the planet turns to face
// the people in the room and holds still. Whoever speaks sends light arcs to everyone else.
export type EarthMember = { id: string; x: number; y: number; hue: number; speaking: boolean; zone?: string }
type Seat = {
  node: number
  prev: number
  switched: number // when the seat moved to `node`
  born: number
  talk: number // 0..1, eased speaking state
  x: number
  y: number
  zone?: string
}

const RAD = Math.PI / 180
const LIVE = '63,224,143'
const HOME: [number, number] = [35, 20] // the view with nobody located yet
const LIGHT = (() => {
  const v = [-0.5, 0.45, 0.75],
    l = Math.hypot(...v)
  return v.map((a) => a / l)
})()

const hash = (i: number) => {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}
const unit = ([lat, lon]: [number, number]) => [
  Math.cos(lat * RAD) * Math.sin(lon * RAD),
  Math.sin(lat * RAD),
  Math.cos(lat * RAD) * Math.cos(lon * RAD),
]
const wrap = (a: number) => a - 360 * Math.round(a / 360)

/** The view that shows everyone with a known place: their mean direction, as [lat, lon]. */
function aim(zones: (string | undefined)[]): [number, number] {
  const s = [0, 0, 0]
  for (const z of zones) {
    const p = place(z)
    if (p) unit(p).forEach((c, i) => (s[i] += c))
  }
  const l = Math.hypot(...s)
  if (l < 1e-6) return HOME
  return [Math.max(-55, Math.min(60, Math.asin(s[1] / l) / RAD)), Math.atan2(s[0], s[2]) / RAD]
}

export class Earth {
  private ctx: CanvasRenderingContext2D
  private V: number[][]
  private land: Uint8Array
  private landEdges: Uint16Array
  private seaEdges: Uint16Array
  private landNodes: number[]
  private adj: number[][]
  private lights: number[]
  private px: Float32Array
  private py: Float32Array
  private pz: Float32Array
  private lit: Float32Array
  private outlines = [lines(COAST), lines(BORDERS)] as const
  private seats = new Map<string, Seat>()
  private hops = new Map<number, [number, number, number][]>()
  private near = new Map<string, number[]>()
  private base?: HTMLCanvasElement
  private glass?: HTMLCanvasElement
  private scene?: HTMLCanvasElement
  private spark: HTMLCanvasElement
  private W = 0
  private H = 0
  private R = 0
  private dpr = 1
  private cam?: [number, number] // [lat, lon] facing the viewer
  private drawnCam = ''
  private trig = [1, 0, 1, 0]
  private last = 0
  private raf = 0
  private still = matchMedia('(prefers-reduced-motion: reduce)')

  constructor(
    private canvas: HTMLCanvasElement,
    private members: () => EarthMember[],
    private attached: (id: string, x: number, y: number) => void,
  ) {
    this.ctx = canvas.getContext('2d')!
    const { V, edges } = mesh(LAND_LEVELS)
    this.V = V
    const bits = Uint8Array.from(atob(LAND), (c) => c.charCodeAt(0))
    this.land = Uint8Array.from(V, (_, i) => (bits[i >> 3] >> (i & 7)) & 1)
    const L: number[] = [],
      S: number[] = []
    this.adj = V.map(() => [])
    for (let i = 0; i < edges.length; i += 2) {
      const a = edges[i],
        b = edges[i + 1]
      ;(this.land[a] && this.land[b] ? L : S).push(a, b)
      this.adj[a].push(b)
      this.adj[b].push(a)
    }
    this.landEdges = Uint16Array.from(L)
    this.seaEdges = Uint16Array.from(S)
    this.landNodes = V.map((_, i) => i).filter((i) => this.land[i])
    this.lights = this.landNodes.filter((i) => hash(i) > 0.97)
    this.px = new Float32Array(V.length)
    this.py = new Float32Array(V.length)
    this.pz = new Float32Array(V.length)
    this.lit = new Float32Array(V.length)
    // A soft round sprite for city lights and node glows.
    this.spark = document.createElement('canvas')
    this.spark.width = this.spark.height = 64
    const s = this.spark.getContext('2d')!,
      g = s.createRadialGradient(32, 32, 0, 32, 32, 32)
    g.addColorStop(0, 'rgba(255,255,255,1)')
    g.addColorStop(0.25, 'rgba(255,255,255,.45)')
    g.addColorStop(1, 'rgba(255,255,255,0)')
    s.fillStyle = g
    s.fillRect(0, 0, 64, 64)
  }

  /** Radius of the planet for a stage of this size; the layout keeps people clear of it. */
  static radius(W: number, H: number) {
    return Math.round(Math.max(64, Math.min(240, Math.min(W, H) * 0.215)))
  }

  /**
   * Screen direction (radians, y down) from the centre to each located person, as the planet
   * will settle for this group. The layout seats people around the planet in the same order, so
   * the spokes don't cross.
   */
  static bearings(people: [string, string | undefined][]) {
    const [lat, lon] = aim(people.map(([, z]) => z))
    const out = new Map<string, number>()
    const ct = Math.cos(lat * RAD),
      st = Math.sin(lat * RAD),
      cr = Math.cos(-lon * RAD),
      sr = Math.sin(-lon * RAD)
    for (const [id, z] of people) {
      const p = place(z)
      if (!p) continue
      const [x0, y0, z0] = unit(p)
      const x = x0 * cr + z0 * sr,
        zz = -x0 * sr + z0 * cr,
        y = y0 * ct - zz * st
      if (Math.hypot(x, y) > 0.02) out.set(id, Math.atan2(-y, x))
    }
    return out
  }

  resize(W: number, H: number) {
    const dpr = Math.min(2, devicePixelRatio || 1)
    if (W === this.W && H === this.H && dpr === this.dpr) return
    this.W = W
    this.H = H
    this.dpr = dpr
    this.R = Earth.radius(W, H)
    this.canvas.width = Math.round(W * dpr)
    this.canvas.height = Math.round(H * dpr)
    this.base = this.glass = this.scene = undefined
    this.drawnCam = ''
  }

  start() {
    if (this.raf) return
    // Every display frame: 60, 144 Hz or more. The planet itself is cached, so a frame is cheap.
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick)
      this.frame(now)
    }
    this.raf = requestAnimationFrame(tick)
  }

  stop() {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.last = 0
    this.cam = undefined
    this.drawnCam = ''
    this.seats.clear()
  }

  private canvasOf() {
    const c = document.createElement('canvas')
    c.width = Math.round(this.W * this.dpr)
    c.height = Math.round(this.H * this.dpr)
    const g = c.getContext('2d')!
    g.scale(this.dpr, this.dpr)
    return [c, g] as const
  }

  // Background halo and body, and the atmosphere over the top: drawn once per size.
  private layers() {
    const { W, H, R } = this,
      cx = W / 2,
      cy = H / 2
    const [base, b] = this.canvasOf()
    let g = b.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * 1.95)
    g.addColorStop(0, 'rgba(120,135,230,.16)')
    g.addColorStop(1, 'rgba(120,135,230,0)')
    b.fillStyle = g
    b.fillRect(0, 0, W, H)
    g = b.createRadialGradient(cx - R * 0.37, cy - R * 0.42, R * 0.05, cx, cy, R)
    g.addColorStop(0, '#252c58')
    g.addColorStop(0.6, '#151937')
    g.addColorStop(1, '#0b0c1b')
    b.fillStyle = g
    b.beginPath()
    b.arc(cx, cy, R, 0, 7)
    b.fill()
    const [glass, a] = this.canvasOf()
    g = a.createRadialGradient(cx, cy, R * 0.86, cx, cy, R * 1.13)
    g.addColorStop(0, 'rgba(130,155,255,0)')
    g.addColorStop(0.72, 'rgba(130,155,255,.30)')
    g.addColorStop(1, 'rgba(130,155,255,0)')
    a.fillStyle = g
    a.beginPath()
    a.arc(cx, cy, R * 1.13, 0, 7)
    a.fill()
    a.strokeStyle = 'rgba(170,190,255,.42)'
    a.lineWidth = 1.1
    a.beginPath()
    a.arc(cx, cy, R, 0, 7)
    a.stroke()
    this.base = base
    this.glass = glass
  }

  // Edges grouped by hop distance from a node, four rings deep.
  private around(node: number) {
    let ring = this.hops.get(node)
    if (ring) return ring
    const hop = new Map([[node, 0]])
    let front = [node]
    for (let h = 1; h <= 4; h++) {
      const next: number[] = []
      for (const u of front)
        for (const v of this.adj[u])
          if (!hop.has(v)) {
            hop.set(v, h)
            next.push(v)
          }
      front = next
    }
    ring = []
    for (const [u, h] of hop) for (const v of this.adj[u]) if (u < v && hop.has(v)) ring.push([u, v, Math.max(h, hop.get(v)!)])
    this.hops.set(node, ring)
    return ring
  }

  // Land nodes closest to a time zone's city, nearest first.
  private nearest(zone: string) {
    let list = this.near.get(zone)
    if (list) return list
    const p = place(zone)
    if (!p) return []
    const [x, y, z] = unit(p),
      V = this.V
    list = this.landNodes
      .map((i) => [i, V[i][0] * x + V[i][1] * y + V[i][2] * z] as const)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 24)
      .map(([i]) => i)
    this.near.set(zone, list)
    return list
  }

  // Someone without a known place sits on a visible land node on their side of the planet.
  private facing(dx: number, dy: number, taken: Set<number>, current?: number) {
    const { R, px, py, pz } = this,
      cx = this.W / 2,
      cy = this.H / 2
    if (current !== undefined && pz[current] > 0.3) {
      const ox = px[current] - cx,
        oy = py[current] - cy,
        l = Math.hypot(ox, oy) || 1
      if ((ox * dx + oy * dy) / l > 0.5) return current
    }
    let best = current ?? this.landNodes[0],
      score = -9
    for (const i of this.landNodes) {
      if (pz[i] < 0.4 || taken.has(i)) continue
      const s = ((px[i] - cx) * dx + (py[i] - cy) * dy) / R - Math.abs(pz[i] - 0.62) * 1.6
      if (s > score) {
        score = s
        best = i
      }
    }
    return best
  }

  private project([x0, y0, z0]: number[]) {
    const [cr, sr, ct, st] = this.trig
    const x = x0 * cr + z0 * sr,
      z = -x0 * sr + z0 * cr,
      y = y0 * ct - z * st
    return [this.W / 2 + x * this.R, this.H / 2 - y * this.R, y0 * st + z * ct] as const
  }

  private frame(now: number) {
    const people = this.members()
    if (!this.W || !this.H || people.length < 2) return
    if (!this.base) this.layers()
    const still = this.still.matches
    const dt = this.last ? Math.min(100, now - this.last) : 0
    this.last = now
    // The camera eases to face everyone; a new arrival far away turns the planet to them.
    const target = aim(people.map((p) => p.zone))
    if (!this.cam) this.cam = still ? [...target] : [target[0] - 6, target[1] - 38]
    const k = still ? 1 : 1 - Math.exp(-dt / 520)
    this.cam[0] += (target[0] - this.cam[0]) * k
    this.cam[1] += wrap(target[1] - this.cam[1]) * k
    if (Math.abs(target[0] - this.cam[0]) < 0.02 && Math.abs(wrap(target[1] - this.cam[1])) < 0.02) this.cam = [...target]
    const key = this.cam.map((a) => a.toFixed(3)).join()
    if (key !== this.drawnCam) {
      this.drawnCam = key
      const lon = -this.cam[1] * RAD,
        lat = this.cam[0] * RAD
      this.trig = [Math.cos(lon), Math.sin(lon), Math.cos(lat), Math.sin(lat)]
      const { V, px, py, pz, R } = this,
        [cr, sr, ct, st] = this.trig,
        cx = this.W / 2,
        cy = this.H / 2
      for (let i = 0; i < V.length; i++) {
        const [x0, y0, z0] = V[i],
          x = x0 * cr + z0 * sr,
          z = -x0 * sr + z0 * cr
        px[i] = cx + x * R
        py[i] = cy - (y0 * ct - z * st) * R
        pz[i] = y0 * st + z * ct
      }
      this.paint()
    }
    const { ctx, px, py, pz, dpr } = this
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, this.W, this.H)
    ctx.drawImage(this.scene!, 0, 0, this.W, this.H)
    // City lights twinkle.
    const light = this.tint('255,214,150')
    for (const i of this.lights) {
      if (pz[i] < 0.1) continue
      const a = 0.55 + 0.35 * Math.sin(now / 900 + i * 1.7)
      ctx.globalAlpha = a * Math.min(1, pz[i] * 3)
      ctx.drawImage(light, px[i] - 6, py[i] - 6, 12, 12)
    }
    ctx.globalAlpha = 1
    ctx.drawImage(this.glass!, 0, 0, this.W, this.H)
    this.people(people, now, still)
  }

  // The planet itself, into a cached layer: it only changes while the camera moves.
  private paint() {
    if (!this.scene) this.scene = this.canvasOf()[0]
    const ctx = this.scene.getContext('2d')!,
      { R, px, py, pz } = this,
      cx = this.W / 2,
      cy = this.H / 2
    // Light per node once, then every edge sorted into its stroke in a single pass.
    const lit = this.lit
    for (let i = 0; i < px.length; i++) {
      const x = (px[i] - cx) / R,
        y = (cy - py[i]) / R
      lit[i] = Math.max(0, x * LIGHT[0] + y * LIGHT[1] + pz[i] * LIGHT[2])
    }
    ctx.clearRect(0, 0, this.W, this.H)
    ctx.drawImage(this.base!, 0, 0, this.W, this.H)
    ctx.lineCap = 'round'
    const back = new Path2D(),
      sea = new Path2D(),
      bands = [0, 1, 2, 3, 4].map(() => new Path2D())
    const L = this.landEdges
    for (let k = 0; k < L.length; k += 2) {
      const a = L[k],
        b = L[k + 1],
        z = (pz[a] + pz[b]) / 2
      const path = z <= 0 ? back : bands[Math.min(4, Math.floor((0.14 + 0.25 * (lit[a] + lit[b])) * Math.min(1, z * 3) * 8))]
      path.moveTo(px[a], py[a])
      path.lineTo(px[b], py[b])
    }
    const S = this.seaEdges
    for (let k = 0; k < S.length; k += 2) {
      const a = S[k],
        b = S[k + 1]
      if (pz[a] + pz[b] <= 0.1) continue
      sea.moveTo(px[a], py[a])
      sea.lineTo(px[b], py[b])
    }
    // Far side of the continents, faintly through the glass; the sea mesh barely there.
    ctx.lineWidth = 0.5
    ctx.strokeStyle = 'rgba(150,160,230,.04)'
    ctx.stroke(back)
    ctx.strokeStyle = 'rgba(120,130,210,.045)'
    ctx.stroke(sea)
    // Lit continents: five brightness bands, five strokes.
    ctx.lineWidth = 0.75
    bands.forEach((path, k) => {
      const l = (k + 0.5) / 8
      ctx.strokeStyle = `rgba(${170 + 50 * l},${178 + 50 * l},255,${(l * 0.8).toFixed(3)})`
      ctx.stroke(path)
    })
    // Coastlines, then country borders: brighter and finer, faded towards the rim.
    const [cr, sr, ct, st] = this.trig
    this.outlines.forEach(({ p, start }, kind) => {
      const near = new Path2D(),
        rim = new Path2D()
      let lx = 0,
        ly = 0,
        lz = -1
      for (let i = 0, n = start.length; i < n; i++) {
        const x0 = p[i * 3],
          y0 = p[i * 3 + 1],
          z0 = p[i * 3 + 2],
          x1 = x0 * cr + z0 * sr,
          z1 = -x0 * sr + z0 * cr,
          x = cx + x1 * R,
          y = cy - (y0 * ct - z1 * st) * R,
          z = y0 * st + z1 * ct
        if (!start[i] && z > 0 && lz > 0) {
          const path = z + lz > 0.7 ? near : rim
          path.moveTo(lx, ly)
          path.lineTo(x, y)
        }
        lx = x
        ly = y
        lz = z
      }
      const [rgb, width, alpha] = kind ? ['140,210,235', 0.8, 0.5] : ['215,220,255', 1.3, 0.78]
      ctx.lineWidth = width
      ctx.strokeStyle = `rgba(${rgb},${alpha})`
      ctx.stroke(near)
      ctx.strokeStyle = `rgba(${rgb},${alpha * 0.45})`
      ctx.stroke(rim)
    })
    // Land nodes.
    const dots = [0, 1, 2, 3].map(() => new Path2D())
    for (const i of this.landNodes) {
      if (pz[i] <= 0) continue
      const a = (0.25 + 0.65 * lit[i]) * Math.min(1, pz[i] * 3),
        s = 0.8 + 0.5 * pz[i]
      dots[Math.min(3, Math.floor(a * 4))].rect(px[i] - s / 2, py[i] - s / 2, s, s)
    }
    dots.forEach((path, k) => {
      ctx.fillStyle = `rgba(210,215,255,${0.2 + k * 0.22})`
      ctx.fill(path)
    })
  }

  private tints = new Map<string, HTMLCanvasElement>()
  private tint(rgb: string) {
    let c = this.tints.get(rgb)
    if (c) return c
    c = document.createElement('canvas')
    c.width = c.height = 64
    const g = c.getContext('2d')!
    g.drawImage(this.spark, 0, 0)
    g.globalCompositeOperation = 'source-in'
    g.fillStyle = `rgb(${rgb})`
    g.fillRect(0, 0, 64, 64)
    this.tints.set(rgb, c)
    return c
  }

  // Where a node shows on screen; one behind the planet is held at the rim.
  private spot(node: number) {
    const { px, py, pz, R } = this,
      cx = this.W / 2,
      cy = this.H / 2
    if (pz[node] > 0.05) return [px[node], py[node]] as const
    const dx = px[node] - cx,
      dy = py[node] - cy,
      l = Math.hypot(dx, dy) || 1
    return [cx + (dx / l) * R * 0.97, cy + (dy / l) * R * 0.97] as const
  }

  private people(people: EarthMember[], now: number, still: boolean) {
    const { ctx, px, py, pz, V } = this,
      cx = this.W / 2,
      cy = this.H / 2
    const taken = new Set<number>()
    const ids = new Set(people.map((p) => p.id))
    for (const id of this.seats.keys()) if (!ids.has(id)) this.seats.delete(id)
    const rgbOf = (p: EarthMember, s: Seat) => {
      const c = hsl(p.hue)
      return s.talk > 0.01 ? mix(c, LIVE, s.talk) : c
    }
    // People with a known city claim their nodes first, so a guess never takes a real spot.
    const order = [...people].sort((a, b) => +!place(a.zone) - +!place(b.zone))
    const placed: [EarthMember, Seat][] = []
    for (const p of order) {
      let s = this.seats.get(p.id)
      let node: number
      const near = p.zone ? this.nearest(p.zone) : []
      if (near.length) {
        node = s && s.zone === p.zone && !taken.has(s.node) ? s.node : (near.find((i) => !taken.has(i)) ?? near[0])
      } else {
        const dx = p.x - cx,
          dy = p.y - cy,
          l = Math.hypot(dx, dy) || 1
        node = this.facing(dx / l, dy / l, taken, s && !s.zone ? s.node : undefined)
      }
      if (!s) {
        const [x, y] = this.spot(node)
        s = { node, prev: node, switched: now - 1000, born: now, talk: 0, x, y, zone: p.zone }
        this.seats.set(p.id, s)
      } else if (node !== s.node) {
        s.prev = s.node
        s.node = node
        s.switched = now
      }
      s.zone = p.zone
      taken.add(node)
      s.talk += ((p.speaking ? 1 : 0) - s.talk) * (p.speaking ? 0.35 : 0.12)
      // The attach point glides to a new node instead of jumping.
      const k = still ? 1 : ease(Math.min(1, (now - s.switched) / 700))
      const [ax, ay] = this.spot(s.prev),
        [bx, by] = this.spot(s.node)
      s.x = ax + (bx - ax) * k
      s.y = ay + (by - ay) * k
      placed.push([p, s])
    }
    // The neighbourhood of each node lights up in that person's colour; it spreads as a wave when
    // they join and crossfades when they move to a new node.
    for (const [p, s] of placed) {
      const rgb = rgbOf(p, s)
      const age = still ? 1e4 : now - s.born
      const k = still ? 1 : ease(Math.min(1, (now - s.switched) / 700))
      const glowRing = (node: number, weight: number) => {
        if (weight <= 0.01) return
        const ring = this.around(node)
        // One stroke per hop ring instead of one per edge.
        for (let h = 1; h <= 4; h++) {
          const wave = Math.min(1, Math.max(0, (age - h * 120) / 260))
          const alpha = [0, 0.85, 0.55, 0.3, 0.12][h] * wave * weight
          if (alpha < 0.01) continue
          ctx.strokeStyle = `rgba(${rgb},${alpha.toFixed(3)})`
          ctx.lineWidth = h === 1 ? 1.4 : 1
          ctx.beginPath()
          for (const [a, b, k] of ring) {
            if (k !== h || pz[a] < 0 || pz[b] < 0) continue
            ctx.moveTo(px[a], py[a])
            ctx.lineTo(px[b], py[b])
          }
          ctx.stroke()
        }
      }
      glowRing(s.node, k)
      if (s.prev !== s.node) glowRing(s.prev, 1 - k)
      // The node itself: a glow, two rings and a slow breathing ripple.
      const intro = still ? 1 : ease(Math.min(1, age / 500))
      // Two cached sprites crossfade, so easing into speech never makes a new colour sprite.
      ctx.globalAlpha = 0.55 * intro * (1 - s.talk)
      if (s.talk < 0.99) ctx.drawImage(this.tint(hsl(p.hue)), s.x - 18, s.y - 18, 36, 36)
      ctx.globalAlpha = 0.55 * intro * s.talk
      if (s.talk > 0.01) ctx.drawImage(this.tint(LIVE), s.x - 18, s.y - 18, 36, 36)
      ctx.globalAlpha = 1
      ctx.lineWidth = 1.2
      for (const [r, a] of [[13, 0.25], [7.5, 0.55]] as const) {
        ctx.strokeStyle = `rgba(${rgb},${a * intro})`
        ctx.beginPath()
        ctx.arc(s.x, s.y, r * (0.6 + 0.4 * intro), 0, 7)
        ctx.stroke()
      }
      if (!still) {
        const t = ((now + hash(p.id.length * 31 + p.hue) * 2400) % 2400) / 2400
        ctx.strokeStyle = `rgba(${rgb},${0.35 * (1 - t) * intro})`
        ctx.beginPath()
        ctx.arc(s.x, s.y, 8 + 18 * t, 0, 7)
        ctx.stroke()
      }
      ctx.fillStyle = `rgba(${lighten(rgb)},${intro})`
      ctx.beginPath()
      ctx.arc(s.x, s.y, 3.6, 0, 7)
      ctx.fill()
      this.attached(p.id, s.x, s.y)
    }
    // Voice: arcs over the planet from each speaker to everyone else, with comets riding them.
    // With several people talking at once each set of arcs is dimmer, so the planet stays readable.
    const voices = placed.filter(([, s]) => s.talk > 0.5).length
    const calm = 1 / Math.sqrt(Math.max(1, voices))
    for (const [p, s] of placed) {
      if (s.talk < 0.02) continue
      const talk = s.talk * calm
      const A = V[s.node]
      for (const [q, t] of placed) {
        if (q === p) continue
        // Neighbours in the same city still get a visible bow between them.
        const B = V[t.node],
          lift = Math.max(0.18, 0.5 - Math.acos(Math.min(1, A[0] * B[0] + A[1] * B[1] + A[2] * B[2])))
        const P = arc(A, B, 40, lift).map((v) => this.project(v))
        // Pin the ends to the gliding attach points.
        P[0] = [s.x, s.y, 1]
        P[P.length - 1] = [t.x, t.y, 1]
        const g = ctx.createLinearGradient(P[0][0], P[0][1], P[40][0], P[40][1])
        g.addColorStop(0, `rgba(${LIVE},${0.9 * talk})`)
        g.addColorStop(1, `rgba(${LIVE},${0.3 * talk})`)
        // The glow is a wide faint stroke under the line: shadowBlur costs far more per frame.
        ctx.beginPath()
        P.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
        ctx.strokeStyle = `rgba(${LIVE},${(0.16 * talk).toFixed(3)})`
        ctx.lineWidth = 6
        ctx.stroke()
        ctx.strokeStyle = g
        ctx.lineWidth = 1.5
        ctx.stroke()
        if (still) continue
        const speed = 1300
        for (const off of [0, 0.5]) {
          const head = ((now / speed + off + hash(q.hue) * 0.3) % 1) * 40
          for (let k = 0; k < 10; k++) {
            const u = head - k * 0.8
            if (u < 0) break
            const [x, y] = P[Math.round(u)]
            ctx.fillStyle = `rgba(${LIVE},${(1 - k / 10) * 0.55 * talk})`
            ctx.beginPath()
            ctx.arc(x, y, 2.2 * (1 - k / 10) + 0.3, 0, 7)
            ctx.fill()
          }
          const [x, y] = P[Math.round(head)]
          ctx.globalAlpha = talk
          ctx.drawImage(this.tint('225,255,238'), x - 10, y - 10, 20, 20)
          ctx.globalAlpha = 1
        }
      }
    }
  }
}

// Great-circle points between two nodes, lifted off the surface in the middle.
function arc(a: number[], b: number[], n: number, lift: number) {
  const d = Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]),
    o = Math.acos(d),
    tiny = o < 1e-3
  const out: number[][] = []
  for (let i = 0; i <= n; i++) {
    const t = i / n,
      s1 = tiny ? 1 - t : Math.sin((1 - t) * o) / Math.sin(o),
      s2 = tiny ? t : Math.sin(t * o) / Math.sin(o),
      h = 1 + lift * Math.sin(Math.PI * t)
    out.push([(a[0] * s1 + b[0] * s2) * h, (a[1] * s1 + b[1] * s2) * h, (a[2] * s1 + b[2] * s2) * h])
  }
  return out
}
// Decodes a polyline set from earth-lines.ts into unit vectors, with a flag where each line starts.
function lines(data: string) {
  const b = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
  const xyz: number[] = [],
    start: number[] = []
  const i16 = (k: number) => ((b[k] | (b[k + 1] << 8)) << 16) >> 16
  const i8 = (v: number) => (v << 24) >> 24
  let x = 0,
    y = 0
  for (let k = 0; k < b.length; ) {
    const tag = b[k]
    if (tag === 128 || tag === 129) {
      x = i16(k + 1)
      y = i16(k + 3)
      k += 5
      start.push(tag === 128 ? 1 : 0)
    } else {
      x += i8(b[k])
      y += i8(b[k + 1])
      k += 2
      start.push(0)
    }
    xyz.push(...unit([y / 10, x / 10]))
  }
  return { p: Float32Array.from(xyz), start: Uint8Array.from(start) }
}
const ease = (t: number) => 1 - Math.pow(1 - t, 3)
// The avatar's colour, as the stage draws it (hsl(hue 78% 72%)), in r,g,b.
function hsl(h: number) {
  const s = 0.78,
    l = 0.72,
    k = (n: number) => (n + h / 30) % 12,
    a = s * Math.min(l, 1 - l)
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255)).join(',')
}
function mix(a: string, b: string, t: number) {
  const x = a.split(',').map(Number),
    y = b.split(',').map(Number)
  return x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(',')
}
function lighten(rgb: string) {
  return mix(rgb, '255,255,255', 0.55)
}
