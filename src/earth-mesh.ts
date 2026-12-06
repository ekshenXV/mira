// An icosphere: each subdivision keeps the earlier nodes in place and appends the new ones,
// so the first 2562 nodes of level 5 are exactly the nodes of level 4.
export function mesh(levels: number) {
  const t = (1 + Math.sqrt(5)) / 2
  const V = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map((v) => {
    const l = Math.hypot(...v)
    return v.map((c) => c / l)
  })
  let F = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]]
  for (let s = 0; s < levels; s++) {
    const cache = new Map<number, number>()
    const mid = (a: number, b: number) => {
      const k = a < b ? a * 65536 + b : b * 65536 + a
      const hit = cache.get(k)
      if (hit !== undefined) return hit
      const v = V[a].map((c, i) => (c + V[b][i]) / 2),
        l = Math.hypot(...v)
      V.push(v.map((c) => c / l))
      cache.set(k, V.length - 1)
      return V.length - 1
    }
    const next: number[][] = []
    for (const [a, b, c] of F) {
      const ab = mid(a, b),
        bc = mid(b, c),
        ca = mid(c, a)
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca])
    }
    F = next
  }
  const seen = new Set<number>(),
    edges: number[] = []
  for (const [a, b, c] of F)
    for (const [x, y] of [[a, b], [b, c], [c, a]]) {
      const k = x < y ? x * 65536 + y : y * 65536 + x
      if (!seen.has(k)) {
        seen.add(k)
        edges.push(x, y)
      }
    }
  return { V, edges }
}
