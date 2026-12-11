import { describe, expect, it } from 'vitest'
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
    const shown = brakeUrgency(tiles, 60, 28, brake, out)
    expect(shown).toBeGreaterThan(30)
    for (let k = 0; k < shown; k++) expect(out[k]).toBeLessThan(0.55)
  })

  it('goes red before the corner for a driver carrying straight-line speed', () => {
    const tiles = straightIntoCorner()
    // 80 m/s, 140 m before the corner: needs (6400-625)/(2*140) ≈ 21 m/s² now,
    // more for every tile closer to the corner.
    const shown = brakeUrgency(tiles, 65, 80, brake, out)
    const red = Array.from(out.slice(0, shown)).findIndex((u) => u >= 0.95)
    expect(red).toBeGreaterThan(0)
    // And the tiles nearest the car are calmer than the ones at the braking point.
    expect(out[0]!).toBeLessThan(out[red]!)
  })

  it('wraps round the lap', () => {
    const tiles = straightIntoCorner()
    const shown = brakeUrgency(tiles, tiles.length - 3, 40, brake, out)
    expect(shown).toBeGreaterThan(30)
  })
})
