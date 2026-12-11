/**
 * Wiring: menus, input, simulation, renderer.
 *
 * The shape to notice is that the simulation never learns anything about the
 * display. It advances in fixed DT slices driven by the loop, and rendering
 * reads its state afterwards. Everything that makes a lap reproducible depends
 * on keeping that direction of dependency.
 */
import './styles.css'

import { reverseSelected, useLegacyTyreModel, type CarState } from './core/car'
import {
  applyEasyAids, EASY_TC_LEVEL, handlingPreset, presetLabel, PRESET_INFO, PRESET_ORDER,
  TC_LEVEL_MAX, type PresetName,
} from './core/carParams'
import {
  ASSISTS_ADJUSTABLE, LEGACY_TYRE_MODE, SHOW_FPS_OVERLAY, SHOW_RACING_LINE,
  SHOW_REFERENCE_DRIVER,
} from './features'
import { buildFpsOverlay } from './dev/fpsOverlay'
import { wrapAngle } from './core/math'
import {
  DT, lapUsedTc, LapReplay, OFF_TRACK_MARGIN, TimeAttackSim, type CompletedLap,
} from './core/sim'
import { loadManifest, loadTrack, type Track, type TrackManifestEntry } from './core/track'
import { bakedToLine, loadBakedLine } from './core/bakedLines'
import { beginQualifyingLap, eventKey, QualifyingIntro, qualifyOpponents, qualifyingGrid, RaceEvent } from './core/qualifying'
import { atCommitment, lineFromOffsets, type RacingLine } from './core/racingLine'
import { loadGuideLine, type GuidePath } from './core/guideLine'
import { installCornerMarks } from './dev/cornerMarks'
import { LineFollower, referenceLapDetail } from './core/referenceDriver'
import {
  difficultyByName, MAX_OPPONENTS, MAX_RACE_LAPS, RaceSession,
} from './core/raceSession'
import { GameLoop } from './game/loop'
import { InputState } from './game/input'
import { applyViewport, nextViewport, VIEWPORT_LABEL, type ViewportMode } from './game/viewport'
import { Sound } from './audio/sound'
import { attractLineFromPath, bakeAttractLine, type AttractLine } from './render/attractLine'
import { OnlineSession } from './multiplayer/session'
import { createRoom, joinRoom, roomTransport, type Room } from './multiplayer/rooms'
import { GhostPath } from './render/ghostPath'
import { CAMERA_LABEL } from './render/cameras'
import { Crossfade } from './render/crossfade'
import { Renderer } from './render/renderer'
import { fieldLivery, liveryCss, PLAYER_LIVERY } from './render/liveries'
import { Curtain } from './ui/curtain'
import { OPENING_MIN_T, OPENING_TRACK, OpeningShot } from './render/openingShot'
import { NightRun } from './render/nightRun'
import { Hud, type HudRaceState } from './ui/hud'
import { RaceFinish } from './ui/raceFinish'
import { proximityMarkers, type ProximityRival } from './ui/proximity'
import { Menu, type PauseStatus, type Selection } from './ui/menu'
import type { SessionLap, SessionSummary } from './ui/sessionSummary'
import { cameraFeel, fullLockFraction, loadSettings, saveSettings, type Settings } from './ui/settings'
import { RELEASED_PRESETS, RELEASED_TRACKS } from './shared/released'
import { createLeaderboardServices, sameBoard } from './storage/leaderboard'
import { recordRank } from './storage/rankMemory'
import { keyOf, LocalRecordStore, NamespacedStorage, type LapRecord } from './storage/records'
import { decodePath, loadAttractLaps, pinnedAttractLaps } from './data/attractLaps'
import { DriveRecorder } from './telemetry/recorder'
import { DrivingCapture, telemetryBadge } from './telemetry/capture'
import { buildId as drivingBuildId } from 'virtual:bitepoint-driving-build'
import { mixedAiGrid } from './core/raceVariation'

/**
 * Per-tick decay of the TC lamp once intervention stops — about 180 ms to fade.
 *
 * Slow enough that a lamp being hammered by a bumpy exit reads as one steady
 * light rather than a strobe, fast enough that it is dark again before the next
 * corner and never claims TC is working when it has let go.
 */
const TC_LAMP_DECAY = 0.9

const SELECTION_KEY = 'car-racing:selection'

async function boot(): Promise<void> {
  const app = document.getElementById('app')
  if (!app) throw new Error('#app missing')

  if (LEGACY_TYRE_MODE) {
    document.title = 'Bite Point — Legacy tyres'
    useLegacyTyreModel()
  }

  // Canvas and HUD live inside a stage so both can be boxed to a smaller size
  // together — a HUD pinned to the window would otherwise float out over the
  // letterbox bars.
  const stage = document.createElement('div')
  stage.className = 'stage'
  if (LEGACY_TYRE_MODE) stage.dataset.legacyTyres = 'true'
  const canvas = document.createElement('canvas')
  canvas.className = 'viewport'
  stage.append(canvas)
  app.append(stage)
  const crossfade = new Crossfade(canvas)
  const curtain = new Curtain(document.body)
  // The opening video, playing from index.html before any script ran. Moved
  // over the canvas (under the HUD and menu) so the live circuit, once it is
  // drawing, is underneath it for the swoosh.
  const openingVideo = document.getElementById('opening-video') as HTMLVideoElement | null
  if (openingVideo) canvas.after(openingVideo)
  // Or, when the video does not play, the loading streaks (index.html): over
  // the canvas, where they carry on over the night run once it is drawing.
  const loadingStreaks = document.getElementById('loading-streaks')
  if (loadingStreaks) canvas.after(loadingStreaks)
  const holdLoading = new URLSearchParams(window.location.search).has('loading')

  const manifest = await loadManifest()
  if (manifest.length === 0) throw new Error('no circuits in the manifest')

  const recordStorage = LEGACY_TYRE_MODE
    ? new NamespacedStorage(window.localStorage, 'car-racing:legacy-tyres:')
    : window.localStorage
  const store = new LocalRecordStore(recordStorage)
  const { leaderboard, profiles } = createLeaderboardServices(store)
  await profiles?.ready()

  /**
   * Hand a recorded lap out as a file, from the console.
   *
   * A development hook rather than a button, because the thing it is for is
   * comparing a human lap against the generated one — which is analysis, not
   * play. A lap carries its own path and its (distance, time) trace, and those
   * two are what make the comparison possible at all: without the path you can
   * only compare lap times, and a lap time cannot tell you whether the line was
   * wrong or the driving was.
   *
   *     await exportLap()                       the current selection's best
   *     await exportLap('power_8', 'legacy')    a specific one
   */
  /**
   * Show the leaderboard banner without a verified lap, from the console, to
   * judge how it looks. Dev only: a real one needs a signed-in profile and the
   * Supabase board.
   *
   *     previewRankBanner(14)       first time on the board
   *     previewRankBanner(8, 6)     climbed six places
   */
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>)['previewRankBanner'] = (rank = 14, gained: number | null = null): void => {
      // As it happens for real: the lap first, the verdict a second later.
      hud.flashLap(92.418, true, true)
      setTimeout(() => hud.flashRank(rank, gained), 1000)
    }
    /** previewSaveOffer(7): a signed-out personal best, banner and pause menu. */
    /**
     * recordOpening(): render the opening shot (src/render/openingShot.ts) and
     * encode it, for public/opening-silverstone-*. Run at Silverstone; it draws
     * at the output size whatever the window is.
     *
     * Offline, not real time: every video frame is the average of `samples`
     * instants spread over the open part of a `shutter` (a film camera's motion
     * blur), and frames reach the encoder with fixed timestamps, so nothing
     * about how long a frame took to draw can show in the video.
     */
    ;(window as unknown as Record<string, unknown>)['recordOpening'] = async (
      { codec = 'vp9', width = 1920, height = 1080, bitrate = 6_000_000, fps = 30, samples = 8, shutter = 0.5, audio = false, commentary, seconds }: {
        codec?: 'vp9' | 'avc'; width?: number; height?: number
        bitrate?: number; fps?: number; samples?: number; shutter?: number
        /** With the soundtrack (src/render/openingSound.ts): the promo cut, MP4 only. */
        audio?: boolean
        /** A commentary recording for the soundtrack's loudspeakers. */
        commentary?: string
        /** Run past the shot's end, to this many seconds (the cars carry on down the straight). */
        seconds?: number
      } = {},
    ): Promise<{ video: Blob; poster: Blob | null } | null> => {
      if (track?.id !== OPENING_TRACK) return null
      recordingOpening = true
      renderer.recordSize({ width, height })
      try {
        const acc = document.createElement('canvas')
        acc.width = width
        acc.height = height
        const g = acc.getContext('2d')!
        let add: (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => void
        let addAudio: ((chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) => void) | null = null
        let finish: () => ArrayBuffer
        if (audio && codec !== 'avc') throw new Error('The soundtrack goes in the MP4 cut: codec avc.')
        const sound = audio
          ? await (await import('./render/openingSound')).renderOpeningSound(track, { commentary, seconds })
          : null
        if (codec === 'vp9') {
          const { Muxer, ArrayBufferTarget } = await import('webm-muxer')
          const target = new ArrayBufferTarget()
          const muxer = new Muxer({ target, video: { codec: 'V_VP9', width, height, frameRate: fps } })
          add = (chunk, meta) => muxer.addVideoChunk(chunk, meta)
          finish = () => { muxer.finalize(); return target.buffer }
        } else {
          const { Muxer, ArrayBufferTarget } = await import('mp4-muxer')
          const target = new ArrayBufferTarget()
          const muxer = new Muxer({
            target, video: { codec: 'avc', width, height, frameRate: fps }, fastStart: 'in-memory',
            ...(sound ? { audio: { codec: 'aac' as const, numberOfChannels: 2, sampleRate: sound.sampleRate } } : {}),
          })
          add = (chunk, meta) => muxer.addVideoChunk(chunk, meta)
          addAudio = (chunk, meta) => muxer.addAudioChunk(chunk, meta)
          finish = () => { muxer.finalize(); return target.buffer }
        }
        let failure: unknown = null
        const encoder = new VideoEncoder({ output: (chunk, meta) => add(chunk, meta), error: (e) => { failure = e } })
        encoder.configure({
          codec: codec === 'vp9' ? 'vp09.00.40.08' : 'avc1.640028',
          width, height, bitrate, framerate: fps, latencyMode: 'quality', bitrateMode: 'variable',
        })
        const shot = new OpeningShot(track)
        const frameDt = 1 / fps, sampleDt = frameDt * shutter / samples
        let poster: Blob | null = null
        for (let i = 0; ; i++) {
          for (let k = 0; k < samples; k++) {
            renderer.renderOpening(shot, sampleDt)
            // A running average: sample k weighs 1/(k+1) against the rest.
            g.globalAlpha = 1 / (k + 1)
            g.drawImage(canvas, 0, 0, width, height)
            if (k < samples - 1) shot.step(sampleDt)
          }
          shot.step(frameDt - sampleDt * (samples - 1))
          g.globalAlpha = 1
          if (i === 0) {
            const still = document.createElement('canvas')
            still.width = 960
            still.height = Math.round(960 * height / width)
            still.getContext('2d')!.drawImage(acc, 0, 0, still.width, still.height)
            poster = await new Promise<Blob | null>((resolve) => still.toBlob(resolve, 'image/webp', 0.72))
          }
          const frame = new VideoFrame(acc, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) })
          encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 })
          frame.close()
          if (failure) throw failure
          while (encoder.encodeQueueSize > 3) await new Promise((resolve) => setTimeout(resolve, 5))
          if (seconds !== undefined ? shot.t >= seconds : shot.done) break
        }
        await encoder.flush()
        encoder.close()
        if (failure) throw failure
        if (sound && addAudio) {
          const write = addAudio
          const audioEncoder = new AudioEncoder({ output: (chunk, meta) => write(chunk, meta), error: (e) => { failure = e } })
          audioEncoder.configure({ codec: 'mp4a.40.2', sampleRate: sound.sampleRate, numberOfChannels: 2, bitrate: 192_000 })
          const left = sound.getChannelData(0), right = sound.getChannelData(1)
          const block = 4800
          for (let at = 0; at < sound.length; at += block) {
            const frames = Math.min(block, sound.length - at)
            const planar = new Float32Array(frames * 2)
            planar.set(left.subarray(at, at + frames), 0)
            planar.set(right.subarray(at, at + frames), frames)
            const data = new AudioData({
              format: 'f32-planar', sampleRate: sound.sampleRate, numberOfFrames: frames, numberOfChannels: 2,
              timestamp: Math.round(at / sound.sampleRate * 1e6), data: planar,
            })
            audioEncoder.encode(data)
            data.close()
          }
          await audioEncoder.flush()
          audioEncoder.close()
          if (failure) throw failure
        }
        return { video: new Blob([finish()], { type: codec === 'vp9' ? 'video/webm' : 'video/mp4' }), poster }
      } finally {
        recordingOpening = false
        renderer.endOpening()
        renderer.recordSize(null)
      }
    }
    ;(window as unknown as Record<string, unknown>)['previewSaveOffer'] = (rank: number | null = 7): void => {
      hud.root.classList.remove('is-hidden')
      hud.flashLap(91.22, true, true)
      setTimeout(() => hud.flashUnsaved(rank), 1000)
      menu.offerSave({ trackId: 'power_8', time: 91.22 } as LapRecord, rank)
      setTimeout(() => menu.showPause(null), 2500)
    }
  }

  ;(window as unknown as Record<string, unknown>)['exportLap'] = async (
    trackId?: string, preset?: string, easy?: boolean,
  ): Promise<string> => {
    const key = {
      trackId: trackId ?? current.trackId,
      preset: (preset ?? current.preset) as PresetName,
      easy: easy ?? current.easy,
    }
    const record = await store.best(key)
    if (!record) return `no lap stored for ${key.trackId} / ${key.preset} (easy: ${key.easy})`
    const blob = new Blob([JSON.stringify(record)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `lap-${key.trackId}-${key.preset}${key.easy ? '-easy' : ''}-` +
      `${record.time.toFixed(3)}.json`
    a.click()
    URL.revokeObjectURL(a.href)
    return `exported ${record.time.toFixed(3)} s` +
      `${record.path ? '' : ' (WARNING: no path recorded, comparison will be limited)'}`
  }
  const renderer = new Renderer(canvas)
  if(import.meta.env.DEV)window.addEventListener('keydown',e=>{if(e.code==='F8'){e.preventDefault();renderer.toggleProfiling()}})
  const sound = new Sound()
  const hud = new Hud()
  const finish = new RaceFinish()
  const input = new InputState()
  const driveRecorder = import.meta.env.DEV ? new DriveRecorder() : null
  const driveCapture = driveRecorder ? new DrivingCapture(driveRecorder) : null
  if (driveRecorder && driveCapture) {
    app.append(telemetryBadge(driveRecorder))
    const telemetryTimer = window.setInterval(() => driveCapture.flush(), 1000)
    window.addEventListener('pagehide', event => {
      if (event.persisted) driveCapture.event('page-hidden')
      else driveCapture.finish('page-exit')
      driveCapture.flush()
    })
    window.addEventListener('pageshow', event => { if (event.persisted) driveCapture.event('page-return') })
    if (import.meta.hot) import.meta.hot.dispose(() => { clearInterval(telemetryTimer); driveCapture.finish('development-reload') })
  }
  input.attach(canvas)

  const selection = restoreSelection(manifest)
  let settings = loadSettings()
  const bests = await loadBests(store)

  const menu = new Menu(
    {
      tracks: manifest,
      presets: PRESET_ORDER.map((p) => PRESET_INFO[p]),
      bests,
      leaderboard,
      profiles,
      // The canvas, not the stage: mouse steering is measured against the
      // picture, and the sensitivity preview has to draw in the same frame.
      picture: canvas,
    },
    selection,
    settings,
  )
  stage.append(hud.root)
  app.append(menu.root)
  app.append(finish.root)
  hud.root.classList.add('is-hidden')

  let viewport: ViewportMode = settings.viewport
  const setViewport = (mode: ViewportMode): void => {
    viewport = mode
    applyViewport(stage, mode)
    renderer.setClassicFraming(mode === 'classic')
    renderer.resize()
    // The steering centre is relative to the picture, so it moves with it.
    input.refreshBounds()
  }

  /** Push every preference into the layer that owns it. Applied live, so the
   *  settings screen shows its own effect on the circuit behind it. */
  function applySettings(s: Settings): void {
    driveCapture?.event('settings', JSON.stringify({ camera:s.camera, viewport:s.viewport, effects:s.effects,
      inputMode:s.inputMode, sensitivity:s.mouseSensitivity, gearbox:s.gearbox, tc:s.tcLevel, abs:s.abs }))
    settings = s
    saveSettings(s)
    input.mode = s.inputMode
    input.fullLockFraction = fullLockFraction(s.mouseSensitivity)
    // Speed FOV and kerb shake are no longer settings of their own; they ride
    // on the effects level, because all three are the same question.
    renderer.applySettings({
      effects: s.effects,
      performanceMode: s.performanceMode,
      ...cameraFeel(s.effects),
    })
    sound.setLevel(s.volume, s.volume <= 0)
    renderer.setCameraMode(s.camera)
    if (s.viewport !== viewport) setViewport(s.viewport)
  }
  setViewport(viewport)
  applySettings(settings)

  // --- live game state -----------------------------------------------------
  let track: Track | null = null
  let sim: TimeAttackSim | null = null
  let watcher: LineFollower | null = null
  /**
   * The ghost, drawn from recorded positions when the lap has them.
   *
   * `GhostPath` and `LapReplay` are interchangeable here on purpose. A path is
   * the lap that was driven and cannot go wrong; replaying inputs is a
   * simulation that only holds while the car is the one the lap was set on. New
   * laps get a path, laps recorded before paths existed fall back to the
   * replay — and drive into barriers when the car has moved on, which is the
   * honest picture of a lap this car can no longer reproduce.
   */
  let ghost: { car: { s: CarState }; finished: boolean; step: () => void } | null = null
  let ghostRecord: LapRecord | null = null
  let current: Selection = selection
  installCornerMarks(() => {
    if (!sim) return null
    const s = sim.car.s
    return { trackId: current.trackId, s: sim.track.project(s.x, s.y).s, x: s.x, y: s.y, speed: Math.hypot(s.vx, s.vy) * 3.6 }
  })
  let prevState: CarState | null = null
  let opponentPrev: CarState[] = []
  /** The ghost's state before its last fixed step — it interpolates for the
   *  display exactly as the player does, or it staircases at 60 Hz on any
   *  faster screen while the player glides. */
  let ghostPrev: CarState | null = null
  let lastThrottle = 0
  let lastSteer = 0
  let running = false
  let weekend: RaceEvent | null = null
  let qualifying: { event: RaceEvent; aiTimes: (number | null)[]; intro: QualifyingIntro | null } | null = null
  /**
   * Time trial's run-up: the same rolling start as qualifying, so the first
   * timed lap is as fast as every later one instead of starting from the grid
   * a few metres behind the line. Null outside time trial.
   */
  let runUp: { shape: RacingLine; intro: QualifyingIntro | null } | null = null
  const startIntro = (): QualifyingIntro | null => qualifying?.intro ?? runUp?.intro ?? null
  let finishState: 'none' | 'flag' | 'results' = 'none'
  let flagTicks = 0
  /** Completed laps in this visit to the circuit, including invalid ones. */
  let sessionLaps: SessionLap[] = []
  /** Frozen at session start so a PB observation compares against the past. */
  let sessionPersonalBestBefore: number | null = null
  /**
   * A session exists and is stopped, as opposed to there being no session.
   *
   * `running` alone cannot tell those apart, and the flyover was keyed off it,
   * so pausing threw away the scene you were driving and replaced it with the
   * menu's attract circuit. A pause should hold the picture still, not cut away
   * from it — the background field belongs to the main menu alone.
   */
  let paused = false
  /**
   * Easy's rotary position — being FELT rather than settled.
   *
   * Position 1 is the weakest setting the dial has: a 0.30 slip ceiling against
   * a tyre that peaks at 0.16, so it only catches a wheel that is already well
   * past the point of making drive. Measured, it changes almost nothing in easy
   * mode — corner exits are identical to position 4 at 0.11 slip and 1.6 degrees
   * of body slip, because the 1.45 rear grip bias means the ceiling is rarely
   * reached at all. The one place it shows is a standing start, which spins to
   * 0.30 against 0.14 and arrives 1 km/h slower.
   *
   * `TC_LEVEL_DEFAULT` (4) is the other candidate and is what this was.
   */
  /**
   * The race in progress, or null in a time trial.
   *
   * `sim` still points at the PLAYER's sim either way, which is what makes this
   * a small change: the HUD, the camera, the recording, the lap timing and the
   * leaderboard all read `sim` and none of them need to know whether five other
   * cars happen to be sharing the circuit.
   */
  let race: RaceSession | null = null
  /** Whose fastest lap the banner has already announced, so it fires once. */
  let shownFastestLap = 0
  /**
   * Traction-control position, which the difficulty now decides.
   *
   * Easy gets the aid, Standard gets none — the same split ABS already has, so
   * "Easy" means every aid on and "Standard" means you do it yourself, rather
   * than the previous state of affairs, in which the two ran IDENTICAL traction
   * control and only ABS and the grip bias told them apart. `tc: true` on the
   * sim keeps the rotary in force at all times, so a preset's own
   * `tractionControl` never gets a say and this is the only place it can be
   * turned off.
   *
   * Standard with no traction control is only a driveable proposition because
   * engine rpm now follows the driven wheel: wheelspin used to run away to a
   * slip ratio of eighty-four because a spinning wheel never revved the engine
   * out, and the aid was the only thing hiding it.
   */
  const tcFor = (easy: boolean): number =>
    ASSISTS_ADJUSTABLE ? settings.tcLevel : easy ? EASY_TC_LEVEL : 0
  let tcLevel = tcFor(selection.easy)
  /** Smoothed TC intervention for the lamp — see TC_LAMP_DECAY. */
  let tcBite = 0
  /** Smoothed ABS intervention for the badge. */
  let absBite = 0
  let attractTime = 0
  /**
   * A multiplayer room, while one is open. It drives the picture once its race
   * is on; until then the menu's circuit flies behind the lobby as usual.
   */
  let online: OnlineSession | null = null

  /**
   * Every page load builds Silverstone first, the opening video's circuit,
   * whatever is saved: one known build, so the opening is the same every time
   * and the video never sits frozen on a build that was restarted. The saved
   * circuit, or one chosen meanwhile, is queued (see `preview`) and loaded once
   * Silverstone is up: after the swoosh when the video plays, else straight
   * after Silverstone first draws.
   */
  let firstBuild = false
  let queuedPreview: string | null = null
  function releaseQueued(): void {
    firstBuild = false
    const queued = queuedPreview
    queuedPreview = null
    // Not when a session is starting: that loads the circuit it needs itself.
    if (queued && !running) preview(queued)
  }
  /** The loading run (see `NightRun`) while it plays, on a load without the video. */
  let nightRun: NightRun | null = null
  /** Shaders compiled, so its first frame does not stall. */
  let nightReady = false
  let nightFrames = 0
  /** The run gives way: the circuit fades and settles in, or a session takes over. */
  function endNightRun(settle: boolean): void {
    if (!nightRun) return
    renderer.endNightRun()
    nightRun.dispose()
    nightRun = null
    canvas.classList.remove('is-dipped')
    delete (window as unknown as { __streaksVP?: unknown }).__streaksVP
    document.documentElement.classList.remove('shows-loading')
    // Left to finish fading with the dissolve, then gone.
    const streaks = loadingStreaks
    if (streaks) setTimeout(() => streaks.remove(), NIGHT_DISSOLVE_MS + 200)
    if (settle) {
      stage.classList.add('is-settling')
      setTimeout(() => stage.classList.remove('is-settling'), 2400)
    }
  }
  /** True while the dev recorder owns the canvas (recordOpening). */
  let recordingOpening = false
  /**
   * The opening video leaves: whipped away sideways with the live circuit
   * settling in beneath it, or simply faded when a session starts over it.
   */
  /** The video ran out before the circuit, and index.html put the streaks up instead. */
  const streaksAfterOpening = (): boolean => !!loadingStreaks?.classList.contains('is-shown')
  function finishOpening(swoosh: boolean): void {
    const video = openingVideo
    if (!video?.isConnected || video.classList.contains('is-leaving')) return
    if (streaksAfterOpening() && loadingStreaks) {
      // The video is already gone; the streaks fade off the circuit instead.
      const streaks = loadingStreaks
      streaks.classList.add('is-gone')
      setTimeout(() => streaks.remove(), 1400)
      document.documentElement.classList.remove('shows-loading')
    } else {
      // Never needed: gone now, before the video's class comes off and lets
      // the (opaque) streaks layer show over the circuit.
      loadingStreaks?.remove()
    }
    // A circuit chosen while it played loads now, behind the menu.
    if (swoosh) releaseQueued()
    else { firstBuild = false; queuedPreview = null }
    video.classList.add('is-leaving', swoosh ? 'is-swooshing' : 'is-gone')
    document.documentElement.classList.remove('plays-opening')
    if (swoosh) {
      stage.classList.add('is-settling')
      setTimeout(() => stage.classList.remove('is-settling'), 2400)
    }
    setTimeout(() => video.remove(), 800)
  }
  /** Selection + record stamp the attract line was last baked for. */
  let attractLineKey = ''

  let paramsKey = ''
  let paramsValue: ReturnType<typeof handlingPreset> | null = null
  const params = (s: Selection) => {
    const key = `${s.preset}|${s.easy ? 1 : 0}`
    if (paramsValue && paramsKey === key) return paramsValue
    const p = handlingPreset(s.preset)
    paramsKey = key
    paramsValue = s.easy ? applyEasyAids(p) : p
    return paramsValue
  }

  /** One cancellable scene build per selection, shared by preview and Drive.
   * The existing scene stays live while deterministic build steps yield to
   * input and painting. Only the latest selection can install its scene. */
  let trackJob: { id: string; promise: Promise<Track> } | null = null
  let lastBuildMs = 0
  let buildCount = 0
  function ensureTrack(trackId: string): Promise<Track> {
    if (track && track.id === trackId) {
      trackJob = null
      menu.setLoading(null)
      return Promise.resolve(track)
    }
    if (trackJob && trackJob.id === trackId) return trackJob.promise
    menu.setLoading(manifest.find(item => item.id === trackId)?.label ?? 'circuit')
    const job = {
      id: trackId,
      promise: loadTrack(trackId).then(async loaded => {
        if (trackJob === job) {
          const t0 = performance.now()
          // Behind the menu, hold the old circuit's picture over the swap and
          // dissolve it once the new one is drawing. In a session there is no
          // picture to protect: the session screen is still loading.
          // Pace the build to the frame rate only while there is a circuit on
          // screen to keep smooth. On first load there is none, and once
          // Drive has been pressed the driver is waiting on it: full speed.
          // Behind the menu the build always yields to painting, the first one
          // included: the menu is up and usable while it runs. Once Drive has
          // been pressed the driver is waiting on it, so then: full speed.
          // Leaving the night run: its last frame is held over the swap, so
          // the swap's one hitch happens out of sight, then dissolves slowly
          // into the circuit as the streaks fade with it.
          let leavingNight = false
          const applied = await renderer.setTrack(loaded, () => trackJob === job, async () => {
            if (!running) await crossfade.hold()
            leavingNight = !!nightRun && nightReady && track === null && !running
          }, () => !running && !menu.waitingToDrive && !curtain.covering)
            .finally(() => {
              crossfade.release(leavingNight ? NIGHT_DISSOLVE_MS : undefined)
              if (leavingNight) loadingStreaks?.classList.add('is-gone')
            })
          if (applied && trackJob === job) {
            track = loaded
            hud.setTrack(loaded)
            lastBuildMs = performance.now() - t0
            buildCount++
          }
        }
        return loaded
      }).finally(() => {
        if (trackJob === job) { trackJob = null; menu.setLoading(null) }
      }),
    }
    trackJob = job
    return job.promise
  }

  function preview(trackId: string): void {
    if (firstBuild) { queuedPreview = trackId; return }
    void ensureTrack(trackId).then(() => refreshAttractLine()).catch(error => console.error('[track-load]', error))
  }

  /**
   * Give the menu's field the player's own laps to drive.
   *
   * Your best plus the bests it beat, so the cars behind the menu are not ten
   * copies of one lap: they are your progress, lapping together, with the
   * quick ones visibly catching the old ones.
   *
   * Keyed to the current selection, because a racing line belongs to the lap it
   * was set on: the line round Ashford in the F1 car is not the line round
   * Croft Bay, nor the one the Go-Kart takes. Nothing recorded for this
   * combination means no lines, and the field falls back to its followers.
   */
  function refreshAttractLine(): void {
    const sel = menu.selection
    if (!track || track.id !== sel.trackId) return
    const rk = { trackId: sel.trackId, preset: sel.preset, easy: sel.easy }
    const key = keyOf(rk)
    const best = bests.get(key)
    // Baking replays a whole lap — some 3000 ticks of physics each. That is
    // fine once, and not fine on every click in a menu where selecting a car
    // you already had selected is a normal thing to do. `recordedAt` is in the
    // stamp so beating your own time still rebakes.
    const stamp = `${key}|${best?.recordedAt ?? ''}`
    if (stamp === attractLineKey) return
    attractLineKey = stamp

    const laps = best ? [best] : []
    void Promise.all([loadAttractLaps(), store.past(rk)]).then(([allPinned, older]) => {
      // The selection can change while this resolves; the stamp says whether
      // these laps are still the ones being asked for.
      if (attractLineKey !== stamp || !track) return
      const p = params(sel)

      // Pinned laps win outright when there are any. The menu background is set
      // dressing, not a scoreboard: it should not change because you went
      // faster, and it should be the same for everyone who opens the game.
      //
      // They are played back, never simulated — a pinned lap is a path, so no
      // change to the car can send the field into the barriers. Personal bests
      // are still baked from their inputs, which is why they still can.
      const pinned = pinnedAttractLaps(allPinned, sel.trackId, sel.preset, sel.easy)
      const lines = (pinned.length > 0
        ? pinned.map((l) => attractLineFromPath(decodePath(l.path), DT))
        : [...laps, ...older].map((r) => bakeAttractLine(track!, p, r.recording))
      ).filter((l): l is AttractLine => l !== null)
      renderer.setAttractLines(lines)
    })
  }

  function eventFor(sel: Selection): RaceEvent {
    if (!weekend || weekend.key !== eventKey(sel)) {
      weekend = new RaceEvent(sel, crypto.getRandomValues(new Uint32Array(1))[0]!)
    }
    menu.raceEvent = weekend
    return weekend
  }

  function startTelemetry(): void {
    if (!sim) return
    driveCapture?.start({track:sim.track, sims:race?.race.sims ?? [sim], race, playerSlot:race?.playerSlot ?? 0,
      preset:current.preset, easy:current.easy, mode:qualifying?'qualifying':current.mode==='race'?'race':'time-trial',
      legacyTyres:LEGACY_TYRE_MODE, buildId:drivingBuildId,
      purpose:import.meta.env.DEV&&new URLSearchParams(location.search).has('recordingTest')?'verification':'personal'})
  }

  async function start(sel: Selection, oneShot = false): Promise<void> {
    finishOpening(false)
    endNightRun(false)
    const event = sel.mode === 'race' ? eventFor(sel) : null
    if (event && !oneShot && !event.qualifying) {
      menu.showRaceEvent()
      return
    }
    // Draw the curtain before any of the setup below, so the work happens out
    // of sight rather than as a frozen frame of the menu circuit.
    await curtain.cover(
      manifest.find((t) => t.id === sel.trackId)?.label ?? 'Circuit',
      [presetLabel(sel.preset), sel.mode === 'time' ? 'Time trial' : oneShot ? 'Qualifying' : 'Race']
        .join(' · '),
    )
    menu.hide()
    try {
      await setUpSession(sel, event, oneShot)
    } catch (error) {
      curtain.lift()
      throw error
    }
  }

  /** Everything `start` does behind the curtain. Lifts it, one way or another. */
  async function setUpSession(
    sel: Selection, event: RaceEvent | null, oneShot: boolean,
  ): Promise<void> {
    driveCapture?.finish('new-session')
    running = false
    qualifying = null
    runUp = null
    if (finishState === 'results') paused = true
    finishState = 'none'
    finish.hide()
    current = sel
    persistSelection(sel)
    sessionLaps = []
    sessionPersonalBestBefore = null

    // Drive is authoritative. Normally the job already applied the scene; but
    // if a later preview superseded this job mid-flight, the scene could hold
    // a DIFFERENT circuit — and simulating one track while rendering another
    // is the worst bug this function could have. Force-apply on mismatch.
    const loaded = await ensureTrack(sel.trackId)
    if (!track || track.id !== sel.trackId) {
      const t0 = performance.now()
      // Behind the curtain: nothing to keep smooth, so build at full speed.
      await renderer.setTrack(loaded, undefined, undefined, () => false)
      track = loaded
      hud.setTrack(loaded)
      lastBuildMs = performance.now() - t0
      buildCount++
    }

    const p = params(sel)
    const simOpts = {
      manual: settings.gearbox === 'manual',
      brakeAwareAuto: 2 as const,
      // Always on, not "on when TC is on". The rotary can be turned mid-lap, so
      // the channel has to exist from the first tick or a lap that started at
      // TC off and ended at TC 4 would have no room to say so.
      tc: true,
      // A pre-lap choice, so it is read once here and stamped on the recording
      // rather than sampled per tick like the rotary.
      abs: ASSISTS_ADJUSTABLE && settings.abs,
    }

    // Qualifying and the race share the baked reference. If it is unavailable,
    // return to event setup rather than launching a different session type.
    race = null
    shownFastestLap = 0
    /** The line the field follows, for `?line`. Drawn after the reset below. */
    let raceLine: { x: number; y: number }[] | null = null
    let qualifyingShape: RacingLine | null = null
    renderer.setOpponents(p, 0)
    renderer.setOpponentStates([])
    opponentPrev = []
    if (sel.mode === 'race' && sel.opponents > 0) {
      const baked = await loadBakedLine(sel.trackId, sel.preset)
      const shape = baked ? bakedToLine(baked, loaded, p, 1.0) : null
      if (shape) {
        if (oneShot && event) {
          const aiTimes = await qualifyOpponents(loaded, p, shape, sel, event.seed, afterPresent)
          qualifying = { event, aiTimes, intro: null }
          qualifyingShape = shape
        } else {
          if (event) event.completed = false
          race = new RaceSession({
            playerLaunch: true,
            randomizeAi: true,
            seed: event?.seed ?? crypto.getRandomValues(new Uint32Array(1))[0]!,
            ...(event?.qualifying ? { gridOrder: mixedAiGrid(event.seed, event.qualifying.gridOrder) } : {}),
            track: loaded,
            trackId: sel.trackId,
            params: p,
            preset: sel.preset,
            shape,
            laps: sel.laps,
            opponents: Math.min(sel.opponents, MAX_OPPONENTS),
            difficulty: difficultyByName(sel.difficulty),
            easy: sel.easy,
            sim: simOpts,
          })
          renderer.setOpponents(p, race.size - 1, Array.from({ length: race.size }, (_, slot) => slot)
            .filter((slot) => slot !== race!.playerSlot).map((slot) => race!.driverIdOf(slot)))
          // The reset below clears the previous session's line.
          if (SHOW_RACING_LINE) {
            raceLine = Array.from(shape.x, (lx, i) => ({ x: lx, y: shape.y[i]! }))
          }
          race.begin()
        }
      } else {
        console.warn(
          `[race] no baked racing line for ${sel.trackId}/${sel.preset}` +
          ' — the race event cannot start.',
        )
        curtain.lift()
        menu.showRaceEvent()
        return
      }
    }

    sim = race
      ? race.playerSim
      : new TimeAttackSim(loaded, p, sel.trackId, sel.preset, sel.easy, simOpts)
    if (qualifyingShape && qualifying) {
      beginQualifyingLap(sim, qualifyingShape)
      qualifying.intro = new QualifyingIntro(sim, qualifyingShape)
    }
    let guide: { line: GuidePath; brake: (v: number) => number; coast: (v: number) => number } | null = null
    if (sel.mode === 'time') {
      // The baked line where there is one; otherwise the centreline, which is
      // a few milliseconds to build and plenty for a 90 km/h run-up.
      const baked = await loadBakedLine(sel.trackId, sel.preset)
      const shape = (baked ? bakedToLine(baked, loaded, p, 1.0) : null)
        ?? lineFromOffsets(loaded, p, new Float64Array(Math.max(32, Math.round(loaded.length / 3))))
      runUp = { shape, intro: null }
      beginRunUp()
      // Easy mode's racing line: a fast driven lap where one is baked for this
      // car, since its corner speeds are ones a person actually carried; the
      // AI's line just under its limit otherwise.
      if (sel.easy && settings.racingLine) {
        const driven = await loadGuideLine(sel.trackId, sel.preset)
        const model = brakingOf(shape)
        const measured = driven?.braking
        // The harder of the tyre model and the braking the reference lap reached,
        // which includes drag: at speed that is most of the difference.
        const brake = measured && measured.v.length > 1 ? (v: number): number => {
          let i = 1
          while (i < measured.v.length - 1 && measured.v[i]! < v) i++
          const t = Math.min(1, Math.max(0, (v - measured.v[i - 1]!) / (measured.v[i]! - measured.v[i - 1]!)))
          return Math.max(model(v), measured.a[i - 1]! + (measured.a[i]! - measured.a[i - 1]!) * t)
        } : model
        // Slowing with no pedal: drag and rolling resistance.
        const coast = (v: number): number => (p.dragCoef * v * v + p.rollingResistance) / p.mass
        guide = { line: driven ?? atCommitment(shape, p, 0.97), brake, coast }
      }
    }
    tcLevel = tcFor(sel.easy)
    tcBite = 0
    absBite = 0

    watcher = null
    renderer.setDebugLine(null)
    renderer.setRacingGuide(guide?.line ?? null, guide?.brake, guide?.coast)
    // `?line`: draw the line the field is following, so it is visible from the
    // cockpit whether a car is genuinely moving off it to make room — which a
    // bench can assert and only this can show.
    if (raceLine) renderer.setDebugLine(raceLine)
    if (SHOW_REFERENCE_DRIVER) {
      // Baked if there is one. Watching used to block the main thread for the
      // best part of a minute here, because it searched for the racing line
      // from scratch every single time the button was pressed — and the answer
      // is the same answer every time, which is exactly why it is baked.
      const bakedRef = await loadBakedLine(sel.trackId, sel.preset)
      const refShape = bakedRef ? bakedToLine(bakedRef, loaded, p, 1.0) : null
      const detail = referenceLapDetail(loaded, p, sel.trackId, refShape ?? undefined)
      watcher = new LineFollower(p, detail.line)
      renderer.setDebugLine(
        Array.from(detail.line.x, (lx, i) => ({ x: lx, y: detail.line.y[i]! })),
      )
      console.info(
        `[reference] ${sel.trackId} / ${sel.preset}: ` +
        `${detail.time === null ? 'no clean lap' : `${detail.time.toFixed(3)} s`}` +
        ` at commitment ${detail.commitment.toFixed(3)}`,
      )
    }
    prevState = { ...sim.car.s }

    const boardKey = { trackId: sel.trackId, preset: sel.preset, easy: sel.easy }
    const personalBest = await store.best(boardKey)
    sessionPersonalBestBefore = personalBest?.time ?? null
    ghostRecord = personalBest
    // A name over the ghost only when it is somebody else's lap.
    renderer.ghostName = null
    if (sel.mode === 'time' && sel.ghostEntryId) {
      try {
        const selected = await leaderboard.ghost(sel.ghostEntryId)
        if (!sameBoard(selected, boardKey)) throw new Error('Ghost belongs to another leaderboard.')
        ghostRecord = selected
        const name = sel.ghostName ?? null
        const own = profiles?.current?.username
        if (name && name !== 'You' && name !== own) renderer.ghostName = name
      } catch (error) {
        console.warn('[leaderboard] selected ghost unavailable; using personal best', error)
        current = { ...current, ghostEntryId: null }
        menu.selection = current
        persistSelection(current)
      }
    }

    // No guard here, deliberately. A ghost that drives into a wall is showing
    // you something true — that this recording no longer reproduces its lap
    // under the current car — and hiding it just turns a visible problem into a
    // ghost that quietly is not there. The fix for a crashing ghost is to stop
    // replaying inputs for the picture, not to suppress the picture.
    // A RACE IS ITS OWN EVENT, and is not seeded from a personal best.
    //
    // Seeding it would colour every split against a lap set alone on an empty
    // circuit, which says nothing about the race you are in — on the first lap
    // it paints the whole board yellow before you have had a chance to do
    // anything. Left empty, the sim's own bookkeeping becomes race-local for
    // free: your first lap sets your reference, and every split after it is
    // measured against how you have actually gone today.
    if (personalBest && sel.mode === 'time') {
      sim.bestLapTime = personalBest.time
      sim.bestSectors = personalBest.sectors
      // The purple reference: fastest-ever sectors, falling back to the best
      // lap's splits for records saved before the field existed.
      sim.fastestSectors = (personalBest.fastestSectors ?? personalBest.sectors).slice()
    }
    // Delta follows the chosen opponent; with no pinned board entry that is PB.
    sim.referenceTrace = sel.mode === 'time' ? ghostRecord?.trace ?? null : null
    // The ghost model is built even with no lap to replay yet. It costs a car's
    // worth of geometry on a screen that is already building the session — and
    // it means the first personal best of a fresh profile does not construct
    // and upload a whole car in the middle of the lap that follows it. It
    // stays invisible until a replay actually runs.
    renderer.setCars(p, true)
    await renderer.prepare()
    renderer.ghostVisible = sel.mode === 'time' && sel.ghost
    ghost = null

    input.release()
    hud.root.classList.remove('is-hidden')
    // Drive is the user gesture the browser wants before it will let an
    // AudioContext make a sound. Built here rather than at boot, so a player
    // who never presses it never has one.
    if (settings.volume > 0) sound.start()
    startTelemetry()
    loop.resumeSimulation(true)
    running = true
    paused = false
    curtain.liftAfterFrame()
  }

  /** What the pause screen reports, or null before a car is on a circuit. */
  function pauseStatus(): PauseStatus | null {
    if (!sim) return null
    return {
      race: race !== null,
      qualifying: qualifying !== null,
      trackLabel: manifest.find((t) => t.id === current.trackId)?.label ?? current.trackId,
      carLabel: presetLabel(current.preset),
      easy: current.easy,
      currentLap: sim.timingArmed ? sim.currentLapTime + loop.simulationRemainder : 0,
      bestLap: sim.bestLapTime,
      lapValid: race !== null || sim.lapValid,
      timingArmed: sim.timingArmed,
      validLaps: sim.validLaps,
    }
  }

  function restartLap(): void {
    if (qualifying) {
      completeQualifying(null)
      return
    }
    if (!sim) return
    // A race restarts as a RACE. Resetting only the player's sim would put them
    // back on the grid while the field carried on round, which is not a restart
    // of anything — it is a penalty. Rebuilding the session puts everyone back
    // on the grid and re-runs the lights.
    if (race) {
      void start(current)
      return
    }
    driveCapture?.finish('restart')
    sim.reset()
    beginRunUp()
    startTelemetry()
    loop.resumeSimulation(true)
    prevState = { ...sim.car.s }
    ghost = null
    ghostPrev = null
    input.release()
    hud.resetLap()
  }

  function quitToMenu(): void {
    if (qualifying) {
      completeQualifying(null)
      return
    }
    driveCapture?.finish('quit-to-menu')
    finishState = 'none'
    finish.hide()
    loop.resumeSimulation(true)
    running = false
    // Leaving the session, not stopping it: the menu gets its flyover back.
    paused = false
    // Put the field away. Eight cars is a few thousand parts, and the menu's
    // own attract field is about to be drawn over the top of them.
    race = null
    renderer.setOpponentStates([])
    renderer.setOpponents(params(current), 0)
    hud.root.classList.add('is-hidden')
    // Beat your best and the field behind the menu starts driving the new lap.
    // Rebaking here rather than at the moment the record lands keeps a full
    // replay's worth of physics off the frame you crossed the line on.
    refreshAttractLine()
    menu.showMain()
  }

  /** What the car can brake at each speed, from the envelope its line was planned on. */
  function brakingOf(line: RacingLine): (v: number) => number {
    const g = line.ggv
    if (!g || g.v.length < 2) return () => 10
    return (v) => {
      const n = g.v.length
      if (v <= g.v[0]!) return g.axBrake[0]!
      for (let i = 1; i < n; i++) {
        if (v <= g.v[i]!) {
          const t = (v - g.v[i - 1]!) / (g.v[i]! - g.v[i - 1]!)
          return g.axBrake[i - 1]! + (g.axBrake[i]! - g.axBrake[i - 1]!) * t
        }
      }
      return g.axBrake[n - 1]!
    }
  }

  /** Put the time-trial car back at the start of its run-up, lights and all. */
  function beginRunUp(): void {
    if (!runUp || !sim) return
    beginQualifyingLap(sim, runUp.shape)
    runUp.intro = new QualifyingIntro(sim, runUp.shape)
  }

  function completeQualifying(lap: CompletedLap | null): void {
    if (!qualifying) return
    driveCapture?.finish(lap?'qualifying-complete':'qualifying-abandoned')
    const attempt = qualifying
    qualifying = null
    attempt.event.qualifying = qualifyingGrid(attempt.aiTimes, lap?.valid ? lap.time : null)
    quitToMenu()
    sound.idle()
    input.release()
    menu.showRaceEvent()
  }

  /**
   * Everything the HUD needs to describe a race, gathered once a frame.
   *
   * Built here rather than inside the HUD because it needs the LIVERIES, and
   * the mapping from a grid slot to the colour that car is painted lives with
   * whoever built the field — the HUD only needs to be told the answer.
   */
  function raceHudState(r: RaceSession): HudRaceState {
    const order = r.race.standings()
    const leader = order[0]
    // Grid slot to the index of its livery: opponents are every slot but the
    // player's, in ascending order, which is exactly how `setOpponents` built
    // the models. Getting this wrong paints the board in colours that do not
    // match the cars, which is worse than having no colours at all.
    const liveryIndex = (slot: number): number => r.driverIdOf(slot)
    return {
      position: r.playerPosition(),
      size: r.size,
      lap: r.playerSim.lapsCompleted + 1,
      laps: r.laps,
      gapAhead: r.intervalAhead(),
      gapBehind: r.intervalBehind(),
      countdown: r.race.countdownTicks / 60,
      lights: r.race.lightCount,
      starting: r.race.phase === 'waiting' || r.race.phase === 'countdown' || !!r.launch && r.launch.state !== 'launched',
      launchHint: r.race.phase === 'waiting' && r.launch
        ? 'HOLD R TO START THE LIGHTS'
        : r.launch?.state === 'ready' && r.race.running
        ? 'LIGHTS OUT · RELEASE R · KEEP W HELD' : r.launch?.message ?? '',
      finished: r.playerFinished,
      lastVsBest: r.lastLapDelta,
      // Purple is the race's, not the player's: their split against the
      // fastest anybody has managed through that sector today.
      purpleSectors: r.playerSim.currentSectors.map(
        (split, i) => split !== null && r.isRaceFastestSector(i, split),
      ),
      purpleLastSectors: r.playerSim.lastSectors.map(
        (split, i) => split !== null && r.isRaceFastestSector(i, split),
      ),
      standings: order.map((slot, i) => ({
        position: i + 1,
        isPlayer: slot === r.playerSlot,
        // Named by the grid slot they started in, which never changes.
        name: slot === r.playerSlot ? 'You' : `Car ${liveryIndex(slot) + 1}`,
        interval: i === 0 ? null : r.gapSeconds(order[i - 1]!, slot),
        intervalMetres: i === 0
          ? 0
          : r.race.gapToLeader(slot) - r.race.gapToLeader(order[i - 1]!),
        laps: r.race.sims[slot]!.lapsCompleted,
        finished: r.race.finishedAt(slot) !== null,
        colour: slot === r.playerSlot
          ? liveryCss(PLAYER_LIVERY)
          : liveryCss(fieldLivery(liveryIndex(slot))),
      })),
      mapDots: r.race.sims
        .map((s, slot) => ({ s, slot }))
        .filter(({ slot }) => slot !== r.playerSlot)
        .map(({ s, slot }) => ({
          x: s.car.s.x,
          y: s.car.s.y,
          leader: slot === leader,
        })),
    }
  }

  function showRaceResults(r: RaceSession): void {
    driveCapture?.finish('race-results')
    const liveryIndex = (slot: number): number => r.driverIdOf(slot)
    if (weekend) weekend.completed = true
    finish.showResults({
      position: r.race.classification().indexOf(r.playerSlot) + 1,
      field: r.size,
      raceTime: r.race.adjustedFinishTime(r.playerSlot)!,
      penaltySeconds: r.race.trackLimits[r.playerSlot]!.penaltySeconds,
      bestLap: r.playerSim.bestLapTime,
      track: manifest.find((t) => t.id === current.trackId)?.label ?? current.trackId,
      car: presetLabel(current.preset),
      laps: r.laps,
      rows: r.results().map((entry) => ({
        position: entry.position,
        name: entry.isPlayer ? 'You' : `Car ${liveryIndex(entry.slot) + 1}`,
        colour: entry.isPlayer
          ? liveryCss(PLAYER_LIVERY)
          : liveryCss(fieldLivery(liveryIndex(entry.slot))),
        isPlayer: entry.isPlayer,
        finishedAt: entry.finishedAt,
        penaltySeconds: entry.penaltySeconds,
        bestLap: entry.best,
      })),
    })
    finishState = 'results'
    running = false
    input.release()
    hud.root.classList.add('is-hidden')
    sound.idle()
  }

  /** Stop on the frozen circuit long enough to read the run, when there is one. */
  function endSession(): void {
    driveCapture?.finish('end-session')
    // A debrief with no clean timing has nothing useful to say. Leave it out
    // rather than turning a quick test or abandoned run into an extra screen.
    if (!sessionLaps.some((lap) => lap.valid)) {
      quitToMenu()
      return
    }
    running = false
    paused = true
    input.release()
    const summary: SessionSummary = {
      trackLabel: manifest.find((t) => t.id === current.trackId)?.label ?? current.trackId,
      carLabel: presetLabel(current.preset),
      easy: current.easy,
      personalBestBefore: sessionPersonalBestBefore,
      laps: sessionLaps.map((lap) => ({ ...lap, sectors: lap.sectors.slice() })),
    }
    menu.showSessionSummary(summary)
  }

  async function onLapCompleted(lap: CompletedLap): Promise<void> {
    if (!sim) return
    if (qualifying) {
      completeQualifying(lap)
      return
    }
    if (current.mode === 'time') {
      sessionLaps.push({
        number: sessionLaps.length + 1,
        time: lap.time,
        valid: lap.valid,
        sectors: lap.sectors.slice(),
      })
    }
    let isBest = false
    // A RACE LAP IS NOT A TIME-ATTACK LAP, and must not be filed as one.
    //
    // It was driven on a circuit with five other cars on it — held up, towed
    // along in a slipstream, or run wide avoiding somebody. Whichever it was,
    // it is not a comparable measurement of a car on a circuit, which is the
    // one thing a leaderboard is for. Letting these through would quietly
    // corrupt every board with laps that nobody could reproduce alone, and the
    // menu promises they will not.
    //
    // The banner still fires: your lap time is still worth seeing, it just does
    // not go on the wall.
    if (lap.valid && current.mode === 'time') {
      const record: LapRecord = {
        trackId: current.trackId,
        preset: current.preset,
        easy: current.easy,
        // Read back out of the trace that was just recorded, not from the
        // rotary's position now. The knob can be turned mid-lap, and the lap
        // belongs to whatever it actually did, not to where it finished.
        tc: lapUsedTc(lap.recording),
        time: lap.time,
        sectors: lap.sectors,
        // The sim's fastest-ever set is cumulative: it was seeded from the
        // stored record and updated live, so saving it never loses a purple.
        fastestSectors: sim.fastestSectors.slice(),
        trace: lap.trace,
        path: lap.path,
        ...(lap.pathStartTime !== undefined ? { pathStartTime: lap.pathStartTime } : {}),
        // Stamped here rather than inside the sim: the sim must not read a
        // clock, or a replay would not be a replay.
        recordedAt: new Date().toISOString(),
        recording: lap.recording,
      }

      // Persistence yields to the event loop. Promote an outright PB before
      // that yield so its ghost starts on the timing tick that already opened
      // the next lap, even when the driver never pauses or visits the menu.
      const becomesLiveBest =
        current.ghostEntryId === null && (!ghostRecord || record.time < ghostRecord.time)
      if (becomesLiveBest) {
        ghostRecord = record
        sim.referenceTrace = lap.trace
        ghost = new GhostPath(lap.path, lap.pathStartTime)
        if (ghost instanceof GhostPath) ghost.seekTime(sim.currentLapTime)
        ghostPrev = { ...ghost.car.s }
        renderer.ensureGhost(params(current))
        renderer.ghostVisible = race === null && current.ghost
      }

      // And the yield is a real one: past the frame, into browser idle time.
      // Saving a lap serializes a few hundred KB and localStorage writes are
      // synchronous, which measured ~30 ms in one tick — run it on the line
      // crossing and the reward for a personal best was two dropped frames at
      // the exact moment the next lap starts. The next lap is already running,
      // so the result banner landing a frame or two later costs nothing.
      await afterPresent()

      isBest = await store.submit(record)
      // Remote acceptance is deliberately off the driving path. The API
      // replays and derives the time; a slow or unavailable board must never
      // stall the next lap, which has already begun.
      void leaderboard.submit(record, 'Driver').then((entry) => {
        // Null when the lap was not published (no signed-in profile, or the
        // offline board): nothing was ranked, so there is nothing to say.
        if (!entry) return
        const news = recordRank(safeLocalStorage(), record.trackId, entry.rank)
        // Only while still driving this circuit: a banner that lands on the
        // menu, or on the next session, is about something you have left.
        if (!news || !running || track?.id !== record.trackId) return
        hud.flashRank(news.rank, news.gained)
      }).catch((error: unknown) => {
        console.warn('[leaderboard] lap submission failed', error)
      })
      // Not signed in: say where this lap would place, and how to put it there.
      if (isBest && profiles?.supportsGoogle && !profiles.current?.locked) offerSave(record)
      if (isBest) {
        // `isBest` now means best IN ITS ASSIST SLOT, so a clean lap can be
        // saved while being slower than the assisted lap the menu is showing.
        // Only overwrite the card's time when it is genuinely the fastest.
        const shown = bests.get(keyOf(record))
        if (!shown || record.time < shown.time) bests.set(keyOf(record), record)
      }
    }
    // The flow NEVER stops: the next lap is already running (the sim rolled
    // straight into it at the line). The result is a banner that fades.
    // In a race the banner fires for the FASTEST LAP of the race rather than a
    // personal best — a race sets no personal best, and beating the field is
    // the achievement the moment actually contains. Guarded so it announces a
    // given lap once, not on every frame that lap is still the quickest.
    if (race) {
      const fastest = race.fastestLap
      const mine = fastest !== null && fastest.slot === race.playerSlot
      if (mine && fastest.time !== shownFastestLap) {
        shownFastestLap = fastest.time
        hud.flashLap(lap.time, true, true, 'fastest')
      } else {
        hud.flashLap(lap.time, true, false)
      }
      return
    }
    hud.flashLap(lap.time, lap.valid, isBest)
  }

  // --- loop ----------------------------------------------------------------
  const fpsProbe = SHOW_FPS_OVERLAY ? buildFpsOverlay(stage) : null
  const fixedUpdate = (): void => {
      if (online) { online.fixed(); return }
      if (!running || !sim || !track) return
      // Copied into the same objects every tick, not fresh ones: sixty a
      // second per car was steady garbage for the collector.
      prevState = Object.assign(prevState ?? ({} as CarState), sim.car.s)
      if (race) {
        const sims = race.race.sims
        opponentPrev.length = sims.length
        for (let i = 0; i < sims.length; i++) opponentPrev[i] = Object.assign(opponentPrev[i] ?? ({} as CarState), sims[i]!.car.s)
      }

      // Watching: the reference driver has the controls, and the loop below is
      // otherwise untouched — same physics, same timing, same recording. Called
      // exactly once a tick, because `next` advances its own place on the line.
      let controls
      const introControls = startIntro()?.next()
      if (introControls) {
        controls = { steer: introControls.steer, throttle: introControls.pedal,
          pedalIntent: Math.sign(introControls.pedal) }
      } else if (watcher) {
        watcher.offTrack = sim.offTrack
        const c = watcher.next(sim.car.s)
        watcher.flying = sim.lapsCompleted > 0
        controls = { steer: c.steer, throttle: c.pedal, pedalIntent: Math.sign(c.pedal) }
      } else {
        controls = input.sample(sim.car.s.vx <= 0.5)
      }
      lastThrottle = controls.throttle
      lastSteer = controls.steer
      const before = sim.timingArmed
      // In a race the whole field steps together, and the player's result comes
      // back out of it. `sim` is the player's own sim either way, so everything
      // downstream — timing, recording, the HUD, the leaderboard — is untouched.
      const wasPlayerFinished = race?.playerFinished ?? false
      const requestedShift = input.takeShift()
      const shift = introControls ? 0 : requestedShift
      const rawPedals = input.pedals
      driveCapture?.begin({steer:controls.steer,pedal:controls.throttle,shift:requestedShift,tc:tcLevel,
        throttlePedal:rawPedals.throttle,brakePedal:rawPedals.brake,throttleHeld:input.launchThrottle,brakeHeld:input.brakeHeld,
        clutchHeld:input.launchClutch,lookBack:input.lookBack,inputMode:input.mode,sensitivity:settings.mouseSensitivity,
        source:introControls?'qualifying-intro':watcher?'reference-driver':'human'})
      const result = race
        ? race.step(controls.steer, controls.throttle, shift, tcLevel,
          { clutch: input.launchClutch, throttle: input.launchThrottle })[race.playerSlot]!
        : sim.step(controls.steer, controls.throttle, shift, tcLevel)
      driveCapture?.end(result)

      if (race?.playerFinished && !wasPlayerFinished) {
        finishState = 'flag'
        flagTicks = 0
        finish.showFlag(race.playerPosition(), race.size,
          race.race.trackLimits[race.playerSlot]!.penaltySeconds)
      }

      // Asymmetric smoothing for the lamp: snap on, fade off. TC intervening is
      // news and should be instant; TC having stopped is not, and a lamp that
      // dropped as sharply as it lit would strobe through every bump.
      tcBite = Math.max(sim.car.tcCut, tcBite * TC_LAMP_DECAY)
      // Same smoothing for the ABS badge, and for the same reason: the aid
      // engages and releases many times through one braking zone.
      absBite = Math.max(sim.car.absCut, absBite * TC_LAMP_DECAY)

      // Start the ghost the instant the player's lap does, so the two are
      // always comparing the same stretch of road.
      if (
        current.mode === 'time' && ghostRecord && current.ghost
        && (result.lapCompleted || (!before && result.timingArmed))
      ) {
        if (ghostRecord.path) {
          ghost = new GhostPath(ghostRecord.path, ghostRecord.pathStartTime)
        } else {
          // No path: a lap recorded before positions were stored, or one whose
          // path was shed to fit the storage quota. It has to be re-driven from
          // its inputs, and that only reproduces the lap while the car it was
          // set on still exists — so this is the ghost that can wander off, and
          // it says so rather than leaving you to wonder.
          //
          // Its OWN setup and easy mode, not the ones you are driving. The
          // board no longer splits by setup, so the fastest lap here may be on
          // the other trim; and easy mode changes grip, so replaying an easy
          // lap on standard grip diverges within a corner.
          const p = handlingPreset(ghostRecord.recording.preset as PresetName)
          ghost = new LapReplay(
            track,
            ghostRecord.recording.easy ? applyEasyAids(p) : p,
            ghostRecord.recording,
          )
          console.warn(
            `[ghost] this lap has no recorded path (set ${ghostRecord.recordedAt.slice(0, 10)}` +
            `, ${ghostRecord.preset ?? ghostRecord.recording.preset}), so it is being re-driven from` +
            ' its inputs. If the car has changed since, it will not reproduce the lap. Drive a new one.',
          )
        }
        ghostPrev = { ...ghost.car.s }
      }
      if (ghost && !ghost.finished) {
        ghostPrev = Object.assign(ghostPrev ?? ({} as CarState), ghost.car.s)
        if (ghost instanceof GhostPath && ghostRecord?.pathStartTime !== undefined) {
          ghost.seekTime(sim.currentLapTime)
        } else ghost.step()
      }

      // One thump per contact, driven off the fixed step rather than the frame
      // — at 144 Hz the render loop would fire three for the same hit.
      if (sim.wallImpact > 0) sound.impact(sim.wallImpact)

      if (result.lapCompleted && !wasPlayerFinished) void onLapCompleted(result.lapCompleted)
      if (finishState === 'flag' && ++flagTicks >= 180 && race
        && (race.phase === 'finished' || race.race.raceTime >= race.race.adjustedFinishTime(race.playerSlot)!)) {
        showRaceResults(race)
      }
  }

  const drawFrame = (alpha: number, dtWall: number): void => {
      if (finishState === 'results') return
      if (recordingOpening) return
      if (online?.racing) {
        online.draw(alpha, dtWall)
        curtain.afterFrame()
        return
      }
      if (!running && !paused && !track && nightRun && nightReady) {
        nightRun.update(Math.min(dtWall, 1 / 20))
        renderer.renderNightRun(nightRun, dtWall)
        crossfade.afterFrame()
        sound.idle()
        // The streaks rush out of this road's vanishing point, and once the
        // run is drawing they go see-through and carry on over it while the
        // car fades in beneath them.
        ;(window as unknown as { __streaksVP?: { x: number; y: number } }).__streaksVP = renderer.nightVanishing()
        if (++nightFrames === 2) {
          loadingStreaks?.classList.add('is-over')
          canvas.classList.remove('is-dipped')
        }
        return
      }
      if (!running && !paused && track) {
        // Attract mode: fly the selected circuit behind the menu. Only when
        // there is no session — a paused one keeps its own scene, held still.
        attractTime += dtWall
        renderer.renderFlyover(track, attractTime, dtWall)
        crossfade.afterFrame()
        // The menu is silent. The attract field is ten cars lapping with
        // nobody driving them, and scoring that would be background music.
        sound.idle()
        return
      }
      if (sim && prevState) {
        // Paused draws the physics state exactly, with no interpolation.
        //
        // Keep the picture on the stopped physics pose. Manual pause also
        // holds the loop's fractional time; other frozen screens do not need
        // to interpolate the last two car states.
        const drawn = paused ? sim.car.s : interpolate(prevState, sim.car.s, alpha, drawnPlayer)
        const p = params(current)
        // Where the car sits relative to the painted edge, so the camera can
        // rumble on the kerbs and shake on the grass.
        const proj = sim.track.project(sim.car.s.x, sim.car.s.y)
        // The ghost holds the same stopped timeline as the player car.
        const ghostDrawn =
          ghost && !ghost.finished
            ? ghostPrev && !paused
              ? interpolate(ghostPrev, ghost.car.s, alpha, drawnGhost)
              : ghost.car.s
            : null
        // Nearby cars must use the camera's interpolated timeline too; raw
        // physics positions jump against the smooth camera and appear blurry.
        // All of it reused frame to frame: this runs every frame, and fresh
        // states, arrays and marker records for the whole field added up to
        // the garbage whose collection showed as a dropped frame.
        const proximityRivals = drawnRivals
        proximityRivals.length = 0
        if (race) {
          const sims = race.race.sims
          drawnOthers.length = 0
          for (let i = 0; i < sims.length; i++) {
            if (i === race.playerSlot) continue
            const car = sims[i]!
            const state = !paused && opponentPrev[i]
              ? interpolate(opponentPrev[i]!, car.car.s, alpha, drawnOpponent(i)) : car.car.s
            drawnOthers.push(state)
            const rival = rivalSlot(i)
            rival.slot = i; rival.state = state; rival.params = car.car.p
            proximityRivals.push(rival)
          }
          renderer.setOpponentStates(drawnOthers)
        }
        renderer.rig.lookBack = input.lookBack
        renderer.render(
          drawn,
          ghostDrawn,
          p,
          lastThrottle,
          // No wall time while paused either. Everything the renderer advances
          // by it — the camera settling toward the car, the suspension, the
          // wheels rolling — would otherwise keep creeping on a stopped car.
          paused ? 0 : dtWall,
          { lateral: proj.lateral, half: proj.half, margin: OFF_TRACK_MARGIN },
        )
        curtain.afterFrame()

        // A held frame is silent, and it stops here.
        //
        // Silent because a stopped car holding its last tyre scrub and engine
        // note is a drone, not a pause. Stopping here because the HUD below
        // reads its pedal bars from the live input, and pausing calls
        // `input.release()` — so updating it would empty the bars the instant
        // you paused, which is the one thing a held frame must not do.
        if (paused) {
          sound.idle()
          return
        }

        // Audio reads the SIM state, not the interpolated drawing state: slip
        // angles and wheel speeds only exist on the physics tick, and lerping
        // them would smear exactly the transients that carry the information.
        const cs = sim.car.s
        // During the grid hold the vehicle model is stationary. Spin the
        // cockpit rev display and sound from the held throttle behind the
        // keyboard clutch; release still uses the vehicle's real RPM.
        const launchRev = race?.launch?.state === 'ready'
          ? p.idleRpm + Math.max(0, lastThrottle) * (p.redlineRpm * 0.78 - p.idleRpm)
          : cs.engineRpm
        sound.update({
          speed: Math.hypot(cs.vx, cs.vy),
          vx: cs.vx,
          wheelVr: cs.wheelVr,
          slipF: cs.slipF,
          slipR: cs.slipR,
          onKerb: renderer.rig.onKerb,
          onGrass: renderer.rig.onGrass,
          rpm: launchRev,
          gear: cs.gear,
          idleRpm: p.idleRpm,
          redlineRpm: p.redlineRpm,
          throttle: lastThrottle,
          // Torque interruption comes from physics; audio keeps the spinning engine audible.
          shiftTimer: cs.shiftTimer,
        })

        // WHOSE PEDALS. The bars read the human's input, which is the right
        // answer while a human is driving and a flat zero while the reference
        // driver is — and a telemetry strip that reads zero through a braking
        // zone is worse than no strip, because it looks like the car is
        // coasting. Watching, the bars show what the AI actually commanded.
        //
        // `lastThrottle` is the signed pedal the controller returned: positive
        // is throttle, negative is brake, exactly as `pedalFor` produces it.
        const intro = startIntro()
        const pedals = watcher || intro?.active
          ? { throttle: Math.max(0, lastThrottle), brake: Math.max(0, -lastThrottle) }
          : input.pedals
        hud.update({
          qualifying: qualifying !== null,
          ...(intro ? { qualifyingIntro: {
            active: intro.active, lights: intro.lights, hint: intro.hint,
          } } : {}),
          ...(race ? { trackLimits: race.race.trackLimits[race.playerSlot]! } : {}),
          proximity: race && renderer.rig.mode !== 'topDown'
            ? proximityMarkers(drawn, p, proximityRivals,
              input.lookBack && (renderer.rig.mode === 'halo' || renderer.rig.mode === 'hood'), race.race.track)
            : [],
          ...(race ? { race: raceHudState(race) } : {}),
          speedKmh: Math.hypot(sim.car.s.vx, sim.car.s.vy) * 3.6,
          gear: sim.car.s.gear,
          reverse: reverseSelected(sim.car.s),
          rpm: launchRev,
          redlineRpm: p.redlineRpm,
          carX: sim.car.s.x,
          carY: sim.car.s.y,
          // Keep the map tint on the same authored timing sectors as the sim.
          sector: sim.track.sectorAt(sim.lapFraction * sim.track.length),
          ghostX: ghostDrawn ? ghostDrawn.x : null,
          ghostY: ghostDrawn ? ghostDrawn.y : null,
          tcLevel,
          tcBite,
          absBite,
          currentLap: sim.timingArmed ? sim.currentLapTime + alpha * DT : 0,
          lastLap: sim.lastLapTime,
          bestLap: sim.bestLapTime,
          lapValid: race !== null || sim.lapValid,
          timingArmed: sim.timingArmed,
          ghostDelta: sim.liveDelta,
          sectors: sim.currentSectors,
          sectorDeltas: sim.sectorDeltas,
          sectorBestFlags: sim.sectorBestFlags,
          lastSectors: sim.lastSectors,
          lastSectorDeltas: sim.lastSectorDeltas,
          lastSectorBestFlags: sim.lastSectorBestFlags,
          lastLapValid: race !== null || sim.lastLapValid,
          bestSectors: sim.bestSectors,
          throttle: pedals.throttle,
          brake: pedals.brake,
          steer: lastSteer,
          cameraLabel: CAMERA_LABEL[renderer.rig.mode],
          inputLabel: `${input.mode === 'mouse' ? 'Mouse' : 'Keys'} · ${sim.car.manual ? 'Manual' : 'Auto'}`,
          viewportLabel: VIEWPORT_LABEL[viewport],
          easy: current.easy,
          // What the car was actually built with, not what was requested — the
          // sim resolves the aid, so reading it back is the only way the HUD
          // cannot drift from the thing it is describing.
          abs: sim.car.p.absOn,
          ghost: current.mode === 'time' && current.ghost,
          lapCount: sim.lapsCompleted,
          validLaps: sim.validLaps,
          lapFraction: sim.lapFraction,
        })
      }
  }

  const loop = new GameLoop(fixedUpdate, fpsProbe
    ? (alpha, dtWall): void => {
      const t0 = performance.now()
      drawFrame(alpha, dtWall)
      fpsProbe.frame(dtWall * 1000, performance.now() - t0)
    } : drawFrame)

  // --- events --------------------------------------------------------------
  input.onAction = (action) => {
    if (online) {
      if (action === 'camera') applySettings({ ...settings, camera: renderer.rig.cycle() })
      if (action !== 'pause' || menu.handleEscape()) return
      if (online.paused) { menu.hide(); online.resume() }
      else if (online.pause()) menu.showOnlinePause(online.pauseView())
      return
    }
    if (finishState === 'results') {
      if (action === 'restart') restartLap()
      else if (action === 'pause') quitToMenu()
      return
    }
    if (finishState === 'flag') return
    switch (action) {
      case 'restart':
        if (running && race?.launch && race.launch.state !== 'launched') break
        if (running) restartLap()
        break
      case 'pause':
        if (running) {
          loop.pauseSimulation()
          // A due tick can finish qualifying or open the race result screen.
          if (!running || finishState !== 'none') {
            loop.resumeSimulation()
            break
          }
          running = false
          paused = true
          driveCapture?.event('pause')
          input.release(true)
          const status = pauseStatus()
          if (status) hud.setCurrentLapTime(status.currentLap, status.timingArmed)
          hud.root.classList.add('is-hidden')
          menu.showPause(status)
        } else if (menu.handleEscape()) {
          break
        } else if (menu.visible && paused) {
          menu.hide()
          resumeDrive()
        }
        break
      case 'camera':
        applySettings({ ...settings, camera: renderer.rig.cycle() })
        break
      case 'ghost':
        if (current.mode === 'race') break
        current = { ...current, ghost: !current.ghost }
        renderer.ghostVisible = current.ghost
        persistSelection(current)
        break
      case 'viewport':
        applySettings({ ...settings, viewport: nextViewport(viewport) })
        break
      case 'tcUp':
      case 'tcDown': {
        // Only while driving. Turning TC up from the pause screen would be a
        // lap that says one thing and drove another.
        if (!running || !ASSISTS_ADJUSTABLE) break
        const next = tcLevel + (action === 'tcUp' ? 1 : -1)
        tcLevel = Math.min(Math.max(next, 0), TC_LEVEL_MAX)
        // Remembered for next session, but the lap keeps its own per-tick
        // record — this is the wheel's resting position, not the lap's ruleset.
        applySettings({ ...settings, tcLevel })
        break
      }
    }
  }

  menu.onStart = (sel) => void start(sel)

  // --- multiplayer ---------------------------------------------------------
  /** Make or join a room, then hand it the screen. */
  async function openOnline(make: () => Promise<Room>): Promise<void> {
    if (online) return
    finishOpening(false)
    endNightRun(false)
    // The click is the gesture the browser wants before it allows sound.
    if (settings.volume > 0) sound.start()
    let room: Room
    try { room = await make() } catch (e) {
      const message = e instanceof Error ? e.message : 'Could not connect.'
      menu.onlineFailed(message.includes('JSON') || message.includes('fetch') ? 'Room service unavailable. Please try again.' : message)
      return
    }
    loop.resumeSimulation(true)
    const session: OnlineSession = new OnlineSession({
      renderer, hud, input, sound, stage,
      settings: () => settings,
      track: async (trackId) => {
        const loaded = await ensureTrack(trackId)
        if (!track || track.id !== trackId) {
          await renderer.setTrack(loaded, undefined, undefined, () => false)
          track = loaded
          hud.setTrack(loaded)
        }
      },
      ui: {
        lobby: (view) => { if (online === session) menu.showLobby(view) },
        race: async (build) => {
          const label = manifest.find((t) => t.id === session.config.trackId)?.label ?? 'Circuit'
          await curtain.cover(label, 'Multiplayer')
          menu.hide()
          try { await build() } catch (error) { console.error('[online]', error) }
          hud.root.classList.remove('is-hidden')
          curtain.liftAfterFrame()
        },
        finish: (view) => {
          if (online !== session) return
          if (view) menu.showOnlineFinish(view)
          else if (!session.paused) menu.hide()
        },
        stopped: (message) => {
          if (online !== session) return
          closeOnline()
          curtain.lift()
          menu.showOnlineStopped(message)
        },
      },
    }, room)
    online = session
    void session.open()
  }
  /** The room is gone: give the menu its circuit and flyover back. */
  function closeOnline(): void {
    online = null
    input.release()
    renderer.setOpponentStates([])
    renderer.setOpponents(params(current), 0)
    hud.root.classList.add('is-hidden')
    hud.resetLap()
    sound.idle()
    menu.leftRoom()
    // The single-player circuit, if the room raced somewhere else.
    preview(menu.selection.trackId)
    refreshAttractLine()
  }
  menu.onHost = (name, config) => void openOnline(() => createRoom(name, config))
  menu.onJoin = (name, code) => void openOnline(() => joinRoom(name, code))
  menu.onStartRoom = () => online?.start()
  menu.onRematch = () => online?.rematch()
  menu.onOnlineResume = () => online?.resume()
  menu.onLeaveRoom = () => {
    const session = online
    if (!session) return
    closeOnline()
    void session.leave()
    menu.showOnline()
  }
  window.addEventListener('pagehide', () => { void online?.leave() })
  // An invite link (`?room=ABC123`) opens straight on the join screen.
  const invited = new URLSearchParams(location.search).get('room')
  if (invited && roomTransport() !== null) {
    menu.showOnline(invited)
    const clean = new URL(location.href)
    clean.searchParams.delete('room')
    history.replaceState(null, '', clean.href)
  }
  menu.onQualify = (sel) => void start(sel, true)
  menu.onNewEvent = () => {
    weekend = new RaceEvent(menu.selection, crypto.getRandomValues(new Uint32Array(1))[0]!)
    menu.raceEvent = weekend
  }
  function resumeDrive(): void {
    driveCapture?.event('resume')
    input.resume()
    loop.resumeSimulation()
    if (sim) running = true
    paused = false
    hud.root.classList.remove('is-hidden')
  }
  menu.onResume = resumeDrive
  menu.onRestart = () => {
    if (qualifying) {
      completeQualifying(null)
      return
    }
    restartLap()
    loop.resumeSimulation(true)
    running = true
    paused = false
    hud.root.classList.remove('is-hidden')
  }
  /** A personal best that could go on the board: where it would place. */
  function offerSave(record: LapRecord): void {
    menu.offerSave(record, null)
    const here = (): boolean => running && track?.id === record.trackId
    void leaderboard.list({ trackId: record.trackId }, 50).then((page) => {
      const faster = page.entries.filter((e) => e.time < record.time).length
      // Past the bottom of a full board, the place is not known.
      const rank = page.entries.length >= 50 && faster === page.entries.length ? null : faster + 1
      menu.offerSave(record, rank)
      if (here()) hud.flashUnsaved(rank)
    }).catch(() => { if (here()) hud.flashUnsaved(null) })
  }
  menu.onEndSession = () => endSession()
  menu.onQuit = () => quitToMenu()
  finish.onRestart = () => restartLap()
  finish.onQuit = () => quitToMenu()
  menu.onProfileClaimed = () => void menu.showLeaderboard()
  // Straight back from Google with no driver name yet: ask for it now.
  if (profiles?.needsName) menu.showSignIn()
  menu.onSettingsChange = (s) => applySettings(s)
  menu.onSelectionChange = (sel) => {
    if (sel.mode === 'race') eventFor(sel)
    persistSelection(sel)
    // The car matters as much as the circuit here: switching cars changes which
    // recorded lap the field should be driving.
    if (!running) {
      preview(sel.trackId)
      refreshAttractLine()
    }
  }

  // Coalesced to one per frame. A window drag fires `resize` far faster than
  // the display refreshes, and each one reached `EffectComposer.setSize` and
  // reallocated both render targets; doing that several times inside a single
  // frame is work whose result is thrown away before anything is drawn with it.
  let resizePending = false
  window.addEventListener('resize', () => {
    if (resizePending) return
    resizePending = true
    requestAnimationFrame(() => {
      resizePending = false
      setViewport(viewport)
    })
  })

  // Stop the loop while the tab is hidden, and restart it clean.
  //
  // Nothing was watching for this, so a hidden tab kept whatever the browser
  // still gave it and came back holding stale timing. `start()` resets both the
  // clock and the accumulator, so returning costs one ordinary frame instead of
  // a catch-up: with `MAX_FRAME` at 0.25 s that catch-up was fifteen fixed
  // steps, which measures 0.7 ms and is NOT what makes the return feel rough --
  // but running nothing at all while nobody is looking is still the right
  // behaviour, and it is what stops a backgrounded tab burning a core.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { driveCapture?.event('tab-hidden'); loop.stop() }
    else { driveCapture?.event('tab-visible') }
    if (document.hidden) return
    if (!loop.isRunning) loop.start()
  })

  renderer.resize()
  // Show the opening circuit straight away, so the menu never opens on a void.
  const openingWanted = !!openingVideo && playsOpening()
  if (!openingWanted) {
    openingVideo?.remove()
    document.documentElement.classList.remove('plays-opening')
    // index.html held the streaks back for the video; with no video after
    // all, they run now, as on any load without it.
    ;(window as unknown as { __startStreaks?: () => boolean }).__startStreaks?.()
  }
  // Silverstone first, every time (see `firstBuild`); the saved circuit after.
  const firstCircuit = RELEASED_TRACKS.includes(OPENING_TRACK)
    && manifest.some((t) => t.id === OPENING_TRACK) ? OPENING_TRACK : selection.trackId
  void preview(firstCircuit)
  if (firstCircuit !== selection.trackId) queuedPreview = selection.trackId
  firstBuild = true
  if (!openingWanted) {
    // While Silverstone builds: the grid for the first moment, then the night
    // run, then the circuit (see the swap in ensureTrack).
    if (!holdLoading) {
      const run = new NightRun()
      nightRun = run
      // Hidden until the run draws, then faded in under the streaks.
      canvas.classList.add('is-dipped')
      void renderer.prepareNightRun(run).then(() => { if (nightRun === run) nightReady = true })
    }
    void until(() => track !== null).then(() => frames(4)).then(() => {
      if (!holdLoading) endNightRun(false)
      releaseQueued()
    })
  }
  loop.start()
  arriveMenu()
  if (openingWanted && openingVideo) {
    // The opening video (index.html) is already playing. It swooshes away into
    // the live overhead view the moment the circuit is drawing, but never
    // before the first car has gone by: that pass is the point of it. On a slow
    // load it plays on, and holds its last frame if it gets there. A video that
    // is not playing (blocked, failed, stalled) gives way as soon as the
    // circuit is up.
    markOpeningSeen()
    // Not if it already finished while the game was starting: play() would
    // start it over.
    if (!openingVideo.ended) void openingVideo.play()?.catch(() => {})
    let lastTime = -1, lastMoved = performance.now()
    const passed = (): boolean => {
      const v = openingVideo
      if (v.currentTime !== lastTime) { lastTime = v.currentTime; lastMoved = performance.now() }
      const stuck = !v.ended && performance.now() - lastMoved > 1500
      return streaksAfterOpening() || v.currentTime >= OPENING_MIN_T || v.ended || !!v.error || stuck
    }
    void Promise.race([
      until(() => track !== null).then(() => {
        // Too late now for index.html to swap the video for the streaks.
        ;(window as unknown as { __circuitUp?: boolean }).__circuitUp = true
      }).then(() => frames(6)).then(() => until(passed)),
      new Promise((resolve) => setTimeout(resolve, 15_000)),
    ]).then(() => finishOpening(true))
  }

  // Dev-only handle for driving the game from an automated browser session.
  // Stripped from production builds by the bundler's dead-code elimination.
  if (import.meta.env.DEV) {
    Object.defineProperty(window, '__game', {
      value: {
        get sim() { return sim },
        get race() { return race },
        get track() { return track },
        get running() { return running },
        get ghostRecord() { return ghostRecord },
        get stats() { return renderer.stats() },
        get fov() { return renderer.cameraFov },
        get fovKick() { return renderer.fovKick },
        get lastBuildMs() { return lastBuildMs },
        get buildCount() { return buildCount },
        /** Visual-QA seam: render a debrief without driving five real laps. */
        showSessionSummary(summary: SessionSummary) { menu.showSessionSummary(summary) },
      },
      configurable: true,
    })
  }
}

/**
 * Resolve once the current frame has presented and the browser has gone idle —
 * the place where a few milliseconds of synchronous work cannot cost a vsync.
 * The timeout bounds the wait on a busy main thread; Safari has no
 * requestIdleCallback, and a timer past the next frame serves the same end.
 */
const afterPresent = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => resolve(), { timeout: 250 })
    } else {
      setTimeout(resolve, 32)
    }
  })

/**
 * Position and heading between two physics states, for smooth drawing —
 * written into `out`, which is reused every frame rather than a new state.
 * Nothing holds a drawn state past the frame that drew it.
 */
function interpolate(a: CarState, b: CarState, alpha: number, out: CarState): CarState {
  const t = Math.min(Math.max(alpha, 0), 1)
  Object.assign(out, b)
  out.x = a.x + (b.x - a.x) * t
  out.y = a.y + (b.y - a.y) * t
  // Lerping raw yaw would spin the car the long way round at the ±pi seam.
  out.yaw = a.yaw + wrapAngle(b.yaw - a.yaw) * t
  out.steer = a.steer + (b.steer - a.steer) * t
  return out
}

// The drawn (interpolated) states and the rival records, one set kept for
// the whole session: see the frame code that fills them.
const drawnPlayer = {} as CarState
const drawnGhost = {} as CarState
const drawnOpponents: CarState[] = []
const drawnOpponent = (i: number): CarState => (drawnOpponents[i] ??= {} as CarState)
const drawnOthers: CarState[] = []
const drawnRivals: ProximityRival[] = []
const rivalRecords: ProximityRival[] = []
const rivalSlot = (i: number): ProximityRival =>
  (rivalRecords[i] ??= { slot: i, state: drawnPlayer, params: undefined as unknown as ProximityRival['params'] })

/** localStorage, or null where reading it throws (some private modes). */
function safeLocalStorage(): Storage | null {
  try { return window.localStorage } catch { return null }
}

async function loadBests(store: LocalRecordStore): Promise<Map<string, LapRecord>> {
  const map = new Map<string, LapRecord>()
  for (const r of await store.all()) map.set(keyOf(r), r)
  return map
}

/** A stored number that has to be a whole number in range, or the default. */
function clampInt(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof value === 'number' ? Math.round(value) : NaN
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback
}

function restoreSelection(manifest: TrackManifestEntry[]): Selection {
  // Whatever was stored (or whatever the manifest offers) is clamped to the
  // released circuits. The default car is whatever leads
  // `RELEASED_PRESETS` — currently `legacy`/F1-Test, the tune the lap records
  // were set on.
  //
  // Easy is ON for a first session. It is no longer a different car — since the
  // rear grip bias went back to the standard 1.25 it is the same chassis with
  // the aids switched on — so the cost of defaulting to it is a beginner
  // getting TC and ABS rather than a beginner learning a car nobody else
  // drives. Someone who turns it off is choosing that, and the choice is stored.
  const fallback: Selection = {
    trackId: RELEASED_TRACKS.find((id) => manifest.some((t) => t.id === id)) ?? manifest[0]!.id,
    preset: RELEASED_PRESETS[0]!,
    easy: true,
    ghost: true,
    ghostEntryId: null,
    // Time trial is the default session. Race is a thing you choose, not a
    // thing a first-time player is dropped into against a field.
    mode: 'time',
    laps: 3,
    opponents: 5,
    difficulty: 'quick',
  }
  try {
    const raw = window.localStorage.getItem(SELECTION_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<Selection>
    const trackId =
      RELEASED_TRACKS.includes(parsed.trackId ?? '') && manifest.some((t) => t.id === parsed.trackId)
        ? parsed.trackId!
        : fallback.trackId
    const stored = migrateStoredPreset(parsed.preset)
    const preset = RELEASED_PRESETS.includes(stored as PresetName)
      ? (stored as PresetName)
      : fallback.preset
    return {
      trackId,
      preset,
      easy: parsed.easy ?? fallback.easy,
      ghost: parsed.ghost ?? true,
      ghostEntryId: typeof parsed.ghostEntryId === 'string' ? parsed.ghostEntryId : null,
      ghostName: typeof parsed.ghostEntryId === 'string' && typeof parsed.ghostName === 'string'
        ? parsed.ghostName : null,
      mode: parsed.mode === 'race' ? 'race' : fallback.mode,
      laps: clampInt(parsed.laps, 1, MAX_RACE_LAPS, fallback.laps),
      opponents: clampInt(parsed.opponents, 0, MAX_OPPONENTS, fallback.opponents),
      difficulty: difficultyByName(parsed.difficulty ?? '').name,
    }
  } catch {
    return fallback
  }
}

/**
 * Follow the lap records off the `f1` key.
 *
 * `f1` used to name the car now keyed `legacy`, and `LocalRecordStore` re-keyed
 * the stored lap times to match. The stored *selection* has to move with them,
 * or a player who last drove that car reopens the menu on something else.
 *
 * This used to be one-shot behind a flag, because `f1` then went on to name the
 * Experimental build and a standing rewrite would have made that car impossible
 * to keep selected across a reload. Experimental is off the menu now, so `f1`
 * is never a valid selection again and the rewrite can just stand.
 */
function migrateStoredPreset(stored: string | undefined): string | undefined {
  return stored === 'f1' ? 'legacy' : stored
}

const OPENING_SEEN_KEY = 'bitepoint:opening-seen'

/**
 * Whether this visit opens with the video: once per browser session.
 * `?opening` forces it. index.html makes the same decision before any script
 * runs, to start the video at once; keep the two in step.
 */
function playsOpening(): boolean {
  if (LEGACY_TYRE_MODE) return false
  if (new URLSearchParams(window.location.search).has('opening')) return true
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return false
  try { return !window.sessionStorage.getItem(OPENING_SEEN_KEY) } catch { return false }
}

function markOpeningSeen(): void {
  try { window.sessionStorage.setItem(OPENING_SEEN_KEY, '1') } catch { /* it plays again: harmless */ }
}

/** The night run dissolving into the circuit: slow, no slide, no zoom. */
const NIGHT_DISSOLVE_MS = 1200

/** The menu comes up piece by piece, from lights out or from when it is built. */
function arriveMenu(): void {
  document.body.classList.add('is-arriving')
  setTimeout(() => document.body.classList.remove('is-arriving'), 1800)
}

/** Resolves on the first frame `ready()` is true, checked once per frame. */
function until(ready: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => { if (ready()) resolve(); else requestAnimationFrame(check) }
    check()
  })
}

function frames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number): void => {
      if (left <= 0) resolve()
      else requestAnimationFrame(() => step(left - 1))
    }
    step(n)
  })
}

function persistSelection(s: Selection): void {
  try {
    window.localStorage.setItem(SELECTION_KEY, JSON.stringify(s))
  } catch {
    // A blocked or full localStorage costs the convenience, not the game.
  }
}

void boot()
