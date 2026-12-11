/**
 * The easy-mode racing line, as baked from a fast driven lap by
 * `src/dev/bakeGuideLines.ts`: points every ~3 m along the driven path, with
 * the speed carried at each.
 */
export const GUIDE_LINE_VERSION = 1

export interface GuideLineFile {
  version: number
  trackId: string
  preset: string
  lapTime: number
  x: number[]
  y: number[]
  speed: number[]
  /**
   * The hardest braking the source lap reached, by speed: bin centres (m/s)
   * and deceleration (m/s²). Drag included, which the tyre-only model leaves
   * out and which is most of the gap at high speed (4.0 g driven against 3.3 g
   * modelled at 55 m/s).
   */
  braking?: { v: number[]; a: number[] }
  /**
   * The source lap's pedal at each point, from its recorded inputs: brake
   * depth 0..1 (short gaps between taps bridged), and 1 where it was off both
   * pedals. Absent in files baked before inputs were read.
   */
  brake?: number[]
  coast?: number[]
}

/** What the guide draws from: points, speeds, and distance along the path. */
export interface GuidePath {
  x: Float64Array
  y: Float64Array
  speed: Float64Array
  dist: Float64Array
  total: number
  braking?: { v: number[]; a: number[] }
  brake?: Float64Array
  coast?: Float64Array
}

export const guideLinePath = (trackId: string, preset: string): string => `${trackId}.${preset}.guide.json`

export function guidePathOf(f: Pick<GuideLineFile, 'x' | 'y' | 'speed' | 'braking' | 'brake' | 'coast'>): GuidePath {
  const n = f.x.length
  const x = Float64Array.from(f.x), y = Float64Array.from(f.y), speed = Float64Array.from(f.speed)
  const dist = new Float64Array(n)
  for (let i = 1; i < n; i++) dist[i] = dist[i - 1]! + Math.hypot(x[i]! - x[i - 1]!, y[i]! - y[i - 1]!)
  const total = dist[n - 1]! + Math.hypot(x[0]! - x[n - 1]!, y[0]! - y[n - 1]!)
  const pedal = f.brake && f.coast && f.brake.length === n && f.coast.length === n
    ? { brake: Float64Array.from(f.brake), coast: Float64Array.from(f.coast) } : {}
  return { x, y, speed, dist, total, ...(f.braking ? { braking: f.braking } : {}), ...pedal }
}

/** The baked guide for this circuit and car, or null when there is none. */
export async function loadGuideLine(trackId: string, preset: string, base = './lines'): Promise<GuidePath | null> {
  try {
    const res = await fetch(`${base}/${guideLinePath(trackId, preset)}`)
    if (!res.ok) return null
    const f = (await res.json()) as GuideLineFile
    if (f.version !== GUIDE_LINE_VERSION || f.trackId !== trackId || !Array.isArray(f.x) || f.x.length < 32
      || f.y.length !== f.x.length || f.speed.length !== f.x.length) return null
    return guidePathOf(f)
  } catch {
    return null
  }
}
