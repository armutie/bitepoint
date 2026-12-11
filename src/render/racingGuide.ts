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
 * Cheap by construction: one instanced draw of at most WINDOW tiles, rewritten
 * each frame (a few kilobytes), unlit, no shadows.
 */
import * as THREE from 'three'
import type { RacingLine } from '../core/racingLine'

/** Metres between tiles. */
const STEP = 4
/** How far ahead tiles are drawn, and how far ahead the brake cue looks. */
const SHOW = 190
const LOOK = 320
const WINDOW = Math.ceil(SHOW / STEP) + 2
/** First tile this far ahead of the car, so none is drawn under the nose. */
const LEAD = 5
/** A few percent over the plan's speed is not worth a cue: lifting off covers it. */
const SLACK = 1.06

const GREEN = new THREE.Color(0x35d17a)
const AMBER = new THREE.Color(0xffb627)
const RED = new THREE.Color(0xff3b30)

export interface GuideTile { x: number; y: number; yaw: number; dist: number; speed: number }

/** Tiles every STEP metres along the line, each with the speed the plan wants there. */
export function guideTiles(line: Pick<RacingLine, 'x' | 'y' | 'dist' | 'speed' | 'total'>): GuideTile[] {
  const n = line.x.length
  const out: GuideTile[] = []
  let i = 0
  for (let d = 0; d < line.total - STEP * 0.5; d += STEP) {
    while (i < n - 1 && line.dist[i + 1]! <= d) i++
    const j = (i + 1) % n
    const d0 = line.dist[i]!, d1 = j === 0 ? line.total : line.dist[j]!
    const t = d1 > d0 ? (d - d0) / (d1 - d0) : 0
    const x = line.x[i]! + (line.x[j]! - line.x[i]!) * t
    const y = line.y[i]! + (line.y[j]! - line.y[i]!) * t
    out.push({
      x, y, dist: d,
      yaw: Math.atan2(line.y[j]! - line.y[i]!, line.x[j]! - line.x[i]!),
      speed: line.speed[i]! + (line.speed[j]! - line.speed[i]!) * t,
    })
  }
  return out
}

/**
 * How urgent braking is at each tile ahead, 0 (nothing to do) to 1+ (at or past
 * the limit), for a car at `speed` whose nearest tile is `at`.
 *
 * `brake(v)` is the deceleration the car can actually make at speed v.
 * Pure, so the behaviour is testable without a GPU.
 */
export function brakeUrgency(
  tiles: readonly GuideTile[], at: number, speed: number, brake: (v: number) => number, out: Float32Array,
): number {
  const n = tiles.length
  const look = Math.min(n - 1, Math.ceil(LOOK / STEP))
  const first = Math.ceil(LEAD / STEP)
  const v2 = speed * speed
  let shown = 0
  for (let a = first; a < first + WINDOW - 2 && a < look; a++) {
    // Carry today's speed to this tile, then brake for everything after it.
    let need = 0
    for (let b = a + 1; b <= look; b++) {
      const vk = tiles[(at + b) % n]!.speed * SLACK
      if (vk >= speed) continue
      const need_b = (v2 - vk * vk) / (2 * (b - a) * STEP)
      if (need_b > need) need = need_b
    }
    out[shown++] = need / Math.max(1, brake(speed))
  }
  return shown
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

  constructor(line: RacingLine, height: (x: number, y: number) => number, private readonly brake: (v: number) => number) {
    this.tiles = guideTiles(line)
    this.heights = Float32Array.from(this.tiles, (t) => height(t.x, t.y))
    // Along the line is local +x after the yaw, so the tile is long in x.
    const geometry = new THREE.BoxGeometry(2.3, 0.04, 0.95)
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
    material.customProgramCacheKey = () => 'racing-guide-v1'
    this.mesh = new THREE.InstancedMesh(geometry, material, WINDOW)
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    this.mesh.setColorAt(0, GREEN)
    this.mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage)
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = 2
    this.mesh.count = 0
    this.mesh.name = 'racing-guide'
  }

  /** Re-place the tiles ahead of a car at (x, y) doing `speed` m/s. */
  update(x: number, y: number, speed: number): void {
    const tiles = this.tiles
    const n = tiles.length
    if (n === 0) return
    this.at = nearestTile(tiles, x, y, this.at, this.lost)
    const t0 = tiles[this.at]!
    // Off the line by a long way (a reset, a spin into the gravel): search the whole lap next frame.
    this.lost = Math.hypot(t0.x - x, t0.y - y) > 40
    const shown = brakeUrgency(tiles, this.at, Math.max(0, speed), this.brake, this.urgency)
    const first = Math.ceil(LEAD / STEP)
    for (let k = 0; k < shown; k++) {
      const i = (this.at + first + k) % n
      const t = tiles[i]!
      const u = this.urgency[k]!
      // 0 below 55% of the car's braking, 1 at 95% and over.
      const cue = THREE.MathUtils.smoothstep(u, 0.55, 0.95)
      const lift = cue * 0.16
      this.p.set(t.x, this.heights[i]! + 0.035 + lift, -t.y)
      // Pitched nose-up as it lifts, like a tile standing up off the road.
      this.q.setFromEuler(this.e.set(0, t.yaw, cue * 0.22, 'YXZ'))
      this.mesh.setMatrixAt(k, this.m.compose(this.p, this.q, this.s))
      if (cue < 0.5) this.c.copy(GREEN).lerp(AMBER, cue * 2)
      else this.c.copy(AMBER).lerp(RED, (cue - 0.5) * 2)
      this.mesh.setColorAt(k, this.c)
      // Quiet when green, solid when it matters; fade in at the near end and out at the far one.
      const ahead = (first + k) * STEP
      const fade = Math.min(1, (ahead - LEAD) / 8 + 0.25) * Math.min(1, (SHOW - ahead) / 45)
      this.alpha.setX(k, Math.max(0, fade) * (0.42 + 0.5 * cue))
    }
    this.mesh.count = shown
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
