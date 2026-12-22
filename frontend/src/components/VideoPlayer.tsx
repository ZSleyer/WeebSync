import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { ArrowUpLeft, Pause, PictureInPicture2, Play, X } from 'lucide-react'
import { IconButton, useMediaQuery } from 'fluid-lycoris'
import { useToast } from './toast'
import { useAudio } from './AudioPlayer'
import { WIDE_MQ } from './PageActions'
import { playHref } from './playLinks'
import { DOC_PIP_BAR, docPipApi, mirrorDocument } from './docPip'
import './video.css'

/** What plays: a file on a server (0 is the local library). */
export interface VideoItem {
  server: number
  path: string
}

/** What the mini player shows of the file, as the player names it. */
export interface VideoLabel {
  title: string
  sub: string
}

interface Video {
  item: VideoItem | null
  /** plays a file, or keeps playing it when it is the one already playing */
  start: (item: VideoItem) => void
  /** stops and lets go of the file; the player keeps its position */
  close: () => void
  /** the one video element of the app: made once, moved, never remounted */
  video: HTMLVideoElement
  /**
   * The box around the player, the element that goes fullscreen. It moves
   * between the player page and the mini player; React renders into it
   * wherever it stands.
   */
  host: HTMLDivElement
  /** puts the player into an element until the returned call gives it back */
  claim: (slot: HTMLElement) => () => void
  /** on the player page: the mini player stays away, the page has it all */
  onPage: boolean
  paused: boolean
  /** the picture floats in its own window */
  inPip: boolean
  label: VideoLabel
  setLabel: (l: VideoLabel) => void
  /** the player's own picture-in-picture switch */
  togglePip: () => void
  /** the player hands its switch in (and null as it goes) */
  setPip: (fn: (() => void) | null) => void
  /** the Document Picture-in-Picture window the video stands in, if open */
  docPip: Window | null
  /** moves the video into a window of its own; false where that fails */
  openDocPip: () => Promise<boolean>
  closeDocPip: () => void
}

const Ctx = createContext<Video | null>(null)

export const useVideo = () => {
  const v = useContext(Ctx)
  if (!v) throw new Error('useVideo outside VideoProvider')
  return v
}

// hls.js, libass and the controls are megabytes: they come in with the first
// video, as the player page always did
const PlayerSession = lazy(() => import('../pages/Player').then((m) => ({ default: m.PlayerSession })))

// a move inside the document keeps the element's state (focus, a running
// transition) where the browser can (Element.moveBefore, Chrome 133); a
// plain append is the fallback, and a playing video survives either
function move(to: Element, el: Element) {
  const m = (to as Element & { moveBefore?: (n: Node, ref: Node | null) => void }).moveBefore
  if (m && to.isConnected && el.isConnected) {
    try {
      m.call(to, el, null)
      return
    } catch {
      // a node from another document, or one the browser will not move
    }
  }
  to.appendChild(el)
}

/**
 * The one video element of the app, above the routes, so an episode plays on
 * while the pages change. The player page shows it with all its controls; off
 * that page the same player shrinks into the mini player (sidebar foot on a
 * desktop, above the tabs on a phone), and the picture-in-picture window,
 * whose element never leaves the document, stays open across both.
 */
export function VideoProvider({ children }: { children: ReactNode }) {
  const [video] = useState(() => {
    const v = document.createElement('video')
    v.setAttribute('slot', 'media')
    return v
  })
  const [host] = useState(() => {
    const d = document.createElement('div')
    d.className = 't-player-page'
    // the video waits here while no player holds it (a file still loading)
    d.appendChild(video)
    return d
  })
  const park = useRef<HTMLDivElement>(null)
  const slots = useRef<HTMLElement[]>([])
  // the player stands in the latest slot that claimed it, else out of sight
  const place = useCallback(() => {
    const to = slots.current.at(-1) ?? park.current
    if (to && host.parentNode !== to) move(to, host)
  }, [host])
  const claim = useCallback(
    (slot: HTMLElement) => {
      slots.current.push(slot)
      place()
      return () => {
        slots.current = slots.current.filter((s) => s !== slot)
        place()
      }
    },
    [place],
  )
  useLayoutEffect(() => place(), [place])

  const [item, setItem] = useState<VideoItem | null>(null)
  const start = useCallback(
    (next: VideoItem) =>
      setItem((cur) => (cur && cur.server === next.server && cur.path === next.path ? cur : { ...next })),
    [],
  )
  // Document Picture-in-Picture: the video (and the subtitle canvas the
  // player puts after it) stands in a window of its own, with a row of
  // buttons React renders into it. Closed by us or by the user, the window
  // fires pagehide before it goes: the video comes back right there, into the
  // player that holds the box, or into the box itself.
  const [docPip, setDocPip] = useState<{ win: Window; bar: HTMLElement } | null>(null)
  const pipWin = useRef<Window | null>(null)
  // where the focus was as the window opened, for when it closes
  const pipFrom = useRef<Element | null>(null)
  const openDocPip = useCallback(async () => {
    const api = docPipApi()
    if (!api) return false
    if (pipWin.current) return true
    const ratio = video.videoWidth && video.videoHeight ? video.videoHeight / video.videoWidth : 9 / 16
    const width = 480
    // the focus the page had, for when the window goes
    const from = document.activeElement
    let win: Window
    try {
      // first thing in the user's gesture: the request needs it
      win = await api.requestWindow({ width, height: Math.round(width * ratio) + DOC_PIP_BAR })
    } catch {
      return false
    }
    const doc = win.document
    mirrorDocument(document, doc)
    doc.title = document.title
    const shell = doc.createElement('div')
    shell.className = 'ws-dpip'
    const stage = doc.createElement('div')
    stage.className = 'ws-dpip-stage'
    const bar = doc.createElement('div')
    bar.className = 'ws-dpip-bar'
    shell.append(stage, bar)
    doc.body.append(shell)
    stage.append(video)
    pipWin.current = win
    win.addEventListener(
      'pagehide',
      () => {
        pipWin.current = null
        const ctl = host.querySelector('media-controller')
        if (ctl) ctl.prepend(video)
        else host.appendChild(video)
        pipFrom.current = from
        setDocPip(null)
      },
      { once: true },
    )
    setDocPip({ win, bar })
    return true
  }, [video, host])
  const closeDocPip = useCallback(() => pipWin.current?.close(), [])
  // The focus goes back once React has committed the window's end: before
  // that the dock still stands hidden (player.css, data-elsewhere) and a
  // focus() on it goes nowhere. A focus left on the page's note about the
  // window (gone with it) or on nothing counts as lost.
  useEffect(() => {
    const from = pipFrom.current
    if (docPip || !from) return
    pipFrom.current = null
    const at = document.activeElement
    const lost = !at || at === document.body || !at.isConnected || !!at.closest('.t-player-elsewhere')
    if (lost && from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true })
  }, [docPip])

  const close = useCallback(() => {
    // the player saves the position as it goes, then lets go of the source
    video.pause()
    if (document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => {})
    pipWin.current?.close()
    setItem(null)
  }, [video])

  const { pathname } = useLocation()
  const onPage = pathname === '/play'
  // off the page only the picture shows: nothing in it takes focus or a click
  useLayoutEffect(() => {
    host.toggleAttribute('data-mini', !onPage)
    host.toggleAttribute('inert', !onPage)
  }, [host, onPage])

  const [paused, setPaused] = useState(true)
  const [inPip, setInPip] = useState(false)
  useEffect(() => {
    const on = () => {
      setPaused(video.paused)
      setInPip(document.pictureInPictureElement === video)
    }
    const events = ['play', 'pause', 'emptied', 'ended', 'enterpictureinpicture', 'leavepictureinpicture']
    for (const e of events) video.addEventListener(e, on)
    return () => {
      for (const e of events) video.removeEventListener(e, on)
    }
  }, [video])

  // one thing plays at a time: a video stops the music, a track the video
  const audio = useAudio()
  const pauseAudio = useEffectEvent(() => {
    if (!audio.paused) audio.pause()
  })
  useEffect(() => {
    const onPlay = (e: Event) => {
      if (e.target === video) pauseAudio()
      else if (e.target instanceof HTMLMediaElement && !video.paused) video.pause()
    }
    // media events do not bubble; the capture phase sees them all (the video
    // never leaves the document: it waits in the hidden box when not shown)
    document.addEventListener('play', onPlay, true)
    return () => {
      document.removeEventListener('play', onPlay, true)
    }
  }, [video])

  // a file playing when the app goes (sign-out): it stops with it
  useEffect(
    () => () => {
      if (document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => {})
      pipWin.current?.close()
    },
    [video],
  )

  const [label, setLabel] = useState<VideoLabel>({ title: '', sub: '' })
  const pip = useRef<(() => void) | null>(null)
  const setPip = useCallback((fn: (() => void) | null) => void (pip.current = fn), [])
  const togglePip = useCallback(() => pip.current?.(), [])
  const docWin = docPip?.win ?? null
  const value = useMemo<Video>(
    () => ({
      item,
      start,
      close,
      video,
      host,
      claim,
      onPage,
      paused,
      inPip: inPip || !!docWin,
      label,
      setLabel,
      togglePip,
      setPip,
      docPip: docWin,
      openDocPip,
      closeDocPip,
    }),
    [
      item,
      start,
      close,
      video,
      host,
      claim,
      onPage,
      paused,
      inPip,
      docWin,
      label,
      togglePip,
      setPip,
      openDocPip,
      closeDocPip,
    ],
  )
  return (
    <Ctx.Provider value={value}>
      {children}
      <div ref={park} hidden className="t-player-park" />
      {item &&
        createPortal(
          <Suspense fallback={null}>
            <PlayerSession key={`${item.server}:${item.path}`} server={item.server} path={item.path} />
          </Suspense>,
          host,
        )}
      {docPip && createPortal(<DocPipBar video={video} paused={paused} close={closeDocPip} />, docPip.bar)}
    </Ctx.Provider>
  )
}

/**
 * The buttons under the picture in the Document Picture-in-Picture window:
 * play or pause, and back into the tab (the video returns to where the
 * player stands). Always shown, nothing to find by hovering.
 */
function DocPipBar({ video, paused, close }: { video: HTMLVideoElement; paused: boolean; close: () => void }) {
  const { t } = useTranslation()
  const toggle = () => {
    if (video.paused) video.play().catch(() => {})
    else video.pause()
  }
  const back = () => {
    close()
    // the tab comes forward too where the browser lets it (a user's click)
    window.focus()
  }
  return (
    <>
      <button
        type="button"
        className="ws-dpip-btn"
        aria-label={paused ? t('player.play') : t('player.pause')}
        title={paused ? t('player.play') : t('player.pause')}
        onClick={toggle}
      >
        {paused ? <Play aria-hidden fill="currentColor" /> : <Pause aria-hidden fill="currentColor" />}
      </button>
      <button
        type="button"
        className="ws-dpip-btn"
        aria-label={t('video.backToTab')}
        title={t('video.backToTab')}
        onClick={back}
      >
        <ArrowUpLeft aria-hidden />
      </button>
    </>
  )
}

/**
 * The video playing, in reach from every page but its own: the picture with
 * its title in the sidebar's foot on a desktop, a card above the tabs on a
 * phone. Both sit in the page's flow, so nothing they hold covers the page
 * (WCAG 2.4.11). Only one of the two is ever drawn: the picture can stand in
 * one place only.
 */
export function VideoMini({ variant }: { variant: 'rail' | 'pill' }) {
  const { t } = useTranslation()
  const v = useVideo()
  const wide = useMediaQuery(WIDE_MQ)
  const navigate = useNavigate()
  const toast = useToast()
  const shown = !!v.item && !v.onPage && wide === (variant === 'rail')
  const slot = useRef<HTMLDivElement>(null)
  const { claim } = v
  useLayoutEffect(() => (shown && slot.current ? claim(slot.current) : undefined), [shown, claim])
  if (!shown || !v.item) return null
  const item = v.item
  const title = v.label.title || item.path.split('/').pop() || item.path
  const toggle = () => {
    if (v.video.paused)
      v.video.play().catch((e) => {
        // a pause or a new source in between only calls the request off
        if ((e as Error)?.name !== 'AbortError') toast({ message: t('video.playFailed'), error: true })
      })
    else v.video.pause()
  }
  return (
    <div role="region" aria-label={t('video.nowPlaying')} className="ws-vmini" data-variant={variant}>
      {/* only a picture here: the player in it is inert, its region and
          controls are not for a screen reader to find in the card */}
      <div ref={slot} className="ws-vmini-pic" aria-hidden data-pip={v.inPip || undefined}>
        {/* Chrome paints "Playing in picture-in-picture" into the floated
            video, far too long for this picture: it fades, a mark stands in */}
        {v.inPip && <PictureInPicture2 className="ws-vmini-pipmark" />}
      </div>
      <div className="ws-vmini-row">
        {/* the whole card leads back to the player (the button stretches
            over the picture too); the source keeps playing on the way */}
        <button
          type="button"
          className="ws-vmini-open"
          aria-label={`${t('video.open')}: ${title}`}
          onClick={() => navigate(playHref(item.server, item.path))}
        >
          <span className="t">
            <strong>{title}</strong>
            {v.label.sub && <span>{v.label.sub}</span>}
          </span>
        </button>
        <IconButton
          size="sm"
          aria-label={v.paused ? t('player.play') : t('player.pause')}
          title={v.paused ? t('player.play') : t('player.pause')}
          onClick={toggle}
        >
          {v.paused ? <Play aria-hidden fill="currentColor" /> : <Pause aria-hidden fill="currentColor" />}
        </IconButton>
        {(document.pictureInPictureEnabled || !!docPipApi()) && (
          <IconButton
            size="sm"
            aria-pressed={v.inPip}
            aria-label={t('player.pip')}
            title={t('player.pip')}
            onClick={v.togglePip}
          >
            <PictureInPicture2 aria-hidden />
          </IconButton>
        )}
        <IconButton size="sm" aria-label={t('video.close')} title={t('video.close')} onClick={v.close}>
          <X aria-hidden />
        </IconButton>
      </div>
    </div>
  )
}
