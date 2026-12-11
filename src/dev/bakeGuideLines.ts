/**
 * Bake the easy-mode racing line from real laps.
 *
 * Run with:  npx tsx src/dev/bakeGuideLines.ts <ghost.json>...
 *
 * Each argument is a ghost as the leaderboard serves it
 * (`/v1/leaderboards/entries/:id/ghost`). The driven path is resampled every
 * 3 m along its own length, lightly smoothed (a mouse wanders centimetres, and
 * over 3 m that reads as a corner), and written to
 * `public/lines/<track>.<preset>.guide.json`.
 *
 * Why a driven lap and not the optimiser's line: the guide's braking cue is
 * worked out from the minimum speeds ahead, and a fast human lap knows those
 * better than the model does. Measured against the top laps, the modelled line
 * was 10-25% under the driven minimum in most corners, so its cue came early.
 * The human's braking is often several stabs rather than one squeeze, but that
 * does not matter here: only the minimum speeds feed the cue, and the physics
 * works out where to start braking for them.
 */
import { writeFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { GUIDE_LINE_VERSION, guideLinePath, type GuideLineFile } from '../core/guideLine'

const STRIDE = 6 // x, y, yaw, steer, vx, wheelVr per tick
const out = fileURLToPath(new URL('../../public/lines/', import.meta.url))

function smooth(src: Float64Array, span: number): Float64Array {
  const o = new Float64Array(src.length)
  for (let i = 0; i < src.length; i++) {
    let s = 0
    for (let d = -span; d <= span; d++) s += src[(i + d + src.length * 2) % src.length]!
    o[i] = s / (2 * span + 1)
  }
  return o
}

for (const file of process.argv.slice(2)) {
  const lap = (JSON.parse(readFileSync(file, 'utf-8')) as { lap: { trackId: string; preset: string; time: number; path: string; easy?: boolean } }).lap
  const bin = Buffer.from(lap.path, 'base64')
  const path = new Float32Array(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.length))
  const poses = Math.floor(path.length / STRIDE)
  const cum = new Float64Array(poses)
  for (let i = 1; i < poses; i++) {
    cum[i] = cum[i - 1]! + Math.hypot(path[i * STRIDE]! - path[(i - 1) * STRIDE]!, path[i * STRIDE + 1]! - path[(i - 1) * STRIDE + 1]!)
  }
  const len = cum[poses - 1]!
  const n = Math.max(64, Math.round(len / 3))
  const x = new Float64Array(n), y = new Float64Array(n), v = new Float64Array(n)
  let c = 0
  for (let i = 0; i < n; i++) {
    const want = (i * len) / n
    while (c + 1 < poses - 1 && cum[c + 1]! < want) c++
    const b = Math.min(c + 1, poses - 1), span = cum[b]! - cum[c]!
    const f = span > 1e-9 ? (want - cum[c]!) / span : 0
    x[i] = path[c * STRIDE]! + (path[b * STRIDE]! - path[c * STRIDE]!) * f
    y[i] = path[c * STRIDE + 1]! + (path[b * STRIDE + 1]! - path[c * STRIDE + 1]!) * f
    v[i] = Math.abs(path[c * STRIDE + 4]!) + (Math.abs(path[b * STRIDE + 4]!) - Math.abs(path[c * STRIDE + 4]!)) * f
  }
  const sx = smooth(x, 3), sy = smooth(y, 3), sv = smooth(v, 2)
  const r = (a: Float64Array, d: number) => Array.from(a, (q) => Number(q.toFixed(d)))
  // Hardest braking reached in each 10 m/s band, over a 5-tick difference so
  // one noisy tick cannot set it.
  const best = new Map<number, number>()
  for (let i = 5; i < poses; i++) {
    const v0 = Math.abs(path[(i - 5) * STRIDE + 4]!), v1 = Math.abs(path[i * STRIDE + 4]!)
    const a = (v0 - v1) * 12, band = Math.floor(v1 / 10)
    if (a > 5) best.set(band, Math.max(best.get(band) ?? 0, a))
  }
  const bands = [...best.keys()].sort((p, q) => p - q)
  const braking = { v: bands.map((b) => b * 10 + 5), a: bands.map((b) => Number(best.get(b)!.toFixed(2))) }
  const baked: GuideLineFile = {
    version: GUIDE_LINE_VERSION, trackId: lap.trackId, preset: lap.preset,
    lapTime: Number(lap.time.toFixed(3)), x: r(sx, 2), y: r(sy, 2), speed: r(sv, 2), braking,
  }
  writeFileSync(out + guideLinePath(lap.trackId, lap.preset), JSON.stringify(baked))
  let min = Infinity
  for (const q of sv) min = Math.min(min, q)
  console.log(`${lap.trackId.padEnd(15)} ${lap.preset.padEnd(8)} ${lap.time.toFixed(2)} s  ${n} points  slowest ${(min * 3.6).toFixed(0)} km/h`)
}
