import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RELEASED_TRACKS } from '../shared/released'
import { Track, type TrackData } from './track'
import { trackTurns } from './turns'

const load = (id: string): Track => new Track(JSON.parse(readFileSync(`public/tracks/${id}.json`, 'utf-8')) as TrackData)

describe('track turns', () => {
  it('matches the turns a driver marked by hand at the apex on Croft Bay', () => {
    // Pressed while driving, one press per corner (double presses removed).
    const marked = [319, 452, 640, 804, 897, 967, 1184, 1289, 1388, 1543, 1784, 1904, 2109, 2207, 2374, 2465]
    const turns = trackTurns(load('power_8'))
    expect(turns.map((t) => t.number)).toEqual(marked.map((_, i) => i + 1))
    turns.forEach((t, i) => expect(Math.abs(t.s - marked[i]!), `turn ${t.number}`).toBeLessThan(50))
  })

  it.each(RELEASED_TRACKS)('%s has turns in lap order', (id) => {
    const turns = trackTurns(load(id))
    expect(turns.length).toBeGreaterThan(5)
    for (let i = 1; i < turns.length; i++) expect(turns[i]!.s).toBeGreaterThan(turns[i - 1]!.s)
    for (const t of turns) expect(t.radius).toBeLessThan(200)
  })
})
