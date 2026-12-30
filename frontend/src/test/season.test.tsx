import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Logo from '../components/Logo'
import { SeasonBar } from '../pages/today/SeasonBar'
import { decorOf, hatOn } from '../seasonal'

const get = vi.fn()
vi.mock('../api', () => ({ api: { get: () => get() } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, string>) => [k.split('.').pop(), ...Object.values(o ?? {})].join(' '),
    i18n: { language: 'en-US' },
  }),
}))

const bar = async (now: Date) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SeasonBar now={now.getTime()} />
    </QueryClientProvider>,
  )
  return (await screen.findByRole('group')).textContent
}
const fall = { season: 'FALL', year: 2026, start: '2026-10-01', exact: true }
const winter = { season: 'WINTER', year: 2027, start: '2026-12-31', exact: true }
const spring = { season: 'SPRING', year: 2027, start: '2027-04-01', exact: false }

describe('SeasonBar', () => {
  it('counts the days to the next season, ending this one the day before', async () => {
    get.mockResolvedValue({ current: fall, next: winter })
    const text = await bar(new Date(2026, 10, 10, 23, 30))
    expect(text).toContain('FALL 2026 seasonSpan Oct 1 Dec 30')
    expect(text).toContain('WINTER 2027 in 51 days')
  })

  it('says tomorrow on the eve', async () => {
    get.mockResolvedValue({ current: fall, next: winter })
    expect(await bar(new Date(2026, 11, 30, 8))).toContain('WINTER 2027 tomorrow')
  })

  it('names only the month while the dates are not out', async () => {
    get.mockResolvedValue({ current: winter, next: spring })
    const text = await bar(new Date(2027, 0, 5))
    expect(text).toContain('seasonSpan Dec 31 monthEnd March')
    expect(text).toContain('SPRING 2027 monthStart April')
    expect(text).not.toMatch(/days/)
  })
})

describe('seasonal details', () => {
  afterEach(() => void vi.useRealTimers())

  it('follow the month, with nothing in summer', () => {
    expect(Array.from({ length: 12 }, (_, m) => decorOf(new Date(2027, m, 15)))).toEqual([
      'snow',
      'snow',
      'petals',
      'petals',
      'petals',
      null,
      null,
      null,
      'leaves',
      'leaves',
      'leaves',
      'snow',
    ])
  })

  it('put the hat on the mark from 1 to 26 December only', () => {
    expect(
      [new Date(2026, 10, 30), new Date(2026, 11, 1), new Date(2026, 11, 26), new Date(2026, 11, 27)].map((d) =>
        hatOn(d),
      ),
    ).toEqual([false, true, true, false])
    vi.useFakeTimers({ now: new Date(2026, 11, 24), toFake: ['Date'] })
    expect(render(<Logo play={false} />).container.querySelector('[data-hat]')).not.toBeNull()
    vi.setSystemTime(new Date(2026, 11, 27))
    expect(render(<Logo play={false} />).container.querySelector('[data-hat]')).toBeNull()
  })
})
