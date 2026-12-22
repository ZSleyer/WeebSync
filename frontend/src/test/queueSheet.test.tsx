import { cloneElement, type ReactElement } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { api, type Download } from '../api'
import { QueueManager } from '../components/QueueManager'
import { TransfersCtx, useTransfers } from '../components/transfers'
import { TransfersProvider } from '../components/TransferSheet'

const said: string[] = []
vi.mock('../components/toast', () => ({
  useToast: () => (o: { message: string }) => void said.push(o.message),
  useFailToast: () => () => void said.push('failed'),
}))
vi.mock('../components/confirm', () => ({ useConfirm: () => async () => true }))
vi.mock('../components/SeriesModal', () => ({ useSeriesModal: () => ({ open: () => {} }) }))
vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () =>
    ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k) }) as never,
  Trans: (({ components }: { components: { go: ReactElement } }) => cloneElement(components.go, {}, 'go')) as never,
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  said.length = 0
  window.history.replaceState(null, '', '/')
})

const dl = (id: number, status: Download['status']): Download =>
  ({
    id,
    userId: 1,
    serverId: 1,
    remotePath: `/a/Show ${id}.mkv`,
    localPath: `/media/Show/Show ${id}.mkv`,
    size: 1000,
    transferred: 0,
    status,
    rateLimit: 0,
    queuePos: id,
    createdAt: '',
    finishedAt: status === 'done' || status === 'error' ? '2026-10-14 10:00:00' : undefined,
  }) as Download

// the transfers sheet the queue sits in: it can close
const ctx = { open: () => {}, close: vi.fn(), shown: true }

function Where() {
  const l = useLocation()
  return <output data-testid="where">{l.pathname + l.search}</output>
}

// a phone: no media query matches, so the queue is not wide, and the
// transfers sheet is what it sits in (it can close)
function mount(downloads: Download[], url = '/', part: 'queue' | 'history' = 'queue') {
  const close = vi.fn()
  window.history.replaceState(null, '', url)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(api, 'get').mockImplementation((u: string) =>
    Promise.resolve((u === '/api/downloads' ? downloads : u === '/api/downloads/meta' ? { items: {} } : []) as never),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(['downloads'], downloads)
  ctx.close = close
  const view = render(
    <QueryClientProvider client={qc}>
      <TransfersCtx.Provider value={ctx}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="*" element={<QueueManager part={part} />} />
          </Routes>
          <Where />
        </MemoryRouter>
      </TransfersCtx.Provider>
    </QueryClientProvider>,
  )
  return { qc, close, ...view }
}

describe('the queue inside the transfers sheet', () => {
  it('shows its selection bar in the sheet and offers only what the rows can take', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ affected: 2 } as never)
    mount([dl(1, 'running'), dl(2, 'queued'), dl(3, 'done'), dl(4, 'error')])
    for (const box of screen.getAllByRole('checkbox', { name: /^dash\.select:/ })) fireEvent.click(box)
    const bar = await screen.findByRole('toolbar', { name: 'dash.selectionActions' })
    expect(within(bar).queryByRole('button', { name: 'dash.resume' })).toBeNull()
    fireEvent.click(within(bar).getByRole('button', { name: 'dash.pause' }))
    await waitFor(() => expect(post).toHaveBeenCalled())
    expect(post.mock.calls[0][1]).toMatchObject({ action: 'pause' })
    expect((post.mock.calls[0][1] as { ids: number[] }).ids.sort()).toEqual([1, 2])
    // two asked, two done: no shortfall line
    expect(said).toEqual([])
  })

  it('names the shortfall when the server changed fewer rows than asked', async () => {
    vi.spyOn(api, 'post').mockResolvedValue({ affected: 1 } as never)
    mount([dl(1, 'running'), dl(2, 'queued')])
    for (const box of screen.getAllByRole('checkbox', { name: /^dash\.select:/ })) fireEvent.click(box)
    const bar = await screen.findByRole('toolbar', { name: 'dash.selectionActions' })
    fireEvent.click(within(bar).getByRole('button', { name: 'dash.cancel' }))
    await waitFor(() => expect(said.some((m) => m.startsWith('dash.bulkPartial'))).toBe(true))
  })

  it('keeps the search field while a filter has emptied the queue', () => {
    mount([dl(1, 'running')], '/?tq=zzz')
    expect(screen.getByText('dash.noMatches')).toBeTruthy()
    expect(screen.getByRole('searchbox', { name: 'dash.search' })).toBeTruthy()
  })

  it('lets a two-chip status filter be cleared from the select', async () => {
    mount([dl(3, 'done'), dl(4, 'error')], '/?ts=done,error', 'history')
    const select = screen.getByRole('combobox', { name: 'dash.filterStatus' })
    // the trigger names the two chips instead of claiming "All"
    expect(select.textContent).toContain('status.done, status.error')
    fireEvent.click(select)
    fireEvent.click(await screen.findByRole('option', { name: 'dash.filterAll' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).not.toContain('ts='))
  })

  it('leaves the sheet before following a link out of the queue', async () => {
    const { close } = mount([])
    fireEvent.click(screen.getByRole('link', { name: 'go' }))
    expect(close).toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('where').textContent).toContain('/files'))
  })

  it('reports a refused reorder', async () => {
    vi.spyOn(api, 'post').mockRejectedValue(new Error('conflict'))
    mount([dl(1, 'running'), dl(2, 'queued'), dl(3, 'queued')])
    const handle = screen.getAllByRole('button', { name: /dash\.reorder/ })[1]
    handle.focus()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    await waitFor(() => expect(said).toContain('failed'))
  })
})

function Opener() {
  const { open } = useTransfers()
  return (
    <>
      <button onClick={() => open()}>open</button>
      <button onClick={() => open('history')}>open history</button>
    </>
  )
}

describe('the transfers sheet', () => {
  const sheet = () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const rows = [dl(1, 'queued'), dl(2, 'done')]
    vi.spyOn(api, 'get').mockImplementation((u: string) =>
      Promise.resolve((u === '/api/downloads/meta' ? { items: {} } : u === '/api/downloads' ? rows : []) as never),
    )
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TransfersProvider>
            <Opener />
          </TransfersProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }

  it('manages the queue in place of the plain rows, never beside them', async () => {
    sheet()
    fireEvent.click(screen.getByText('open'))
    const manage = await screen.findByRole('button', { name: 'live.manage' })
    expect(screen.getAllByText(/Show 1/)).toHaveLength(1)
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(manage)
    expect(screen.getAllByRole('checkbox', { name: /^dash\.select:/ })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^dash\.pause: / })).toBeNull()
    expect(screen.queryByText(/Show 2/)).toBeNull()
  })

  it('opens on the finished downloads when asked for them', async () => {
    sheet()
    fireEvent.click(screen.getByText('open history'))
    expect(await screen.findAllByText(/Show 2/)).not.toHaveLength(0)
    expect(screen.queryByText(/Show 1/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^live\.active/ }))
    expect(await screen.findAllByText(/Show 1/)).not.toHaveLength(0)
  })
})
