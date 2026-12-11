/**
 * The overhead track map, top right — pygame's `draw_minimap`, ported.
 *
 * Built once per circuit and then only two dots move, which is why this is SVG
 * rather than a canvas redrawn every frame: the road is a path the browser
 * rasterises once and composites thereafter, and a lap costs two attribute
 * writes a frame.
 *
 * Both EDGES are drawn rather than the centreline. A single line tells you the
 * shape of the circuit; two tell you where the road is wide enough to be worth
 * something, and on a map this small that is most of the information. The
 * centreline is never drawn at all — the car is not on it.
 */
import type { Track } from '../core/track'
import { trackTurns } from '../core/turns'

const NS = 'http://www.w3.org/2000/svg'

/** Metres between samples of each edge. Fine enough for a kerb, coarse enough
 *  that a 3 km circuit is a few hundred points rather than a few thousand. */
const STEP = 6

export interface HudMap {
  root: SVGSVGElement
  /** Move the player's dot. `sector` tints it, matching the pills above. */
  setCar(x: number, y: number, sector: number): void
  /** Move the ghost's dot, or hide it with null. */
  setGhost(x: number, y: number | null): void
  /**
   * Place the rest of the field. An empty list hides them all.
   *
   * Dots are created lazily and kept, rather than rebuilt per frame: a race is
   * at most seven opponents and they exist for the whole race, so the only
   * per-frame cost should be two attribute writes each — the same deal the
   * player's dot and the ghost's already get.
   */
  setOpponents(points: readonly { x: number; y: number; leader?: boolean }[]): void
}

export function buildHudMap(track: Track): HudMap {
  const left: [number, number][] = []
  const right: [number, number][] = []
  for (let s = 0; s < track.length; s += STEP) {
    const pose = track.poseAt(s)
    const half = track.halfAt(s)
    const nx = -Math.sin(pose.yaw)
    const ny = Math.cos(pose.yaw)
    left.push([pose.x + nx * half, pose.y + ny * half])
    right.push([pose.x - nx * half, pose.y - ny * half])
  }

  // One square viewBox around the whole circuit, so a long thin track is not
  // stretched to fill the box — a distorted map is worse than a small one,
  // because the shape is the thing you recognise it by.
  const all = [...left, ...right]
  const xs = all.map((p) => p[0])
  const ys = all.map((p) => p[1])
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const span = Math.max(maxX - minX, maxY - minY, 1)
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const pad = span * 0.08

  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('class', 'hud-map')
  svg.setAttribute(
    'viewBox',
    `${cx - span / 2 - pad} ${cy - span / 2 - pad} ${span + pad * 2} ${span + pad * 2}`,
  )
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
  svg.setAttribute('aria-hidden', 'true')
  // World y is up, screen y is down. Flipping the whole group rather than every
  // coordinate keeps every point below in world space, so the car's position
  // goes in exactly as the sim reports it.
  const flip = document.createElementNS(NS, 'g')
  flip.setAttribute('transform', `translate(0 ${2 * cy}) scale(1 -1)`)
  svg.append(flip)

  const path = (pts: [number, number][], cls: string): SVGPathElement => {
    const el = document.createElementNS(NS, 'path')
    el.setAttribute('d', pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]} ${p[1]}`).join(' ') + 'Z')
    el.setAttribute('class', cls)
    return el
  }
  flip.append(path(left, 'hud-map-edge'), path(right, 'hud-map-edge'))

  // Start/finish, drawn across the road at s=0 — the one landmark that says
  // which way round the shape you are looking at.
  const startLine = document.createElementNS(NS, 'line')
  startLine.setAttribute('x1', String(left[0]![0]))
  startLine.setAttribute('y1', String(left[0]![1]))
  startLine.setAttribute('x2', String(right[0]![0]))
  startLine.setAttribute('y2', String(right[0]![1]))
  startLine.setAttribute('class', 'hud-map-start')
  flip.append(startLine)

  // Opponents under everything: on a busy map the dot you must never lose is
  // your own, and the leader's is the next most useful.
  const rivals: SVGCircleElement[] = []
  const rivalGroup = document.createElementNS(NS, 'g')
  flip.append(rivalGroup)

  // Ghost next, so the player's dot draws over it when they are together —
  // the one you need to find at a glance is your own.
  const ghost = document.createElementNS(NS, 'circle')
  ghost.setAttribute('r', String(span * 0.014))
  ghost.setAttribute('class', 'hud-map-ghost')
  ghost.style.display = 'none'
  const car = document.createElementNS(NS, 'circle')
  car.setAttribute('r', String(span * 0.019))
  car.setAttribute('class', 'hud-map-car')
  flip.append(ghost, car)

  // Dots move only in steps of a fraction of a screen pixel (the map is a
  // couple of hundred pixels across), and an attribute is written only when
  // its value changes: every write is a new string and a repaint of the map.
  const step = span / 800
  const snap = (v: number): number => Math.round(v / step) * step
  const put = (node: Element, name: string, value: number | string): void => {
    const text = String(value)
    if (node.getAttribute(name) !== text) node.setAttribute(name, text)
  }
  const show = (node: SVGElement, shown: boolean): void => {
    const value = shown ? '' : 'none'
    if (node.style.display !== value) node.style.display = value
  }
  const placed = new WeakMap<Element, { x: number; y: number }>()
  const move = (node: Element, x: number, y: number): void => {
    const sx = snap(x), sy = snap(y)
    const last = placed.get(node)
    if (last && last.x === sx && last.y === sy) return
    if (last) { last.x = sx; last.y = sy } else placed.set(node, { x: sx, y: sy })
    node.setAttribute('cx', String(sx))
    node.setAttribute('cy', String(sy))
  }
  const sectorNames = ['1', '2', '3']

  // "Turn 3" in the bottom-left corner of the map's square while you are
  // coming up to that turn, fading in from 150 m before its apex and out 40 m
  // after; blank on a straight. It stays put rather than following the turn
  // round the map: a caption, not a pointer. It lives in screen space (not the
  // flipped group, or the text would be upside down). Which turn you are at
  // comes from your distance round the lap, not the straight-line distance, so
  // a part of the circuit that runs alongside another never labels the wrong one.
  const turns = trackTurns(track)
  const label = document.createElementNS(NS, 'text')
  label.setAttribute('class', 'hud-map-turn-label')
  // 15 screen pixels on the full-size 172 px map.
  label.setAttribute('font-size', String(((span + pad * 2) * 15) / 172))
  label.setAttribute('data-shown', '0')
  // Bottom-left of the viewBox, a little in from the edge.
  label.setAttribute('x', String(cx - span / 2 - pad * 0.6))
  label.setAttribute('y', String(cy + span / 2 + pad * 0.6))
  svg.append(label)
  let shownTurn = -1
  let lastX = NaN, lastY = NaN
  const BEFORE = 150, AFTER = 40
  const updateTurn = (x: number, y: number): void => {
    if (turns.length === 0 || Math.hypot(x - lastX, y - lastY) < 2) return
    lastX = x; lastY = y
    const s = track.project(x, y).s
    let active = -1
    for (let k = 0; k < turns.length; k++) {
      let ahead = turns[k]!.s - s
      if (ahead < -track.length / 2) ahead += track.length
      if (ahead > track.length / 2) ahead -= track.length
      if (ahead <= BEFORE && ahead >= -AFTER) { active = k; break }
    }
    if (active === shownTurn) return
    shownTurn = active
    // Fade out with the last name still on it; fade in with the new one.
    label.setAttribute('data-shown', active >= 0 ? '1' : '0')
    if (active < 0) return
    label.textContent = `Turn ${turns[active]!.number}`
  }

  return {
    root: svg,
    setCar(x, y, sector) {
      move(car, x, y)
      updateTurn(x, y)
      // Tinted by the sector you are in, exactly as pygame does, so the map and
      // the pills above it are saying the same thing in the same colours.
      put(car, 'data-sector', sectorNames[sector % 3]!)
    },
    setGhost(x, y) {
      show(ghost, y !== null)
      if (y !== null) move(ghost, x, y)
    },
    setOpponents(points) {
      while (rivals.length < points.length) {
        const dot = document.createElementNS(NS, 'circle')
        dot.setAttribute('r', String(span * 0.015))
        dot.setAttribute('class', 'hud-map-rival')
        rivalGroup.append(dot)
        rivals.push(dot)
      }
      for (let i = 0; i < rivals.length; i++) {
        const dot = rivals[i]!
        const p = points[i]
        show(dot, p !== undefined)
        if (!p) continue
        move(dot, p.x, p.y)
        // The leader is worth telling apart at a glance; everyone else is
        // traffic until you are next to them.
        put(dot, 'data-leader', p.leader ? '1' : '0')
      }
    },
  }
}
