/**
 * The racing line for easy mode: tiles on the road that show where to drive,
 * and a braking zone before each corner, amber then red.
 *
 * The colours copy the reference lap (the fastest driven lap on the circuit,
 * see `bakeGuideLines.ts`): red where it was braking, amber where it was
 * lifting and coasting, green where it was on the power. A fast lap often
 * brakes hard and then coasts to the apex, and the guide shows exactly that
 * pattern, fixed to the road, so it never jumps about while you drive.
 *
 * Two things adapt to you:
 * - faster into a corner than the reference, and the red starts earlier, as far
 *   back as the physics says (the braking envelope: the fastest you can be at
 *   each tile and still make the corner's minimum, braking at a share of what
 *   the car really does);
 * - already down to the corner's speed, and the rest of that zone goes green:
 *   nothing left to brake for.
 *
 * Earlier versions, all computed from your driving alone: judging each tile against the AI's cautious corner
 * speeds left red hanging to the bottom of the corner; judging by the braking
 * rate of the moment made a short stab turn the zone green; latching the speed
 * at the start of braking kept red showing after you had slowed right down.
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
 * `brake(v)`. Only corner minimums cap it (a tile slowest within 60 m either
 * side); a straight is no limit. Also returns, per tile, whether it is in a
 * braking stretch: the envelope still falling, up to and including the
 * corner's slowest point.
 */
export function brakingEnvelope(tiles: readonly GuideTile[], brake: (v: number) => number): { env: Float64Array; falling: Uint8Array } {
  const n = tiles.length
  const at = (i: number): number => tiles[((i % n) + n) % n]!.speed
  const cap = new Float64Array(n).fill(Infinity)
  for (let i = 0; i < n; i++) {
    let lowest = true
    for (let d = 1; d <= 15 && lowest; d++) if (at(i + d) < at(i) || at(i - d) <= at(i)) lowest = false
    // Two tiles either side too, so a corner is a short plateau, not a pinpoint.
    if (lowest) for (let d = -2; d <= 2; d++) cap[((i + d) % n + n) % n] = Math.min(cap[((i + d) % n + n) % n]!, at(i) * SLACK)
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

/** Slowing with no pedal at all (drag, rolling, engine): a rough 0.5 g at 200 km/h. */
const coastDecel = (v: number): number => 2 + 0.0009 * v * v

/**
 * What the reference lap was doing at each tile: 1 braking, 0.5 lifting or
 * coasting, 0 on the power. And, for each tile in a zone, the slowest speed
 * the reference reaches before the zone ends: the corner speed it is braking for.
 */
export function referenceCue(tiles: readonly GuideTile[]): { cue: Float32Array; cornerSpeed: Float64Array } {
  const n = tiles.length
  const raw = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    // Over two tiles either side: the baked speed is smooth but a 4 m difference is still noisy.
    const a = tiles[((i - 2) % n + n) % n]!.speed, b = tiles[(i + 2) % n]!.speed
    const decel = (a * a - b * b) / (2 * 4 * STEP)
    const v = tiles[i]!.speed
    raw[i] = decel > coastDecel(v) + 3 ? 1 : decel > 1.5 ? 0.5 : 0
  }
  // Drop one- and two-tile flickers: a zone is a stretch, not a speck.
  const cue = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const w = [-2, -1, 0, 1, 2].map((d) => raw[((i + d) % n + n) % n]!).sort((p, q) => p - q)
    cue[i] = w[2]!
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

/**
 * What each tile shows for a car doing `speed`: 0 green, 0.5 amber (coast),
 * 1 red (brake). Tiles `at + first` onwards, `count` of them. Pure, for testing.
 */
export function zoneCue(
  ref: { cue: Float32Array; cornerSpeed: Float64Array }, env: Float64Array, falling: Uint8Array,
  at: number, first: number, count: number, speed: number, out: Float32Array,
): void {
  const n = env.length
  for (let k = 0; k < count; k++) {
    const i = ((at + first + k) % n + n) % n
    let c = ref.cue[i]!
    // Faster than the reference allows here: brake earlier than it did. Only
    // ahead of its zone (the zone itself keeps its red-then-amber shape), and
    // only when meaningfully faster, since the envelope's margin would
    // otherwise pull the start forward even at the reference's own speed.
    if (c === 0 && falling[i] && speed >= env[i]! * SLACK) c = 1
    // Already at the corner's speed: nothing left to brake or coast for.
    if (c > 0 && ref.cornerSpeed[i] !== Infinity && speed <= ref.cornerSpeed[i]! * SLACK) c = 0
    out[k] = c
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

  constructor(line: GuidePath, height: (x: number, y: number) => number, brake: (v: number) => number) {
    this.tiles = guideTiles(line)
    this.shown = new Float32Array(this.tiles.length)
    this.heights = Float32Array.from(this.tiles, (t) => height(t.x, t.y))
    const { env, falling } = brakingEnvelope(this.tiles, brake)
    this.env = env
    this.falling = falling
    this.ref = referenceCue(this.tiles)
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
    zoneCue(this.ref, this.env, this.falling, this.at, first, WINDOW, Math.max(0, speed), this.cue)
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
