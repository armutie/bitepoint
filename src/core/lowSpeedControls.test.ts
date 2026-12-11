import { describe, expect, it } from 'vitest'
import { Car, CURRENT_LOW_SPEED_CONTROLS, reverseSelected, speedOf } from './car'
import { handlingPreset } from './carParams'
import { DT } from './sim'

function carAt(vx = 0): Car {
  const car = new Car(handlingPreset('legacy'))
  car.lowSpeedControls = CURRENT_LOW_SPEED_CONTROLS
  car.s.vx = car.s.wheelVr = vx
  return car
}

function drive(car: Car, ticks: number, pedal: number, steer = 0): void {
  for (let tick = 0; tick < ticks; tick++) car.step(steer, pedal, DT)
}

describe('low-speed controls', () => {
  it('settles residual yaw at rest while preserving tyre response in a moving slide', () => {
    const parked = carAt()
    parked.s.r = 0.6
    drive(parked, 300, 0)
    expect(speedOf(parked.s)).toBe(0)
    expect(parked.s.r).toBe(0)
    expect(Math.abs(parked.s.yaw)).toBeLessThan(0.05)

    const sliding = carAt(12)
    const original = carAt(12)
    original.lowSpeedControls = false
    sliding.s.vy = original.s.vy = 4
    sliding.s.r = original.s.r = 0.6
    drive(sliding, 30, 1, -0.6)
    drive(original, 30, 1, -0.6)
    const { reverseHold: _hold, ...state } = sliding.s
    expect(state).toEqual(original.s)
  })

  it.each([-0.35, 0.35])('settles sideways motion of %s m/s and holds position under braking', lateralSpeed => {
    const car = carAt()
    car.manual = true
    car.s.vy = lateralSpeed
    car.s.r = 0.35
    drive(car, 30, -1)
    expect(speedOf(car.s)).toBe(0)
    expect(car.s.r).toBe(0)
    expect(Math.hypot(car.s.x, car.s.y)).toBeLessThan(0.05)
    const { x, y, yaw } = car.s
    drive(car, 60, -1)
    expect(car.s).toMatchObject({ x, y, yaw })
  })

  it('keeps the previous braking physics when replaying a version 2 lap', () => {
    const car = carAt()
    car.lowSpeedControls = 2
    car.s.vy = 0.35
    drive(car, 30, -1)
    expect(car.s.vy).toBe(0.35)
  })

  it('preserves braking in a faster sideways slide', () => {
    const car = carAt()
    const previous = carAt()
    previous.lowSpeedControls = 2
    car.s.vy = previous.s.vy = 4
    car.s.r = previous.s.r = 0.6
    drive(car, 1, -1)
    drive(previous, 1, -1)
    expect(car.s).toEqual(previous.s)
  })

  it('requires more than half a second of continuous braking at rest in automatic', () => {
    const car = carAt()
    drive(car, 30, -1)
    expect(car.s.vx).toBe(0)
    expect(reverseSelected(car.s)).toBe(false)
    drive(car, 1, 0)
    drive(car, 30, -1)
    expect(car.s.vx).toBe(0)
    drive(car, 1, -1)
    expect(car.s.vx).toBeLessThan(0)
    expect(reverseSelected(car.s)).toBe(true)
  })

  it('coasts in R and accelerates backwards when S is pressed again', () => {
    const car = carAt()
    drive(car, 65, -1)
    expect(reverseSelected(car.s)).toBe(true)
    const drivenSpeed = car.s.vx
    drive(car, 15, 0)
    expect(reverseSelected(car.s)).toBe(true)
    expect(car.s.vx).toBeGreaterThan(drivenSpeed)
    const coastingSpeed = car.s.vx
    drive(car, 10, -1)
    expect(car.s.vx).toBeLessThan(coastingSpeed)
    drive(car, 1, 1)
    expect(reverseSelected(car.s)).toBe(false)
  })

  it('retains the original reverse release rule for old lap replays', () => {
    const car = carAt()
    car.lowSpeedControls = true
    drive(car, 31, -1)
    expect(reverseSelected(car.s)).toBe(true)
    drive(car, 1, 0)
    expect(reverseSelected(car.s)).toBe(false)
  })

  it('counts the hold after braking to a stop and leaves manual in forward gear', () => {
    const auto = carAt(10)
    while (auto.s.vx > 0) drive(auto, 1, -1)
    expect(auto.s.reverseHold).toBe(0)
    drive(auto, 30, -1)
    expect(auto.s.vx).toBe(0)
    drive(auto, 1, -1)
    expect(auto.s.vx).toBeLessThan(0)

    const manual = carAt()
    manual.manual = true
    drive(manual, 90, -1)
    expect(manual.s.vx).toBe(0)
    expect(manual.s.gear).toBe(0)
  })

  it('backs toward the turned wheels, swinging the nose the other way', () => {
    const right = carAt()
    const left = carAt()
    drive(right, 120, -1, -0.4)
    drive(left, 120, -1, 0.4)
    expect(right.s.x).toBeLessThan(0)
    expect(right.s.y).toBeLessThan(0)
    expect(right.s.yaw).toBeGreaterThan(0)
    expect(left.s.y).toBeCloseTo(-right.s.y, 8)
    expect(left.s.yaw).toBeCloseTo(-right.s.yaw, 8)
    drive(right, 120, 1)
    expect(right.s.vx).toBeGreaterThan(0)
  })
})

describe('version 4 settling after a slide', () => {
  it.each([
    [0.3, 0.6, 2.0, 0],
    [1.0, 0.8, 1.5, 0],
    [0.8, 0.2, 2.5, 1],
    [2.0, 1.5, 2.0, -1],
  ])('vx %s, vy %s, yaw rate %s, steer %s comes to a full stop without pirouetting', (vx, vy, r, steer) => {
    const car = carAt(vx)
    car.s.vy = vy
    car.s.r = r
    drive(car, 600, 0, steer)
    expect(speedOf(car.s)).toBe(0)
    expect(car.s.r).toBe(0)
    // Never more than a quarter turn while settling.
    expect(Math.abs(car.s.yaw)).toBeLessThan(Math.PI / 4)
    const { x, y, yaw } = car.s
    drive(car, 120, 0, steer)
    expect(car.s).toMatchObject({ x, y, yaw })
  })

  it('still rotates under power on full lock from a standstill', () => {
    const car = carAt()
    drive(car, 120, 1, 1)
    expect(Math.abs(car.s.yaw)).toBeGreaterThan(0.3)
    expect(speedOf(car.s)).toBeGreaterThan(2)
  })

  it('replays version 3 laps with the old behaviour', () => {
    const car = carAt(0.3)
    car.lowSpeedControls = 3
    car.s.vy = 0.6
    car.s.r = 2
    drive(car, 600, 0)
    expect(speedOf(car.s)).toBeGreaterThan(0.3)
  })
})

describe('manual reverse', () => {
  const shift = (car: Car, ticks: number, pedal: number, request = 0): void => {
    for (let tick = 0; tick < ticks; tick++) car.step(0, pedal, DT, 10, 1, 1, tick === 0 ? request : 0)
  }

  it('selects reverse with a downshift from first at a standstill and drives back on the brake pedal', () => {
    const car = carAt()
    car.manual = true
    shift(car, 1, 0, -1)
    expect(reverseSelected(car.s)).toBe(true)
    expect(car.s.gear).toBe(0)
    shift(car, 120, -1)
    expect(car.s.vx).toBeLessThan(-2)
    // The throttle brakes a car rolling backwards, then leaves reverse and drives on.
    shift(car, 10, 1)
    expect(car.s.vx).toBeLessThan(0)
    expect(reverseSelected(car.s)).toBe(true)
    shift(car, 300, 1)
    expect(reverseSelected(car.s)).toBe(false)
    expect(car.s.vx).toBeGreaterThan(2)
  })

  it('leaves reverse on an upshift', () => {
    const car = carAt()
    car.manual = true
    shift(car, 1, 0, -1)
    expect(reverseSelected(car.s)).toBe(true)
    shift(car, 1, 0, 1)
    expect(reverseSelected(car.s)).toBe(false)
    expect(car.s.gear).toBe(0)
  })

  it('refuses reverse while moving', () => {
    const car = carAt(5)
    car.manual = true
    shift(car, 1, 0, -1)
    expect(reverseSelected(car.s)).toBe(false)
  })

  it('leaves version 3 manual laps without reverse', () => {
    const car = carAt()
    car.manual = true
    car.lowSpeedControls = 3
    shift(car, 1, 0, -1)
    shift(car, 120, -1)
    expect(reverseSelected(car.s)).toBe(false)
    expect(car.s.vx).toBe(0)
  })
})
