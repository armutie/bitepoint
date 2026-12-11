/**
 * Corner marking, for tuning the racing guide against what a driver calls a
 * corner. Drive round and press D at the apex of each corner; Backspace undoes
 * the last mark; Shift+D copies the marks for the circuit to the clipboard.
 * Marks are kept per circuit in localStorage, so a second lap can add to them.
 *
 * D steers right with keyboard steering, so this is for mouse steering. On in
 * development builds, or anywhere with `?marks` in the URL.
 */

export interface CornerMarkCar {
  trackId: string
  /** arc-length progress along the centreline (m) */
  s: number
  x: number
  y: number
  /** km/h */
  speed: number
}

interface Mark { s: number; x: number; y: number; speed: number }

const key = (trackId: string): string => `bitepoint.cornerMarks.${trackId}`

function load(trackId: string): Mark[] {
  try {
    const raw = localStorage.getItem(key(trackId))
    return raw ? (JSON.parse(raw) as Mark[]) : []
  } catch {
    return []
  }
}

function save(trackId: string, marks: Mark[]): void {
  try { localStorage.setItem(key(trackId), JSON.stringify(marks)) } catch { /* private mode: keep going */ }
}

export function cornerMarksText(trackId: string, marks: readonly Mark[]): string {
  const sorted = [...marks].sort((a, b) => a.s - b.s)
  return [`${trackId}: ${sorted.length} corners`,
    ...sorted.map((m, i) => `corner ${i + 1} at ${m.s.toFixed(0)} m (${m.x.toFixed(1)}, ${m.y.toFixed(1)}), ${m.speed.toFixed(0)} km/h`),
  ].join('\n')
}

export function installCornerMarks(car: () => CornerMarkCar | null): void {
  const enabled = import.meta.env.DEV || new URLSearchParams(location.search).has('marks')
  if (!enabled) return
  const note = document.createElement('div')
  note.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:9999;'
    + 'padding:6px 14px;border-radius:6px;background:rgba(0,0,0,0.75);color:#fff;'
    + 'font:600 14px system-ui,sans-serif;pointer-events:none;opacity:0;transition:opacity 0.3s'
  document.body.appendChild(note)
  let hide: ReturnType<typeof setTimeout> | null = null
  const show = (text: string): void => {
    note.textContent = text
    note.style.opacity = '1'
    if (hide) clearTimeout(hide)
    hide = setTimeout(() => { note.style.opacity = '0' }, 1800)
  }

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.code !== 'KeyD' && e.code !== 'Backspace') return
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    const c = car()
    if (!c) return
    e.preventDefault()
    const marks = load(c.trackId)
    if (e.code === 'Backspace') {
      const gone = marks.pop()
      save(c.trackId, marks)
      show(gone ? `Removed the last mark (${marks.length} left)` : 'No marks to remove')
      return
    }
    if (e.shiftKey) {
      const text = cornerMarksText(c.trackId, marks)
      void navigator.clipboard.writeText(text).then(
        () => show(`Copied ${marks.length} corners`),
        () => { console.log(text); show('Could not copy: marks are in the console') },
      )
      console.log(text)
      return
    }
    marks.push({ s: c.s, x: c.x, y: c.y, speed: c.speed })
    save(c.trackId, marks)
    show(`Corner ${marks.length} marked at ${c.s.toFixed(0)} m`)
  })
}
