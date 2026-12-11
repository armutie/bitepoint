/**
 * The racing line for easy mode: tiles on the road that show where to drive,
 * and a braking zone before each corner, amber then red.
 *
 * Each corner's braking zone is FIXED in shape. It is worked out once, from the
 * line's corner speed and the car's braking: the envelope, the fastest you can
 * be at each tile and still slow to every corner after it. The zone always
 * ends at the corner's slowest point, where you can get back on the throttle.
 * Where it starts depends on the speed you bring: faster, it starts earlier;
 * slower, later; slow enough, there is no zone at all.
 *
 * Once you start braking, that speed is held (the zone is latched) until you
 * are through the corner. So the zone does not move while you drive through
 * it: release early and the remaining red is still there, saying keep
 * braking; it does not vanish and reappear. Two earlier versions got this
 * wrong in opposite directions: one judged each tile at your current speed,
 * so red hung on to the bottom of the corner and collapsed; the next judged it
 * by your braking rate that instant, so a short stab turned the zone green
 * and letting off brought it back.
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
/** How far ahead tiles are drawn. */
const SHOW = 190
/** Tiles from just behind the car to SHOW ahead. */
const BEHIND = 2
const WINDOW = Math.ceil(SHOW / STEP) + BEHIND + 1
/** A few percent over the line's corner speed is not worth a cue: lifting off covers it. */
const SLACK = 1.03
/**
 * The envelope assumes this share of the car's braking, so a driver reacting
 * to the first red tile is on time rather than already late, and braking hard
 * gets you down a little before the zone ends.
 */
const ENVELOPE_BRAKE = 0.9
/** Amber runs from this much over your speed's brake point: the warning before the zone. */
const AMBER_SPAN = 1.1
/** Deceleration that counts as braking (m/s², about 0.4 g); less is lifting or drag. */
const BRAKING = 4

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
 * The braking envelope at every tile, round the whole lap: the fastest you can
 * be there and still make every corner after it, braking at ENVELOPE_BRAKE of
 * what the car can do. Only corners cap it (a tile well under the fastest point
 * near it); a straight is no limit, however fast the source lap went there.
 * Also returns, per tile, whether it is in a braking stretch: the envelope
 * still falling, up to and including the corner's slowest point.
 */
export function brakingEnvelope(tiles: readonly GuideTile[], brake: (v: number) => number): { env: Float64Array; falling: Uint8Array } {
  const n = tiles.length
  const at = (i: number): number => tiles[((i % n) + n) % n]!.speed
  const cap = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    let peak = at(i)
    for (let d = -12; d <= 12; d += 2) peak = Math.max(peak, at(i + d))
    cap[i] = at(i) < peak * 0.95 ? at(i) * SLACK : Infinity
  }
  // Backwards from the slowest tile, twice round so the wrap settles.
  let start = 0
  for (let i = 1; i < n; i++) if (cap[i]! < cap[start]!) start = i
  const env = new Float64Array(n).fill(Infinity)
  let next = Infinity
  for (let step = 0; step <= 2 * n; step++) {
    const i = ((start - step) % n + n) % n
    const reach = next === Infinity ? Infinity
      : Math.sqrt(next * next + 2 * Math.max(1, brake(next)) * ENVELOPE_BRAKE * STEP)
    next = Math.min(cap[i]!, reach)
    env[i] = next
  }
  const falling = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const here = env[i]!, ahead = env[(i + 1) % n]!, behind = env[(i - 1 + n) % n]!
    if (here === Infinity) continue
    falling[i] = ahead < here - 1e-6 || behind > here + 1e-6 ? 1 : 0
  }
  return { env, falling }
}

/**
 * What each tile shows, for a car carrying `carry` m/s into what is ahead:
 * 0 green, 0..1 amber (the run-up to the brake point), 1 red (the zone).
 * Tiles `at + first` onwards, `count` of them. Pure, for testing.
 */
export function zoneCue(
  env: Float64Array, falling: Uint8Array, at: number, first: number, count: number,
  carry: number, out: Float32Array,
): void {
  const n = env.length
  for (let k = 0; k < count; k++) {
    const i = ((at + first + k) % n + n) % n
    const e = env[i]!
    if (!falling[i] || e === Infinity) { out[k] = 0; continue }
    if (carry >= e) { out[k] = 1; continue }
    // Amber: the zone would start here if you were up to 10% faster.
    out[k] = carry * AMBER_SPAN >= e ? 0.5 * (carry * AMBER_SPAN - e) / (carry * (AMBER_SPAN - 1)) : 0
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
  private readonly env: Float64Array
  private readonly falling: Uint8Array
  private readonly cue = new Float32Array(WINDOW)
  private readonly alpha: THREE.InstancedBufferAttribute
  /** Each tile's shown cue, eased toward its target so changes fade rather than flick. */
  private readonly shown: Float32Array
  private at = 0
  private lost = true
  private lastSpeed = -1
  private decel = 0
  /** The speed held for the zone you are braking in, or null when not braking in one. */
  private latched: number | null = null
  private readonly m = new THREE.Matrix4()
  private readonly q = new THREE.Quaternion()
  private readonly e = new THREE.Euler()
  private readonly p = new THREE.Vector3()
  private readonly s = new THREE.Vector3(1, 1, 1)
  private readonly c = new THREE.Color()

  constructor(line: GuidePath, height: (x: number, y: number) => number, brake: (v: number) => number) {
    this.tiles = guideTiles(line)
    this.shown = new Float32Array(this.tiles.length)
    this.heights = Float32Array.from(this.tiles, (t) => height(t.x, t.y))
    const { env, falling } = brakingEnvelope(this.tiles, brake)
    this.env = env
    this.falling = falling
    // Long along the line (local +x after the yaw).
    const geometry = new THREE.BoxGeometry(2.2, 0.03, 0.95)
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

  /** Re-place the tiles around a car at (x, y) doing `speed` m/s, `dt` seconds after the last call. */
  update(x: number, y: number, speed: number, dt: number): void {
    const tiles = this.tiles
    const n = tiles.length
    if (n === 0) return
    this.at = nearestTile(tiles, x, y, this.at, this.lost)
    const t0 = tiles[this.at]!
    // Off the line by a long way (a reset, a spin into the gravel): search the whole lap next frame.
    this.lost = Math.hypot(t0.x - x, t0.y - y) > 40
    if (dt > 0 && this.lastSpeed >= 0 && !this.lost) {
      const raw = Math.max(0, (this.lastSpeed - speed) / dt)
      this.decel += (raw - this.decel) * Math.min(1, dt * 10)
    }
    this.lastSpeed = speed
    // Latch on braking inside a zone, hold until the zone is behind you.
    const inZone = this.falling[this.at] === 1
    if (this.lost || !inZone) this.latched = null
    else if (this.latched === null && this.decel > BRAKING) this.latched = speed
    // Back on the power before the corner (a lift on a long straight): follow the speed up.
    else if (this.latched !== null && speed > this.latched) this.latched = speed
    const carry = this.latched ?? speed
    // Continuous position along the line, so each tile's fade moves with the car.
    const along = (x - t0.x) * Math.cos(t0.yaw) + (y - t0.y) * Math.sin(t0.yaw)
    const first = -BEHIND
    zoneCue(this.env, this.falling, this.at, first, WINDOW, Math.max(0, carry), this.cue)
    const ease = dt > 0 ? Math.min(1, dt * 6) : 1
    for (let k = 0; k < WINDOW; k++) {
      const i = ((this.at + first + k) % n + n) % n
      const t = tiles[i]!
      const ahead = (first + k) * STEP - along
      const cue = this.shown[i]! + (this.cue[k]! - this.shown[i]!) * ease
      this.shown[i] = cue
      const lift = Math.max(0, cue - 0.5) * 2 * 0.12
      this.p.set(t.x, this.heights[i]! + 0.03 + lift, -t.y)
      // Pitched nose-up as it lifts, like a tile standing up off the road.
      this.q.setFromEuler(this.e.set(0, t.yaw, lift * 1.5, 'YXZ'))
      this.mesh.setMatrixAt(k, this.m.compose(this.p, this.q, this.s))
      if (cue < 0.5) this.c.copy(GREEN).lerp(AMBER, cue * 2)
      else this.c.copy(AMBER).lerp(RED, (cue - 0.5) * 2)
      this.mesh.setColorAt(k, this.c)
      // Fades away over the last 14 m as the car runs onto it, and in at the far end.
      const near = THREE.MathUtils.smoothstep(ahead, -1, 14)
      const far = THREE.MathUtils.smoothstep(SHOW - ahead, 0, 50)
      this.alpha.setX(k, near * far * (0.13 + 0.62 * cue))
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
