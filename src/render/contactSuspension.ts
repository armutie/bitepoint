import * as THREE from 'three'
import type { CarModel } from './carModel'
import type { CarState } from '../core/car'
import type { TrackSurface } from './trackSurface'

interface Spring { value: number; velocity: number }
interface State {
  height: Spring; pitch: Spring; roll: Spring; vx: number; x: number; y: number
  /** Per-wheel contact, reused every frame: no allocation in the hot path. */
  cx: Float64Array; cz: Float64Array; ch: Float64Array
}
/** Critically damped analytical step: no frame-rate-dependent spring instability. */
export function settle(s: Spring, target: number, dt: number): void {
  const omega = 24, displacement = s.value - target, b = s.velocity + omega * displacement
  const decay = Math.exp(-omega * Math.max(0, dt))
  s.value = target + (displacement + b * dt) * decay
  s.velocity = (s.velocity - omega * b * dt) * decay
}

const NO_JOLT = { lift: 0, pitch: 0 }

/**
 * Independent tyre contact and damped body movement for every car.
 *
 * Runs for every car on every frame, so it allocates nothing: per-wheel
 * contacts live in arrays kept per car, and the averages are plain loops
 * rather than map/filter/reduce chains, whose garbage the browser has to
 * stop and collect, a hitch you can see.
 */
export class ContactSuspension {
  private readonly states = new WeakMap<CarModel, State>()
  private readonly rotation = new THREE.Euler(0, 0, 0, 'YXZ')
  private readonly matrix = new THREE.Matrix4()
  /**
   * @param jolt extra body lift (m) and nose-down pitch (rad) from a bump, over the springs.
   * @param light fewer samples per tyre, for cars that are not the player's:
   *        the centre line of the contact patch only, not its shoulders.
   */
  update(model: CarModel, car: CarState, surface: TrackSurface, dt: number, jolt = NO_JOLT, light = false): void {
    const cos = Math.cos(car.yaw), sin = Math.sin(car.yaw)
    const wheels = model.wheels
    const n = wheels.length
    let state = this.states.get(model)
    if (!state || state.cx.length !== n) {
      state = {
        height: { value: 0, velocity: 0 }, pitch: { value: 0, velocity: 0 }, roll: { value: 0, velocity: 0 },
        vx: car.vx, x: Number.POSITIVE_INFINITY, y: 0,
        cx: new Float64Array(n), cz: new Float64Array(n), ch: new Float64Array(n),
      }
      this.states.set(model, state)
    }
    const { cx, cz, ch } = state
    let sum = 0, frontSum = 0, rearSum = 0, rightSum = 0, leftSum = 0
    let frontX = 0, rearX = 0, rightZ = 0, leftZ = 0
    const aFrom = light ? 1 : 0, aTo = light ? 2 : 3
    for (let i = 0; i < n; i++) {
      const wheel = wheels[i]!
      // Account for the front upright's kingpin offset when it steers.
      const steering = wheel.front ? car.steer : 0
      const ss = Math.sin(steering), sc = Math.cos(steering)
      const x = wheel.pivot.position.x + ss * wheel.spin.position.z
      const z = wheel.pivot.position.z + wheel.steer.position.z + sc * wheel.spin.position.z
      let height = 0
      // Sample the tread centre and both shoulders, including steering direction.
      const shoulder = (wheel.front ? 0.17 : 0.225) * 0.8
      const r = wheel.baseY
      for (let a = aFrom; a < aTo; a++) {
        const offset = (a - 1) * shoulder
        for (let b = 0; b < 3; b++) {
          const forward = (b - 1) * r * 0.5
          const sx = x + ss * offset + sc * forward
          const sz = z + sc * offset - ss * forward
          const tyreArc = Math.sqrt(r * r - forward * forward) - r
          const h = surface.heightAt(car.x + cos * sx + sin * sz, car.y + sin * sx - cos * sz) + tyreArc
          if (h > height) height = h
        }
      }
      cx[i] = x; cz[i] = z; ch[i] = height
      sum += height
      if (wheel.front) { frontSum += height; frontX = x } else { rearSum += height; rearX = x }
      if (wheel.sideZ === 1) { rightSum += height; rightZ = z } else { leftSum += height; leftZ = z }
    }
    const mean = sum / n
    const reset = Math.hypot(car.x - state.x, car.y - state.y) > 8
    const ax = dt > 1e-4 && !reset ? THREE.MathUtils.clamp((car.vx - state.vx) / dt, -25, 25) : 0
    const pitch = THREE.MathUtils.clamp(Math.atan2(frontSum / 2 - rearSum / 2, frontX - rearX) + ax * 0.00045, -0.035, 0.035)
    const roll = THREE.MathUtils.clamp(-Math.atan2(rightSum / 2 - leftSum / 2, rightZ - leftZ) + car.r * car.vx * 0.00035, -0.04, 0.04)
    if (reset) {
      state.height.value = mean; state.height.velocity = 0
      state.pitch.value = pitch; state.pitch.velocity = 0
      state.roll.value = roll; state.roll.velocity = 0
    }
    const elapsed = Math.min(Math.max(dt, 0), 0.1)
    settle(state.height, mean, elapsed); settle(state.pitch, pitch, elapsed); settle(state.roll, roll, elapsed)
    state.vx = car.vx; state.x = car.x; state.y = car.y
    const bodyY = state.height.value + jolt.lift
    model.root.position.y = bodyY
    this.rotation.set(state.roll.value, car.yaw, state.pitch.value - jolt.pitch, 'YXZ')
    model.root.rotation.copy(this.rotation)
    this.matrix.makeRotationFromQuaternion(model.root.quaternion)
    const e = this.matrix.elements
    // Wheels stay on the surface while springs move the sprung body around them.
    // Do not smooth contact height: that would let the tyre sink into a rising kerb.
    for (let i = 0; i < n; i++) {
      wheels[i]!.pivot.position.y = (ch[i]! + wheels[i]!.baseY - bodyY - e[1]! * cx[i]! - e[9]! * cz[i]!) / e[5]!
    }
    model.updateSuspension()
  }
}
