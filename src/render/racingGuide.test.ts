import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { handlingPreset, type PresetName } from '../core/carParams'
import { guidePathOf, type GuideLineFile } from '../core/guideLine'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { defaultCoast, guideEnvelopes, guideTiles, referenceCue, zoneCue, type GuideTile } from './racingGuide'

/**
 * A reference lap down a 1.2 km straight: 80 m/s, brake hard at 30 m/s² from
 * 400 m, then coast at 4 m/s² to a 25 m/s corner at ~500 m, then accelerate away.
 */
function referenceLap(): GuideTile[] {
  const n = 300
  const x = new Float64Array(n), y = new Float64Array(n), dist = new Float64Array(n), speed = new Float64Array(n)
  for (let i = 0; i < n; i++) { x[i] = i * 4; dist[i] = i * 4 }
  let v = 80
  for (let i = 0; i < n; i++) {
    const s = i * 4
    if (s < 400) v = 80
    else if (v > 32) v = Math.sqrt(Math.max(0, v * v - 2 * 30 * 4))
    else if (v > 25) v = Math.sqrt(Math.max(25 * 25, v * v - 2 * 4 * 4))
    else if (s > 520) v = Math.min(80, Math.sqrt(v * v + 2 * 8 * 4))
    speed[i] = v
  }
  return guideTiles({ x, y, dist, speed, total: n * 4 })
}

describe('racing guide braking zones', () => {
  const brake = (): number => 30
  const out = new Float32Array(150)
  const tiles = referenceLap()
  const ref = referenceCue(tiles, defaultCoast)
  const env = guideEnvelopes(tiles, ref.cue, brake, defaultCoast)
  const show = (at: number, speed: number): number[] => {
    zoneCue(env, ref.cue, at, 0, 150, speed, defaultCoast, out)
    return Array.from(out)
  }
  const redTiles = (c: number[], at: number): number[] => c.flatMap((x, k) => x === 1 ? [at + k] : [])
  const coastOn = (v: number): number => Math.sqrt(Math.max(0, v * v - 2 * defaultCoast(v) * 4))

  it('at the reference brake point at its speed: red, then amber where it coasted, then green', () => {
    const c = show(99, 80)
    const red = redTiles(c, 99)
    expect(red[0]).toBe(99)
    expect(red[red.length - 1]! - red[0]! + 1).toBe(red.length) // one block
    const after = c.slice(red.length)
    const amber = after.findIndex((x) => x === 0.5)
    expect(amber).toBeGreaterThanOrEqual(0)
    expect(after.slice(amber).some((x) => x === 0)).toBe(true)
    expect(c.slice(0, 4)).toEqual([1, 1, 1, 1])
  })

  it('shows no red to a driver who has lifted early enough to coast in', () => {
    for (const at of [40, 70, 95]) {
      const c = show(at, env.coast[at]! * 0.99)
      expect(c.includes(1)).toBe(false)
    }
  })

  it('has no amber warning before the red', () => {
    for (const [at, v] of [[80, 90], [90, 80], [95, 85]] as const) {
      const c = show(at, v)
      const red = c.indexOf(1)
      expect(red).toBeGreaterThanOrEqual(0)
      // Before the red: green, or amber only where the reference lap coasted.
      for (let k = 0; k < red; k++) if (c[k] !== 0) expect(ref.cue[at + k]).toBe(0.5)
    }
  })

  it('starts the red earlier the faster you come', () => {
    expect(redTiles(show(80, 90), 80)[0]!).toBeLessThan(redTiles(show(80, 80), 80)[0]!)
  })

  it('is all green once you are at the corner speed', () => {
    expect(show(105, 25).every((x) => x === 0)).toBe(true)
  })

  it('holds still while you coast', () => {
    let v = 80
    const before = show(90, v)
    for (let at = 91; at < 130; at++) {
      v = coastOn(v)
      const now = show(at, v)
      for (let k = 0; k < 100; k++) expect(now[k]).toBe(before[k + at - 90])
    }
  })

  it('only takes red away while you brake hard', () => {
    let v = 80, prev = redTiles(show(99, v), 99)
    for (let at = 100; at < 130 && v > 25; at++) {
      v = Math.max(25, Math.sqrt(Math.max(0, v * v - 2 * 30 * 4)))
      const now = redTiles(show(at, v), at)
      for (const i of now) expect(prev).toContain(i)
      prev = now
    }
    expect(prev.length).toBe(0)
  })

  it('wraps round the lap', () => {
    expect(show(tiles.length - 3, 40).every((c) => Number.isFinite(c))).toBe(true)
  })
})

describe('baked guide lines', () => {
  const pub = fileURLToPath(new URL('../../public/', import.meta.url))
  const files = readdirSync(`${pub}lines`).filter((f) => f.endsWith('.guide.json'))

  it('exist for every released circuit', () => {
    for (const id of RELEASED_TRACKS) expect(files.some((f) => f.startsWith(id + '.'))).toBe(true)
  })

  it.each(files)('%s: a driver who obeys the guide makes every corner, without braking far too early', (file) => {
    const f = JSON.parse(readFileSync(`${pub}lines/${file}`, 'utf-8')) as GuideLineFile
    const p = handlingPreset(f.preset as PresetName)
    const tiles = guideTiles(guidePathOf(f))
    const m = f.braking!
    const brake = (v: number): number => { let i = 0; while (i < m.v.length - 1 && m.v[i]! < v) i++; return m.a[i]! }
    const coast = (v: number): number => (p.dragCoef * v * v + p.rollingResistance) / p.mass
    const ref = referenceCue(tiles, coast)
    const env = guideEnvelopes(tiles, ref.cue, brake, coast)
    const n = tiles.length, out = new Float32Array(50)
    const sp = (i: number): number => tiles[((i % n) + n) % n]!.speed
    // Drive two laps: brake hard (90% of the car's braking) on red just ahead,
    // coast on amber, otherwise accelerate, up to 5% over the reference.
    const at = new Float64Array(n)
    let v = sp(0)
    for (let s = 0; s < 2 * n; s++) {
      const i = s % n
      zoneCue(env, ref.cue, i, 0, 50, v, coast, out)
      if (s >= n) at[i] = v
      if (out[0] === 1 || out[1] === 1) v = Math.sqrt(Math.max(0, v * v - 2 * brake(v) * 0.9 * 4))
      else if (out[0] === 0.5) v = Math.sqrt(Math.max(0, v * v - 2 * coast(v) * 4))
      else v = Math.min(sp(i + 1) * 1.05, Math.sqrt(v * v + 2 * 8 * 4))
    }
    let corners = 0
    for (let i = 0; i < n; i++) {
      let low = true
      for (let d = 1; d <= 8; d++) if (sp(i + d) < sp(i) || sp(i - d) <= sp(i)) low = false
      if (!low || Math.max(sp(i - 20), sp(i - 10)) - sp(i) < 8) continue
      corners++
      expect(at[i], `corner at ${i * 4} m`).toBeLessThanOrEqual(sp(i) * 1.06)
      expect(at[i], `corner at ${i * 4} m`).toBeGreaterThan(sp(i) * 0.85)
    }
    expect(corners).toBeGreaterThan(3)
  })

  it.each(files)('%s stays on the road and closes its loop', (file) => {
    const f = JSON.parse(readFileSync(`${pub}lines/${file}`, 'utf-8')) as GuideLineFile
    const track = new Track(JSON.parse(readFileSync(`${pub}tracks/${f.trackId}.json`, 'utf-8')) as TrackData)
    const path = guidePathOf(f)
    expect(Math.abs(path.total - track.length) / track.length).toBeLessThan(0.05)
    for (let i = 0; i < f.x.length; i++) {
      const p = track.project(f.x[i]!, f.y[i]!)
      expect(Math.abs(p.lateral)).toBeLessThan(track.halfAt(p.s) + 2.5)
    }
  })
})
