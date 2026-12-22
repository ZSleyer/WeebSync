import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { CloseLabelContext } from './dialog'
import { VELOCITY_MS } from './gesture'
import { haptic } from './haptics'
import { Badge, buttonClass, COVER_BOX, markOverflow, Panel, Progress, Slot } from './primitives'

// The composed surfaces a media app reuses across pages: media tiles, the file
// browser, calendar entries, menus and modals. Same markup the app renders,
// with every piece of data arriving as a prop - no fetching, no router, no i18n.

const cx = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' ')

export interface CoverProps {
  /** poster URL; omitted or failing, the hatched placeholder stands in */
  src?: string
  /** list tiles use 'md', calendar rows 'sm', grid tiles 'fill' */
  size?: 'md' | 'sm' | 'lg' | 'fill'
  alt?: string
  /** defer offscreen posters - grids of dozens of tiles */
  loading?: 'eager' | 'lazy'
  /** the poster's own colour (AniList's coverImage.color), shown until it loads */
  tint?: string
  /**
   * without an image: the title on a gradient in its own hue, instead of the
   * hatched placeholder. Decorative - the tile around it names the title.
   */
  title?: string
  /** shown over the placeholder, e.g. a matching hint */
  children?: ReactNode
  className?: string
}

/** A stable hue (0-359) for a title, so its fallback cover keeps its colour between renders and visits. */
export function coverHue(title: string): number {
  let h = 0
  for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) >>> 0
  return h % 360
}

/**
 * Poster thumbnail in a fixed frame. The frame decides the size and the image
 * is cropped into it, so a poster of any aspect ratio leaves the layout alone.
 * Rounded, never ringed. Inside a button or link the art zooms on hover and
 * the frame sinks on press (the stylesheet does it).
 */
export function Cover({ src, size = 'md', alt = '', loading, tint, title, children, className }: CoverProps) {
  const frame = cx(COVER_BOX[size], size === 'fill' ? undefined : 'shrink-0')
  const box = cx(frame, className)
  if (!src) {
    if (title) {
      return (
        <span className={cx('t-cover t-cover--fallback', box)} style={{ '--h': coverHue(title) } as CSSProperties}>
          <b aria-hidden>{title}</b>
          {children}
        </span>
      )
    }
    return (
      <div className={cx('t-hatch grid place-items-center', box)}>{children}</div>
    )
  }
  // The frame stands in the poster's own colour until the file arrives, and
  // the image fades in over it: a grid of covers loading one by one fills
  // with colour, not with grey boxes that flash. An image already in the
  // cache is marked loaded before its first paint, so it never fades.
  return (
    <span className={cx('t-cover', box)} style={tint ? ({ '--cover-tint': tint } as CSSProperties) : undefined}>
      <img
        src={src}
        alt={alt}
        loading={loading}
        ref={(img) => {
          if (img?.complete && img.naturalWidth > 0) img.dataset.loaded = ''
        }}
        onLoad={(e) => {
          e.currentTarget.dataset.loaded = ''
        }}
        className={cx('object-cover', frame)}
      />
    </span>
  )
}

/**
 * The poster of a card: a button when the card has somewhere to take the
 * reader (the title's card), the bare frame otherwise. Every card composite
 * draws its poster through this, so a cover opens the same thing everywhere.
 */
function CoverButton({ src, tint, onClick, label, size, loading }: { src?: string; tint?: string; onClick?: () => void; label?: string; size?: CoverProps['size']; loading?: CoverProps['loading'] }) {
  if (!onClick) return <Cover src={src} tint={tint} size={size} loading={loading} />
  return (
    <button type="button" aria-label={label} onClick={onClick} className="shrink-0 cursor-pointer rounded-cover">
      <Cover src={src} tint={tint} size={size} loading={loading} />
    </button>
  )
}

export interface MediaCardProps {
  /** series or movie title */
  title: ReactNode
  /** source and target, rendered monospaced under the title */
  path?: ReactNode
  /** title attribute for the path, which is usually truncated */
  pathTitle?: string
  /** one line of status text, e.g. when it was last checked */
  meta?: ReactNode
  /** poster URL */
  cover?: string
  /** the poster's own colour, shown until it has loaded */
  coverTint?: string
  /** with it the poster is a button, e.g. opening the title's card */
  onCover?: () => void
  /** the poster button's accessible name */
  coverLabel?: string
  /** status chips - use Badge with the tone that fits */
  badges?: ReactNode
  /** right-aligned counters between the text block and the actions */
  status?: ReactNode
  /** row of buttons; full width below the sm breakpoint, inline above it */
  actions?: ReactNode
  className?: string
}

/**
 * A watched series or movie: poster, title, path, status chips, counters and
 * actions. The workhorse tile of the auto-sync list.
 */
export function MediaCard({
  title,
  path,
  pathTitle,
  meta,
  cover,
  coverTint,
  onCover,
  coverLabel,
  badges,
  status,
  actions,
  className,
}: MediaCardProps) {
  return (
    <Panel className={cx('flex flex-wrap items-center gap-4 p-3', className)}>
      <CoverButton src={cover} tint={coverTint} onClick={onCover} label={coverLabel} />
      {/* the text column's floor is what makes the row wrap: at a plain
          min-w-0 it gave way to the counters and buttons until it was a
          few letters wide (the auto-sync list beside the title panel, where
          the viewport is wide but the card is not). At 14rem the counters
          and buttons drop to a line of their own instead; the min() keeps
          it from ever pushing out of a narrower card. */}
      <div className="min-w-[min(14rem,100%)] flex-1">
        <h3 className="truncate text-sm font-medium text-t-primary">{title}</h3>
        {path && (
          <p className="truncate font-mono text-ctl-sm text-t-muted" title={pathTitle}>
            {path}
          </p>
        )}
        {meta && <p className="mt-1 text-ctl-sm text-t-muted">{meta}</p>}
        {badges && <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-ctl-sm">{badges}</div>}
      </div>
      {/* on a phone the counters take a row of their own: as a third column they
          left the chip row barely 170px, which is what made the status chips
          wrap into three lines */}
      {status && <div className="order-1 basis-full text-xs sm:order-none sm:basis-auto sm:text-right">{status}</div>}
      {/* the action row wraps as a row - two buttons per line - instead of
          letting each button wrap its own label; the basis is the widest label
          this tile carries. The important suffix is required: `.t-btn--sm` sets
          a min-width unlayered, which otherwise beats any utility. */}
      {actions && (
        <div className="flex w-full flex-wrap gap-1 sm:w-auto sm:flex-nowrap [&>.t-btn]:min-w-[7.5rem]! sm:[&>.t-btn]:min-w-0!">
          {actions}
        </div>
      )}
    </Panel>
  )
}

export interface SuggestionCardProps {
  title: ReactNode
  /** release year, shown muted behind the title */
  year?: number
  cover?: string
  /** with it the poster is a button, e.g. opening the title's card */
  onCover?: () => void
  /** the poster button's accessible name */
  coverLabel?: string
  /** where the suggestion came from, or what it would improve */
  badges?: ReactNode
  /** short explanation under the title */
  detail?: ReactNode
  /** anything below the text: candidate lists, option groups, quality grids */
  children?: ReactNode
  actions?: ReactNode
  /**
   * "inline" keeps the buttons in the text column under the content (the
   * suggestion list); "side" puts them at the right edge of the tile.
   */
  actionsPlacement?: 'inline' | 'side'
  /** the upgrade tile titles in the display face without a year */
  titleStyle?: 'plain' | 'display'
  className?: string
}

/** A recommendation: same tile, top-aligned, with the year behind the title. */
export function SuggestionCard({
  title,
  year,
  cover,
  onCover,
  coverLabel,
  badges,
  detail,
  children,
  actions,
  actionsPlacement = 'side',
  titleStyle = 'plain',
  className,
}: SuggestionCardProps) {
  const heading =
    titleStyle === 'display'
      ? 'truncate font-display text-sm font-semibold text-t-primary'
      : 'truncate text-sm font-medium text-t-primary'
  return (
    <Panel className={cx('flex flex-wrap items-start gap-4 p-3', className)}>
      <CoverButton src={cover} onClick={onCover} label={coverLabel} />
      <div className="min-w-0 flex-1">
        <h4 className={heading}>
          {title}
          {year ? <span className="text-t-muted"> ({year})</span> : null}
        </h4>
        {badges && <p className="mt-1 flex flex-wrap items-center gap-1.5 text-ctl-sm">{badges}</p>}
        {detail && <p className="mt-1 text-ctl-sm text-t-muted">{detail}</p>}
        {children}
        {actions && actionsPlacement === 'inline' && (
          <div className="mt-2 flex flex-wrap gap-1.5">{actions}</div>
        )}
      </div>
      {actions && actionsPlacement === 'side' && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </Panel>
  )
}

export interface SparklineProps {
  /** oldest first; fewer than two values draw nothing */
  values: number[]
  /** ceiling of the y scale, default the largest value (at least 1) */
  max?: number
  /** accessible name: what the line shows */
  label: string
  width?: number
  height?: number
  className?: string
}

/**
 * A trend without axes: the number beside it is the label, the line only
 * says rising or falling. Strokes in the current text colour, so a tile sets
 * the tone with a text class; no fill, no glow.
 */
export function Sparkline({ values, max, label, width = 96, height = 24, className }: SparklineProps) {
  const top = Math.max(max ?? 0, ...values, 1)
  const last = values.length - 1
  const points = values.map((v, i) => `${(i / Math.max(last, 1)) * width},${height - (v / top) * (height - 2) - 1}`).join(' ')
  return (
    <svg
      role="img"
      aria-label={label}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={cx('shrink-0', className)}
    >
      {values.length > 1 && (
        <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      )}
    </svg>
  )
}

export interface TrendChartProps {
  /** oldest first, one sample per step; fewer than two draw nothing */
  values: number[]
  /** accessible name of the chart */
  label: string
  /** how a value reads: the ceiling label and the hover readout */
  format: (v: number) => string
  /** how a sample's age reads, from its index counted back from the newest */
  formatAge: (stepsBack: number) => string
  /** the axis ends, e.g. "vor 10 min" and "jetzt" */
  startLabel: ReactNode
  endLabel: ReactNode
  /**
   * how many samples the window holds: with fewer than that the line keeps
   * to the right end and the rest stays empty, so the axis stays honest
   * while the history fills; with more, only the newest that many show.
   * Default: the values fill the width.
   */
  span?: number
  /**
   * slide the line left over each step instead of jumping a whole step when
   * the next sample lands - the time one step takes, in ms. Off by default.
   */
  glide?: number
  /** with these, two fingers (or ctrl + wheel, a trackpad pinch) zoom the span */
  onSpanChange?: (span: number) => void
  minSpan?: number
  maxSpan?: number
  height?: number
  className?: string
}

// Reduced motion has two switches here - the system's and the one in Look -
// and until now only CSS read either. A coast or a sliding chart is motion, so it has to ask.
const stillness = () =>
  document.documentElement.dataset.motion === 'off' || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)

const TREND_W = 600

// Where everything sits for a given slide f (0 = the newest sample has just
// landed off the right edge, 1 = it has arrived there) and ceiling. One
// sample of overhang on the left keeps the line whole while it slides.
function trendGeometry(values: number[], span: number, f: number, top: number, height: number) {
  const shown = values.slice(-(span + 1))
  const step = TREND_W / Math.max(span - 1, 1)
  const last = shown.length - 1
  const x = (j: number) => TREND_W - (last - j - f + 1) * step
  const y = (v: number) => height - (v / top) * (height - 2) - 1
  const pts = shown.map((v, j) => `${+x(j).toFixed(1)},${+y(v).toFixed(1)}`).join(' ')
  // the dot rides the line where it meets the right edge
  const edge = last > 0 ? shown[last - 1] + (shown[last] - shown[last - 1]) * f : (shown[0] ?? 0)
  return { shown, step, last, x, y, pts, area: `${+x(0).toFixed(1)},${height} ${pts} ${+x(last).toFixed(1)},${height}`, edgeY: y(edge) }
}

/**
 * One measure over time: a 2px line in the current text colour over a faint
 * fill, a hairline baseline, the ceiling named at the top and the two ends
 * of the window below. Hovering or touching reads a sample out - value and
 * age - in the caption row, so the chart carries no numbers of its own. A
 * dot marks the newest value, or the one being read. When the ceiling
 * changes the scale eases there instead of jumping; with glide the line
 * slides between samples. Reduced motion keeps both still.
 */
export function TrendChart({
  values,
  label,
  format,
  formatAge,
  startLabel,
  endLabel,
  span,
  glide,
  onSpanChange,
  minSpan = 2,
  maxSpan = Infinity,
  height = 72,
  className,
}: TrendChartProps) {
  const [back, setBack] = useState<number | null>(null) // steps back from the newest
  const n = Math.max(span ?? values.length, 2)
  const target = Math.max(...values.slice(-n), 1)
  const svgRef = useRef<SVGSVGElement>(null)
  const dotRef = useRef<HTMLSpanElement>(null)
  // what the frame loop reads; refreshed every render
  const live = useRef({ values, n, height, back, glide, top: target, from: target, to: target, eased: 0, landed: 0 })
  const st = live.current
  // the scale eases from wherever it stands towards a new ceiling
  if (target !== st.to) Object.assign(st, { from: st.top, to: target, eased: performance.now() })
  // a new sample: the slide restarts
  if (values !== st.values) st.landed = performance.now()
  Object.assign(st, { values, n, height, back, glide })

  useEffect(() => {
    let raf = 0
    const paint = (now: number) => {
      const s = live.current
      const still = stillness()
      const k = still ? 1 : Math.min(1, (now - s.eased) / 280)
      s.top = s.from + (s.to - s.from) * (1 - Math.pow(1 - k, 3))
      const f = !s.glide || still ? 1 : Math.min(1, (now - s.landed) / s.glide)
      const g = trendGeometry(s.values, s.n, f, s.top, s.height)
      const svg = svgRef.current
      const dot = dotRef.current
      if (svg && g.last > 0) {
        svg.querySelector('polyline')?.setAttribute('points', g.pts)
        svg.querySelector('polygon')?.setAttribute('points', g.area)
        const j = s.back === null ? null : Math.max(0, g.last - s.back)
        const hx = j === null ? TREND_W : g.x(j)
        svg.querySelector('line')?.setAttribute('x1', String(hx))
        svg.querySelector('line')?.setAttribute('x2', String(hx))
        if (dot) {
          dot.style.left = `${(hx / TREND_W) * 100}%`
          dot.style.top = `${((j === null ? g.edgeY : g.y(g.shown[j])) / s.height) * 100}%`
        }
      }
      // keep going while something moves; a still chart costs no frames
      if (!still && (k < 1 || (s.glide && f < 1))) raf = requestAnimationFrame(paint)
    }
    raf = requestAnimationFrame(paint)
    return () => cancelAnimationFrame(raf)
  })

  // the first render draws the settled state; the frame loop takes over
  const g = trendGeometry(values, n, 1, st.top, height)
  const at = back !== null && back <= g.last ? back : null
  const pickAt = (clientX: number) => {
    const r = svgRef.current!.getBoundingClientRect()
    const steps = Math.round(((r.width - (clientX - r.left)) / r.width) * (TREND_W / g.step))
    setBack(Math.min(g.last, Math.max(0, steps)))
  }

  // pinch: two pointers, the span scales with how far they spread
  const fingers = useRef(new Map<number, number>())
  const pinch = useRef<{ d: number; span: number } | null>(null)
  const zoom = (next: number) => onSpanChange?.(Math.round(Math.min(maxSpan, Math.max(minSpan, next))))
  const spread = () => {
    const [a, b] = [...fingers.current.values()]
    return Math.abs(a - b) || 1
  }
  const lift = (e: React.PointerEvent) => {
    fingers.current.delete(e.pointerId)
    if (fingers.current.size < 2) pinch.current = null
  }
  useEffect(() => {
    const svg = svgRef.current
    if (!svg || !onSpanChange) return
    // ctrl + wheel is what a trackpad pinch sends; it must not zoom the page
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      zoom(live.current.n * Math.exp(e.deltaY * 0.01))
    }
    svg.addEventListener('wheel', wheel, { passive: false })
    return () => svg.removeEventListener('wheel', wheel)
  })

  return (
    <div className={cx('min-w-0', className)}>
      <p className="mb-1 flex justify-between font-mono text-ctl-sm text-t-muted tabular-nums" aria-live="polite">
        <span>{at !== null ? format(g.shown[g.last - at]) : format(target)}</span>
        {at !== null && <span>{formatAge(at)}</span>}
      </p>
      <div className="relative">
        <svg
          ref={svgRef}
          role="img"
          aria-label={label}
          viewBox={`0 0 ${TREND_W} ${height}`}
          preserveAspectRatio="none"
          className="block w-full touch-none overflow-hidden border-b border-border-subtle"
          style={{ height }}
          onPointerDown={(e) => {
            fingers.current.set(e.pointerId, e.clientX)
            if (onSpanChange && fingers.current.size === 2) {
              pinch.current = { d: spread(), span: n }
              setBack(null)
            } else pickAt(e.clientX)
          }}
          onPointerMove={(e) => {
            if (fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, e.clientX)
            if (pinch.current && fingers.current.size === 2) zoom((pinch.current.span * pinch.current.d) / spread())
            else if (!pinch.current) pickAt(e.clientX)
          }}
          onPointerUp={lift}
          onPointerCancel={lift}
          onPointerLeave={(e) => {
            lift(e)
            setBack(null)
          }}
        >
          {g.last > 0 && (
            <>
              <polygon points={g.area} fill="currentColor" fillOpacity={0.08} />
              <polyline points={g.pts} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
              {at !== null && (
                <line x1={g.x(g.last - at)} x2={g.x(g.last - at)} y1={0} y2={height} stroke="currentColor" strokeOpacity={0.5} strokeWidth={1} vectorEffect="non-scaling-stroke" />
              )}
            </>
          )}
        </svg>
        {/* over the stretched SVG a dot stays round; inside it, it would be an oval */}
        {g.last > 0 && (
          <span
            ref={dotRef}
            aria-hidden
            className="pointer-events-none absolute size-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-current shadow-[0_0_0_2px_var(--card)]"
            style={{ left: `${((at === null ? TREND_W : g.x(g.last - at)) / TREND_W) * 100}%`, top: `${((at === null ? g.edgeY : g.y(g.shown[g.last - at])) / height) * 100}%` }}
          />
        )}
      </div>
      <p className="mt-1 flex justify-between text-ctl-sm text-t-muted">
        <span>{startLabel}</span>
        <span>{endLabel}</span>
      </p>
    </div>
  )
}

export interface StatTileProps {
  /** the chip caption */
  label: ReactNode
  /** the number, monospaced */
  value: ReactNode
  /** one muted line under the value, e.g. "über 3 Downloads" */
  detail?: ReactNode
  /** right of the value: a Sparkline, or a Progress for a meter */
  trend?: ReactNode
  /** spans two columns of a tile grid */
  wide?: boolean
  className?: string
}

/** One figure with a caption, and room for the trend that gives it meaning. */
export function StatTile({ label, value, detail, trend, wide, className }: StatTileProps) {
  return (
    <Panel className={cx('min-w-0 px-3 py-2 sm:px-4', wide && 'sm:col-span-2', className)}>
      <Badge>{label}</Badge>
      <div className="mt-1 flex items-end gap-3">
        <p className="min-w-0 flex-1 truncate font-mono text-lg text-t-primary tabular-nums">{value}</p>
        {trend}
      </div>
      {detail && <p className="mt-0.5 text-ctl-sm text-t-muted">{detail}</p>}
    </Panel>
  )
}

export interface TransferCardProps {
  /**
   * hero: the transfer in progress - a medium poster, the larger title and a
   * stats line. row: the rest of the queue at the small poster and thin bar.
   */
  variant?: 'hero' | 'row'
  /** the selection checkbox */
  leading?: ReactNode
  cover?: string
  title: ReactNode
  /** the file name when it differs from the title */
  subtitle?: ReactNode
  /** status chip, episode chip, retry chip */
  badges?: ReactNode
  /** one line about the series: year, studio, score */
  meta?: ReactNode
  /** "1,2 GiB / 4,0 GiB · 2,4 MiB/s · in 4 Min" */
  stats?: ReactNode
  /** the details toggle, at the end of the title row */
  trailing?: ReactNode
  /** with it the poster is a button, e.g. opening the title's card */
  onCover?: () => void
  /** the poster button's accessible name */
  coverLabel?: string
  /** 0..100 */
  percent: number
  /** accessible name of the progress bar */
  progressLabel: string
  /** bytes are flowing */
  active?: boolean
  /** the bar's colour, e.g. ok for a finished download */
  tone?: 'ok' | 'warn' | 'err'
  /** pause and cancel, the limit control: one row that never wraps */
  actions?: ReactNode
  /** the expanded details */
  children?: ReactNode
  selected?: boolean
  className?: string
}

/**
 * A download in the queue. The hero form leads the dashboard with the poster
 * and the series, like a media card with a progress footer (M3 and Spectrum
 * card anatomy: media, headline, supporting text, footer); the row form is
 * the same card at list density for everything queued behind it.
 */
export function TransferCard({
  variant = 'hero',
  leading,
  cover,
  onCover,
  coverLabel,
  title,
  subtitle,
  badges,
  meta,
  stats,
  trailing,
  percent,
  progressLabel,
  active,
  tone,
  actions,
  children,
  selected,
  className,
}: TransferCardProps) {
  const hero = variant === 'hero'
  return (
    <Panel as="article" className={cx(hero ? 'p-4' : 'p-3', selected && 'bg-bg-hover', className)}>
      <div className={cx('flex items-start', hero ? 'gap-4' : 'gap-3')}>
        {leading}
        {/* only a real poster earns the slot: a hatched placeholder on every
            unmatched row would be noise */}
        {cover && <CoverButton src={cover} onClick={onCover} label={coverLabel} size={hero ? 'md' : 'sm'} loading={hero ? undefined : 'lazy'} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              {/* the hero may take a second line: it is the one card whose
                  title is the point, and a phone column cuts it after a
                  couple of words otherwise */}
              <h3 className={cx('text-t-primary', hero ? 'line-clamp-2 text-base font-medium' : 'truncate text-sm')}>{title}</h3>
              {subtitle && <p className="truncate font-mono text-ctl-sm text-t-muted">{subtitle}</p>}
            </div>
            {trailing}
          </div>
          {badges && <div className="mt-1.5 flex flex-wrap items-center gap-1.5">{badges}</div>}
          {meta && <p className="mt-1 truncate text-ctl-sm text-t-muted">{meta}</p>}
          {stats && <p className={cx('mt-1 font-mono text-xs text-t-secondary', hero && 'sm:text-sm')}>{stats}</p>}
        </div>
      </div>
      <Progress value={percent} size={hero ? 'md' : 'sm'} active={active} tone={tone} label={progressLabel} wave className="mt-3" />
      {children}
      {/* in a narrow card the buttons keep their icons and drop the captions,
          which is what leaves the limit control its place on the line. The row
          is the size container, so the switch follows the card, not the
          viewport - a card in the side sheet is narrow on any screen. Narrower
          still (a phone, four buttons) the limit wraps below instead of
          running out of the card */}
      {actions && <div className="@container mt-2 flex flex-wrap items-center gap-2">{actions}</div>}
    </Panel>
  )
}

export interface CalendarEntryProps {
  title: ReactNode
  /** which episode airs, e.g. "Folge 12" */
  episode?: ReactNode
  cover?: string
  /** airing time, monospaced on the right */
  time: ReactNode
  /** countdown under the time, in the accent colour */
  countdown?: ReactNode
  /** with it the whole entry is a button, e.g. opening the title's card */
  onClick?: () => void
  /** the button's accessible name, when the title alone would not say what opens */
  'aria-label'?: string
  /** for a narrow week column: the small poster, the text stacked beside it */
  compact?: boolean
  className?: string
}

/**
 * One scheduled release inside a calendar day. Given onClick the entry is
 * one button, the whole tile its target, so a thumb on a phone hits it.
 */
export function CalendarEntry({ title, episode, cover, time, countdown, onClick, compact, className, ...aria }: CalendarEntryProps) {
  const body = compact ? (
    <>
      <Cover src={cover} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-sm font-medium text-t-primary">{title}</p>
        {episode && <p className="text-ctl-sm text-t-muted">{episode}</p>}
        <p className="mt-1 font-mono text-xs text-t-secondary">{time}</p>
        {countdown && <p className="text-ctl-sm text-accent">{countdown}</p>}
      </div>
    </>
  ) : (
    <>
      <Cover src={cover} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-t-primary">{title}</p>
        {episode && <p className="text-ctl-sm text-t-muted">{episode}</p>}
      </div>
      <div className="shrink-0 text-right">
        <p className="font-mono text-sm text-t-secondary">{time}</p>
        {countdown && <p className="text-ctl-sm text-accent">{countdown}</p>}
      </div>
    </>
  )
  const layout = compact ? 'items-start gap-2 p-2' : 'items-center gap-3 p-2'
  if (onClick) {
    return (
      <Panel className={cx('overflow-clip', className)}>
        <button type="button" onClick={onClick} aria-label={aria['aria-label']} className={cx('flex w-full cursor-pointer text-left hover:bg-bg-hover', layout)}>
          {body}
        </button>
      </Panel>
    )
  }
  return <Panel className={cx('flex', layout, className)}>{body}</Panel>
}

export interface CalendarDayProps {
  /** the day heading, e.g. "Freitag, 25.07." */
  day: ReactNode
  /** CalendarEntry elements */
  children: ReactNode
  /** the heading names the section for a screen reader but is not drawn -
      for a panel whose day is already written above it */
  quietHeading?: boolean
  /** the day is today: its heading is a filled chip, the others outlined */
  today?: boolean
  className?: string
}

/** A day column: chip heading plus its releases. */
export function CalendarDay({ day, quietHeading, today, children, className }: CalendarDayProps) {
  return (
    <section className={cx('min-w-0', className)} aria-current={today ? 'date' : undefined}>
      <h3
        className={
          quietHeading ? 'sr-only' : cx('t-label mb-2', today ? 'border-accent bg-accent' : 't-label--accent')
        }
      >
        {day}
      </h3>
      <ul className="flex flex-col gap-2">{children}</ul>
    </section>
  )
}

// How a stretch of nothing between two releases turns into height: real time,
// but never more than a thumb's worth. "Stauchen soweit es geht" - a day with
// one entry in the morning and one at night must still fit on a phone screen,
// while two episodes half an hour apart read as close together.
const PX_PER_MIN = 0.55
const GAP_MIN = 10
const GAP_MAX = 56

/** The pixel height of the gap between two stamps `minutes` apart, and whether
 *  that gap had to be cut short - a cut one says how long it really is. */
export function timelineGap(minutes: number): { height: number; cut: boolean } {
  const raw = Math.max(0, minutes) * PX_PER_MIN
  return { height: Math.round(Math.min(GAP_MAX, Math.max(GAP_MIN, raw))), cut: raw > GAP_MAX }
}

export interface DayTimelineEntry {
  key: string
  /** the release time, unix seconds */
  at: number
  /** the row itself, an <li>'s worth of content */
  node: ReactNode
}

export interface DayTimelineProps {
  entries: DayTimelineEntry[]
  /** the live clock in ms, on the day that is today; leave it out on any other */
  now?: number
  /** accessible name of the now marker, e.g. "Jetzt 20:14" */
  nowLabel?: string
  /** caption for a stretch that had to be cut short, given its real length */
  gapLabel: (minutes: number) => string
  className?: string
}

/**
 * One day as a time axis: the releases in order, the time between them as
 * height, and - on today - a marker that drifts down past them as the clock
 * runs. Nothing is positioned absolutely, so a cluster of releases simply
 * stacks and nothing can overlap.
 *
 * What lies before the marker has aired: its stretch of the axis is filled
 * and its rows step back. The marker stands at its time on the axis, the
 * time beside it, and scrolls with the day like everything else on it.
 *
 * ponytail: the page scrolls, not this. A day fits on a screen once the gaps
 * are cut; an own scroller anchored on the marker is the upgrade if a day ever
 * does not.
 */
export function DayTimeline({ entries, now, nowLabel, gapLabel, className }: DayTimelineProps) {
  const rows = [
    ...entries.map((e) => ({ key: e.key, at: e.at, node: e.node })),
    ...(now ? [{ key: '__now', at: now / 1000, node: null }] : []),
  ].sort((a, b) => a.at - b.at)
  const nowAt = rows.findIndex((r) => r.node === null)
  return (
    <ul className={cx('t-timeline', className)}>
      {rows.map((r, i) => {
        const mins = i === 0 ? 0 : (r.at - rows[i - 1].at) / 60
        const gap = timelineGap(mins)
        // everything above the marker, gaps included, has already happened
        const past = nowAt >= 0 && i < nowAt ? '' : undefined
        return (
          <Fragment key={r.key}>
            {i > 0 && (
              <li
                aria-hidden
                className="t-timeline__gap"
                data-past={past ?? (nowAt >= 0 && i === nowAt ? '' : undefined)}
                style={{ height: gap.height }}
              >
                {/* the label as an attribute: the stylesheet sets it on the
                    rule like the now marker's time */}
                {gap.cut && <span data-label={gapLabel(mins)} />}
              </li>
            )}
            {r.node === null ? (
              <li className="t-timeline__now" aria-label={nowLabel} role="separator" data-label={nowLabel} />
            ) : (
              <li className="t-timeline__row" data-past={past}>
                {r.node}
              </li>
            )}
          </Fragment>
        )
      })}
    </ul>
  )
}

export interface DayScrollerDay {
  /** stable key, the ISO date */
  key: string
  /** the short weekday, e.g. "Mo" */
  weekday: string
  /** the day of the month */
  day: number
  /** releases on that day; shown as a count, a quiet zero when there are none */
  count?: number
  today?: boolean
  /** a day already over: context on the left of the band, not a target */
  past?: boolean
  /** the cell's accessible name, e.g. "Sunday, 4 October, 2 releases": the
   * visible "SO 4 0" has no month and leaves the count unexplained */
  label?: string
}

export interface DayScrollerProps {
  days: DayScrollerDay[]
  /** key of the picked day */
  selected: string
  onSelect: (key: string) => void
  /** a whole week back and on; undefined closes that end */
  onPrev?: () => void
  onNext?: () => void
  /** back to today; undefined means today is already showing */
  onToday?: () => void
  /** the caption that rolls when the day changes, e.g. weekday over date */
  label: ReactNode
  /** which step the caption belongs to, so the roll knows its direction */
  step: number
  /** the three controls' accessible names, plus the band's own */
  labels: { prev: string; next: string; today: string; strip: string }
  className?: string
}

// how long after the last scroll a programmatic move counts as finished
const SETTLE_MS = 120
// the longest a scroll of this component's own may take before a pick counts
// again, whatever the browser is still animating
const OWN_MS = 800
// pixels a mouse travels before a press counts as a drag rather than a click
const DRAG_SLOP = 10
// the tick as a day passes the middle. Shorter than a page turn's - this one
// fires for every day the thumb drags past, so it has to stay light.
const TICK_MS = 3
// px/ms a flick is capped at - two events a millisecond apart must not throw
// the band across a year
const MAX_V = 4
// how much of its speed a coasting band keeps per 60Hz frame. The knob: lower
// stops it sooner, higher lets a flick run further. A hard flick carries about
// ten days at this setting, which is a scrub rather than a journey.
const FRICTION = 0.9
// px/ms under which a coast has arrived
const MIN_V = 0.02
// where a flick would have landed, for when there is no coasting to be had
const FLING_MS = 320

// the cell whose middle sits closest to a point, in viewport x
const nearest = (el: HTMLElement, x: number) => {
  let best: { cell: HTMLElement; d: number } | null = null
  for (const cell of el.querySelectorAll<HTMLElement>('[data-day]')) {
    const r = cell.getBoundingClientRect()
    const d = Math.abs(r.left + r.width / 2 - x)
    if (!best || d < best.d) best = { cell, d }
  }
  return best?.cell ?? null
}
const middleOf = (el: HTMLElement) => el.getBoundingClientRect().left + el.clientWidth / 2


/**
 * A band of days that scrolls day by day and snaps whichever one sits in the
 * middle - scrubbing through a schedule rather than stepping a week at a time.
 * The row above it never moves: the two arrows jump a whole week, the button
 * between them returns to today, and the caption rolls like a split-flap when
 * the day changes.
 */
export function DayScroller({ days, selected, onSelect, onPrev, onNext, onToday, label, step, labels, className }: DayScrollerProps) {
  const band = useRef<HTMLDivElement>(null)
  // Until when a scroll this component started itself must not be read back as
  // a pick - the cell is still travelling and the middle is briefly the
  // neighbour's. A deadline rather than a flag: a flag outlives the scroll that
  // was meant to clear it whenever a finger lands in the middle of one, and
  // from then on the band marks no days and ticks for none.
  const own = useRef(0)
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined)
  const shown = useRef(selected)
  // a finger on the band owns it, whether or not it is moving
  const touching = useRef(false)
  // the running coast, so a new touch can stop it dead
  const coast = useRef<number>(undefined)
  const drag = useRef<{ id: number; x: number; left: number; moved: boolean; px: number; t: number; lt: number } | null>(null)

  // keep the picked day in the middle, whoever picked it - an arrow, the day
  // panel's own swipe, or the caller
  useEffect(() => {
    const el = band.current
    if (!el || shown.current === selected) return
    shown.current = selected
    const cell = el.querySelector<HTMLElement>(`[data-day="${CSS.escape(selected)}"]`)
    if (!cell) return
    own.current = performance.now() + OWN_MS
    // jsdom has no scrollIntoView, hence the guard
    cell.scrollIntoView?.({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }, [selected])

  useEffect(() => {
    const el = band.current
    if (!el) return
    markOverflow(el)
    const cell = el.querySelector<HTMLElement>(`[data-day="${CSS.escape(selected)}"]`)
    // no animation on the first paint: the band opens on the picked day
    cell?.scrollIntoView?.({ inline: 'center', block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Nothing snaps the band in CSS - a snap container caps a fling at the next
  // snap point, which is what turned a hard flick into a one-day step - so the
  // day under the middle is pulled into it once everything has gone quiet.
  // `scrollend` would be the event for it, except iOS has none.
  const rest = () => {
    const el = band.current
    if (!el) return
    // a finger still down, a held button, a coast still running: the band is
    // someone else's, and centring under them would fight the move
    if (touching.current || drag.current?.moved || coast.current !== undefined) {
      settle.current = setTimeout(rest, SETTLE_MS)
      return
    }
    const mid = middleOf(el)
    const cell = nearest(el, mid)
    if (!cell) return
    const r = cell.getBoundingClientRect()
    if (Math.abs(r.left + r.width / 2 - mid) < 1) return
    own.current = performance.now() + OWN_MS
    // jsdom has no scrollIntoView, hence the guard
    cell.scrollIntoView?.({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }

  // The middle of the band is the pick, live: the day under it changes while
  // the thumb is still dragging, so the band reads as a ruler pulled past a
  // fixed mark rather than a list that decides once you let go. Every day that
  // passes gives a light tick - a coast ticks its way through them too.
  const onScroll = () => {
    const el = band.current
    if (!el) return
    markOverflow(el)
    // a move this component started is already heading for the right day; the
    // days it sweeps past on the way are not picks and must not tick
    clearTimeout(settle.current)
    settle.current = setTimeout(rest, SETTLE_MS)
    if (performance.now() < own.current) return
    const key = nearest(el, middleOf(el))?.dataset.day
    if (!key || key === shown.current) return
    shown.current = key
    haptic(TICK_MS)
    onSelect(key)
  }

  const halt = () => {
    if (coast.current !== undefined) cancelAnimationFrame(coast.current)
    coast.current = undefined
  }

  // A release carries on: the speed it left at, then exponential friction. Not
  // a smooth `scrollIntoView` - that has one fixed curve and a hard stop, which
  // over twenty days reads as a lurch rather than a throw. `own` stays off on
  // purpose: every day passing the middle on the way is a pick and a tick, so
  // the numbers run past under the mark.
  const fling = (v0: number) => {
    const el = band.current
    if (!el || Math.abs(v0) < MIN_V) return
    let v = Math.max(-MAX_V, Math.min(MAX_V, v0))
    if (stillness()) {
      // nothing to animate, so land where the throw would have ended
      nearest(el, middleOf(el) + v * FLING_MS)?.scrollIntoView?.({ inline: 'center', block: 'nearest' })
      return
    }
    let last = performance.now()
    const step = (t: number) => {
      // a tab that was in the background must not teleport on its first frame
      const dt = Math.min(t - last, 50)
      last = t
      const want = el.scrollLeft + v * dt
      el.scrollLeft = want
      // per frame at 60Hz, so a 120Hz screen does not stop at half the distance
      v *= FRICTION ** (dt / 16.67)
      // arrived, or ran into the end of the band
      if (Math.abs(v) < MIN_V || Math.abs(el.scrollLeft - want) > 1) {
        halt()
        rest()
        return
      }
      coast.current = requestAnimationFrame(step)
    }
    coast.current = requestAnimationFrame(step)
  }

  // A finger owns the band while it is down, and a native scroll gives no
  // pointer events to say so - it cancels them. Hence the touch pair: it keeps
  // the centring off a band somebody is holding, and stops a coast the moment
  // a finger lands on it.
  const onTouchStart = () => {
    halt()
    // whatever this component was moving towards, the hand outranks it
    own.current = 0
    touching.current = true
  }
  const onTouchEnd = () => {
    touching.current = false
  }

  // A held mouse button drags the band like a thumb would. The band is a
  // native scroller, so touch already scrolls it and the page's swipe zones
  // leave it alone; a mouse gets nothing from a scroller but the wheel, hence
  // this. The release throws: its speed is read over a window rather than off
  // the last event, so a browser that coalesces moves reads the same as one
  // that does not, and a hand that parked before letting go throws nothing.
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    halt()
    own.current = 0
    if (e.pointerType !== 'mouse' || e.button !== 0) return
    const t = performance.now()
    drag.current = { id: e.pointerId, x: e.clientX, left: e.currentTarget.scrollLeft, moved: false, px: e.clientX, t, lt: t }
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x
    if (!d.moved) {
      if (Math.abs(dx) < DRAG_SLOP) return
      d.moved = true
      e.currentTarget.dataset.drag = ''
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* jsdom */
      }
    }
    e.currentTarget.scrollLeft = d.left - dx
    const now = performance.now()
    d.lt = now
    if (now - d.t > VELOCITY_MS) {
      d.px = e.clientX
      d.t = now
    }
  }
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    delete e.currentTarget.dataset.drag
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* jsdom */
    }
    // a cancelled pointer was taken away rather than let go, so it throws
    // nothing; neither does one whose last movement is already history
    const now = performance.now()
    if (d.moved && e.type !== 'pointercancel' && now - d.lt <= VELOCITY_MS) {
      // pulling left raises scrollLeft, hence the flip
      fling(-(e.clientX - d.px) / Math.max(now - d.t, 8))
    }
    // a drag that moved is not a click on whatever day it ended over: the
    // flag outlives the pointer by one event, the click that follows in the
    // same task - and no longer, or a later Enter on a day would be eaten
    if (!d.moved) drag.current = null
    else setTimeout(() => (drag.current = drag.current === d ? null : drag.current), 0)
  }
  const onClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    drag.current = null
    if (!d.moved) return
    e.stopPropagation()
    e.preventDefault()
  }

  const arrow = (dir: 'prev' | 'next', onClick?: () => void) => (
    <button
      type="button"
      className="t-iconbtn shrink-0 disabled:cursor-default disabled:opacity-40"
      aria-label={labels[dir]}
      title={labels[dir]}
      disabled={!onClick}
      onClick={onClick}
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" width="1.2em" height="1.2em" fill="none" stroke="currentColor" strokeWidth="2">
        <path d={dir === 'prev' ? 'm15 6-6 6 6 6' : 'm9 6 6 6-6 6'} />
      </svg>
    </button>
  )

  return (
    <div className={cx('flex flex-col gap-2', className)}>
      {/* the controls hold their place whatever the band does, so the thumb
          always finds them where it left them - hence a disabled "today"
          rather than one that comes and goes */}
      {/* three columns, the outer two equal: the caption sits over the middle
          of the band whatever the two sides weigh - "today" beside the right
          arrow would otherwise push it off centre */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
        {arrow('prev', onPrev)}
        <Slot step={step} className="min-w-0 text-center font-display text-sm font-semibold text-t-secondary">
          <span className="truncate">{label}</span>
        </Slot>
        <div className="flex items-center justify-end gap-2">
          <button type="button" className={cx(buttonClass({ size: 'sm' }), 'shrink-0 disabled:cursor-default disabled:opacity-40')} disabled={!onToday} onClick={onToday}>
            {labels.today}
          </button>
          {arrow('next', onNext)}
        </div>
      </div>
      <div
        ref={band}
        role="group"
        aria-label={labels.strip}
        // the day buttons are the stops; a scroller is a Tab stop in Firefox, and its ring is masked
        tabIndex={-1}
        className="t-dayband gap-1 py-1"
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onClickCapture={onClickCapture}
      >
        {/* the first and last day have to be able to reach the middle too */}
        <div aria-hidden className="w-[calc(50%-1.5rem)] shrink-0" />
        {days.map((d) => {
          const pressed = d.key === selected
          return (
            <button
              key={d.key}
              type="button"
              data-day={d.key}
              aria-label={d.label}
              aria-pressed={pressed}
              aria-current={d.today ? 'date' : undefined}
              onClick={() => onSelect(d.key)}
              className={cx(
                'flex min-h-14 w-12 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md border px-1 py-1.5 text-xs transition-colors',
                // the picked day is a surface, today is a filled disc, a day
                // with something on it carries an accent chip - three separate
                // signals rather than three rings that look alike
                pressed
                  ? 'border-accent bg-accent/15 text-t-primary'
                  : d.past
                    ? // a day already over carries no surface of its own, so the
                      // band reads as starting at today without dimming text
                      // below the contrast floor
                      'border-transparent bg-transparent text-t-muted hover:bg-bg-hover'
                    : 'border-border-subtle bg-bg-secondary text-t-secondary hover:bg-bg-hover',
              )}
            >
              <span className={cx('text-ctl-xs', pressed ? 'text-t-secondary' : 'text-t-muted')}>{d.weekday}</span>
              <span className={cx('flex size-6 items-center justify-center text-base leading-none', d.today && 'rounded-full bg-accent font-semibold')}>{d.day}</span>
              {/* the count is a real chip, and every day carries one: a day
                  without releases shows a quiet zero rather than nothing, so
                  the weekday and the number sit on the same line in every
                  cell - a missing chip pushed them down and the band's rows
                  jumped from day to day */}
              <Badge size="sm" tone={d.count ? 'accent' : 'neutral'}>
                {d.count ?? 0}
              </Badge>
            </button>
          )
        })}
        <div aria-hidden className="w-[calc(50%-1.5rem)] shrink-0" />
      </div>
    </div>
  )
}

export interface BreadcrumbProps {
  /** path segments, root excluded - it is always drawn first */
  segments: string[]
  onNavigate?: (path: string) => void
  /** trailing control, e.g. an edit button */
  trailing?: ReactNode
  /** clicking the empty area starts editing; each crumb keeps navigating */
  onStartEdit?: () => void
  /** accessible name of the bar - the app passes its translated label */
  label?: string
  className?: string
}

/**
 * Path bar of the file browser: root, segments, optional trailing action. With
 * onStartEdit the empty area turns into a hit area for the path editor, while
 * the crumbs keep navigating (they stop the click from bubbling).
 */
export function Breadcrumb({
  segments,
  onNavigate,
  trailing,
  onStartEdit,
  label = 'Pfad',
  className,
}: BreadcrumbProps) {
  const crumb = (text: string, target: string, extra?: string) => (
    <button
      type="button"
      className={cx('min-h-6 px-1.5 text-accent hover:underline', extra)}
      onClick={(e) => {
        e.stopPropagation()
        onNavigate?.(target)
      }}
    >
      {text}
    </button>
  )
  return (
    <nav
      className={cx(
        'flex flex-wrap items-center border-b border-border-subtle px-2 py-1 font-mono text-xs',
        onStartEdit && 'cursor-text',
        className,
      )}
      aria-label={label}
      onClick={onStartEdit}
    >
      {/* every crumb keeps a 24px target (WCAG 2.5.8) */}
      {crumb('/', '', 'min-w-6')}
      {segments.map((c, i) => (
        <span key={i} className="flex items-center">
          {crumb(c, segments.slice(0, i + 1).join('/'), 'max-w-40 truncate')}
          {i < segments.length - 1 && <span className="text-t-faint">/</span>}
        </span>
      ))}
      {trailing && <span className="ml-auto flex items-center">{trailing}</span>}
    </nav>
  )
}

export interface FileRowProps extends Omit<HTMLAttributes<HTMLButtonElement>, 'onSelect'> {
  name: ReactNode
  /** leading icon - a folder or a file glyph */
  icon?: ReactNode
  /** right-aligned size or date */
  detail?: ReactNode
  selected?: boolean
  /**
   * "comfortable" is the browser listing (text-sm), "compact" the monospaced
   * picker rows inside a dialog.
   */
  density?: 'comfortable' | 'compact'
  /** trailing controls outside the clickable row, e.g. a select button */
  actions?: ReactNode
  onDoubleClick?: HTMLAttributes<HTMLButtonElement>['onDoubleClick']
}

/** One entry in a browser listing. */
export function FileRow({
  name,
  icon,
  detail,
  selected,
  density = 'comfortable',
  actions,
  className,
  ...rest
}: FileRowProps) {
  const row = (
    <button
      type="button"
      {...rest}
      className={cx(
        'flex min-w-0 flex-1 items-center gap-2 text-left transition-colors',
        density === 'compact' ? 'px-2 py-1 font-mono text-xs' : 'px-3 py-1.5 text-sm',
        selected ? 'bg-bg-hover text-accent' : 'text-t-secondary hover:bg-bg-hover',
        className,
      )}
    >
      {icon && <span className="shrink-0">{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {detail && <span className="shrink-0 text-t-muted">{detail}</span>}
    </button>
  )
  if (!actions) return row
  return (
    <li className="flex items-stretch border-b border-border-subtle/50 last:border-b-0">
      {row}
      {actions}
    </li>
  )
}

export interface FileBrowserProps {
  /** the Breadcrumb for the current directory */
  breadcrumb: ReactNode
  /** FileRow elements */
  children: ReactNode
  /** shown instead of the rows when the directory is empty */
  empty?: ReactNode
  className?: string
}

/** Framed listing: path bar on top, scrollable rows below. */
export function FileBrowser({ breadcrumb, children, empty, className }: FileBrowserProps) {
  return (
    <div className={cx('flex max-h-56 flex-col overflow-hidden rounded-xl border border-border-subtle bg-bg-secondary/40', className)}>
      {breadcrumb}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {empty ? <p className="p-2 text-xs text-t-muted">{empty}</p> : children}
      </div>
    </div>
  )
}

export type MenuPlacement = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end'

export interface MenuProps {
  children: ReactNode
  'aria-label': string
  /**
   * the wrapper's anchor name from useMenu: with it the list opens in the top
   * layer, attached to the wrapper and flipped away from the viewport edge;
   * without it the list is a plain block and the caller positions it
   */
  anchor?: string
  /** which corner of the wrapper the list hangs from; default bottom-start */
  placement?: MenuPlacement
  /**
   * menu: a list of actions (edit, delete) - role menu, focus moves into it on
   * open. listbox: a pick of one value (sort order, source) - the trigger keeps
   * focus. A screen reader announces the two differently, so it matters.
   */
  kind?: 'menu' | 'listbox'
  className?: string
}

const MenuKind = createContext<'menu' | 'listbox'>('listbox')

// arrow keys, Home and End walk the items (APG menu and listbox pattern);
// disabled ones are skipped, the ends wrap around
function walkItems(e: ReactKeyboardEvent<HTMLUListElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (!items.length) return
  const at = items.indexOf(document.activeElement as HTMLButtonElement)
  const to: Record<string, number> = {
    ArrowDown: (at + 1) % items.length,
    ArrowUp: (at - 1 + items.length) % items.length,
    Home: 0,
    End: items.length - 1,
  }
  if (!(e.key in to)) return
  e.preventDefault()
  items[to[e.key]].focus()
}

// the caller-positioned fallback, for an engine without anchor positioning:
// absolute in the wrapper, the way every menu used to be placed
const MENU_FALLBACK: Record<MenuPlacement, string> = {
  'bottom-start': 'absolute top-full left-0 z-20 mt-1',
  'bottom-end': 'absolute top-full right-0 z-20 mt-1',
  'top-start': 'absolute bottom-full left-0 z-20 mb-1',
  'top-end': 'absolute bottom-full right-0 z-20 mb-1',
}

// an older Safari knows the popover but not the anchor; jsdom claims every
// CSS feature and has no popover at all, so both halves are asked
const canAnchor = () =>
  typeof HTMLElement !== 'undefined' &&
  'showPopover' in HTMLElement.prototype &&
  typeof CSS !== 'undefined' &&
  CSS.supports('anchor-name: --a')

/**
 * Dropdown list - sort pickers, overflow menus. With an anchor it escapes any
 * overflow clip around it (top layer), keeps to the viewport, and follows the
 * wrapper when that scrolls; the open state stays with useMenu, so the popover
 * is "manual" and never dismisses itself behind React's back.
 */
export function Menu({ children, className, anchor, placement = 'bottom-start', kind = 'listbox', ...rest }: MenuProps) {
  const ref = useRef<HTMLUListElement>(null)
  const anchored = !!anchor && canAnchor()
  useEffect(() => {
    if (anchored) {
      // no hidePopover on cleanup: React runs it after the node has left the
      // document, where the call throws, and leaving the document already
      // removes the popover from the top layer
      try {
        ref.current?.showPopover?.()
      } catch {
        /* already shown, or no popover support */
      }
    }
    // no scroll: useMenu closes on any scroll outside the wrapper, and a menu
    // near the edge would otherwise shut the moment it opened
    if (kind === 'menu')
      ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [anchored, kind])
  const up = placement.startsWith('top')
  return (
    // clipped sideways: the py-1 lets the first and last item's hover fill
    // reach the corners, which would poke past the curve otherwise. Upright it
    // scrolls instead - a clipped menu hides its first entries with nothing to
    // say they are there. 20rem is about seven rows: a dozen models at 60dvh
    // covered most of a phone's screen, which reads as a page, not a menu.
    <ul
      ref={ref}
      role={kind}
      onKeyDown={walkItems}
      {...rest}
      {...(anchored ? { popover: 'manual', 'data-placement': placement } : {})}
      style={anchored ? { positionAnchor: anchor } : undefined}
      className={cx(
        't-pop t-glass max-h-[min(60dvh,20rem)] min-w-55 overflow-x-clip overflow-y-auto rounded-[10px] border p-1.5',
        up && 't-pop--up',
        anchored ? 't-menu' : anchor ? cx(MENU_FALLBACK[placement], 'w-max max-w-[70vw]') : undefined,
        className,
      )}
    >
      <MenuKind.Provider value={kind}>{children}</MenuKind.Provider>
    </ul>
  )
}

export interface MenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  selected?: boolean
  /** trailing mark, e.g. a check on the active option */
  trailing?: ReactNode
}

export function MenuItem({ selected, trailing, children, className, ...rest }: MenuItemProps) {
  const kind = useContext(MenuKind)
  return (
    <li role="none">
      <button
        type="button"
        {...(kind === 'menu' ? { role: 'menuitem' } : { role: 'option', 'aria-selected': selected })}
        {...rest}
        className={cx(
          'flex min-h-(--ctl-h) w-full items-center justify-between gap-4 rounded-[7px] px-3 py-2 text-left text-sm hover:bg-bg-hover focus-visible:bg-bg-hover',
          selected ? 'text-accent' : 'text-t-secondary',
          className,
        )}
      >
        {children}
        {selected && trailing}
      </button>
    </li>
  )
}

export type NavVariant = 'sidebar' | 'bottomTab' | 'sheet' | 'row'

export interface NavItemProps {
  icon?: ReactNode
  children: ReactNode
  active?: boolean
  /**
   * sidebar: accent bar on the left edge (desktop rail and settings menu)
   * bottomTab: icon over label, accent bar on top (phone tab bar)
   * sheet: tall touch row in the overflow sheet
   * row: list entry with a hairline underneath (the settings hub)
   */
  variant?: NavVariant
  /** right-aligned slot - a chevron on a row, a count on a sidebar entry */
  trailing?: ReactNode
  className?: string
}

// The metrics are the shell's own: the rail row and the tab bar are the tallest
// touch targets in the app (--nav-h for a tab), and the app must not carry a
// second copy of them.
const NAV_BASE: Record<NavVariant, string> = {
  sidebar: 'group flex items-center gap-3 whitespace-nowrap border-l-2 px-4 py-2.5 font-display text-sm transition-colors',
  bottomTab:
    'flex min-h-(--nav-h) min-w-0 flex-1 flex-col items-center justify-center gap-0.5 border-t-2 px-0.5 font-display text-[0.72rem] leading-tight transition-colors',
  sheet: 'flex min-h-14 items-center gap-3 px-5 font-display text-sm transition-colors',
  row: 'flex min-h-12 w-full items-center gap-3 border-b border-border-subtle px-4 text-left font-display text-sm transition-colors',
}
const NAV_ACTIVE: Record<NavVariant, string> = {
  sidebar: 'border-accent bg-bg-hover text-accent',
  bottomTab: 'border-accent text-accent',
  sheet: 'bg-bg-hover text-accent',
  row: 'bg-bg-hover text-accent',
}
const NAV_IDLE: Record<NavVariant, string> = {
  sidebar: 'border-transparent text-t-muted hover:bg-bg-hover hover:text-t-primary',
  bottomTab: 'border-transparent text-t-muted',
  sheet: 'text-t-muted hover:bg-bg-hover hover:text-t-primary',
  row: 'text-t-secondary hover:bg-bg-hover hover:text-t-primary',
}

/**
 * The class string of a navigation entry. The app renders its entries as
 * react-router NavLinks, whose className is a function of the active state -
 * so the styling has to be available without the element.
 */
export function navItemClass(variant: NavVariant, active: boolean, className?: string) {
  return cx(NAV_BASE[variant], active ? NAV_ACTIVE[variant] : NAV_IDLE[variant], className)
}

type NavItemElementProps =
  | ({ as?: 'a' } & HTMLAttributes<HTMLAnchorElement> & { href?: string })
  | ({ as: 'button' } & ButtonHTMLAttributes<HTMLButtonElement>)

/**
 * Navigation entry as a plain anchor (previews, non-router use) or, with
 * `as="button"`, as a button - the tab that opens the overflow sheet instead of
 * navigating. Only an anchor carries aria-current.
 */
export function NavItem({
  icon,
  children,
  active,
  variant = 'sidebar',
  trailing,
  className,
  ...rest
}: NavItemProps & NavItemElementProps) {
  const cls = navItemClass(variant, !!active, className)
  const body = (
    <>
      {icon}
      {children}
      {trailing && <span className="ml-auto flex shrink-0 items-center">{trailing}</span>}
    </>
  )
  if (rest.as === 'button') {
    const { as: _as, ...btn } = rest
    return (
      <button type="button" {...btn} className={cls}>
        {body}
      </button>
    )
  }
  const { as: _as, ...a } = rest
  return (
    <a {...a} aria-current={active ? 'page' : undefined} className={cls}>
      {body}
    </a>
  )
}

export interface ModalProps {
  title: ReactNode
  /** context lines under the title */
  info?: ReactNode
  children: ReactNode
  /** the footer's right end: cancel, then the main action named by its verb */
  footer?: ReactNode
  /** the footer's left end: side actions that are not the answer */
  secondary?: ReactNode
  /** with it the header carries a close button */
  onClose?: () => void
  closeLabel?: string
  className?: string
}

/**
 * The one anatomy every modal shares, inside a `Dialog`: the header
 * (title, a line of context, close at the right), the body that scrolls on
 * its own so header and footer stay put, and the footer with side actions at
 * the left and cancel plus the main action at the right.
 */
export function Modal({ title, info, children, footer, secondary, onClose, closeLabel, className }: ModalProps) {
  const appCloseLabel = useContext(CloseLabelContext)
  closeLabel ??= appCloseLabel
  return (
    <div className={cx('dialog-body w-full max-w-lg bg-bg-card', className)}>
      <header className="flex items-start gap-3 border-b border-border-subtle px-5 py-4">
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-[length:var(--fs-sheet)] leading-tight font-semibold">{title}</h2>
          {info && <p className="mt-1 text-ctl-sm text-t-secondary">{info}</p>}
        </div>
        {onClose && (
          <button type="button" aria-label={closeLabel} title={closeLabel} onClick={onClose} className="t-modal-x t-iconbtn -my-1 -mr-2 shrink-0 text-t-secondary hover:text-t-primary">
            <svg aria-hidden viewBox="0 0 24 24" width="1.1em" height="1.1em" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        )}
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">{children}</div>
      {(footer || secondary) && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border-subtle px-5 py-3">
          {secondary}
          <span className="ml-auto flex flex-wrap justify-end gap-2">{footer}</span>
        </footer>
      )}
    </div>
  )
}

export interface EmptyStateProps {
  /** an optional first line, set a little stronger */
  label?: ReactNode
  /** the message; may carry links, so it is rendered inline, not wrapped */
  children: ReactNode
  /** inside a Rows list: a left-aligned list item instead of a centred block */
  inline?: boolean
  className?: string
}

/**
 * What an empty list says: a quiet line, centred under the heading, or a
 * plain item inside the list. No panel, no chip.
 */
export function EmptyState({ label, children, inline, className }: EmptyStateProps) {
  const body = (
    <>
      {label && <strong className="t-empty-label">{label}</strong>}
      {children}
    </>
  )
  if (inline) return <li className={cx('t-empty t-empty--inline', className)}>{body}</li>
  return <div className={cx('t-empty', className)}>{body}</div>
}

export interface AppShellProps {
  /** the desktop sidebar; the app hides it below `lg` itself */
  sidebar?: ReactNode
  /** the phone's top bar - see `AppBar` */
  bar?: ReactNode
  /** the phone's bottom tab bar - see `TabBar` */
  tabs?: ReactNode
  /**
   * A row between <main> and the tab bar for something the user must see
   * while scrolling - the update toast. A shell row, never a fixed overlay:
   * fixed boxes drift on Firefox for Android while its URL bar animates.
   */
  notice?: ReactNode
  /**
   * The row right above the tab bar: a page's primary actions (`ActionBar`)
   * on a phone. A shell row rather than a sticky box in <main>, so it sits on
   * the tab bar whether the page is shorter or longer than the screen.
   */
  footer?: ReactNode
  /** remounts <main> when it changes; the app keys it on the route */
  mainKey?: string
  /** anything that has to live inside the shell but outside <main> */
  before?: ReactNode
  /**
   * Beside <main> on a desktop, at the right edge: a docked panel
   * (`SidePanel`). <main> narrows for it instead of being covered.
   */
  aside?: ReactNode
  children: ReactNode
  className?: string
}

/**
 * The application frame: sidebar or top bar, the scrolling <main>, and the
 * phone's tab bar as the last row.
 *
 * The bars are ordinary rows, not `fixed` overlays. A fixed element is
 * positioned against the visual viewport, and Firefox for Android does not
 * re-resolve that while its URL bar slides away - the tab bar kept the offset
 * the collapsed toolbar left behind and floated above the real bottom edge.
 * Below `lg` the stylesheet gives `.app-shell` one dynamic viewport of height
 * and makes <main> the scroller, so the rows sit where the box ends.
 */
export function AppShell({
  sidebar,
  bar,
  tabs,
  notice,
  footer,
  mainKey,
  before,
  aside,
  children,
  className,
}: AppShellProps) {
  return (
    <div className={cx('app-shell flex min-h-dvh flex-col lg:flex-row', className)}>
      {before}
      {sidebar}
      {bar}
      {/* a flex column, so a page that wants the rest of the screen (the file
          browsers) says `flex-1` instead of subtracting the bars by hand - the
          hand-computed value was 19px off, and those 19px were exactly the
          phantom scroll that toggles a phone's URL bar */}
      <main key={mainKey} tabIndex={-1} className="flex min-w-0 flex-1 flex-col overflow-x-clip p-4 lg:p-6">
        {children}
      </main>
      {aside}
      {/* the row collapses while its content renders nothing (a toast that is
          not up), so it leaves no empty band above the tab bar */}
      {notice != null && notice !== false && <div className="shrink-0 px-3 pt-3 empty:hidden lg:contents">{notice}</div>}
      {footer}
      {tabs}
    </div>
  )
}

export interface AppBarProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** back link or a small mark, at the left edge */
  leading?: ReactNode
  /** the screen's title - rendered as the page's <h1> */
  title?: ReactNode
  /** the page's secondary controls, at the right edge */
  actions?: ReactNode
  /** free-form content instead of the three slots */
  children?: ReactNode
}

/**
 * The phone's top bar. Padded past the status bar via `--safe-t`, which is the
 * real inset only in an installed window - a browser tab reports one but keeps
 * the strip out of the viewport, so honouring it there just wastes a band.
 * Not sticky: it is the shell's first row and the shell does not scroll.
 *
 * Three slots: leading, title, actions. The title is the page's heading on a
 * phone, where the in-page header is hidden. The slots are as tall as a full
 * control, so a back link or an icon button in the bar meets the touch size.
 */
export function AppBar({ leading, title, actions, children, className, ...rest }: AppBarProps) {
  return (
    <header
      {...rest}
      className={cx(
        'relative flex items-center gap-2 border-b border-border-subtle bg-bg-secondary px-3 py-2 pt-[calc(0.5rem+var(--safe-t))] lg:hidden',
        className,
      )}
    >
      {children ?? (
        <>
          {leading && <div className="flex min-h-(--ctl-h) shrink-0 items-center">{leading}</div>}
          <h1 className="t-appbar-title min-w-0 flex-1 truncate font-display text-[length:var(--fs-title)] leading-tight font-semibold text-t-primary">
            {title}
          </h1>
          {actions && <div className="flex min-h-(--ctl-h) shrink-0 items-center gap-1">{actions}</div>}
        </>
      )}
      {/* how far the page below has been read; the shell moves it */}
      <span aria-hidden className="t-scroll-line" />
    </header>
  )
}

export interface PageHeaderProps {
  title: ReactNode
  /** one line under the title: what the page holds right now, e.g. its counts */
  sub?: ReactNode
  /** the page's controls, at the right */
  children?: ReactNode
  className?: string
}

/**
 * A top-level page's own heading. On a desktop it is the header over the
 * content. On a phone it is the large title under the app bar, and as the
 * page scrolls it shrinks and fades while the app bar's own title fades in -
 * the shell drives that through `--dock`. A stacked screen (one with a back
 * link) has no large title: the app bar names it.
 */
export function PageHeader({ title, sub, children, className }: PageHeaderProps) {
  return (
    <header className={cx('t-page-header flex flex-wrap items-start justify-between gap-x-4 gap-y-2', className)}>
      <div className="t-page-heading min-w-0">
        <h2 className="t-page-title font-display font-semibold">{title}</h2>
        {sub && (
          <Badge multiline className="mt-1">
            {sub}
          </Badge>
        )}
      </div>
      {children}
    </header>
  )
}

export interface TabBarProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode
}

/**
 * The phone's bottom tab bar: the shell's last row, padded past the gesture
 * area. Its entries are `NavItem`s with `variant="bottomTab"`; a sheet that
 * opens above them is just markup placed before them.
 */
export function TabBar({ children, className, ...rest }: TabBarProps) {
  return (
    <nav
      {...rest}
      className={cx(
        'z-50 shrink-0 border-t border-border-subtle bg-bg-secondary pb-[var(--safe-b)] lg:hidden',
        className,
      )}
    >
      {children}
    </nav>
  )
}

export interface ActionBarProps extends HTMLAttributes<HTMLDivElement> {
  /** a toolbar needs a name - what the actions apply to */
  'aria-label': string
  /** from lg on: the sticky footer of a panel (default) or a bare row in flow */
  sticky?: boolean
  /**
   * from lg on: a floating toolbar instead, as wide as its content and
   * centered at the foot of the viewport - for a selection's actions, which
   * belong to no single panel. Implies `sticky`.
   */
  floating?: boolean
  children: ReactNode
}

/**
 * A row of primary actions: bulk actions for a selection, Save under a form,
 * Apply under a preview. On a phone the app renders it into the shell's
 * `footer` row, right above the tab bar: a sticky box in <main> only held its
 * place on pages taller than the screen, on a short page it sat wherever the
 * content ended. Never fixed either - a fixed box drifts on Firefox for
 * Android while the URL bar animates. Its own inline padding matches <main>'s
 * on a phone, so the buttons line up with the page. No safe-area padding: the
 * tab bar below it owns that.
 *
 * From lg on it is one of two things. Sticky (default): the footer of the
 * panel it acts on - the last child of that panel, sticking to the bottom of
 * the viewport while the panel scrolls, the way a dialog's footer does. A
 * bar dropped after the panel with a gap read as buttons lost on the page.
 * Not sticky: a bare row in flow, for Save after a form or a page's "add"
 * button in its header slot. Floating: a selection's toolbar, which acts on
 * rows in more than one panel - a strip across the whole column with three
 * small buttons at its left end read as lost, so it shrinks to its content
 * and floats centered over the foot of the viewport, the way a bulk-action
 * bar does in a file manager.
 */
export function ActionBar({ sticky = true, floating = false, className, ...rest }: ActionBarProps) {
  return (
    <div
      role="toolbar"
      {...rest}
      className={cx(
        // the phone's row sits on the shell edge: bg-secondary was a hair off
        // the black page there, so the scroller's last line looked cut rather
        // than covered. The card surface reads as a bar of its own; every lg
        // branch below sets its own background anyway.
        'flex flex-wrap items-center gap-2 border-t border-border-subtle bg-bg-card px-4 py-2',
        // a prop, not a consumer override: two `lg:` utilities for the same
        // property resolve by stylesheet order, not by who asked last
        floating
          ? 'lg:sticky lg:bottom-4 lg:z-10 lg:mx-auto lg:w-fit lg:max-w-full lg:rounded-lg lg:border lg:bg-bg-card lg:shadow-lg'
          : sticky
            // the panel's footer: its square corners would paint over the
            // panel's rounded bottom, so it inherits the radius there
            ? 'lg:sticky lg:bottom-0 lg:z-10 lg:rounded-b-[inherit] lg:bg-bg-card'
            : 'lg:border-0 lg:bg-transparent lg:p-0',
        className,
      )}
    />
  )
}

export interface DisclosureProps {
  title: ReactNode
  /** count chip after the title */
  count?: number
  /** initial state when uncontrolled */
  defaultOpen?: boolean
  /** controlled state */
  open?: boolean
  onToggle?: (open: boolean) => void
  /** chip-styled summary for a sub-group, heading-styled otherwise */
  small?: boolean
  children: ReactNode
  className?: string
}

const Chevron = () => (
  <svg
    aria-hidden="true"
    viewBox="0 0 24 24"
    width="1em"
    height="1em"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    className="shrink-0 text-accent transition-transform group-open:rotate-90"
  >
    <path d="m9 6 6 6-6 6" />
  </svg>
)

/**
 * A block behind its heading, on the native details element: the summary is
 * the toggle, keyboard and screen-reader behaviour come from the platform.
 * The marker is hidden by the stylesheet and drawn as a chevron instead.
 * The block's content is mounted only while it is open: a closed details
 * keeps its children's boxes (Firefox reports their last size, a hundred
 * thousand pixels for a long list), and a folded list of two hundred cards
 * should not be rendered at all.
 */
export function Disclosure({ title, count, defaultOpen = true, open, onToggle, small, children, className }: DisclosureProps) {
  const [own, setOwn] = useState(defaultOpen)
  const shown = open ?? own
  const label = (
    <>
      <Chevron />
      <h3 className="min-w-0">{title}</h3>
      {count !== undefined && <Badge>{count}</Badge>}
    </>
  )
  return (
    <details
      className={cx('group', className)}
      open={shown}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open
        if (open === undefined) setOwn(next)
        onToggle?.(next)
      }}
    >
      <summary
        className={cx(
          'flex min-h-(--ctl-h-sm) cursor-pointer items-center',
          small ? 'mb-1' : 'mb-2 gap-1.5 font-display text-sm font-semibold text-t-secondary',
        )}
      >
        {small ? <span className="t-label t-label--accent">{label}</span> : label}
      </summary>
      {shown && children}
    </details>
  )
}

export interface SegmentedOption<T extends string> {
  value: T
  label: ReactNode
  /** for an icon-only option */
  'aria-label'?: string
  /** cannot be picked (a provider without a key); stays in the row so the choice is visible */
  disabled?: boolean
}

export interface SegmentedProps<T extends string> {
  'aria-label': string
  value: T
  onChange: (value: T) => void
  options: SegmentedOption<T>[]
  size?: 'md' | 'sm'
  className?: string
}

/** Where the thumb of a segmented control stands: the picked option's index, or -1 when none is picked. */
export function segmentIndex<T extends string>(options: SegmentedOption<T>[], value: T): number {
  return options.findIndex((o) => o.value === value)
}

/**
 * One choice out of a few, as a group of pressed buttons on a quiet track:
 * list or calendar, light or dark. A thumb glides under the picked option on
 * the calm spring. The options share the width equally while their labels
 * fit. When they do not, an even number stands in two equal rows (four as two
 * by two, never three and a stray one); an odd number wraps, each label at its
 * own width, so a label never runs over its neighbour. The thumb is placed
 * on the picked button itself, which is why it follows either layout.
 */
export function Segmented<T extends string>({ value, onChange, options, size = 'sm', className, ...aria }: SegmentedProps<T>) {
  const i = segmentIndex(options, value)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver !== 'function') return
    const place = () => {
      const all = el.querySelectorAll<HTMLElement>('.t-seg-btn')
      const b = all[i]
      // measured in the one-line layout: did the last option fall off the line?
      delete el.dataset.rows
      if (all.length > 2 && all.length % 2 === 0 && all[all.length - 1].offsetTop > all[0].offsetTop) el.dataset.rows = '2'
      if (!b) return
      el.style.setProperty('--seg-x', `${b.offsetLeft}px`)
      el.style.setProperty('--seg-y', `${b.offsetTop}px`)
      el.style.setProperty('--seg-w', `${b.offsetWidth}px`)
      el.style.setProperty('--seg-h', `${b.offsetHeight}px`)
      // the first placement lands, every later one glides
      el.dataset.placed = el.dataset.placed === undefined ? '' : 'glide'
    }
    place()
    // a wrap, a font that loads late, a label that changes: the thumb follows
    const ro = new ResizeObserver(place)
    ro.observe(el)
    return () => ro.disconnect()
  }, [i, options.length])
  return (
    <div
      ref={box}
      role="group"
      {...aria}
      className={cx('t-seg', size === 'md' && 't-seg--md', className)}
      style={{ '--n': options.length, '--i': Math.max(i, 0) } as CSSProperties}
    >
      {i >= 0 && <span aria-hidden className="t-seg-thumb" />}
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          aria-label={o['aria-label']}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className="t-seg-btn"
        >
        {o.label}
        </button>
      ))}
    </div>
  )
}
