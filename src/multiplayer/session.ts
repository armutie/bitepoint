/**
 * An online race, run inside the main game.
 *
 * Multiplayer used to be a page of its own, with its own renderer, HUD and
 * menus: you clicked it and the game went black while a different-looking
 * page loaded. Now the main page keeps everything it already has on screen —
 * the circuit behind the menu, the HUD, the camera, the sound — and hands this
 * session the controls while a room is open.
 *
 * The netcode is unchanged: the host runs the race in a worker and is the
 * authority, each driver predicts their own car, and the two talk over a
 * direct peer link (or the room's relay). This file is only the glue between
 * that and the main game's renderer, HUD, input and menu.
 */
import type { Renderer } from '../render/renderer'
import type { Hud, HudRaceState } from '../ui/hud'
import type { InputState } from '../game/input'
import type { Sound } from '../audio/sound'
import type { Settings } from '../ui/settings'
import { Track, type TrackData } from '../core/track'
import { type CarParams } from '../core/carParams'
import { reverseSelected, speedOf, type CarState } from '../core/car'
import { wrapAngle } from '../core/math'
import { CAMERA_LABEL } from '../render/cameras'
import { fieldLivery, liveryCss, PLAYER_LIVERY } from '../render/liveries'
import { COUNTDOWN_TICKS } from '../core/race'
import { proximityMarkers } from '../ui/proximity'
import { SectorClock, fastestSector } from './sectorClock'
import { PeerLink, RECOVERY_MS } from './connection'
import type { Room } from './rooms'
import { hostLeadTicks, Predictor } from './prediction'
import { PROTOCOL, canonicalConfig, roomCarParams, roomTcLevel, validConfig, validSnapshot,
  type Ticket, type Snapshot, type RoomConfig } from './protocol'

export interface LobbyDriver { name: string | null; tag: string }
export interface LobbyView {
  code: string
  host: boolean
  invite: string
  config: RoomConfig
  drivers: LobbyDriver[]
  status: string
  canStart: boolean
}
export interface FinishView { title: string; detail: string; host: boolean }
export interface OnlinePauseView { code: string; trackId: string; host: boolean }

/** What the session asks of the page around it. */
export interface OnlineUi {
  lobby(view: LobbyView): void
  /**
   * The lights are on: put the lobby away and show the race. `build` makes the
   * cars; the page runs it out of sight (behind its curtain) and resolves once
   * the race is on screen.
   */
  race(build: () => Promise<void>): Promise<void>
  finish(view: FinishView | null): void
  stopped(message: string): void
}

export interface OnlineDeps {
  renderer: Renderer
  hud: Hud
  input: InputState
  sound: Sound
  settings: () => Settings
  /** The room's circuit, built into the scene the menu is showing. */
  track(trackId: string): Promise<unknown>
  /** For the small network line in the corner during the race. */
  stage: HTMLElement
  ui: OnlineUi
}

const fmt = (seconds: number): string => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(3).padStart(6, '0')}`
const DT_GUARD = 0.1

export class OnlineSession {
  readonly ticket: Ticket
  private link: PeerLink
  private worker: Worker | null = null
  private track: Track | null = null
  private predictor: Predictor | null = null
  private carParams: CarParams | null = null
  private latest: Snapshot | null = null
  private previous: CarState[] | null = null
  private offsets: { x: number; y: number; yaw: number }[] = []
  private clocks: SectorClock[] = []
  private names: (string | null)[] = []
  private fingerprint = ''
  private prepared = false
  private verified = false
  private entering = false
  private ended = false
  private finishShown = false
  private shownFastest = 0
  private lastSteer = 0
  private lastSnapshot = 0
  private lastPing = 0
  private lastHud = 0
  private ping = 0
  private status = 'Connecting…'
  private readonly net: HTMLDivElement
  /** The race is on screen: the page draws it rather than the menu's circuit. */
  racing = false
  /** The in-race menu is open. The race carries on underneath it. */
  paused = false

  constructor(private readonly deps: OnlineDeps, readonly room: Room) {
    this.ticket = room.ticket
    this.names = this.ticket.slot === 0 ? [null, null] : [null, null]
    // `?relay` skips the direct link, to try the relay on one network.
    this.link = new PeerLink(room, { forceRelay: new URLSearchParams(location.search).has('relay') })
    this.net = document.createElement('div')
    this.net.className = 'online-net'
    this.net.hidden = true
    deps.stage.append(this.net)
  }

  get host(): boolean { return this.ticket.slot === 0 }
  get config(): RoomConfig { return this.ticket.config }

  /** Open the link and build the circuit, together. Failures end the session. */
  async open(): Promise<void> {
    const t = this.ticket
    this.link.onLobby = (s) => {
      this.names = [...s.names]
      if (!this.verified) {
        this.status = !this.names.slice(1).some(Boolean) ? 'Share the invite with the other driver.'
          : this.prepared ? 'Connecting drivers…' : 'Loading circuit…'
      }
      this.showLobby()
    }
    this.link.onOpen = () => { this.status = this.prepared ? 'Checking both games…' : 'Loading circuit…'; this.showLobby(); this.sendHello() }
    this.link.onError = (m) => this.fail(m)
    this.link.onControl = (value) => this.control(value)
    this.link.onFast = (value) => {
      if (!this.verified || !value || typeof value !== 'object') return
      const m = value as { type?: string; frames?: unknown; snapshot?: unknown }
      if (t.slot === 0 && m.type === 'input') this.worker?.postMessage({ type: 'input', slot: 1, frames: m.frames })
      if (t.slot === 1 && m.type === 'snapshot' && validSnapshot(m.snapshot)) this.snapshot(m.snapshot)
    }
    this.showLobby()
    try {
      await Promise.all([this.link.open(), this.prepare()])
    } catch (e) {
      this.fail(e instanceof Error ? e.message : 'Could not connect.')
    }
  }

  private invite(): string {
    const url = new URL('./', document.baseURI)
    url.searchParams.set('room', this.ticket.code)
    return url.href
  }

  private showLobby(): void {
    if (this.ended || this.racing) return
    const t = this.ticket
    this.deps.ui.lobby({
      code: t.code,
      host: this.host,
      invite: this.invite(),
      config: t.config,
      drivers: this.names.map((n, i) => ({ name: n, tag: !n ? '' : i === t.slot ? 'You' : i === 0 ? 'Host' : 'Guest' })),
      status: this.status,
      canStart: this.prepared && this.verified && this.host,
    })
  }

  private sendHello(): void {
    if (this.prepared && this.link.connected) this.link.controlSend({ type: 'hello', protocol: PROTOCOL, fingerprint: this.fingerprint })
  }

  private updateReady(): void {
    if (this.verified && this.prepared) this.status = this.host ? 'Both drivers ready.' : 'Ready. Waiting for the host to start.'
    this.showLobby()
  }

  private control(value: unknown): void {
    if (!value || typeof value !== 'object') return
    const m = value as { type?: string; protocol?: string; fingerprint?: string; sent?: number; reason?: string }
    if (m.type === 'hello') {
      if (!this.prepared) return
      if (m.protocol !== PROTOCOL || m.fingerprint !== this.fingerprint) {
        this.fail('The two games have different circuit or physics data. Reload both games.')
        return
      }
      const first = !this.verified
      this.verified = true
      if (first) this.sendHello()
      this.updateReady()
      if (this.host && this.latest) this.link.fastSend({ type: 'snapshot', snapshot: this.latest })
    }
    if (m.type === 'ping' && typeof m.sent === 'number') this.link.controlSend({ type: 'pong', sent: m.sent })
    if (m.type === 'pong' && typeof m.sent === 'number') {
      const rtt = Math.max(0, performance.now() - m.sent)
      // Smoothed, so one slow packet does not make the other car lurch.
      this.ping = this.ping ? this.ping + (rtt - this.ping) * 0.2 : rtt
    }
    if (m.type === 'closed') this.fail(typeof m.reason === 'string' ? m.reason.slice(0, 160) : 'The other driver left the room.')
  }

  private async prepare(): Promise<void> {
    const t = this.ticket
    if (!validConfig(t.config)) throw new Error('This room uses a different game version. Reload both games.')
    const response = await fetch(`./tracks/${t.config.trackId}.json`)
    if (!response.ok) throw new Error('Could not load the circuit.')
    const data = await response.json() as TrackData
    this.track = new Track(data)
    const bytes = new TextEncoder().encode(JSON.stringify({ protocol: PROTOCOL, data, params: roomCarParams(t.config), config: canonicalConfig(t.config) }))
    this.fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).map((b) => b.toString(16).padStart(2, '0')).join('')
    this.predictor = new Predictor(this.track, t.config, t.slot)
    this.previous = this.cloneStates()
    this.offsets = this.predictor.states.map(() => ({ x: 0, y: 0, yaw: 0 }))
    this.clocks = this.predictor.states.map(() => new SectorClock())
    this.carParams = roomCarParams(t.config)
    // The menu behind the lobby flies round the room's circuit while it waits.
    await this.deps.track(t.config.trackId)
    if (this.ended) return
    if (this.host) {
      const worker = new Worker(new URL('./host.worker.ts', import.meta.url), { type: 'module' })
      this.worker = worker
      worker.onmessage = (e) => {
        if (e.data.type === 'stalled') {
          this.link.controlSend({ type: 'closed', reason: 'The host could not keep the race running.' })
          this.fail('The host was suspended or could not keep the race running. Create a new room.')
          return
        }
        if (e.data.type === 'snapshot') {
          const snap = e.data.snapshot as Snapshot
          this.snapshot(snap)
          // Relayed, every other snapshot (30 Hz) keeps within the room's
          // message limits; prediction carries the guest between them.
          if (this.verified && (!this.link.relayed || snap.tick % 2 === 0)) this.link.fastSend({ type: 'snapshot', snapshot: snap })
        }
      }
      worker.onerror = () => this.fail('The race host stopped unexpectedly.')
      worker.postMessage({ type: 'init', track: data, config: t.config })
    }
    this.prepared = true
    this.deps.input.refreshBounds()
    this.sendHello()
    this.updateReady()
  }

  private cloneStates(): CarState[] { return this.predictor!.states.map((s) => ({ ...s })) }
  /** Ticks to carry the other car forward: the host draws the guest where the guest is. */
  private lead(): number { return this.host ? hostLeadTicks(this.ping) : 0 }
  private displayStates(): CarState[] { return this.predictor!.display(this.lead()) }

  private snapshot(s: Snapshot): void {
    const predictor = this.predictor
    if (!predictor || !validSnapshot(s)) return
    const before = this.cloneStates()
    if (!predictor.reconcile(s)) return
    const after = predictor.states
    if (this.latest && this.racing) {
      for (let i = 0; i < after.length; i++) {
        const dx = before[i]!.x - after[i]!.x, dy = before[i]!.y - after[i]!.y
        if (Math.hypot(dx, dy) < 3) {
          const o = this.offsets[i]!
          o.x += dx; o.y += dy; o.yaw += wrapAngle(before[i]!.yaw - after[i]!.yaw)
        } else this.offsets[i] = { x: 0, y: 0, yaw: 0 }
      }
    }
    if (this.latest && s.round !== this.latest.round) this.newRound()
    this.previous = this.cloneStates()
    this.latest = s
    this.lastSnapshot = performance.now()
    if (this.track) {
      for (let i = 0; i < s.cars.length; i++) {
        const car = s.cars[i]!, score = s.scores[i]!
        if (this.clocks[i]!.update(score, this.track.sectorAt(this.track.project(car.x, car.y).s))
          && i === this.ticket.slot && score.last !== null) this.flashLap(score.last, s)
      }
    }
    if (s.phase !== 'waiting') void this.enterRace()
  }

  /** The lights are on: the page puts the lobby away and builds the cars. */
  private async enterRace(): Promise<void> {
    if (this.racing || this.entering || this.ended) return
    this.entering = true
    const { renderer, input, hud } = this.deps
    await this.deps.ui.race(async () => {
      const p = this.carParams!
      renderer.ghostVisible = false
      renderer.ghostName = null
      renderer.setCars(p, false)
      renderer.setOpponents(p, this.predictor!.states.length - 1,
        this.predictor!.states.map((_, i) => i).filter((i) => i !== this.ticket.slot))
      await renderer.prepare()
      hud.resetLap()
    })
    if (this.ended) return
    input.release()
    this.racing = true
    this.entering = false
    this.net.hidden = false
  }

  /** A rematch has started: clear the last race's timing and the finish card. */
  private newRound(): void {
    this.clocks = this.clocks.map(() => new SectorClock())
    this.shownFastest = 0
    this.offsets = this.offsets.map(() => ({ x: 0, y: 0, yaw: 0 }))
    this.deps.hud.resetLap()
    this.showFinish(null)
  }

  private showFinish(view: FinishView | null): void {
    const open = view !== null
    if (open === this.finishShown) { if (open) this.deps.ui.finish(view); return }
    this.finishShown = open
    if (open) { this.paused = false; this.deps.input.release(true) }
    else if (!this.paused) this.deps.input.resume()
    this.deps.ui.finish(view)
  }

  private updateFinish(s: Snapshot): void {
    const t = this.ticket, mine = s.scores[t.slot]!
    if (mine.finish === null || this.ended) { if (this.finishShown) this.showFinish(null); return }
    const others = s.scores.map((score, i) => ({ score, i })).filter(({ i }) => i !== t.slot)
    const detail = others.map(({ score, i }) => {
      const who = this.names[i] ?? 'The other driver'
      return score.finish !== null ? `${who} finished P${score.position} · ${fmt(score.finish)}.` : `${who} is still racing.`
    }).join(' ')
    const view = { title: `P${mine.position} · ${fmt(mine.finish)}`, detail: detail + (this.host ? '' : ' The host can start another race.'), host: this.host }
    // Rebuilt only when it says something new: the dialog is a DOM rebuild.
    if (!this.finishShown || this.finishKey !== view.title + view.detail) { this.finishKey = view.title + view.detail; this.showFinish(view) }
  }
  private finishKey = ''

  /** Host only: everyone back to the grid, lights straight on. */
  rematch(): void {
    if (!this.host || !this.worker || this.ended) return
    this.worker.postMessage({ type: 'restart' })
    if (this.paused) this.resume()
  }

  /** Host only, from the lobby. */
  start(): void {
    if (this.verified && this.prepared && this.host) this.worker?.postMessage({ type: 'start' })
  }

  /** The lap banner, announcing the race's fastest lap as a single-player race does. */
  private flashLap(time: number, s: Snapshot): void {
    const fastest = s.scores.every((c) => c.best === null || time <= c.best)
    if (fastest && time !== this.shownFastest) { this.shownFastest = time; this.deps.hud.flashLap(time, true, true, 'fastest') }
    else this.deps.hud.flashLap(time, true, false)
  }

  /** Metres covered in the race, from the host's snapshot so laps and position agree. */
  private progress(s: Snapshot, i: number): number {
    const track = this.track!, car = s.cars[i]!, score = s.scores[i]!, road = track.project(car.x, car.y).s
    // On the grid, behind the line, a car is at the end of the lap it has not started.
    return score.laps * track.length + (!score.armed && score.laps === 0 && road > track.length / 2 ? road - track.length : road)
  }

  private raceHud(s: Snapshot, others: CarState[]): HudRaceState {
    const me = this.ticket.slot, score = s.scores[me]!, mine = this.clocks[me]!
    const slots = s.scores.map((_, i) => i)
    const order = [...slots].sort((a, b) => s.scores[a]!.position - s.scores[b]!.position)
    const covered = slots.map((i) => this.progress(s, i))
    const leader = order[0]!
    const otherSlots = slots.filter((i) => i !== me)
    return {
      position: score.position, size: slots.length, lap: score.laps + 1, laps: this.config.laps, gapAhead: null, gapBehind: null,
      countdown: s.countdown / 60,
      lights: s.phase === 'countdown' ? Math.min(5, Math.floor((COUNTDOWN_TICKS - s.countdown) / (COUNTDOWN_TICKS / 5))) : 0,
      starting: s.phase === 'waiting' || s.phase === 'countdown', launchHint: '', finished: score.finish !== null,
      lastVsBest: score.last !== null && score.best !== null && score.last > score.best ? score.last - score.best : null,
      purpleSectors: mine.splits.map((x, i) => fastestSector(this.clocks, i, x)),
      purpleLastSectors: mine.lastSplits.map((x, i) => fastestSector(this.clocks, i, x)),
      standings: order.map((slot, i) => ({
        position: i + 1, isPlayer: slot === me, name: slot === me ? 'You' : this.names[slot] ?? 'Driver', interval: null,
        intervalMetres: i === 0 ? 0 : Math.max(0, covered[leader]! - covered[slot]!), laps: s.scores[slot]!.laps,
        finished: s.scores[slot]!.finish !== null,
        colour: liveryCss(slot === me ? PLAYER_LIVERY : fieldLivery(slot)),
      })),
      mapDots: otherSlots.map((slot, k) => ({ x: others[k]!.x, y: others[k]!.y, leader: leader === slot })),
    }
  }

  /** One fixed step (DT), from the page's game loop. */
  fixed(): void {
    const predictor = this.predictor
    if (!predictor || this.ended) return
    const { input } = this.deps
    const t = this.ticket
    if (this.verified) {
      this.previous = this.displayStates()
      const vx = predictor.states[t.slot]!.vx
      const away = this.paused || !this.racing
      const c = input.sample(vx <= 0.5)
      this.lastSteer = away ? 0 : c.steer
      const f = predictor.frame(away ? 0 : c.steer, away ? (vx > 0.5 ? -0.25 : 0) : c.throttle,
        away ? 0 : input.takeShift(), roomTcLevel(t.config))
      if (this.host) this.worker?.postMessage({ type: 'input', slot: 0, frames: [f] })
      // Each batch repeats the unacknowledged inputs, so relayed at 30 Hz nothing is lost.
      else if (!this.link.relayed || f.seq % 2 === 0) this.link.fastSend({ type: 'input', frames: predictor.batch() })
    }
    const now = performance.now()
    // Matches the link's recovery window: a blip shows as Reconnecting, not an ended race.
    if (this.verified && this.latest && now - this.lastSnapshot > RECOVERY_MS) { this.fail('Race updates stopped. The room has ended.'); return }
    if (this.verified && now - this.lastPing > 1000) { this.lastPing = now; this.link.controlSend({ type: 'ping', sent: now }) }
    if (this.latest && this.racing && now - this.lastHud > 80) {
      this.lastHud = now
      this.updateFinish(this.latest)
      const text = this.link.reconnecting || now - this.lastSnapshot > 500 ? 'Reconnecting…'
        : `${Math.round(this.ping)} ms · ${!this.link.relayed ? 'Direct' : this.link.relayReason === 'failed' ? 'Relay · no direct route' : 'Relay'}`
      if (this.net.textContent !== text) this.net.textContent = text
    }
  }

  /** Draw the race. Only once `racing`; before that the page shows its menu circuit. */
  draw(alpha: number, dtWall: number): void {
    const predictor = this.predictor, track = this.track, latest = this.latest
    if (!predictor || !track || !this.racing) return
    const { renderer, input, hud, sound } = this.deps
    const t = this.ticket, p = this.carParams!
    const wall = Math.min(dtWall, DT_GUARD)
    const decay = Math.exp(-wall / 0.10)
    const states = this.displayStates().map((s, i) => {
      const prev = this.previous?.[i] ?? s, o = this.offsets[i]!
      o.x *= decay; o.y *= decay; o.yaw *= decay
      return { ...s, x: prev.x + (s.x - prev.x) * alpha + o.x, y: prev.y + (s.y - prev.y) * alpha + o.y, yaw: prev.yaw + wrapAngle(s.yaw - prev.yaw) * alpha + o.yaw }
    })
    const local = states[t.slot]!, proj = track.project(local.x, local.y)
    const others = states.filter((_, i) => i !== t.slot)
    const away = this.paused || this.finishShown
    renderer.setOpponentStates(others)
    renderer.rig.lookBack = input.lookBack
    renderer.render(local, null, p, away ? 0 : input.pedals.throttle, dtWall, { lateral: proj.lateral, half: proj.half, margin: 1.2 })
    sound.update({
      speed: speedOf(local), vx: local.vx, wheelVr: local.wheelVr, slipF: local.slipF, slipR: local.slipR,
      onKerb: Math.abs(proj.lateral) > proj.half - 0.5, onGrass: Math.abs(proj.lateral) > proj.half + 1.2,
      rpm: local.engineRpm, redlineRpm: p.redlineRpm, idleRpm: p.idleRpm, gear: local.gear,
      throttle: away ? 0 : input.pedals.throttle - input.pedals.brake, shiftTimer: local.shiftTimer,
    })
    if (!latest) return
    const score = latest.scores[t.slot]!, clock = this.clocks[t.slot]!
    const lookBack = input.lookBack && (renderer.rig.mode === 'halo' || renderer.rig.mode === 'hood')
    const slots = states.map((_, i) => i).filter((i) => i !== t.slot)
    hud.update({
      race: this.raceHud(latest, others),
      proximity: renderer.rig.mode === 'topDown' ? []
        : proximityMarkers(local, p, slots.map((slot, k) => ({ slot, state: others[k]!, params: p })), lookBack, track),
      speedKmh: speedOf(local) * 3.6, gear: local.gear, reverse: reverseSelected(local), rpm: local.engineRpm, redlineRpm: p.redlineRpm,
      currentLap: score.armed ? score.lapTime : 0, lastLap: score.last, bestLap: score.best, lapValid: true, timingArmed: score.armed, ghostDelta: null,
      sectors: clock.splits, sectorDeltas: clock.deltas, sectorBestFlags: [false, false, false],
      lastSectors: clock.lastSplits, lastSectorDeltas: clock.lastDeltas, lastSectorBestFlags: [false, false, false], lastLapValid: true, bestSectors: clock.best,
      throttle: away ? 0 : input.pedals.throttle, brake: away ? 0 : input.pedals.brake, steer: this.lastSteer,
      cameraLabel: CAMERA_LABEL[renderer.rig.mode], inputLabel: `${input.mode === 'mouse' ? 'Mouse' : 'Keys'} · ${t.config.manual ? 'Manual' : 'Auto'}`,
      viewportLabel: 'Full screen', easy: t.config.easy, ghost: false, lapCount: score.laps, validLaps: score.laps, lapFraction: 0,
      carX: local.x, carY: local.y, sector: track.sectorAt(proj.s), ghostX: null, ghostY: null, tcLevel: roomTcLevel(t.config), abs: false, absBite: 0, tcBite: 0,
    })
  }

  /** The in-race menu. The race does not stop for it: the car rolls to a halt. */
  pause(): boolean {
    if (!this.racing || this.ended || this.finishShown) return false
    this.paused = true
    this.deps.input.release(true)
    return true
  }

  resume(): void {
    if (!this.paused) return
    this.paused = false
    if (!this.finishShown) this.deps.input.resume()
    this.deps.sound.start()
  }

  pauseView(): OnlinePauseView { return { code: this.ticket.code, trackId: this.config.trackId, host: this.host } }

  private fail(message: string): void {
    if (this.ended) return
    this.close()
    this.deps.ui.stopped(message)
  }

  /** Leave for good, telling the room. */
  async leave(): Promise<void> {
    if (this.ended) return
    // Said before going, so the others read "left", not "connection lost".
    this.link.controlSend({ type: 'closed', reason: this.host ? 'The host left the room.' : 'The other driver left the room.' })
    this.close(false)
    await this.link.leave().catch(() => {})
  }

  private close(closeLink = true): void {
    this.ended = true
    this.racing = false
    this.paused = false
    this.worker?.terminate()
    this.worker = null
    if (closeLink) this.link.close()
    this.deps.input.release()
    this.net.remove()
  }
}
