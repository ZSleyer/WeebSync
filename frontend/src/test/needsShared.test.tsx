import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { api, type Download, type Watch } from '../api'
import { Needs } from '../pages/today/Needs'

// the toast holds its action back, as the real one does until the line runs out
const held: (() => unknown)[] = []
const said: string[] = []
vi.mock('../components/toast', () => ({
  useToast: () => (o: { message: string; commit?: () => unknown }) => {
    said.push(o.message)
    if (o.commit) held.push(o.commit)
  },
}))
vi.mock('../components/SeriesModal', () => ({ useSeriesModal: () => ({ open: () => {} }) }))
vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () =>
    ({
      t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k),
    }) as never,
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  held.length = 0
  said.length = 0
})

const watch = (extra: Partial<Watch> = {}): Watch =>
  ({
    id: 5,
    serverId: 1,
    remotePath: '/w/Show',
    localPath: '/media/Anime',
    titleOverride: 'Show',
    attention: ['unsorted'],
    unsorted: 2,
    ...extra,
  }) as Watch

const failed = (id: number): Download =>
  ({
    id,
    serverId: 1,
    remotePath: `/a/${id}.mkv`,
    localPath: `/m/${id}.mkv`,
    status: 'error',
    error: 'sftp: connection lost',
    finishedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
  }) as Download

function Where() {
  const l = useLocation()
  return <output data-testid="where">{l.pathname + l.search}</output>
}

function mount(watches: Watch[], downloads: Download[] = []) {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(api, 'get').mockResolvedValue([] as never)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<Needs downloads={downloads} watches={watches} detected={0} loading={false} />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('a need waiting on its undo toast', () => {
  it('stays away on a second list and is stored after the first one unmounted', async () => {
    const first = mount([watch()])
    fireEvent.click(screen.getByRole('button', { name: /^today\.hide: Show/ }))
    expect(screen.queryByText('Show')).toBeNull()
    first.unmount()
    // the full page mounts its own list while the toast is still up
    mount([watch()])
    expect(screen.queryByText('Show')).toBeNull()
    // the toast runs out after the first list is gone
    held.forEach((run) => void run())
    await waitFor(() => expect(localStorage.getItem('weebsync.today.hidden') ?? '').toContain('w-5-unsorted'))
    expect(screen.queryByText('Show')).toBeNull()
  })
})

describe('the "why" row of a watch', () => {
  it('opens the folder of a subfolder watch, not its parent', () => {
    mount([watch({ subfolder: true })])
    fireEvent.click(screen.getByRole('button', { name: /^explain\.why/ }))
    expect(decodeURIComponent(screen.getByTestId('where').textContent!)).toContain('path=media/Anime/Show')
  })

  it('leads a watch whose check failed to a list that still shows it', () => {
    mount([watch({ attention: ['checkFailed'], unsorted: 0 })])
    fireEvent.click(screen.getByRole('button', { name: /^explain\.why/ }))
    expect(screen.getByTestId('where').textContent).toBe('/watches?filter=all')
  })
})

describe('retrying a group', () => {
  it('says when the server skipped some of them', async () => {
    mount([], [failed(1), failed(2), failed(3)])
    vi.spyOn(api, 'post').mockResolvedValue({ affected: 1 } as never)
    fireEvent.click(screen.getByRole('button', { name: /^today\.retryAll/ }))
    held.forEach((run) => void run())
    await waitFor(() => expect(said.some((m) => m.startsWith('dash.bulkPartial'))).toBe(true))
  })
})
