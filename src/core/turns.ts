/**
 * The numbered turns of a circuit, for labelling: "Turn 3" on the map as you
 * reach it, and something to point at when talking about one corner.
 *
 * A turn is where the centreline is tightest: a peak of curvature (heading
 * change over ±12 m) with a radius under 200 m, the tightest within 40 m
 * either side among bends the same way. A right running straight into a left
 * is two turns however close; a long bend that eases and tightens again is
 * two. Numbered in lap order from the start line. Checked against turns marked
 * by hand at the apex on Croft Bay.
 *
 * `corners.ts` cuts a lap into turns by what the car must do at speed, for
 * measuring; this is about the map, and says nothing about speed.
 */
import type { Track } from './track'

export interface Turn {
  /** 1-based, in lap order from the start line */
  number: number
  /** arc length of the apex along the centreline (m) */
  s: number
  x: number
  y: number
  side: 'left' | 'right'
  /** centreline radius at the apex (m) */
  radius: number
}

const STEP = 4
const SPAN = 12
const WINDOW = 40
const MAX_RADIUS = 200

export function trackTurns(track: Pick<Track, 'length' | 'poseAt'>): Turn[] {
  const n = Math.floor(track.length / STEP)
  const at = (i: number): number => (((i % n) + n) % n) * STEP
  const yaw = new Float64Array(n)
  for (let i = 0; i < n; i++) yaw[i] = track.poseAt(at(i)).yaw
  const curv = new Float64Array(n)
  const k = SPAN / STEP
  for (let i = 0; i < n; i++) {
    let d = yaw[(i + k) % n]! - yaw[((i - k) % n + n) % n]!
    while (d > Math.PI) d -= 2 * Math.PI
    while (d < -Math.PI) d += 2 * Math.PI
    curv[i] = d / (2 * SPAN)
  }
  const peaks: number[] = []
  const w = WINDOW / STEP
  for (let i = 0; i < n; i++) {
    const c = Math.abs(curv[i]!), side = Math.sign(curv[i]!)
    if (c < 1 / MAX_RADIUS) continue
    let top = true
    for (let d = 1; d <= w && top; d++) {
      if (curv[(i + d) % n]! * side > c || curv[((i - d) % n + n) % n]! * side >= c) top = false
    }
    if (top) peaks.push(i)
  }
  // One long arc of near-constant radius has several peaks: merge peaks the
  // same way round with no easing between them (the bend never opens past
  // 80% of the gentler peak's curvature), and put the apex in the middle.
  const merged: number[][] = []
  for (const i of peaks) {
    const last = merged[merged.length - 1]
    const prev = last?.[last.length - 1]
    if (last && prev !== undefined && Math.sign(curv[prev]!) === Math.sign(curv[i]!)) {
      const floor = 0.8 * Math.min(Math.abs(curv[prev]!), Math.abs(curv[i]!))
      let open = false
      for (let j = prev; j <= i && !open; j++) if (curv[j]! * Math.sign(curv[i]!) < floor) open = true
      if (!open) { last.push(i); continue }
    }
    merged.push([i])
  }
  return merged.map((group, k) => {
    const mid = Math.round((group[0]! + group[group.length - 1]!) / 2)
    const pose = track.poseAt(at(mid))
    const tightest = Math.max(...group.map((g) => Math.abs(curv[g]!)))
    return { number: k + 1, s: at(mid), x: pose.x, y: pose.y, side: curv[mid]! > 0 ? 'left' : 'right', radius: 1 / tightest }
  })
}
