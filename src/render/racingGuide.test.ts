import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { guidePathOf, type GuideLineFile } from '../core/guideLine'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { brakingEnvelope, guideTiles, zoneCue, type GuideTile } from './racingGuide'

/** A straight 400 m long into a 25 m/s corner, then a straight again. */
function straightIntoCorner(): GuideTile[] {
  const n = 300
  const x = new Float64Array(n), y = new Float64Array(n), dist = new Float64Array(n), speed = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    x[i] = i * 4; dist[i] = i * 4
    speed[i] = i >= 100 && i < 110 ? 25 : 80
  }
  return guideTiles({ x, y, dist, speed, total: n * 4 })
}

describe('racing guide braking zones', () => {
  const brake = (): number => 30
  const out = new Float32Array(60)
  const zone = (tiles: GuideTile[], at: number, carry: number): number[] => {
    const { env, falling } = brakingEnvelope(tiles, brake)
    zoneCue(env, falling, at, 0, 60, carry, out)
    return Array.from(out)
  }
  const reds = (cues: number[], at: number): number[] => cues.flatMap((c, k) => c >= 1 ? [at + k] : [])

  it('shows no zone for a driver already slow enough', () => {
    for (const c of zone(straightIntoCorner(), 60, 22)) expect(c).toBeLessThan(0.5)
  })

  it('marks one red zone ending at the corner, with amber before it', () => {
    const cues = zone(straightIntoCorner(), 50, 80)
    const red = reds(cues, 50)
    expect(red.length).toBeGreaterThan(10)
    // Contiguous, and it ends at the corner's slowest point (tile 100).
    expect(red[red.length - 1]! - red[0]! + 1).toBe(red.length)
    expect(red[red.length - 1]).toBe(100)
    // Amber just before the red starts; green after the corner.
    expect(cues[red[0]! - 50 - 1]!).toBeGreaterThan(0)
    expect(cues[101 - 50]!).toBe(0)
  })

  it('starts the zone earlier the faster you come', () => {
    const fast = reds(zone(straightIntoCorner(), 40, 80), 40)[0]!
    const slower = reds(zone(straightIntoCorner(), 40, 60), 40)[0]!
    expect(fast).toBeLessThan(slower)
  })

  it('holds still while you brake through it, however you brake', () => {
    // Drive in at 80, brake at the first red tile with a stab-and-release
    // pattern. The guide latches the speed it saw when braking began, so
    // every red tile still ahead stays red until the car passes it.
    const tiles = straightIntoCorner()
    const guide = { latched: null as number | null }
    const { env, falling } = brakingEnvelope(tiles, brake)
    let s = 0, v = 80, t = 0
    let zoneAtOnset: number[] | null = null
    while (s < 400) {
      const at = Math.floor(s / 4)
      const braking = zoneAtOnset !== null && Math.floor(t * 4) % 2 === 0 // on, off, on, off...
      if (braking && guide.latched === null) guide.latched = v
      zoneCue(env, falling, at, 0, 60, guide.latched ?? v, out)
      const red = reds(Array.from(out), at)
      if (zoneAtOnset === null && red[0] === at + 2) zoneAtOnset = red
      if (zoneAtOnset) {
        // Exactly the onset zone, minus the tiles already driven over.
        expect(red).toEqual(zoneAtOnset.filter((i) => i >= at))
      }
      if (braking) v = Math.max(25, v - 30 / 60)
      if (zoneAtOnset) t += 1 / 60
      s += v / 60
    }
    expect(zoneAtOnset).not.toBeNull()
  })

  it('wraps round the lap', () => {
    const tiles = straightIntoCorner()
    expect(zone(tiles, tiles.length - 3, 40).every((c) => Number.isFinite(c))).toBe(true)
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
