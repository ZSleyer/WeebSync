import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from 'react'
import { useMenu } from './useMenu'

/** What the help button is called, in the app's language; the label it belongs to is read after it. */
export const HelpLabelContext = createContext('Help')

const canPopover = () => typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype

export interface HelpProps {
  /** the explanation */
  children: ReactNode
  /** id of the explanation, for the control's aria-describedby: it is read there without opening it */
  id?: string
  /** what the help is about, read after the button's own name: "Help: Port" */
  about?: string
  className?: string
}

/**
 * An explanation behind a small question mark. The text stays off the screen
 * until it is asked for: a press opens it beside the button, a second press,
 * Escape, the back gesture or a press outside puts it away. For what a
 * setting means. What the user has to see - an error, the consequence of an
 * act that cannot be undone, a state - is not help and stays in the page.
 *
 * Put it behind the caption in a `.t-help-cap`: there it always stands behind
 * the last word, never on a line of its own. Never inside a <label> or a
 * heading: it would become part of the name.
 */
export function Help({ children, id, about, className }: HelpProps) {
  const name = useContext(HelpLabelContext)
  const { open, setOpen, ref, anchor, anchorStyle } = useMenu<HTMLSpanElement>()
  const own = useId()
  const pop = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!canPopover()) return
    try {
      if (open) pop.current?.showPopover()
      else pop.current?.hidePopover()
    } catch {
      /* already in that state */
    }
  }, [open])
  return (
    <span ref={ref} className={className ? `t-help ${className}` : 't-help'} style={anchorStyle}>
      <button
        type="button"
        className="t-help-btn"
        aria-label={about ? `${name}: ${about}` : name}
        aria-expanded={open}
        aria-controls={id ?? own}
        onClick={(e) => {
          e.stopPropagation()
          setOpen(!open)
        }}
      >
        <span aria-hidden>?</span>
      </button>
      {/* in the page while closed (display: none), so a control can be described by it */}
      <span
        ref={pop}
        id={id ?? own}
        role="note"
        className="t-help-pop"
        hidden={!open}
        style={{ positionAnchor: anchor }}
        {...(canPopover() ? { popover: 'manual' as const } : {})}
      >
        {children}
      </span>
    </span>
  )
}
