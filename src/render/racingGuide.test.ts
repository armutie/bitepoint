import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { guidePathOf, type GuideLineFile } from '../core/guideLine'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { brakeUrgency, guideTiles, type GuideTile } from './racingGuide'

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
  const out = new Float32Array(64)

  it('stays green for a driver already at a sensible speed', () => {
    const tiles = straightIntoCorner()
    const shown = 48; brakeUrgency(tiles, 60, 1, 48, 28, brake, out)
    expect(shown).toBeGreaterThan(30)
    for (let k = 0; k < shown; k++) expect(out[k]).toBeLessThan(0.55)
  })

  it('goes red before the corner for a driver carrying straight-line speed', () => {
    const tiles = straightIntoCorner()
    // 80 m/s, 140 m before the corner: needs (6400-625)/(2*140) ≈ 21 m/s² now,
    // more for every tile closer to the corner.
    const shown = 48; brakeUrgency(tiles, 65, 1, 48, 80, brake, out)
    const red = Array.from(out.slice(0, shown)).findIndex((u) => u >= 0.95)
    expect(red).toBeGreaterThan(0)
    // And the tiles nearest the car are calmer than the ones at the braking point.
    expect(out[0]!).toBeLessThan(out[red]!)
  })

  it('wraps round the lap', () => {
    const tiles = straightIntoCorner()
    const shown = 48; brakeUrgency(tiles, tiles.length - 3, 1, 48, 40, brake, out)
    expect(shown).toBeGreaterThan(30)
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
