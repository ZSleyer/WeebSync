import { useEffect, useRef, useState } from 'react'
import { enterPage } from 'fluid-lycoris'
import type { Watch } from '../../api'

/** what a watch hands the title card: its record, and itself as the watch to list first */
export const seriesTarget = (w: Watch) => ({
  source: w.mediaSource,
  id: w.media!.id,
  media: w.media,
  watchId: w.id,
  title: w.titleOverride || undefined,
})

/**
 * False for the render that mounts the page, true a frame later: what lies
 * below the first screen mounts in its own render after the first paint, so
 * entering the page is not one long task. Not a transition: a sliced render
 * could miss the shell's entry, which reads the boxes two frames after the
 * mount; this one is in place by then and rises with the rest.
 */
export function useAfterFirstPaint() {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setLate(true))
    return () => cancelAnimationFrame(id)
  }, [])
  return late
}

/** how long a rise plays before its mark comes off, so rows mounted later by a poll do not rise again */
const RISE_MS = 1200

/**
 * The rise for content that arrives after the page was entered: the shell's
 * entry played on the skeletons, so when the real rows land the block under
 * `ref` rises once (after its first paint). Content already there on the
 * first render was part of the shell's entry and does not rise twice.
 */
export function useRiseOnData(ref: { current: HTMLElement | null }, ready: boolean) {
  const readyAtMount = useRef(ready)
  const played = useRef(false)
  useEffect(() => {
    if (!ready || readyAtMount.current || played.current) return
    played.current = true
    let b = 0
    let id: ReturnType<typeof setTimeout> | undefined
    const a = requestAnimationFrame(() => {
      b = requestAnimationFrame(() => {
        const el = ref.current
        if (!el) return
        enterPage(el)
        id = setTimeout(() => el.removeAttribute('data-wipe'), RISE_MS)
      })
    })
    return () => {
      cancelAnimationFrame(a)
      cancelAnimationFrame(b)
      clearTimeout(id)
    }
  }, [ready, ref])
}

/**
 * A Heute section's fold, remembered per browser: a section folded to reach
 * the one below stays folded across reloads and visits. Returns what
 * SectionHeading's `fold` takes; the body carries `id={controls}` and
 * `hidden={!open}`.
 */
export function useFold(key: string) {
  const k = `weebsync.today.fold.${key}`
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(k) !== '1'
    } catch {
      return true
    }
  })
  const onToggle = () => {
    const next = !open
    setOpen(next)
    try {
      if (next) localStorage.removeItem(k)
      else localStorage.setItem(k, '1')
    } catch {
      // storage blocked: the fold still works until the page reloads
    }
  }
  return { open, onToggle, controls: `td-${key}-body` }
}

/**
 * A file name read as a title, for downloads the catalog has no series for:
 * without the extension and the bracketed tags, dots and underscores as
 * spaces. Falls back to the name when nothing is left.
 */
export function plainName(name: string): string {
  const base = name.replace(/\.[a-z0-9]{2,4}$/i, '')
  const bare = base.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
  const spaced = /\s/.test(bare.trim()) ? bare : bare.replace(/[._]+/g, ' ')
  return spaced.replace(/\s+/g, ' ').trim() || name
}

/** the one letter a small cover without art shows: a whole title would wrap letter by letter */
export const coverInitial = (title: string): string => Array.from(title.replace(/^\W+/u, ''))[0] ?? ''
