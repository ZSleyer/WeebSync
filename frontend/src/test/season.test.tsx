import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SeasonBar } from '../pages/today/SeasonBar'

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
