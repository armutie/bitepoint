/**
 * The racing line for easy mode: tiles on the road that show where to drive,
 * and that rise and turn amber, then red, when you need to brake.
 *
 * The brake cue is worked out from YOUR speed, not drawn in fixed places. For
 * each tile ahead it asks: if I carry my current speed to this tile, how hard
 * would I have to brake from there to make every corner speed beyond it? Easy
 * against what the car can brake, the tile stays a quiet green. Getting close to
 * the limit, it lifts and goes amber: brake soon. At or past it, red: brake
 * now. A driver who is already slow sees a green line all the way round, and a
 * fast one sees colour exactly where it matters, so it guides without nagging.
 *
 * The line itself is a fast driven lap where one is baked (see
 * `bakeGuideLines.ts`), so the corner speeds are ones a person has carried;
 * otherwise the AI's line.
 *
 * Cheap by construction: one instanced draw of at most WINDOW tiles, rewritten
 * each frame (a few kilobytes), unlit, no shadows.
 */
import * as THREE from 'three'
import type { GuidePath } from '../core/guideLine'

/** Metres between tiles. */
const STEP = 4
/** How far ahead tiles are drawn, and how far ahead the brake cue looks. */
const SHOW = 190
const LOOK = 320
/** Tiles from just behind the car to SHOW ahead. */
const BEHIND = 2
const WINDOW = Math.ceil(SHOW / STEP) + BEHIND + 1
/** A few percent over the line's speed is not worth a cue: lifting off covers it. */
const SLACK = 1.03

const GREEN = new THREE.Color(0x3ee08a)
const AMBER = new THREE.Color(0xffb627)
const RED = new THREE.Color(0xff3b30)

export interface GuideTile { x: number; y: number; yaw: number; dist: number; speed: number }

/** Tiles every STEP metres along the line, each with the speed wanted there. */
export function guideTiles(line: Pick<GuidePath, 'x' | 'y' | 'dist' | 'speed' | 'total'>): GuideTile[] {
  const n = line.x.length
  const out: GuideTile[] = []
  let i = 0
  for (let d = 0; d < line.total - STEP * 0.5; d += STEP) {
    while (i < n - 1 && line.dist[i + 1]! <= d) i++
    const j = (i + 1) % n
    const d0 = line.dist[i]!, d1 = j === 0 ? line.total : line.dist[j]!
    const t = d1 > d0 ? (d - d0) / (d1 - d0) : 0
    out.push({
      x: line.x[i]! + (line.x[j]! - line.x[i]!) * t,
      y: line.y[i]! + (line.y[j]! - line.y[i]!) * t,
      dist: d,
      yaw: Math.atan2(line.y[j]! - line.y[i]!, line.x[j]! - line.x[i]!),
      speed: line.speed[i]! + (line.speed[j]! - line.speed[i]!) * t,
    })
  }
  return out
}

/**
 * How urgent braking is at tiles `at + first` onwards (`count` of them), 0
 * (nothing to do) to 1+ (at or past the limit), for a car doing `speed`.
 *
 * `brake(v)` is the deceleration the car can actually make at speed v.
 * Pure, so the behaviour is testable without a GPU.
 */
export function brakeUrgency(
  tiles: readonly GuideTile[], at: number, first: number, count: number,
  speed: number, brake: (v: number) => number, out: Float32Array,
): void {
  const n = tiles.length
  const look = Math.min(n - 1, Math.ceil(LOOK / STEP))
  const v2 = speed * speed
  const limit = Math.max(1, brake(speed))
  for (let k = 0; k < count; k++) {
    const a = first + k
    // Carry today's speed to this tile, then brake for everything after it.
    let need = 0
    for (let b = Math.max(a + 1, 1); b <= look; b++) {
      const vk = tiles[(at + b) % n]!.speed * SLACK
      if (vk >= speed) continue
      const nb = (v2 - vk * vk) / (2 * (b - a) * STEP)
      if (nb > need) need = nb
    }
    out[k] = need / limit
  }
}

/** Nearest tile to (x, y), searched near the last answer; the car moves a few metres a frame. */
function nearestTile(tiles: readonly GuideTile[], x: number, y: number, from: number, wide: boolean): number {
  const n = tiles.length
  let best = from, bestD = Infinity
  const lo = wide ? 0 : -6, hi = wide ? n : 20
  for (let d = lo; d < hi; d++) {
    const i = ((wide ? d : from + d) % n + n) % n
    const dd = (tiles[i]!.x - x) ** 2 + (tiles[i]!.y - y) ** 2
    if (dd < bestD) { bestD = dd; best = i }
  }
  return best
}

export class RacingGuide {
  readonly mesh: THREE.InstancedMesh
  private readonly tiles: GuideTile[]
  private readonly heights: Float32Array
  private readonly urgency = new Float32Array(WINDOW)
  private readonly alpha: THREE.InstancedBufferAttribute
  private at = 0
  private lost = true
  private readonly m = new THREE.Matrix4()
  private readonly q = new THREE.Quaternion()
  private readonly e = new THREE.Euler()
  private readonly p = new THREE.Vector3()
  private readonly s = new THREE.Vector3(1, 1, 1)
  private readonly c = new THREE.Color()

  constructor(line: GuidePath, height: (x: number, y: number) => number, private readonly brake: (v: number) => number) {
    this.tiles = guideTiles(line)
    this.heights = Float32Array.from(this.tiles, (t) => height(t.x, t.y))
    // Long along the line (local +x after the yaw), and narrow: a stripe, not a lane.
    const geometry = new THREE.BoxGeometry(2.2, 0.03, 0.55)
    this.alpha = new THREE.InstancedBufferAttribute(new Float32Array(WINDOW), 1)
    geometry.setAttribute('aAlpha', this.alpha)
    const material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false })
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aAlpha;\nvarying float vAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlpha = aAlpha;')
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vAlpha;')
        .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( diffuse, opacity * vAlpha );')
    }
    material.customProgramCacheKey = () => 'racing-guide-v2'
    this.mesh = new THREE.InstancedMesh(geometry, material, WINDOW)
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    this.mesh.setColorAt(0, GREEN)
    this.mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage)
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = 2
    this.mesh.count = 0
    this.mesh.name = 'racing-guide'
  }

  /** Re-place the tiles around a car at (x, y) doing `speed` m/s. */
  update(x: number, y: number, speed: number): void {
    const tiles = this.tiles
    const n = tiles.length
    if (n === 0) return
    this.at = nearestTile(tiles, x, y, this.at, this.lost)
    const t0 = tiles[this.at]!
    // Off the line by a long way (a reset, a spin into the gravel): search the whole lap next frame.
    this.lost = Math.hypot(t0.x - x, t0.y - y) > 40
    // Where the car is along the line, continuously rather than tile by tile,
    // so every tile's fade moves smoothly with the car instead of popping.
    const along = (x - t0.x) * Math.cos(t0.yaw) + (y - t0.y) * Math.sin(t0.yaw)
    const first = -BEHIND
    brakeUrgency(tiles, this.at, first, WINDOW, Math.max(0, speed), this.brake, this.urgency)
    for (let k = 0; k < WINDOW; k++) {
      const i = ((this.at + first + k) % n + n) % n
      const t = tiles[i]!
      const ahead = (first + k) * STEP - along
      const cue = THREE.MathUtils.smoothstep(this.urgency[k]!, 0.55, 0.95)
      const lift = cue * 0.14
      this.p.set(t.x, this.heights[i]! + 0.03 + lift, -t.y)
      // Pitched nose-up as it lifts, like a tile standing up off the road.
      this.q.setFromEuler(this.e.set(0, t.yaw, cue * 0.2, 'YXZ'))
      this.mesh.setMatrixAt(k, this.m.compose(this.p, this.q, this.s))
      if (cue < 0.5) this.c.copy(GREEN).lerp(AMBER, cue * 2)
      else this.c.copy(AMBER).lerp(RED, (cue - 0.5) * 2)
      this.mesh.setColorAt(k, this.c)
      // Fades away over the last 14 m as the car runs onto it, and in at the far end.
      const near = THREE.MathUtils.smoothstep(ahead, -1, 14)
      const far = THREE.MathUtils.smoothstep(SHOW - ahead, 0, 50)
      this.alpha.setX(k, near * far * (0.24 + 0.5 * cue))
    }
    this.mesh.count = WINDOW
    this.mesh.instanceMatrix.needsUpdate = true
    this.mesh.instanceColor!.needsUpdate = true
    this.alpha.needsUpdate = true
  }

  dispose(): void {
    this.mesh.geometry.dispose()
    ;(this.mesh.material as THREE.Material).dispose()
    this.mesh.dispose()
  }
}
