import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { handlingPreset, type PresetName } from '../core/carParams'
import { guidePathOf, type GuideLineFile } from '../core/guideLine'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { defaultCoast, guideTiles, referenceZones, zoneCue, type GuideTile } from './racingGuide'

/**
 * A reference lap down a 1.2 km straight, with its pedal: 80 m/s, the brake
 * held from 400 m (30 m/s²) down to 32 m/s, then off both pedals, coasting at
 * 4 m/s² to a 25 m/s corner, then accelerating away. `taps` makes the braking a
 * run of light taps instead of a held press.
 */
function referenceLap(taps = false): GuideTile[] {
  const n = 300
  const x = new Float64Array(n), y = new Float64Array(n), dist = new Float64Array(n), speed = new Float64Array(n)
  const brake = new Float64Array(n), coast = new Float64Array(n)
  for (let i = 0; i < n; i++) { x[i] = i * 4; dist[i] = i * 4 }
  let v = 80
  for (let i = 0; i < n; i++) {
    const s = i * 4
    if (s < 400) v = 80
    else if (v > 32) { v = Math.sqrt(Math.max(0, v * v - 2 * 30 * 4)); brake[i] = taps ? 0.3 : 1 }
    else if (v > 25.01 && s < 520) { v = Math.sqrt(Math.max(25 * 25, v * v - 2 * 4 * 4)); coast[i] = 1 }
    else if (s > 520) v = Math.min(80, Math.sqrt(v * v + 2 * 8 * 4))
    speed[i] = v
  }
  return guideTiles({ x, y, dist, speed, total: n * 4, brake, coast })
}

describe('racing guide braking zones', () => {
  const brake = (): number => 30
  const out = new Float32Array(150)
  const tiles = referenceLap()
  const ref = referenceZones(tiles, brake, defaultCoast)
  const show = (at: number, speed: number, r = ref): number[] => {
    zoneCue(r, at, 0, 150, speed, defaultCoast, out)
    return Array.from(out)
  }
  const firstRed = (c: number[]): number => c.findIndex((x) => x === 1)
  const brakeStart = tiles.findIndex((t) => (t.brake ?? 0) > 0)
  const brakeEnd = tiles.findIndex((t, i) => i > brakeStart && !t.brake)
  const coastEnd = tiles.findIndex((t, i) => i > brakeEnd && !t.coast)

  it('copies the reference: red where it held the brake, amber where it coasted, then green', () => {
    // Still flat out at the reference's speed just before where it braked.
    const from = brakeStart - 4
    const c = show(from, 80)
    const red = firstRed(c) + from
    expect(red).toBeGreaterThanOrEqual(brakeStart - 3)
    expect(red).toBeLessThanOrEqual(brakeStart)
    // Red runs to where the reference let go of the brake, NOT to the apex...
    for (let i = red; i < brakeEnd - 2; i++) expect(c[i - from], `tile ${i}`).toBe(1)
    // ...then amber through its coast, then green.
    for (let i = brakeEnd; i < coastEnd - 3; i++) expect(c[i - from], `tile ${i}`).toBe(0.5)
    for (let i = coastEnd; i < coastEnd + 20; i++) expect(c[i - from]).toBe(0)
  })

  it('shows taps lighter than a held press', () => {
    const tapped = referenceLap(true)
    const c = show(80, 80, referenceZones(tapped, brake, defaultCoast))
    const shown = c.filter((x) => x > 0.5)
    expect(shown.length).toBeGreaterThan(5)
    for (const x of shown) { expect(x).toBeGreaterThan(0.5); expect(x).toBeLessThan(1) }
  })

  it('has no amber warning before the red', () => {
    const c = show(80, 80)
    expect(c.slice(0, firstRed(c)).every((x) => x === 0)).toBe(true)
  })

  it('starts the red earlier for a driver faster than the reference, by braking physics', () => {
    expect(firstRed(show(80, 90))).toBeLessThan(firstRed(show(80, 80)))
  })

  it('shrinks the zone from its near end for a driver slower than the reference', () => {
    expect(firstRed(show(80, 72))).toBeGreaterThan(firstRed(show(80, 80)))
  })

  it('is all green once you are at the corner speed', () => {
    expect(show(brakeEnd - 5, 25).every((x) => x === 0)).toBe(true)
  })

  it('holds still while you coast', () => {
    const coastOn = (v: number): number => Math.sqrt(Math.max(0, v * v - 2 * defaultCoast(v) * 4))
    let v = 80
    const before = show(80, v)
    for (let at = 81; at < brakeStart; at++) {
      v = coastOn(v)
      const now = show(at, v)
      for (let k = 0; k < 100; k++) expect(now[k]).toBe(before[k + at - 80])
    }
  })

  it('only ever takes colour away while you brake harder than the reference', () => {
    let v = tiles[brakeStart]!.speed
    let prev = show(brakeStart, v)
    for (let at = brakeStart + 1; at < coastEnd && v > 25; at++) {
      v = Math.max(25, Math.sqrt(Math.max(0, v * v - 2 * 34 * 4)))
      const now = show(at, v)
      for (let k = 0; k + 1 < 140; k++) if (now[k]! > 0) expect(prev[k + 1]).toBe(now[k])
      prev = now
    }
  })

  it('works from the speed trace alone for a line with no pedal (the AI line)', () => {
    const bare = tiles.map(({ brake: _b, coast: _c, ...rest }) => rest)
    const c = show(80, 80, referenceZones(bare, brake, defaultCoast))
    expect(firstRed(c)).toBeGreaterThan(0)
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
    const ref = referenceZones(tiles, brake, coast)
    const n = tiles.length, out = new Float32Array(50)
    const sp = (i: number): number => tiles[((i % n) + n) % n]!.speed
    // Drive two laps doing what the tiles say, otherwise accelerating, up to 5%
    // over the reference.
    const at = new Float64Array(n)
    let v = sp(0)
    for (let s = 0; s < 2 * n; s++) {
      const i = s % n
      zoneCue(ref, i, 0, 50, v, coast, out)
      if (s >= n) at[i] = v
      // Brake as deep as the tile says (red full, taps lighter), coast on amber.
      const cue = Math.max(out[0]!, out[1]!)
      if (cue > 0.5) v = Math.sqrt(Math.max(0, v * v - 2 * (coast(v) + (brake(v) - coast(v)) * (cue - 0.5) * 2 * 0.9) * 4))
      else if (cue === 0.5) v = Math.sqrt(Math.max(0, v * v - 2 * coast(v) * 4))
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
