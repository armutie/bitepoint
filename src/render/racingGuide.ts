/**
 * The racing line for easy mode: tiles on the road that show where to drive,
 * and a braking zone before each corner, amber then red.
 *
 * The zones copy how the reference lap (the fastest driven lap on the
 * circuit, see `bakeGuideLines.ts`) actually used the pedals, from its
 * recorded inputs: red, lifted off the road, where it held the brake (full
 * red for a held press, a lighter orange-red for a run of taps, by how deep
 * they went), amber where it was off both pedals coasting into a corner, green
 * on the power. A zone ends where the reference let go, not at the apex.
 * Deceleration is not the measure: on a keyboard the brake ramps up while S is
 * held, so a held press is what hard braking looks like.
 *
 * Each zone adapts to your speed, predicting ahead as if you coast from here:
 * - faster than the reference was: the zone starts earlier, red before its
 *   start, as far back as braking at the reference's own average rate in that
 *   zone needs; it creeps towards you as you gain speed;
 * - slower: the zone starts only where your speed would still be over the
 *   reference's, so it shrinks from the near end as you slow and is gone once
 *   you are under the reference all the way through it.
 * The prediction takes each zone on the way at the reference's speed, so the
 * next corner's zone is judged from there, not as if you coasted straight
 * through this one.
 *
 * Earlier versions worked out where to brake from physics or from the
 * reference's speed trace, and were always either too early (asking for hard
 * braking all the way to the apex of a corner the reference eased into) or
 * too late (peak braking everywhere, or each corner's hardest stab).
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
/** Within 2% of the reference's speed counts as at it. */
const SLACK = 0.98
/** Before a zone, braking is planned at no more than this share of the car's braking. */
const ENVELOPE_BRAKE = 0.85
/** Zones are shown this many tiles (8 m) early: time to see them and react. */
const LEAD = 2
/** How far before a zone it may reach for a driver faster than the reference. */
const REACH = 40
/** ...and only for one at least this much faster, so it never flickers on at the reference's own speed. */
const REACH_OVER = 1.03

const GREEN = new THREE.Color(0x3ee08a)
const AMBER = new THREE.Color(0xffb627)
const RED = new THREE.Color(0xff3b30)

export interface GuideTile {
  x: number; y: number; yaw: number; dist: number; speed: number
  /** The reference's brake there, 0..1, taps bridged; absent for a line with no inputs. */
  brake?: number
  /** 1 where the reference was off both pedals. */
  coast?: number
}

/** Tiles every STEP metres along the line, each with the speed wanted there. */
export function guideTiles(line: Pick<GuidePath, 'x' | 'y' | 'dist' | 'speed' | 'total' | 'brake' | 'coast'>): GuideTile[] {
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
      ...(line.brake && line.coast ? { brake: (t < 0.5 ? line.brake[i] : line.brake[j])!, coast: (t < 0.5 ? line.coast[i] : line.coast[j])! } : {}),
    })
  }
  return out
}

/** Slowing with no pedal at all, for tests and when the car is unknown: drag plus rolling, legacy car. */
export const defaultCoast = (v: number): number => (0.95 * v * v + 120) / 800

/** Each tile's part in the reference's braking, and what a driver must match there. */
export interface Reference {
  /** What the tile shows once its zone is in play: 0.5 amber up to 1 red. */
  cue: Float32Array
  /** The speed to judge against: the reference's own in a zone, the braking envelope before one; Infinity elsewhere. */
  plan: Float64Array
  /** Which zone the tile belongs to, its reach before it included; -1 for none. */
  zone: Int32Array
  /** 1 in a zone's reach: the red before it, only for a driver faster than the reference. */
  reach: Uint8Array
}

/**
 * The reference lap's zones round the whole lap. From its recorded pedal where
 * the line has it, otherwise (an AI line) from its speed trace: braking where
 * it slowed well beyond coasting, amber where it slowed gently.
 */
export function referenceZones(
  tiles: readonly GuideTile[], brake: (v: number) => number, coast: (v: number) => number = defaultCoast,
): Reference {
  const n = tiles.length
  const wrap = (k: number): number => ((k % n) + n) % n
  const at = (i: number): number => tiles[wrap(i)]!.speed
  const raw = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = tiles[i]!
    if (t.brake !== undefined) {
      // Coasting counts only where it is slowing into something: slower
      // somewhere in the next 24 m.
      let slower = false
      for (let d = 1; d <= 6 && !slower; d++) slower = at(i + d) < at(i) - 0.05
      raw[i] = t.brake > 0.03 ? 0.5 + 0.5 * Math.min(1, t.brake / 0.8) : t.coast && slower ? 0.5 : 0
    } else {
      const decel = (at(i - 2) ** 2 - at(i + 2) ** 2) / (2 * 4 * STEP)
      raw[i] = decel > coast(at(i)) + 3 ? 1 : decel > 1.5 ? 0.5 : 0
    }
  }
  // A zone is a stretch, not a speck: drop runs of one or two tiles.
  const cue = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    if (raw[i] === 0) continue
    let len = 1
    for (let d = 1; d < 3 && raw[wrap(i - d)]! > 0; d++) len++
    for (let d = 1; d < 3 && raw[wrap(i + d)]! > 0; d++) len++
    if (len >= 3) cue[i] = raw[i]!
  }
  const plan = new Float64Array(n).fill(Infinity)
  const zone = new Int32Array(n).fill(-1)
  const reach = new Uint8Array(n)
  let origin = 0
  while (origin < n && cue[origin]! > 0) origin++
  if (origin === n) return { cue, plan, zone, reach }
  let id = 0
  for (let step = 0; step < n; step++) {
    const a = origin + step
    if (!(cue[wrap(a)]! > 0 && cue[wrap(a - 1)] === 0)) continue
    let b = a
    while (cue[wrap(b + 1)]! > 0) b++
    let low = a
    for (let k = a; k <= b; k++) if (at(k) < at(low)) low = k
    for (let k = a; k <= b; k++) { plan[wrap(k)] = at(k); zone[wrap(k)] = id }
    // Before the zone, for a driver faster than the reference: braking at
    // its own average rate in this zone, no more than the car can.
    const avg = low > a ? (at(a) ** 2 - at(low) ** 2) / (2 * (low - a) * STEP) : 0
    let p = at(a)
    for (let k = a - 1; k >= a - REACH && cue[wrap(k)] === 0 && zone[wrap(k)] === -1; k--) {
      const rate = Math.min(Math.max(1, brake(p)) * ENVELOPE_BRAKE, Math.max(coast(p) + 1, avg))
      p = Math.sqrt(p * p + 2 * rate * STEP)
      plan[wrap(k)] = p
      zone[wrap(k)] = id
      cue[wrap(k)] = 1
      reach[wrap(k)] = 1
    }
    id++
  }
  // Shown LEAD tiles early.
  const shift = <T extends Float32Array | Float64Array | Int32Array | Uint8Array>(src: T): T => {
    const out = src.slice() as T
    for (let i = 0; i < n; i++) out[i] = src[wrap(i + LEAD)]!
    return out
  }
  return { cue: shift(cue), plan: shift(plan), zone: shift(zone), reach: shift(reach) }
}

/**
 * What each tile shows for a car doing `speed` now: 0 green, 0.5 amber up to
 * 1 red. Tiles `at + first` onwards, `count` of them. A zone is in play from
 * the first of its tiles where your speed, coasting from here, would still be
 * at or over the plan; before that, green. Pure, for testing.
 */
export function zoneCue(
  ref: Reference, at: number, first: number, count: number,
  speed: number, coast: (v: number) => number, out: Float32Array,
): void {
  const n = ref.plan.length
  let v = speed
  let live = -1
  for (let k = 0; k < count; k++) {
    const i = ((at + first + k) % n + n) % n
    if (first + k > 0) v = Math.sqrt(Math.max(0, v * v - 2 * coast(v) * STEP))
    const z = ref.zone[i]!
    // In the zone, at the reference's speed is enough; in its reach, only truly faster.
    if (z >= 0 && z !== live && v >= ref.plan[i]! * (ref.reach[i] ? REACH_OVER : SLACK)) live = z
    out[k] = z >= 0 && z === live ? ref.cue[i]! : 0
    // Through this zone at the reference's speed, not coasting past it.
    if (v > ref.plan[i]!) v = ref.plan[i]!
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
  private readonly ref: Reference
  private readonly cue = new Float32Array(WINDOW)
  private readonly alpha: THREE.InstancedBufferAttribute
  /** Each tile's shown cue, eased toward its target so changes fade rather than flick. */
  private readonly shown: Float32Array
  private at = 0
  private lost = true
  private readonly m = new THREE.Matrix4()
  private readonly q = new THREE.Quaternion()
  private readonly e = new THREE.Euler()
  private readonly p = new THREE.Vector3()
  private readonly s = new THREE.Vector3(1, 1, 1)
  private readonly c = new THREE.Color()

  constructor(
    line: GuidePath, height: (x: number, y: number) => number,
    brake: (v: number) => number, private readonly coast: (v: number) => number = defaultCoast,
  ) {
    this.tiles = guideTiles(line)
    this.shown = new Float32Array(this.tiles.length)
    this.heights = Float32Array.from(this.tiles, (t) => height(t.x, t.y))
    this.ref = referenceZones(this.tiles, brake, coast)
    // Long along the line (local +x after the yaw). Tried as wide, short
    // rungs: too wide and too stubby; this size reads best, raised in red.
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
    // Continuous position along the line, so each tile's fade moves with the car.
    const along = (x - t0.x) * Math.cos(t0.yaw) + (y - t0.y) * Math.sin(t0.yaw)
    const first = -BEHIND
    zoneCue(this.ref, this.at, first, WINDOW, Math.max(0, speed), this.coast, this.cue)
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
      // On the green, every other tile (8 m apart); a zone fills in the
      // tiles between as its colour comes up, so braking reads denser.
      const fill = i % 2 === 0 ? 1 : THREE.MathUtils.smoothstep(cue, 0.05, 0.5)
      this.alpha.setX(k, near * far * fill * (0.13 + 0.62 * cue))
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
