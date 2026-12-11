import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { guidePathOf, type GuideLineFile } from '../core/guideLine'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { brakingEnvelope, guideTiles, referenceCue, zoneCue, type GuideTile } from './racingGuide'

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
  const show = (tiles: GuideTile[], at: number, speed: number): number[] => {
    const { env, falling } = brakingEnvelope(tiles, brake)
    zoneCue(referenceCue(tiles), env, falling, at, 0, 150, speed, out)
    return Array.from(out)
  }
  const firstOf = (c: number[], value: number): number => c.findIndex((x) => x === value)

  it('copies the reference: red where it braked, then amber where it coasted, then green', () => {
    const c = show(referenceLap(), 0, 80)
    const red = firstOf(c, 1), amber = c.findIndex((x, k) => k > red && x === 0.5)
    expect(red).toBeGreaterThan(95)
    expect(red).toBeLessThan(104) // the reference started braking at tile 100
    expect(amber).toBeGreaterThan(red)
    // Every tile between the first red and the first amber is red: one block.
    expect(c.slice(red, amber).every((x) => x === 1)).toBe(true)
    // Green again once the reference is back on the power.
    expect(c.slice(amber).some((x) => x === 0)).toBe(true)
  })

  it('starts the red earlier for a driver faster than the reference', () => {
    const tiles = referenceLap()
    // Same straight, but at 90 instead of 80.
    expect(firstOf(show(tiles, 0, 90), 1)).toBeLessThan(firstOf(show(tiles, 0, 80), 1))
  })

  it('goes green once you are already at the corner speed', () => {
    const c = show(referenceLap(), 90, 25)
    expect(c.every((x) => x === 0)).toBe(true)
  })

  it('holds still while you brake through it', () => {
    // Follow the reference's own speed into the corner; every tile still
    // ahead keeps the colour it had when braking began.
    const tiles = referenceLap()
    const atStart = show(tiles, 95, 80)
    for (let at = 96; at < 118; at++) {
      const now = show(tiles, at, tiles[at]!.speed)
      for (let k = 0; k + at < 125; k++) {
        if (tiles[at + k]!.speed <= 25 * 1.03) continue
        expect(now[k]).toBe(atStart[k + at - 95])
      }
    }
  })

  it('wraps round the lap', () => {
    const tiles = referenceLap()
    expect(show(tiles, tiles.length - 3, 40).every((c) => Number.isFinite(c))).toBe(true)
  })
})

describe('baked guide lines', () => {
  const pub = fileURLToPath(new URL('../../public/', import.meta.url))
  const files = readdirSync(`${pub}lines`).filter((f) => f.endsWith('.guide.json'))

  it('exist for every released circuit', () => {
    for (const id of RELEASED_TRACKS) expect(files.some((f) => f.startsWith(id + '.'))).toBe(true)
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
