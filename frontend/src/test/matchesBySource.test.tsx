import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import { MatchesPage } from '../pages/settings/Matching'
import { api } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k }) as never,
}))

afterEach(() => vi.restoreAllMocks())

const stat = (source: string) => ({ serverId: 1, name: 'srv', source, total: 1, matched: 1, unmatched: 0, manual: 0 })

describe('the matches of one server and source', () => {
  it('asks the list for that source only', async () => {
    const get = vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url.startsWith('/api/admin/matches'))
        return {
          total: 1,
          entries: [{ folder: '/Show', mediaId: 3, manual: 0, source: 'tmdb:tv', title: 'Show' }],
        } as never
      return { matches: [stat('anilist'), stat('tmdb:tv')] } as never
    })
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/m/1/tmdb:tv']}>
          <Routes>
            <Route path="/m/:server/:source" element={<MatchesPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(await screen.findByRole('button', { name: 'settings.jobs.correct: Show' })).toBeInTheDocument()
    const urls = get.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/matches'))
    expect(urls.length).toBeGreaterThan(0)
    for (const u of urls) expect(u).toContain('serverId=1&source=tmdb%3Atv&')
  })
})
