import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { guidePathOf, type GuideLineFile } from '../core/guideLine'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { brakeCue, guideTiles, type GuideTile } from './racingGuide'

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

describe('racing guide brake cue', () => {
  const brake = (): number => 30
  const out = new Float32Array(48)
  const cue = (tiles: GuideTile[], at: number, speed: number, decel = 0): number[] => {
    brakeCue(tiles, at, 1, 48, speed, decel, brake, out)
    return Array.from(out)
  }

  it('stays green for a driver well under the corner speed', () => {
    for (const u of cue(straightIntoCorner(), 60, 22)) expect(u).toBeLessThan(0.9)
  })

  it('marks the braking zone red for a driver carrying straight-line speed', () => {
    // 80 m/s into 25 m/s at 30 m/s² needs ~96 m; the corner is tile 100.
    const u = cue(straightIntoCorner(), 60, 80)
    const red = u.findIndex((x) => x >= 1)
    expect(red).toBeGreaterThan(5)
    expect(u[0]!).toBeLessThan(0.9)
  })

  it('drive it: brake at the first red tile, and the red ahead clears before the corner', () => {
    // Coast at 80 m/s until a tile two ahead turns red, then brake at the
    // car's limit. While braking properly, the tiles past the release point
    // must go green — not stay red to the corner and collapse at the bottom.
    const tiles = straightIntoCorner()
    let s = 0, v = 80, decel = 0
    const dt = 1 / 60
    let releaseVisible = false
    let maxRedWhileBraking = 0
    while (s < 400) {
      const at = Math.floor(s / 4)
      const u = cue(tiles, at, v, decel)
      if (decel === 0 && u[1]! >= 1) { decel = 30; continue }
      if (decel > 0) {
        // Tiles past the corner apex (tile 100) are the exit; look only up to it.
        const toCorner = 100 - at - 1
        const red = u.slice(0, Math.max(0, toCorner)).filter((x) => x >= 1).length
        maxRedWhileBraking = Math.max(maxRedWhileBraking, red)
        if (at < 95 && toCorner > 2 && u[toCorner - 1]! < 0.9) releaseVisible = true
      }
      if (decel > 0 && v <= 25.5) break
      v = Math.max(0, v - decel * dt)
      s += v * dt
    }
    expect(decel).toBeGreaterThan(0)
    // Braking at the limit never leaves more than a tile or two red ahead...
    expect(maxRedWhileBraking).toBeLessThanOrEqual(2)
    // ...and the end of braking shows up green while the car is still braking.
    expect(releaseVisible).toBe(true)
    // It braked early enough to make the corner.
    expect(s).toBeLessThan(100 * 4 + 4)
  })

  it('stays red at the far end for a driver braking too gently', () => {
    const tiles = straightIntoCorner()
    // At the braking point (80 m/s, ~100 m out) but only braking at half the limit.
    const u = cue(tiles, 75, 80, 15)
    expect(u.slice(0, 24).some((x) => x >= 1)).toBe(true)
  })

  it('wraps round the lap', () => {
    const tiles = straightIntoCorner()
    const u = cue(tiles, tiles.length - 3, 40)
    expect(u.every((x) => Number.isFinite(x))).toBe(true)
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
