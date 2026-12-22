import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Jobs from '../pages/settings/Jobs'
import { api } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }) as never,
}))

// the log stream: the test pushes lines through the last opened source
class FakeSource {
  static last: FakeSource | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor() {
    FakeSource.last = this
  }
  close() {}
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const push = (msg: string) =>
  act(() => FakeSource.last?.onmessage?.({ data: JSON.stringify({ ts: '2026-01-01T00:00:00Z', level: 'info', msg }) }))

describe('the live log pause', () => {
  it('keeps the lines that arrive while paused and shows them on resume', async () => {
    vi.stubGlobal('EventSource', FakeSource)
    vi.spyOn(api, 'get').mockImplementation(async (url: string) =>
      url === '/api/admin/jobs'
        ? ({
            running: [],
            matchQueue: 0,
            watch: { intervalMin: 5, count: 0 },
            logLevel: 'info',
            index: { servers: [] },
            matches: [],
          } as never)
        : ({ paused: [] } as never),
    )
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Jobs />
        </QueryClientProvider>
      </MemoryRouter>,
    )
    await screen.findByRole('log')
    push('first')
    fireEvent.click(screen.getByRole('button', { name: 'settings.jobs.logs.pause' }))
    push('while paused')
    expect(screen.getByRole('log')).not.toHaveTextContent('while paused')
    fireEvent.click(screen.getByRole('button', { name: 'settings.jobs.logs.resume' }))
    expect(screen.getByRole('log')).toHaveTextContent('first')
    expect(screen.getByRole('log')).toHaveTextContent('while paused')
  })
})
