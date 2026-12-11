/**
 * The racing line for easy mode: tiles on the road that show where to drive,
 * and that rise and turn amber, then red, when you need to brake.
 *
 * The brake cue is worked out from how YOU are driving, not drawn in fixed
 * places. Two speeds are compared at every tile ahead:
 * - the fastest you can be there and still make every corner after it, braking
 *   as hard as the car can (the braking envelope, worked back from the line's
 *   corner speeds);
 * - the speed you will be doing there if you carry on as you are: holding your
 *   speed, or, if you are braking, slowing at the rate you are braking now.
 * Comfortably under the envelope is green. Closing on it is amber: the brake
 * point is coming. Over it is red: you will be too fast there unless you brake
 * (or brake harder). So before the corner the red marks the braking zone, and
 * once you are braking properly the prediction meets the envelope and the red
 * ahead turns green where your braking will be finished: the release point. If
 * you are braking too gently the red stays, at the far end, saying more.
 *
 * An earlier version assumed you would reach each tile at your CURRENT speed.
 * That kept the whole zone red while you braked through it, then collapsed it
 * all at once near the bottom, which told a driver to hold the brake too long.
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
/**
 * The envelope assumes this share of the car's braking. Red has to come a
 * little early: a driver reacts to the first red tile, and braking at the full
 * limit from a point drawn AT the limit is already late by the reaction. With
 * the margin, braking hard at the first red tile beats the envelope, and the
 * red ahead clears while you brake instead of hanging on to the corner.
 */
const ENVELOPE_BRAKE = 0.88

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
 * How far over the braking envelope you will be at tiles `at + first` onwards
 * (`count` of them), as predicted speed over envelope speed: under 0.9 nothing
 * to do, 1 and over too fast there.
 *
 * `decel` is how hard the car is braking now (m/s², 0 when it is not), and
 * `brake(v)` the deceleration the car can make at speed v.
 * Pure, so the behaviour is testable without a GPU.
 */
export function brakeCue(
  tiles: readonly GuideTile[], at: number, first: number, count: number,
  speed: number, decel: number, brake: (v: number) => number, out: Float32Array,
  envelope = new Float64Array(count + Math.ceil(LOOK / STEP) + 1),
): void {
  const n = tiles.length
  const last = first + count - 1 + Math.ceil(LOOK / STEP)
  const len = last - first + 1
  // The envelope, worked backwards from the far end: at each tile, the lower of
  // the line's own speed there and what braking at the car's limit from here
  // can still bring down to the next tile's envelope.
  // Only CORNERS cap the envelope. A tile on a straight is no limit, however
  // fast the source lap went there; a tile in a slow stretch (well under the
  // fastest point near it) is one.
  const speedAt = (k: number): number => tiles[((at + first + k) % n + n) % n]!.speed
  let next = Infinity
  for (let k = len - 1; k >= 0; k--) {
    const own = speedAt(k)
    let peak = own
    for (let d = -10; d <= 10; d += 2) peak = Math.max(peak, speedAt(k + d))
    const cap = own < peak * 0.95 ? own * SLACK : Infinity
    const reach = next === Infinity ? Infinity : Math.sqrt(next * next + 2 * Math.max(1, brake(next)) * ENVELOPE_BRAKE * STEP)
    next = Math.min(cap, reach)
    envelope[k] = next
  }
  const v2 = speed * speed
  for (let k = 0; k < count; k++) {
    const ahead = Math.max(0, (first + k) * STEP)
    const predicted = Math.sqrt(Math.max(0, v2 - 2 * decel * ahead))
    out[k] = envelope[k] === Infinity ? 0 : predicted / Math.max(1, envelope[k]!)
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
  private readonly envelope = new Float64Array(WINDOW + Math.ceil(LOOK / STEP) + 1)
  /** Each tile's shown cue, eased toward its target so changes fade rather than flick. */
  private readonly shown: Float32Array
  /** How hard the car is braking, smoothed over a few frames. */
  private decel = 0
  private lastSpeed = -1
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
    this.shown = new Float32Array(this.tiles.length)
    this.heights = Float32Array.from(this.tiles, (t) => height(t.x, t.y))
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
    // Where the car is along the line, continuously rather than tile by tile,
    // so every tile's fade moves smoothly with the car instead of popping.
    const along = (x - t0.x) * Math.cos(t0.yaw) + (y - t0.y) * Math.sin(t0.yaw)
    const first = -BEHIND
    // Braking rate from the speed trace, smoothed: one frame's difference is
    // noise, and a stab on the pedal should not swing the whole picture.
    if (dt > 0 && this.lastSpeed >= 0 && !this.lost) {
      const raw = Math.max(0, (this.lastSpeed - speed) / dt)
      // Under ~0.4 g is lifting or drag, not braking: predict holding speed.
      const target = raw > 4 ? Math.min(raw, this.brake(speed) * 1.2) : 0
      this.decel += (target - this.decel) * Math.min(1, dt * 10)
    }
    this.lastSpeed = speed
    brakeCue(tiles, this.at, first, WINDOW, Math.max(0, speed), this.decel, this.brake, this.urgency, this.envelope)
    const ease = dt > 0 ? Math.min(1, dt * 8) : 1
    for (let k = 0; k < WINDOW; k++) {
      const i = ((this.at + first + k) % n + n) % n
      const t = tiles[i]!
      const ahead = (first + k) * STEP - along
      // Amber from 90% of the envelope, full red just over it; eased over ~1/8 s.
      const target = THREE.MathUtils.smoothstep(this.urgency[k]!, 0.9, 1.01)
      const cue = this.shown[i]! + (target - this.shown[i]!) * ease
      this.shown[i] = cue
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
