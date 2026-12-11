/**
 * Settlements: the farms, hamlets and industrial units out past the fence.
 *
 * Woods alone make the countryside green but uninhabited. A few pitched roofs
 * among them, a barn beside a farmhouse, a block of sheds off towards town,
 * say that people live here and the circuit is part of somewhere.
 *
 * Built the same blocky way as the rest of the outfield: boxes, gable roofs,
 * and dark window bands, flat shaded from vertex colour. That keeps it cheap
 * (a few thousand triangles a circuit, one draw per 650 m chunk) and in the
 * same style as the woods. It is cheap enough to stay on in performance mode,
 * where it is most of what is left out there to look at.
 */
import * as THREE from 'three'
import type { Track } from '../core/track'
import type { Terrain } from './terrain'

/** Closest a building may come to the road edge: stands, run-off and hero trees are inside this. */
const NEAR = 110
const FAR = 520
/** Sites at least this far apart, so each reads as its own place. */
const SPACING = 230
const CHUNK = 650

const rng = (seed: number) => (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 4294967296
}

export type Roof = 'gable' | 'flat'

export interface Building {
  x: number; y: number; yaw: number
  /** Along the ridge, across it, and to the eaves. */
  w: number; d: number; h: number
  roof: Roof
  wall: number; roofColour: number
  /** Window bands on the long walls: 0 none, else storeys. */
  storeys: number
}

export interface Settlement { kind: 'farm' | 'hamlet' | 'works'; x: number; y: number; radius: number; buildings: Building[] }

const WALLS = [0xd9d1bf, 0xcfc3ab, 0xe3ddd0, 0xb7a68a, 0xa86a4c, 0xc9b79c]
const ROOFS = [0x6e4438, 0x50555d, 0x7d3f35, 0x44484f, 0x5d4a3e]
const BARNS = [0x8a3b2e, 0x6b6f66, 0x7a5a3d, 0x5b6470]
const CLADDING = [0xa9b1b8, 0x8d99a3, 0xc2c6c6, 0x6f8190]

/**
 * Where the settlements go. Pure, so it is testable without a GPU.
 *
 * Candidate points on a jittered grid in the outfield band; flat enough
 * ground; away from the river; then greedily kept in a random order with a
 * minimum spacing. The kind follows distance: farms anywhere, hamlets in the
 * middle band, the odd industrial estate farther out.
 */
export function planSettlements(track: Track, terrain: Pick<Terrain, 'heightAndDist' | 'river'>): Settlement[] {
  const random = rng((track.seed ^ 0x5e771e) >>> 0)
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (let i = 0; i < track.n; i++) {
    minX = Math.min(minX, track.cx[i]!); maxX = Math.max(maxX, track.cx[i]!)
    minY = Math.min(minY, track.cy[i]!); maxY = Math.max(maxY, track.cy[i]!)
  }
  minX -= FAR; maxX += FAR; minY -= FAR; maxY += FAR
  const river = terrain.river
  const nearRiver = (x: number, y: number, r: number): boolean =>
    river !== null && river.pts.some((p) => Math.hypot(p.x - x, p.y - y) < r + 25)

  const candidates: { x: number; y: number; d: number }[] = []
  const step = 70
  for (let gy = minY; gy < maxY; gy += step) {
    for (let gx = minX; gx < maxX; gx += step) {
      const x = gx + (random() - 0.5) * step * 0.8, y = gy + (random() - 0.5) * step * 0.8
      const { d } = terrain.heightAndDist(x, y)
      if (d < NEAR || d > FAR) continue
      candidates.push({ x, y, d })
    }
  }
  // Shuffle, then keep greedily.
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!]
  }
  const lengthKm = track.length / 1000
  const wanted = Math.round(7 + lengthKm * 2.5)
  const out: Settlement[] = []
  for (const c of candidates) {
    if (out.length >= wanted) break
    if (out.some((s) => Math.hypot(s.x - c.x, s.y - c.y) < SPACING)) continue
    const r = random()
    const kind: Settlement['kind'] = c.d > 330 && r < 0.22 ? 'works' : c.d > 160 && c.d < 450 && r < 0.5 ? 'hamlet' : 'farm'
    const radius = kind === 'hamlet' ? 60 : kind === 'works' ? 70 : 38
    if (nearRiver(c.x, c.y, radius)) continue
    // Every building has to clear the road too, not just the centre.
    if (terrain.heightAndDist(c.x, c.y).d - radius < NEAR - 40) continue
    // Flat enough: a farm on a 1-in-5 slope reads as a mistake.
    let lo = Infinity, hi = -Infinity
    for (let a = 0; a < 6; a++) {
      const h = terrain.heightAndDist(c.x + Math.cos(a) * radius, c.y + Math.sin(a) * radius).h
      lo = Math.min(lo, h); hi = Math.max(hi, h)
    }
    if (hi - lo > radius * 0.18) continue
    const buildings = kind === 'farm' ? farm(c.x, c.y, random) : kind === 'hamlet' ? hamlet(c.x, c.y, random) : works(c.x, c.y, random)
    out.push({ kind, x: c.x, y: c.y, radius, buildings })
  }
  return out
}

const pick = <T>(list: readonly T[], r: () => number): T => list[Math.floor(r() * list.length) % list.length]!

/** Place a building at local (u, v) in a frame turned by `yaw` about (cx, cy). */
function placed(cx: number, cy: number, yaw: number, u: number, v: number, b: Omit<Building, 'x' | 'y' | 'yaw'>, turn = 0): Building {
  const c = Math.cos(yaw), s = Math.sin(yaw)
  return { ...b, x: cx + u * c - v * s, y: cy + u * s + v * c, yaw: yaw + turn }
}

function farm(cx: number, cy: number, r: () => number): Building[] {
  const yaw = r() * Math.PI * 2
  const out: Building[] = [
    placed(cx, cy, yaw, -14, 6, { w: 11, d: 8, h: 6, roof: 'gable', wall: pick(WALLS, r), roofColour: pick(ROOFS, r), storeys: 2 }),
    placed(cx, cy, yaw, 10, -4, { w: 26, d: 13, h: 7.5, roof: 'gable', wall: pick(BARNS, r), roofColour: pick([0x4b4f55, 0x5a3a30], r), storeys: 0 }),
  ]
  if (r() < 0.8) out.push(placed(cx, cy, yaw, 10, 14, { w: 18, d: 8, h: 4.5, roof: 'flat', wall: pick(CLADDING, r), roofColour: 0x5f6368, storeys: 0 }))
  if (r() < 0.6) out.push(placed(cx, cy, yaw, 27, 8, { w: 4.5, d: 4.5, h: 12, roof: 'flat', wall: 0xb8bcbc, roofColour: 0x9da2a3, storeys: 0 }))
  if (r() < 0.5) out.push(placed(cx, cy, yaw, -16, -10, { w: 7, d: 6, h: 3.5, roof: 'gable', wall: pick(WALLS, r), roofColour: pick(ROOFS, r), storeys: 0 }, Math.PI / 2))
  return out
}

function hamlet(cx: number, cy: number, r: () => number): Building[] {
  const yaw = r() * Math.PI * 2
  const out: Building[] = []
  // Houses either side of a lane along local u, with the odd kink.
  const houses = 6 + Math.floor(r() * 6)
  for (let i = 0; i < houses; i++) {
    const side = i % 2 === 0 ? 1 : -1
    const u = -48 + (i >> 1) * (96 / Math.ceil(houses / 2)) + (r() - 0.5) * 6
    const v = side * (11 + r() * 5) + Math.sin(u / 30) * 6
    const big = r()
    out.push(placed(cx, cy, yaw, u, v, {
      w: 8 + big * 5, d: 7 + r() * 2, h: big > 0.7 ? 6.5 : 5.2,
      roof: 'gable', wall: pick(WALLS, r), roofColour: pick(ROOFS, r), storeys: 2,
    }, (r() - 0.5) * 0.15))
  }
  // A church or hall, end-on to the lane.
  if (r() < 0.6) {
    out.push(placed(cx, cy, yaw, 30, 0, { w: 18, d: 9, h: 8, roof: 'gable', wall: 0xc8c0ae, roofColour: 0x4a4e55, storeys: 0 }, Math.PI / 2))
    out.push(placed(cx, cy, yaw, 30, 12, { w: 5, d: 5, h: 17, roof: 'flat', wall: 0xc2baa8, roofColour: 0x4a4e55, storeys: 0 }))
  }
  return out
}

function works(cx: number, cy: number, r: () => number): Building[] {
  const yaw = r() * Math.PI * 2
  const out: Building[] = []
  const units = 3 + Math.floor(r() * 3)
  for (let i = 0; i < units; i++) {
    const row = i % 2, col = i >> 1
    out.push(placed(cx, cy, yaw, -40 + col * 42 + (r() - 0.5) * 6, row ? 22 : -22, {
      w: 34 + r() * 12, d: 20 + r() * 8, h: 8 + r() * 4,
      roof: r() < 0.6 ? 'flat' : 'gable', wall: pick(CLADDING, r), roofColour: pick([0x5c6166, 0x6f7477, 0x4e5a63], r), storeys: 1,
    }))
  }
  // A chimney.
  if (r() < 0.5) out.push(placed(cx, cy, yaw, 50, 0, { w: 2.4, d: 2.4, h: 28, roof: 'flat', wall: 0x8c7d70, roofColour: 0x3a3a3a, storeys: 0 }))
  return out
}

/** Clearings for the woodland planner: no tree inside a settlement. */
export const settlementClearings = (s: readonly Settlement[]): { x: number; y: number; r: number }[] =>
  s.map((t) => ({ x: t.x, y: t.y, r: t.radius + 8 }))

/** Geometry, non-indexed with flat normals and vertex colour, in three's frame (sim y → -z). */
class Mesher {
  readonly pos: number[] = []
  readonly col: number[] = []
  private readonly c = new THREE.Color()
  tri(a: number[], b: number[], c: number[], colour: number, shade = 1): void {
    this.pos.push(...a, ...b, ...c)
    this.c.set(colour).multiplyScalar(shade)
    for (let i = 0; i < 3; i++) this.col.push(this.c.r, this.c.g, this.c.b)
  }
  quad(a: number[], b: number[], c: number[], d: number[], colour: number, shade = 1): void {
    this.tri(a, b, c, colour, shade); this.tri(a, c, d, colour, shade)
  }
}

function addBuilding(m: Mesher, b: Building, terrain: Pick<Terrain, 'height'>): void {
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw)
  const hw = b.w / 2, hd = b.d / 2
  // Ground: sit on the lowest corner, sunk a little so no edge floats.
  let ground = Infinity
  for (const [u, v] of [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]] as const) {
    ground = Math.min(ground, terrain.height(b.x + u * c - v * s, b.y + u * s + v * c))
  }
  const y0 = ground - 1.2, eave = ground + b.h
  const at = (u: number, v: number, y: number): number[] => [b.x + u * c - v * s, y, -(b.y + u * s + v * c)]
  // Walls: counter-clockwise seen from outside, so FrontSide works.
  const corners: [number, number][] = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]]
  for (let i = 0; i < 4; i++) {
    const [u0, v0] = corners[i]!, [u1, v1] = corners[(i + 1) % 4]!
    // A touch of directional shade so adjacent walls separate even in flat light.
    const shade = i % 2 === 0 ? 0.92 : 1.0
    m.quad(at(u0, v0, y0), at(u0, v0, eave), at(u1, v1, eave), at(u1, v1, y0), b.wall, shade)
    // Window bands on the long walls (i = 0 and 2 run along u).
    if (b.storeys > 0 && i % 2 === 0) {
      const len = Math.hypot(u1 - u0, v1 - v0)
      // Just proud of the wall, on its outward side (-v for i = 0, +v for i = 2).
      const sign = i === 0 ? -1 : 1
      const off = 0.06 * sign
      for (let k = 0; k < b.storeys; k++) {
        const wy0 = ground + 1.1 + k * 2.7, wy1 = wy0 + 1.2
        if (wy1 > eave - 0.4) break
        const inset = Math.min(1.2, len * 0.12)
        const ua = u0 + (u1 - u0) * (inset / len), ub = u1 - (u1 - u0) * (inset / len)
        m.quad(at(ua, v0 + off, wy0), at(ua, v0 + off, wy1), at(ub, v1 + off, wy1), at(ub, v1 + off, wy0), 0x2b3037, 1)
      }
    }
  }
  if (b.roof === 'flat') {
    m.quad(at(-hw, -hd, eave), at(-hw, hd, eave), at(hw, hd, eave), at(hw, -hd, eave), b.roofColour)
    return
  }
  // Gable: ridge along u, overhanging the walls a little.
  const ridge = eave + Math.min(b.d * 0.45, 4.5)
  const ou = hw + 0.4, ov = hd + 0.5
  m.quad(at(-ou, -ov, eave - 0.2), at(-ou, 0, ridge), at(ou, 0, ridge), at(ou, -ov, eave - 0.2), b.roofColour, 0.85)
  m.quad(at(ou, ov, eave - 0.2), at(ou, 0, ridge), at(-ou, 0, ridge), at(-ou, ov, eave - 0.2), b.roofColour, 1.0)
  // Gable ends, in the wall colour.
  m.tri(at(-hw, -hd, eave), at(-hw, hd, eave), at(-hw, 0, ridge), b.wall, 0.92)
  m.tri(at(hw, hd, eave), at(hw, -hd, eave), at(hw, 0, ridge), b.wall, 0.92)
}

export function* buildSettlementSteps(
  track: Track, terrain: Terrain, settlements = planSettlements(track, terrain),
): Generator<void, { root: THREE.Group; buildings: number; dispose(): void }> {
  const root = new THREE.Group()
  root.name = 'settlements'
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
  const geometries: THREE.BufferGeometry[] = []
  const chunks = new Map<string, Building[]>()
  let count = 0
  for (const s of settlements) for (const b of s.buildings) {
    const key = Math.floor(b.x / CHUNK) + ',' + Math.floor(b.y / CHUNK)
    let list = chunks.get(key)
    if (!list) { list = []; chunks.set(key, list) }
    list.push(b)
    count++
  }
  for (const list of chunks.values()) {
    yield
    const m = new Mesher()
    for (const b of list) addBuilding(m, b, terrain)
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(m.pos, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(m.col, 3))
    g.computeVertexNormals()
    g.computeBoundingSphere()
    const mesh = new THREE.Mesh(g, material)
    mesh.castShadow = false
    mesh.receiveShadow = false
    root.add(mesh)
    geometries.push(g)
  }
  return { root, buildings: count, dispose(): void { material.dispose(); for (const g of geometries) g.dispose() } }
}
