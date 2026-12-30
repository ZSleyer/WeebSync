// Small seasonal details: something falls over the Today banner and a little
// of it stays on the caption's edge, and the S of the mark wears a Santa hat
// until Boxing Day. Switched off under Look (data-seasonal="off" on the root,
// the stylesheet hides them), per browser like the rest of the look.
export const SEASONAL_KEY = 'weebsync.seasonal'

export type Decor = 'snow' | 'petals' | 'leaves'

/** What falls in a month, by the northern seasons; summer stays plain. */
export function decorOf(d: Date): Decor | null {
  const m = d.getMonth()
  if (m === 11 || m < 2) return 'snow'
  if (m < 5) return 'petals'
  return m < 8 ? null : 'leaves'
}

/** The hat's days, 1 to 26 December. */
export const hatOn = (d = new Date()) => d.getMonth() === 11 && d.getDate() <= 26

/** The hat in a 24 unit box, its brim's middle at 11,20. */
export function SantaHat({ transform }: { transform?: string }) {
  return (
    <g data-hat transform={transform}>
      <path d="M3 18C5 8 10 3 15 4c4 1 6 5 6.5 9-2-2-3.5-3-5-3 1.5 3 2 5 2 8Z" fill="#d8283c" />
      <path d="M15 4c-3 3-4 8-4 13" stroke="#a81c2d" strokeWidth=".8" fill="none" />
      <g fill="#fff" stroke="#b9c4ce" strokeWidth=".6">
        <rect x="1.5" y="16.5" width="19" height="5" rx="2.5" />
        <circle cx="21.3" cy="14" r="2.7" />
      </g>
    </g>
  )
}
