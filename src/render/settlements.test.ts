import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { Track, type TrackData } from '../core/track'
import { RELEASED_TRACKS } from '../shared/released'
import { finishBuild } from './buildScheduler'
import { buildSettlementSteps, planSettlements, settlementClearings } from './settlements'
import { buildTerrainSteps } from './terrain'
import { planWoodland } from './woodland'

const pub = fileURLToPath(new URL('../../public/', import.meta.url))
const load = (id: string): Track => new Track(JSON.parse(readFileSync(`${pub}tracks/${id}.json`, 'utf-8')) as TrackData)

describe('settlements', () => {
  it.each(RELEASED_TRACKS)('%s: farms and hamlets off the circuit, clear of trees, cheap', (id) => {
    const track = load(id)
    const terrain = finishBuild(buildTerrainSteps(track))
    const plan = planSettlements(track, terrain)
    const buildings = plan.flatMap((s) => s.buildings)
    expect(plan.length).toBeGreaterThanOrEqual(5)
    expect(plan.some((s) => s.kind === 'hamlet')).toBe(true)
    for (const b of buildings) expect(terrain.heightAndDist(b.x, b.y).d).toBeGreaterThan(55)
    const clearings = settlementClearings(plan)
    for (const t of planWoodland(track, terrain, clearings)) {
      for (const c of clearings) expect(Math.hypot(t.x - c.x, t.y - c.y)).toBeGreaterThanOrEqual(c.r)
    }
    const built = finishBuild(buildSettlementSteps(track, terrain, plan))
    let triangles = 0, draws = 0
    built.root.traverse((o) => {
      const m = o as THREE.Mesh
      if (!m.isMesh) return
      triangles += m.geometry.getAttribute('position').count / 3
      draws++
    })
    expect(triangles).toBeLessThan(30_000)
    expect(draws).toBeLessThan(30)
    built.dispose()
  })
})
