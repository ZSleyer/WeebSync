import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { still } from '../../components/Logo'
import { decorOf, type Decor } from '../../seasonal'

const rnd = (from: number, to: number) => from + Math.random() * (to - from)

const LEAF_COLORS = ['#d9622b', '#c23b2a', '#e09a2d', '#a8471f']
const leaf = (color: string) => (
  <>
    <path
      fill={color}
      d="M0-12 2.4-7.4 6-9 5.2-4 10.6-4.4 8.6-1.2 11 1.4 5.6 3.4 6 6.4 .7 5 .9 12h-1.8l.2-7L-6 6.4l.4-3L-11 1.4l2.4-2.6-2-3.2L-5.2-4-6-9l3.6 1.6Z"
    />
    <path d="M0-8V6M0 1 6-4M0 1-6-4" stroke="#0004" strokeWidth=".8" fill="none" />
  </>
)
const petal = (
  <>
    <path fill="#ffc2d4" d="M0 9C-8 4-8-5-2.4-9L0-6 2.4-9C8-5 8 4 0 9Z" />
    <path d="M0 7V-2" stroke="#e98aa8" strokeWidth=".9" />
  </>
)
const flake = <circle r="8" fill="#fff" />
const crystal = (
  <g stroke="#fff" strokeWidth="1.5" strokeLinecap="round" fill="none">
    {[0, 60, 120].map((a) => (
      <path key={a} transform={`rotate(${a})`} d="M0-9V9M-2.6-7 0-4.6 2.6-7M-2.6 7 0 4.6 2.6 7" />
    ))}
  </g>
)

const Piece = ({ size, style, children }: { size: number; style: CSSProperties; children: ReactNode }) => (
  <svg width={size} height={size} viewBox="-12 -12 24 24" style={style}>
    {children}
  </svg>
)

// a phone's banner is smaller: fewer pieces, and smaller ones
const COUNT: Record<Decor, [phone: number, wide: number]> = { snow: [20, 34], petals: [11, 16], leaves: [6, 8] }
function drop(kind: Decor, i: number, phone: boolean) {
  const k = phone ? 0.75 : 1
  const art = {
    // every sixth flake is a crystal
    snow: i % 6 ? [flake, rnd(4, 8)] : [crystal, rnd(13, 18)],
    petals: [petal, rnd(12, 19)],
    leaves: [leaf(LEAF_COLORS[i % 4]), rnd(17, 24)],
  }[kind] as [ReactNode, number]
  return {
    art: art[0],
    size: art[1] * k,
    style: {
      left: `${rnd(3, 95)}%`,
      top: `${rnd(4, 82)}%`,
      '--a': `${rnd(0, 360)}deg`,
      '--sway': `${rnd(-20, 20)}px`,
      // over within five seconds, all of them (WCAG 2.2.2)
      animationDuration: `${rnd(2.9, 3.5)}s`,
      animationDelay: `${rnd(0, 1.4)}s`,
    } as CSSProperties,
  }
}

// once per page load: coming back to Today does not start it again
let fell = false

/** What falls over the banner, once when the app opens on it. */
export function SeasonFall({ phone }: { phone: boolean }) {
  const [drops, setDrops] = useState(() => {
    const kind = decorOf(new Date())
    if (!kind || fell || still() || document.documentElement.dataset.seasonal === 'off') return []
    return Array.from({ length: COUNT[kind][phone ? 0 : 1] }, (_, i) => drop(kind, i, phone))
  })
  useEffect(() => {
    fell = true
    const id = setTimeout(() => setDrops([]), 5000)
    return () => clearTimeout(id)
  }, [])
  if (!drops.length) return null
  return (
    <div aria-hidden className="td-fall">
      {drops.map((d, i) => (
        <Piece key={i} size={d.size} style={d.style}>
          {d.art}
        </Piece>
      ))}
    </div>
  )
}

// where each piece lies on the edge: from the right, above it, turned
const LEAVES = [
  { right: 48, size: 26, rotate: 24, color: 0 },
  { right: 29, size: 21, rotate: -38, color: 2 },
  { right: 6, size: 24, rotate: 70, color: 1 },
]
const PETALS = [70, -60, 100, -95]

/** The little that stays on the caption's upper edge, still. */
export function SeasonEdge() {
  const [kind] = useState(() => decorOf(new Date()))
  if (!kind) return null
  return (
    <div aria-hidden className="td-edge">
      {kind === 'snow' && (
        // a drift in the corner, high at the end, running out to the left
        <svg className="td-drift" viewBox="0 0 100 20" preserveAspectRatio="none">
          <path
            fill="#f4f8fc"
            stroke="#c4d5e4"
            strokeWidth=".5"
            d="M0 15C10 14 15 11 24 11 32 11 35 7 45 7 54 7 57 4 67 4 76 4 79 1 88 1 95 1 100 4 100 8V16C97 19 93 19 90 16.5 86 15.5 83 19 78 16 60 15.5 30 16 0 15Z"
          />
          <path fill="none" stroke="#c4d5e4" strokeWidth=".7" d="M30 14C45 13 60 12 92 12" />
        </svg>
      )}
      {kind === 'leaves' &&
        LEAVES.map((l) => (
          <Piece
            key={l.right}
            size={l.size}
            style={{ right: l.right, top: l.size * -0.66, rotate: `${l.rotate}deg` } as CSSProperties}
          >
            {leaf(LEAF_COLORS[l.color])}
          </Piece>
        ))}
      {kind === 'petals' &&
        PETALS.map((a, i) => (
          <Piece key={a} size={15} style={{ right: 9 + i * 17, top: -8 - (i % 2) * 2, rotate: `${a}deg` }}>
            {petal}
          </Piece>
        ))}
    </div>
  )
}
