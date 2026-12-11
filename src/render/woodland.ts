/**
 * Woodland: the countryside beyond the circuit.
 *
 * The hero trees in `driverEnvironment` are planted only where a driver looks
 * on approach, and out past them the ground ran bare to the hills, which is
 * what made the world read as empty. This fills the outfield the way farmland
 * around a real circuit is filled: woods on the rising ground, winding tree
 * lines along field boundaries, and the odd copse in between, thinning to
 * nothing near the circuit so no sightline or grandstand is lost.
 *
 * Cost is kept flat on purpose:
 * - four low-poly prototypes (lumpy lobed crowns and conifers, ~100-170
 *   triangles each), instanced, with per-instance size, lean and colour;
 * - grouped in 650 m chunks, so a chunk off screen costs nothing and the whole
 *   map is a few dozen draw calls;
 * - no shadow casting (the shadow box follows the car and ends long before the
 *   first wood), and part of the decorative layer that performance mode hides.
 *
 * A slow wind sway runs in the vertex shader, scaled by height up the tree, so
 * the outfield is never frozen.
 */
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { Track } from '../core/track'
import type { Terrain } from './terrain'

type Disposable = { dispose(): void }

/** Most trees any one circuit gets; spacing widens to stay under it. */
const MAX_TREES = 9000
/** Nothing closer to the road edge than this: run-off, stands and hero trees live there. */
const NEAR = 42
/** Out to here; beyond it the fog and the hills do the work. */
const FAR = 600
const CHUNK = 650

function makeNoise(seed: number): (x: number, y: number) => number {
  const hash = (ix: number, iy: number): number => {
    let h = (ix * 374761393 + iy * 668265263 + seed * 69069) >>> 0
    h = (h ^ (h >> 13)) >>> 0
    h = (h * 1274126177) >>> 0
    return ((h ^ (h >> 16)) >>> 0) / 0xffffffff
  }
  return (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y)
    const fx = x - ix, fy = y - iy
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy)
    return (hash(ix, iy) * (1 - sx) + hash(ix + 1, iy) * sx) * (1 - sy) +
      (hash(ix, iy + 1) * (1 - sx) + hash(ix + 1, iy + 1) * sx) * sy
  }
}

const rng = (seed: number) => (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 4294967296
}

export interface WoodlandTree { x: number; y: number; kind: number; height: number; width: number; lean: number; yaw: number; tone: number }

/**
 * Where the trees go. Pure, so it can be tested and timed without a GPU.
 *
 * Three layers of the same noise decide it: a slow field for woods (big
 * masses, more of them farther out where they make the skyline), a contour of
 * a second field for hedgerow tree lines (a line where the field crosses one
 * value winds like a real boundary), and a sparse scatter of copses.
 */
export function planWoodland(
  track: Track, terrain: Pick<Terrain, 'heightAndDist' | 'river'>,
  clearings: readonly { x: number; y: number; r: number }[] = [],
): WoodlandTree[] {
  const woods = makeNoise(track.seed ^ 0x6f0e57)
  const lines = makeNoise(track.seed ^ 0x11e5)
  const detail = makeNoise(track.seed ^ 0x2a7c)
  const random = rng((track.seed ^ 0x3d1f00d) >>> 0)
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (let i = 0; i < track.n; i++) {
    minX = Math.min(minX, track.cx[i]!); maxX = Math.max(maxX, track.cx[i]!)
    minY = Math.min(minY, track.cy[i]!); maxY = Math.max(maxY, track.cy[i]!)
  }
  minX -= FAR; maxX += FAR; minY -= FAR; maxY += FAR
  const river = terrain.river
  const nearRiver = (x: number, y: number): boolean =>
    river !== null && river.pts.some((p) => Math.abs(p.x - x) < 30 && Math.abs(p.y - y) < 30)

  // Thresholds come from each field's own distribution, so a coverage asked
  // for is the coverage delivered whatever the seed does to the histogram.
  const quantiles = (f: (x: number, y: number) => number, qs: number[]): number[] => {
    const probe = rng(0x9e3779b9), v: number[] = []
    for (let i = 0; i < 6000; i++) v.push(f(minX + probe() * (maxX - minX), minY + probe() * (maxY - minY)))
    v.sort((a, b) => a - b)
    return qs.map((q) => v[Math.min(v.length - 1, Math.floor(q * v.length))]!)
  }
  const woodField = (x: number, y: number): number => woods(x / 280, y / 280) * 0.8 + detail(x / 60, y / 60) * 0.2
  const lineField = (x: number, y: number): number => lines(x / 210, y / 210)
  const copseField = (x: number, y: number): number => woods(x / 45 + 31, y / 45 - 17)
  // Woods cover ~12% of the near outfield, ~34% of the far; the edge band is
  // the next 6% down; lines follow the median contour; copses are the top 2%.
  const [woodNear, woodFar, woodEdgeNear, woodEdgeFar] = quantiles(woodField, [0.88, 0.66, 0.82, 0.60]) as [number, number, number, number]
  const [lineLo, lineMid, lineHi] = quantiles(lineField, [0.47, 0.5, 0.53]) as [number, number, number]
  const [copse] = quantiles(copseField, [0.98]) as [number]

  const sample = (spacing: number): WoodlandTree[] => {
    const out: WoodlandTree[] = []
    for (let gy = minY; gy < maxY; gy += spacing) {
      for (let gx = minX; gx < maxX; gx += spacing) {
        const x = gx + (random() - 0.5) * spacing * 0.9
        const y = gy + (random() - 0.5) * spacing * 0.9
        const { d } = terrain.heightAndDist(x, y)
        if (d < NEAR || d > FAR) continue
        // Woods: the slow field above a threshold that drops with distance,
        // so the near outfield stays open and the far ground fills.
        const far = Math.min(1, (d - NEAR) / 300)
        const wood = woodField(x, y)
        const woodLimit = woodNear + (woodFar - woodNear) * far
        const edgeLimit = woodEdgeNear + (woodEdgeFar - woodEdgeNear) * far
        const inWood = wood > edgeLimit
        // Tree lines: a narrow band either side of one contour of `lines`.
        const l = lineField(x, y)
        const inLine = l > lineLo && l < lineHi && Math.abs(l - lineMid) < (lineHi - lineLo) * 0.25
          && detail(x / 25, y / 25) > 0.15
        // Copses: rare, small.
        const inCopse = copseField(x, y) > copse
        if (!inWood && !inLine && !inCopse) continue
        if (nearRiver(x, y)) continue
        if (clearings.some((c) => (c.x - x) ** 2 + (c.y - y) ** 2 < c.r * c.r)) continue
        // Thin the edge of a wood so its boundary is ragged, not a stencil.
        if (inWood && !inLine && wood < woodLimit && random() < 0.6) continue
        const r = random()
        const heart = Math.min(1, Math.max(0, (wood - edgeLimit) / Math.max(1e-6, woodFar - woodEdgeFar) * 0.5))
        const kind = inLine ? (r < 0.8 ? 0 : 3) : inWood ? (heart > 0.6 ? (r < 0.5 ? 2 : r < 0.85 ? 0 : 1) : (r < 0.5 ? 0 : r < 0.8 ? 1 : 2)) : (r < 0.6 ? 1 : 0)
        // Taller in the heart of a wood: the domed canopy is what reads as mass.
        const core = inWood ? heart : 0.4
        out.push({
          x, y, kind,
          height: (0.75 + random() * 0.45) * (0.85 + core * 0.35),
          width: 0.8 + random() * 0.45,
          lean: (random() - 0.5) * 0.08,
          yaw: random() * Math.PI * 2,
          tone: random(),
        })
      }
    }
    return out
  }
  let spacing = 9
  let trees = sample(spacing)
  while (trees.length > MAX_TREES) {
    spacing *= Math.sqrt(trees.length / MAX_TREES) * 1.02
    trees = sample(spacing)
  }
  return trees
}

/** A crown of overlapping lumpy lobes over a short trunk; vertex colour carries the shading. */
function lobedTree(seed: number, lobes: number, spread: number, crownBase: number, crownTop: number): THREE.BufferGeometry {
  const r = rng(seed)
  const parts: THREE.BufferGeometry[] = []
  const trunk = new THREE.CylinderGeometry(0.18, 0.32, crownBase + 1, 5, 1, true)
  trunk.translate(0, (crownBase + 1) / 2, 0)
  paint(trunk, () => [0.20, 0.16, 0.12])
  parts.push(trunk)
  const top = crownTop
  for (let i = 0; i < lobes; i++) {
    const t = lobes === 1 ? 0.5 : i / (lobes - 1)
    const a = i * 2.399 + r() * 0.5
    const reach = spread * (0.35 + r() * 0.55) * (1 - Math.abs(t - 0.45))
    const radius = spread * (0.55 + r() * 0.3) * (1 - t * 0.35)
    // Twenty faces a lobe: at 40 m and beyond, lumps and overlap carry the shape.
    const g = new THREE.IcosahedronGeometry(radius, 0)
    // Lumps: push each vertex in or out so the silhouette is never a ball.
    const pos = g.getAttribute('position') as THREE.BufferAttribute
    for (let v = 0; v < pos.count; v++) {
      const k = 0.82 + 0.3 * Math.abs(Math.sin(pos.getX(v) * 3.1 + seed) * Math.cos(pos.getZ(v) * 2.7 + pos.getY(v) * 1.9))
      pos.setXYZ(v, pos.getX(v) * k, pos.getY(v) * k * 0.85, pos.getZ(v) * k)
    }
    g.translate(Math.cos(a) * reach, crownBase + radius * 0.8 + t * (top - crownBase - radius * 1.4), Math.sin(a) * reach)
    parts.push(g)
  }
  const crown = mergeGeometries(parts.slice(1).map((g) => g.toNonIndexed()))!
  crown.computeVertexNormals()
  // Smooth the crown's normals outward from its centre, so it lights as one
  // volume rather than a pile of faceted balls.
  const cpos = crown.getAttribute('position') as THREE.BufferAttribute
  const nrm = crown.getAttribute('normal') as THREE.BufferAttribute
  const centre = new THREE.Vector3(0, (crownBase + top) / 2, 0)
  const v3 = new THREE.Vector3(), n3 = new THREE.Vector3()
  for (let v = 0; v < cpos.count; v++) {
    v3.fromBufferAttribute(cpos, v).sub(centre).normalize()
    n3.fromBufferAttribute(nrm, v).lerp(v3, 0.65).normalize()
    nrm.setXYZ(v, n3.x, n3.y, n3.z)
  }
  paint(crown, (x, y, z) => {
    // Darker low and inside (the canopy shades itself), lighter at the crown.
    const up = (y - crownBase) / (top - crownBase)
    const out = Math.min(1, Math.hypot(x, z) / spread)
    const k = 0.55 + 0.35 * up + 0.15 * out
    return [k, k, k]
  })
  for (const g of parts) g.dispose()
  const trunkFlat = trunk.toNonIndexed()
  const merged = mergeGeometries([trunkFlat, crown])!
  trunkFlat.dispose(); crown.dispose()
  return merged
}

/** Stacked, slightly drooping cones. */
function conifer(seed: number): THREE.BufferGeometry {
  const r = rng(seed)
  const parts: THREE.BufferGeometry[] = []
  const trunk = new THREE.CylinderGeometry(0.14, 0.26, 3, 5, 1, true)
  trunk.translate(0, 1.5, 0)
  paint(trunk, () => [0.2, 0.15, 0.11])
  parts.push(trunk.toNonIndexed())
  const tiers = 4
  for (let i = 0; i < tiers; i++) {
    const radius = 2.6 * (1 - i / tiers) + 0.5
    const height = 3.6 - i * 0.35
    const g = new THREE.ConeGeometry(radius * (0.9 + r() * 0.2), height, 9, 1, true)
    const pos = g.getAttribute('position') as THREE.BufferAttribute
    // Ragged hem: the rim's vertices dip unevenly, like real tiers of branches.
    for (let v = 0; v < pos.count; v++) if (pos.getY(v) < 0) pos.setY(v, pos.getY(v) - r() * 0.45)
    g.translate(0, 2.2 + i * 2.15 + height / 2, 0)
    g.computeVertexNormals()
    paint(g, (_x, y) => { const k = 0.55 + 0.35 * Math.min(1, (y - 2) / 10); return [k, k, k] })
    parts.push(g.toNonIndexed())
    g.dispose()
  }
  trunk.dispose()
  const merged = mergeGeometries(parts)!
  for (const g of parts) g.dispose()
  return merged
}

function paint(g: THREE.BufferGeometry, f: (x: number, y: number, z: number) => [number, number, number]): void {
  const pos = g.getAttribute('position') as THREE.BufferAttribute
  const c = new Float32Array(pos.count * 3)
  for (let v = 0; v < pos.count; v++) c.set(f(pos.getX(v), pos.getY(v), pos.getZ(v)), v * 3)
  g.setAttribute('color', new THREE.BufferAttribute(c, 3))
}

/** Canopy greens, per kind: broadleaf, round broadleaf, conifer, poplar. */
const GREENS: [number, number, number][][] = [
  [[0.25, 0.36, 0.27], [0.24, 0.42, 0.30], [0.22, 0.30, 0.25]],
  [[0.27, 0.40, 0.32], [0.20, 0.33, 0.27], [0.30, 0.45, 0.30]],
  [[0.17, 0.27, 0.22], [0.15, 0.24, 0.21], [0.19, 0.29, 0.22]],
  [[0.22, 0.42, 0.34], [0.20, 0.38, 0.32], [0.24, 0.46, 0.33]],
]

export function* buildWoodlandSteps(
  track: Track, terrain: Terrain, clearings: readonly { x: number; y: number; r: number }[] = [],
): Generator<void, { root: THREE.Group; count: number; dispose(): void }> {
  const disposables: Disposable[] = []
  const root = new THREE.Group()
  root.name = 'woodland'
  const off = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('woods') === 'off'
  const trees = off ? [] : planWoodland(track, terrain, clearings)
  yield
  const prototypes = [
    lobedTree(101, 7, 3.4, 2.6, 11),
    lobedTree(202, 5, 3.0, 2.2, 8.5),
    conifer(303),
    lobedTree(404, 6, 1.7, 1.6, 13),
  ]
  disposables.push(...prototypes)
  const time = { value: 0 }
  const material = new THREE.MeshLambertMaterial({ vertexColors: true })
  material.onBeforeCompile = (shader) => {
    shader.uniforms.woodTime = time
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float woodTime;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        // Sway grows with height up the tree; each tree has its own phase.
        float phase = instanceMatrix[3].x * 0.071 + instanceMatrix[3].z * 0.053;
        float sway = max(position.y - 2.0, 0.0) * 0.012;
        transformed.x += sin(woodTime * 0.9 + phase) * sway + sin(woodTime * 2.3 + phase * 1.7) * sway * 0.35;
        transformed.z += cos(woodTime * 0.7 + phase) * sway * 0.6;`)
  }
  material.customProgramCacheKey = () => 'woodland-sway-v1'
  disposables.push(material)

  // Bucket by chunk, then by prototype.
  const chunks = new Map<string, WoodlandTree[][]>()
  for (const t of trees) {
    const key = Math.floor(t.x / CHUNK) + ',' + Math.floor(t.y / CHUNK)
    let c = chunks.get(key)
    if (!c) { c = [[], [], [], []]; chunks.set(key, c) }
    c[t.kind]!.push(t)
  }
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(), p = new THREE.Vector3()
  const colour = new THREE.Color()
  const tick = (): void => { time.value = performance.now() / 1000 }
  for (const byKind of chunks.values()) {
    yield
    for (let kind = 0; kind < 4; kind++) {
      const list = byKind[kind]!
      if (list.length === 0) continue
      const mesh = new THREE.InstancedMesh(prototypes[kind]!, material, list.length)
      for (let i = 0; i < list.length; i++) {
        const t = list[i]!
        p.set(t.x, terrain.height(t.x, t.y) - 0.3, -t.y)
        q.setFromEuler(e.set(t.lean, t.yaw, t.lean * 0.6, 'YXZ'))
        s.set(t.width, t.height, t.width)
        mesh.setMatrixAt(i, m.compose(p, q, s))
        const g = GREENS[kind]!, a = g[Math.floor(t.tone * g.length) % g.length]!, b = g[(Math.floor(t.tone * g.length) + 1) % g.length]!
        const f = (t.tone * g.length) % 1
        colour.setRGB(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, THREE.SRGBColorSpace)
        mesh.setColorAt(i, colour)
      }
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      mesh.computeBoundingSphere()
      mesh.castShadow = false
      mesh.receiveShadow = false
      // Any visible chunk advances the shared clock.
      mesh.onBeforeRender = tick
      root.add(mesh)
      disposables.push(mesh)
    }
  }
  return { root, count: trees.length, dispose(): void { for (const d of disposables) d.dispose() } }
}
