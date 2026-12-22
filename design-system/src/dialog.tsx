import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { SHEET_MQ, useMediaQuery } from './useMediaQuery'
import { useSheetDrag } from './useSheetDrag'
import { useBackEntry } from './useBackEntry'

// The native <dialog> mechanics every modal repeats: open it as a
// modal on mount, close on a backdrop click but not on a drag that merely ended
// there, and report the outcome once through the dialog's own close event so
// every exit path behaves the same.

/** The app's word for "close", for close buttons that only carry an icon. */
export const CloseLabelContext = createContext('Close')

const cx = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' ')

// Widths small enough to stay a centred box on a phone. Anything wider - the
// watch editor, the remote browser - becomes a bottom sheet instead, where a
// centred box would only be a thin margin around a full-height panel anyway.
const BOX_WIDTHS = new Set(['max-w-xs', 'max-w-sm', 'max-w-md'])

export interface DialogProps {
  children: ReactNode
  /** fires once the dialog has actually closed, whatever closed it */
  onClose: () => void
  /** width utility for the dialog element, e.g. "max-w-md" */
  width?: string
  /** red corner brackets for a destructive decision */
  danger?: boolean
  /**
   * Asked before a backdrop click or Escape closes the dialog. Return false to
   * keep it open - the unsaved-changes guard. A promise is awaited.
   */
  onRequestClose?: () => boolean | Promise<boolean>
  /**
   * Bottom sheet on phones instead of a centred box: it rises from the bottom
   * edge, stops short of the top so the page behind stays visible, and is
   * dismissed by pulling it down. Defaults to true for anything wider than
   * `max-w-md`; pass it explicitly to override.
   */
  sheet?: boolean
  /** accessible name for the sheet's close button */
  closeLabel?: string
  'aria-labelledby'?: string
  'aria-label'?: string
  'aria-describedby'?: string
  className?: string
  /**
   * Extra classes for the box inside the dialog. A tall modal needs its own
   * scroll container - `dialog-body` here, `overflow-y-auto` on the section
   * that may grow - so the page behind never gains a scrollbar. `dialog-body`
   * also knows how to give up its height cap inside a bottom sheet.
   */
  bodyClassName?: string
  /**
   * Runs the close inside a transition (the poster morph back): every way out
   * - Escape, the backdrop, the grabber, the back gesture - hands its close to
   * it instead of closing at once.
   */
  closeTransition?: (close: () => void) => void
  /**
   * Whether the dialog holds a history entry of its own for the back gesture
   * (default true). Off for a dialog whose owner puts it on a route entry of
   * its own - two entries would take two backs to close it.
   */
  history?: boolean
}

/**
 * A modal dialog on the native `<dialog>` element: top layer, Escape handling
 * and backdrop come from the platform, the reveal animation from the
 * stylesheet. Mount it to open it; the parent unmounts on `onClose`.
 */
export function Dialog({
  children,
  onClose,
  width = 'max-w-md',
  danger,
  onRequestClose,
  sheet,
  closeLabel,
  className,
  bodyClassName,
  closeTransition,
  history = true,
  ...aria
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const appCloseLabel = useContext(CloseLabelContext)
  closeLabel ??= appCloseLabel
  const shut = () => {
    const close = () => ref.current?.close()
    if (closeTransition) closeTransition(close)
    else close()
  }
  // pointerdown started on the backdrop - a drag that began inside a control
  // and ended on the backdrop must not count as a click outside
  const backdropDown = useRef(false)
  const asSheet = sheet ?? !BOX_WIDTHS.has(width.split(' ')[0])
  // Whether the sheet layout is in effect right now, read from the live match
  // rather than the prop so dragging a desktop window across the breakpoint
  // flips the grabber and the pull gesture with it.
  const narrow = useMediaQuery(SHEET_MQ)
  const isSheet = asSheet && narrow

  // The platform hands focus back to the opener when the dialog closes itself,
  // but most dialogs close by their parent unmounting them from a button's
  // click (Save, Cancel, Confirm), and a removed dialog returns nothing: focus
  // fell to <body>. So the opener is remembered and given focus back on unmount
  // when nothing else took it (WCAG 2.4.3).
  // read during the first render, before showModal moves focus inside (and
  // before StrictMode's second effect run would see the dialog's own field)
  const [opener] = useState(() => document.activeElement)
  useEffect(() => {
    ref.current?.showModal()
    return () => {
      const now = document.activeElement
      if (now && now !== document.body) return
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [opener])

  const guarded = async () => {
    if (onRequestClose && !(await onRequestClose())) return
    shut()
  }
  const menuOpen = () =>
    !!ref.current?.querySelector('[aria-haspopup][aria-expanded="true"], .t-help-btn[aria-expanded="true"]')

  // A sheet opens at a height that suits a form and has a second, taller one.
  // Two things ask for it: a pull upwards on its face (see useSheetDrag), and
  // the first scroll inside it - the content saying that height was not enough,
  // so the sheet takes the rest of the screen and the reader carries on in the
  // same movement. A pull down from there gives the opening height back. It
  // stops short of the top either way; that strip of page is the backdrop they
  // tap to get out. `scroll` does not bubble, so this listens in the capture
  // phase and hears whichever box inside the sheet actually scrolls.
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || !isSheet || expanded) return
    const onScroll = (e: Event) => {
      if ((e.target as HTMLElement).scrollTop <= 0) return
      // The sheet rises as one block rather than growing: the full height goes
      // on at once, offset down by the difference so nothing moves, and the
      // stylesheet's transition slides the offset away.
      const before = el.clientHeight
      el.style.transition = 'none'
      el.toggleAttribute('data-expanded', true)
      const grow = el.clientHeight - before
      // --lift, not a transform: the footer rides against it and stays put
      if (grow > 0) el.style.setProperty('--lift', `${grow}px`)
      void el.offsetHeight
      el.style.transition = ''
      el.style.setProperty('--lift', '0px')
      setExpanded(true)
    }
    el.addEventListener('scroll', onScroll, true)
    return () => el.removeEventListener('scroll', onScroll, true)
  }, [isSheet, expanded])

  // the pull-down, from anywhere on the sheet's face - see useSheetDrag for
  // how it hands the vertical axis back and forth with the scrolling content
  const sheetDrag = useSheetDrag({
    sheet: ref,
    enabled: isSheet,
    expanded,
    onExpand: () => setExpanded(true),
    onCollapse: () => setExpanded(false),
    onRequestClose,
    onClose: () => ref.current?.close(),
  })

  // the back gesture closes the dialog instead of leaving the page
  useBackEntry(shut, onRequestClose, history)

  return (
    <dialog
      ref={ref}
      {...aria}
      className={cx('w-full p-0', width, asSheet && 'dialog-sheet', className)}
      data-expanded={isSheet && expanded ? '' : undefined}
      // close and cancel do not bubble natively, but React walks them up its own
      // tree - so a dialog opened from inside another one would close both, past
      // the outer guard and its unsaved changes. Only own events count.
      onClose={(e) => e.target === ref.current && onClose()}
      onCancel={(e) => {
        if (e.target !== ref.current) return
        // the platform's own Escape: an open menu keeps the dialog (see
        // onKeyDown), and a guard gets asked before it goes
        if (menuOpen()) return e.preventDefault()
        if (!onRequestClose) return
        e.preventDefault() // Escape goes through the same guard
        void guarded()
      }}
      // Firefox does not fire `cancel` when Escape is pressed while a text
      // field inside the dialog has focus: the field claims the key for its own
      // revert-the-value behaviour and marks the event handled. The watch
      // dialog autofocuses a field, so Escape did nothing there at all. Closing
      // from keydown works in every browser - and it deliberately does not skip
      // an already-handled event, because "handled" is exactly what Firefox
      // says here. `preventDefault` keeps the browsers that would also fire
      // `cancel` from running the guard a second time.
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        // a dialog opened from inside another one: only the top one closes
        if ((e.target as HTMLElement).closest('dialog') !== ref.current) return
        // an open menu inside the dialog owns Escape: it closes, the dialog
        // stays. Looked up in the dialog, not up from the target: on touch the
        // trigger never takes focus, so the key lands on the dialog itself.
        // `aria-haspopup` keeps an expanded disclosure (a folder browser) out
        // of it - those must not swallow Escape.
        // `preventDefault` here as well: Chrome closes the dialog from the
        // keydown's default action (its close watcher) unless the key is
        // cancelled, and the menu's own listener still sees the key.
        if (menuOpen()) return e.preventDefault()
        e.preventDefault()
        void guarded()
      }}
      onPointerDown={(e) => {
        // a press on the backdrop is never a sheet pull: the sheet element is
        // the box, and the area around it belongs to the dialog itself
        backdropDown.current = e.target === ref.current
        if (!backdropDown.current) sheetDrag.onPointerDown(e)
      }}
      onPointerMove={sheetDrag.onPointerMove}
      onPointerUp={(e) => sheetDrag.onPointerUp(e)}
      onPointerCancel={sheetDrag.onPointerCancel}
      onClick={(e) => {
        if (e.target === ref.current && backdropDown.current) void guarded()
      }}
    >
      {isSheet && (
        // The sheet's grabber: the drag affordance, and a plain button so the
        // pull has a single-tap alternative (WCAG 2.2 SC 2.5.1 / 2.5.7). The
        // pill is 36x4 in the strong line colour; the hit area around it is
        // 44px tall, because a 4px target fails SC 2.5.8.
        <button
          type="button"
          aria-label={closeLabel}
          onClick={() => void guarded()}
          className="grid h-11 w-full shrink-0 place-items-center"
        >
          <span aria-hidden="true" className="h-1 w-9 rounded-full bg-border-input" />
        </button>
      )}
      {/* The dialog element itself must not scroll (fractional border height
          conjures a phantom scrollbar), so this box is the scroll container of
          last resort: content taller than the dialog would otherwise be clipped
          with no way to reach it. Modals that scroll a section of their own
          (`dialog-body`) never reach this overflow. */}
      <div className={cx('flex flex-col overflow-y-auto', danger && 't-panel--danger', bodyClassName)}>{children}</div>
    </dialog>
  )
}
