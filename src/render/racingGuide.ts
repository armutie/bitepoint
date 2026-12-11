/**
 * The racing line for easy mode: tiles on the road that show where to drive,
 * and a braking zone before each corner, amber then red.
 *
 * Red, lifted off the road, means one thing: be hard on the brakes by here.
 * Amber means lift and coast (or brake lightly). Green, carry on.
 *
 * Each tile is judged from YOUR speed, assuming you coast from where you are,
 * since coasting is what the car does with no pedal, so the prediction holds
 * steady while you do it:
 * - green if coasting from that tile still gets you to the corner's speed;
 * - red if, even coasting, you would be there too fast for anything but hard
 *   braking from there on (the plan envelope: hard braking, then the coast the
 *   reference lap did at the end of its zone);
 * - amber only in the reference lap's coast stretch. No amber warning before
 *   the red: red means brake hard now, and nothing else does.
 * So lift early and coast in, and if that will do, there is no red. Brake hard
 * at the red and it runs to where the reference started coasting, then amber;
 * brake harder than you need and the red ends early.
 *
 * The reference lap (the fastest driven lap on the circuit, see
 * `bakeGuideLines.ts`) supplies the corner speeds and where its coast began;
 * the car's real braking (the harder of the tyre model and what that lap
 * reached, drag included) and its real coasting (drag and rolling resistance)
 * supply the rest.
 *
 * Earlier versions: judging each tile against the AI's cautious corner
 * speeds left red hanging to the bottom of the corner; judging by the braking
 * rate of the moment made a short stab turn the zone green; latching the speed
 * at the start of braking kept red showing after you had slowed right down;
 * copying the reference lap's colours alone showed hard-braking red to a
 * driver who had lifted early and would make the corner by coasting.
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
const ENVELOPE_BRAKE = 0.85
/** Red starts this many tiles (12 m, ~0.2 s at speed) before the reference began slowing. */
const LEAD = 3
/** Share of the reference's hardest braking in a corner that the plan asks for. */
const CORNER_BRAKE = 0.85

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

/** Slowing with no pedal at all, for tests and when the car is unknown: drag plus rolling, legacy car. */
export const defaultCoast = (v: number): number => (0.95 * v * v + 120) / 800

/**
 * What the reference lap was doing at each tile: 1 braking, 0.5 lifting or
 * coasting, 0 on the power. And, for each tile in a zone, the slowest speed
 * the reference reaches before the zone ends: the corner speed it is braking for.
 */
export function referenceCue(tiles: readonly GuideTile[], coast: (v: number) => number = defaultCoast): { cue: Float32Array; cornerSpeed: Float64Array } {
  const n = tiles.length
  const raw = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    // Over two tiles either side: the baked speed is smooth but a 4 m difference is still noisy.
    const a = tiles[((i - 2) % n + n) % n]!.speed, b = tiles[(i + 2) % n]!.speed
    const decel = (a * a - b * b) / (2 * 4 * STEP)
    const v = tiles[i]!.speed
    raw[i] = decel > coast(v) + 3 ? 1 : decel > 1.5 ? 0.5 : 0
  }
  // Drop one- and two-tile flickers: a zone is a stretch, not a speck.
  const cue = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const w = [-2, -1, 0, 1, 2].map((d) => raw[((i + d) % n + n) % n]!).sort((p, q) => p - q)
    cue[i] = w[2]!
  }
  // A lift just before the braking is not shown: amber ahead of red reads as
  // a warning, and red alone already says where to brake.
  for (let i = 0; i < n; i++) {
    if (cue[i] !== 0.5) continue
    for (let d = 1; d < 40; d++) {
      const c = cue[(i + d) % n]!
      if (c === 0) break
      if (c === 1) { cue[i] = 0; break }
    }
  }
  const cornerSpeed = new Float64Array(n).fill(Infinity)
  for (let i = 0; i < n; i++) {
    if (cue[i] === 0) continue
    let low = tiles[i]!.speed
    for (let d = 1; d < 120; d++) {
      const j = (i + d) % n
      low = Math.min(low, tiles[j]!.speed)
      if (cue[j] === 0) break
    }
    cornerSpeed[i] = low
  }
  return { cue, cornerSpeed }
}

export interface Envelopes {
  /** Fastest at each tile that hard braking, then the reference's coast, still gets down to the corner. */
  plan: Float64Array
  /** Fastest at each tile that coasting alone still gets down to the corner. */
  coast: Float64Array
  /** In a stretch leading down to a corner (the plan envelope still falling). */
  falling: Uint8Array
}

/**
 * Both envelopes round the whole lap, worked backwards from the corner
 * minimums (a tile slowest within 60 m either side). Hard braking is taken at
 * ENVELOPE_BRAKE of `brake(v)`, so a driver reacting to the first red tile is
 * on time; inside the reference lap's coast stretch the plan coasts too.
 */
export function guideEnvelopes(
  tiles: readonly GuideTile[], refCue: Float32Array,
  brake: (v: number) => number, coast: (v: number) => number,
): Envelopes {
  const n = tiles.length
  const at = (i: number): number => tiles[((i % n) + n) % n]!.speed
  const cap = new Float64Array(n).fill(Infinity)
  for (let i = 0; i < n; i++) {
    let lowest = true
    for (let d = 1; d <= 15 && lowest; d++) if (at(i + d) < at(i) || at(i - d) <= at(i)) lowest = false
    // Two tiles either side too, so a corner is a short plateau, not a pinpoint.
    if (lowest) for (let d = -2; d <= 2; d++) { const j = ((i + d) % n + n) % n; cap[j] = Math.min(cap[j]!, at(i) * SLACK) }
  }
  // The reference lap is the proof of what works, corner by corner. For
  // each stretch where it slowed (a speed peak to the next trough, a drop of
  // over 4 m/s): the plan ends at its corner speed, and before that brakes at
  // the hardest rate the reference itself reached in that corner (less a
  // margin), never faster than the reference was. Physics alone (peak braking
  // everywhere, nothing for braking while turning) braked far too late; copying
  // the reference's speed tile by tile asked for hard braking all along a
  // corner it only eased into, so the red sat just ahead the whole way in.
  const anchor = new Float64Array(n).fill(Infinity)
  const rate = new Float64Array(n).fill(Infinity)
  const wrap = (k: number): number => ((k % n) + n) % n
  for (let i = 0; i < n; i++) {
    if (!(at(i) >= at(i - 1) && at(i) > at(i + 1))) continue
    let j = i
    while (j - i < n && at(j + 1) <= at(j)) j++
    if (at(i) - at(j) < 4) continue
    let hardest = 0
    for (let k = i; k + 2 <= j; k++) hardest = Math.max(hardest, (at(k) ** 2 - at(k + 2) ** 2) / (2 * 2 * STEP))
    const a = Math.max(coast(at(j)) + 1, hardest * CORNER_BRAKE)
    // LEAD tiles early: time to see the red and get on the brakes.
    for (let k = i; k <= j; k++) {
      const q = wrap(k - LEAD)
      const hard = Math.sqrt(at(j) ** 2 + 2 * a * (j - k) * STEP)
      anchor[q] = Math.min(anchor[q]!, Math.max(at(k), hard))
    }
    // The same rate for anyone arriving faster than the reference.
    for (let k = i - LEAD - 40; k <= j - LEAD; k++) rate[wrap(k)] = Math.min(rate[wrap(k)]!, a)
  }
  for (let i = 0; i < n; i++) cap[i] = Math.min(cap[i]!, anchor[i]!)
  let start = 0
  for (let i = 1; i < n; i++) if (cap[i]! < cap[start]!) start = i
  const plan = new Float64Array(n), coastOnly = new Float64Array(n)
  let p = Infinity, c = Infinity
  // Backwards from the slowest corner, twice round so the wrap settles.
  for (let step = 0; step <= 2 * n; step++) {
    const i = ((start - step) % n + n) % n
    const slow = rate[i] !== Infinity ? rate[i]!
      : refCue[i] === 0.5 ? coast(p) : Math.max(1, brake(p)) * ENVELOPE_BRAKE
    p = Math.min(cap[i]!, p === Infinity ? Infinity : Math.sqrt(p * p + 2 * slow * STEP))
    c = Math.min(cap[i]!, c === Infinity ? Infinity : Math.sqrt(c * c + 2 * coast(c) * STEP))
    plan[i] = p
    coastOnly[i] = c
  }
  const falling = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const here = plan[i]!, ahead = plan[(i + 1) % n]!, behind = plan[(i - 1 + n) % n]!
    if (here === Infinity) continue
    falling[i] = ahead < here - 1e-6 || behind > here + 1e-6 ? 1 : 0
  }
  return { plan, coast: coastOnly, falling }
}

/**
 * What each tile shows for a car doing `speed` now: 0 green, 0.5 amber
 * (lift and coast), 1 red (hard braking by here).
 * Tiles `at + first` onwards, `count` of them. Pure, for testing.
 */
export function zoneCue(
  env: Envelopes, refCue: Float32Array, at: number, first: number, count: number,
  speed: number, coast: (v: number) => number, out: Float32Array,
): void {
  const n = env.plan.length
  // Your speed at each tile if you coast from here, and take every corner on
  // the way at its speed: no faster than the plan. Coasting straight through
  // the first of two corners would show red for the second while you are
  // still braking for the first, which reads as "keep braking".
  let v = speed
  for (let k = 0; k < count; k++) {
    const i = ((at + first + k) % n + n) % n
    if (first + k > 0) v = Math.sqrt(Math.max(0, v * v - 2 * coast(v) * STEP))
    let c = 0
    if (env.falling[i]) {
      if (v <= env.coast[i]! * SLACK) c = refCue[i] === 0.5 && v > env.coast[i]! * 0.97 ? 0.5 : 0
      else if (refCue[i] === 0.5) c = 0.5
      else if (v >= env.plan[i]!) c = 1
    }
    out[k] = c
    if (v > env.plan[i]!) v = env.plan[i]!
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
  private readonly env: Envelopes
  private readonly ref: { cue: Float32Array; cornerSpeed: Float64Array }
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
    this.ref = referenceCue(this.tiles, coast)
    this.env = guideEnvelopes(this.tiles, this.ref.cue, brake, coast)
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
    // Continuous position along the line, so each tile's fade moves with the car.
    const along = (x - t0.x) * Math.cos(t0.yaw) + (y - t0.y) * Math.sin(t0.yaw)
    const first = -BEHIND
    zoneCue(this.env, this.ref.cue, this.at, first, WINDOW, Math.max(0, speed), this.coast, this.cue)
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
