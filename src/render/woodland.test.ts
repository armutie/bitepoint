import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { finishBuild } from './buildScheduler'
import { buildTerrainSteps } from './terrain'
import { buildWoodlandSteps, planWoodland } from './woodland'

const pub = fileURLToPath(new URL('../../public/', import.meta.url))
const load = (id: string): Track => new Track(JSON.parse(readFileSync(`${pub}tracks/${id}.json`, 'utf-8')) as TrackData)

describe('woodland', () => {
  it.each(RELEASED_TRACKS)('%s: fills the outfield, stays off the circuit, within budget', (id) => {
    const track = load(id)
    const terrain = finishBuild(buildTerrainSteps(track))
    const trees = planWoodland(track, terrain)
    expect(trees.length).toBeGreaterThan(3000)
    expect(trees.length).toBeLessThanOrEqual(9000)
    for (const t of trees) expect(terrain.heightAndDist(t.x, t.y).d).toBeGreaterThan(40)
    const woods = finishBuild(buildWoodlandSteps(track, terrain))
    let triangles = 0, draws = 0
    woods.root.traverse((o) => {
      const m = o as THREE.InstancedMesh
      if (!m.isInstancedMesh) return
      triangles += m.geometry.getAttribute('position').count / 3 * m.count
      draws++
    })
    // Measured against the 4M-triangle first draft, which halved the frame rate.
    expect(triangles).toBeLessThan(1.0e6)
    expect(draws).toBeLessThan(100)
    woods.dispose()
  })
})
