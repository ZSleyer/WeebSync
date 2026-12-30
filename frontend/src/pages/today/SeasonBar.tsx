import type { CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api'
import type { Schemas } from '../../api.gen'

type Season = Schemas['api.todaySeason']
type Seasons = Schemas['api.todaySeasonResponse']

const DAY = 86_400_000
// a calendar day as local midnight: new Date('2026-10-01') would be UTC's
const dayOf = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/**
 * Under the banner: the anime season on air, from when to when, and how long
 * until the next one's first episodes. A season without enough dated series
 * is named by its month, never by a day nobody has announced.
 */
export function SeasonBar({ now }: { now: number }) {
  const { t, i18n } = useTranslation()
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const { data, isError } = useQuery<Seasons>({
    // a new day asks again: the season may have turned
    queryKey: ['today', 'season', today.getTime()],
    queryFn: () => api.get('/api/today/season'),
    staleTime: 3_600_000,
  })
  if (isError) return null
  // holds its place while it loads, so the page below does not jump
  if (!data) return <div className="td-season" aria-hidden data-loading />

  const { current, next } = data
  const start = dayOf(current.start)
  const nextStart = dayOf(next.start)
  const last = new Date(nextStart.getFullYear(), nextStart.getMonth(), nextStart.getDate() - 1)
  const day = (d: Date) => d.toLocaleDateString(i18n.language, { day: 'numeric', month: 'short' })
  const month = (d: Date) => d.toLocaleDateString(i18n.language, { month: 'long' })
  const name = (s: Season) => `${t(`explain.match.seasonName.${s.season}`)} ${s.year}`
  // rounded: a day with a clock change is an hour short or long
  const days = Math.max(0, Math.round((nextStart.getTime() - today.getTime()) / DAY))
  const p = Math.min(1, Math.max(0, (today.getTime() - start.getTime()) / (nextStart.getTime() - start.getTime())))
  return (
    <div className="td-season" role="group" aria-label={t('today.season')}>
      <p>
        <strong>{name(current)}</strong>{' '}
        <span>
          {t('today.seasonSpan', {
            from: current.exact ? day(start) : t('today.monthStart', { month: month(start) }),
            to: next.exact ? day(last) : t('today.monthEnd', { month: month(last) }),
          })}
        </span>
      </p>
      <p>
        <strong>{name(next)}</strong>{' '}
        <span>
          {next.exact
            ? new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' }).format(days, 'day')
            : t('today.monthStart', { month: month(nextStart) })}
        </span>
      </p>
      <span aria-hidden className="td-meter" style={{ '--p': p } as CSSProperties}>
        <i />
      </span>
    </div>
  )
}
