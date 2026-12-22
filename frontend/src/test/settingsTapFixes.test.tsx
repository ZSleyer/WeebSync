import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import { ConfirmProvider } from '../components/confirm'
import { ToastProvider } from '../components/toast'
import Notifications from '../pages/settings/Notifications'
import Servers from '../pages/settings/Servers'
import { MatchesPage } from '../pages/settings/Matching'
import { ApiTokenSection } from '../pages/settings/Security'
import { api } from '../api'
import * as push from '../push'
import * as clipboard from '../clipboard'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o?.q ? `${k}:${o.q}` : k) }) as never,
}))
vi.mock(import('../hooks'), async (importOriginal) => ({
  ...(await importOriginal()),
  useAuth: () => ({ data: { isAdmin: true } }) as never,
}))
// the admin's mail server form guards its edits against leaving
vi.mock('../hooks/useUnsavedGuard', () => ({ UnsavedGuard: () => null }))

afterEach(() => vi.restoreAllMocks())

const qc = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('push toggle', () => {
  it('reports a failed subscribe instead of swallowing it', async () => {
    vi.stubGlobal('Notification', {})
    vi.stubGlobal('PushManager', {})
    Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true })
    vi.spyOn(push, 'pushSupported').mockReturnValue(true)
    vi.spyOn(push, 'pushSubscription').mockResolvedValue(null)
    vi.spyOn(push, 'subscribePush').mockRejectedValue(new Error('push service down'))
    vi.spyOn(api, 'get').mockResolvedValue({ enabled: [], push: [], available: [], freq: '' })
    render(
      <MemoryRouter>
        <QueryClientProvider client={qc()}>
          <ToastProvider>
            <Notifications />
          </ToastProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('switch', { name: /settings.pushEnable/ }))
    expect(await screen.findByText(/common.actionFailed/)).toBeTruthy()
    vi.unstubAllGlobals()
  })
})

describe('API token copy', () => {
  it('says so when the token could not be copied', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ apiTokenSet: false })
    vi.spyOn(api, 'post').mockResolvedValue({ token: 'new-token' })
    vi.spyOn(clipboard, 'copyText').mockResolvedValue(false)
    render(
      <MemoryRouter>
        <QueryClientProvider client={qc()}>
          <ConfirmProvider>
            <ApiTokenSection />
          </ConfirmProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'settings.apiTokenGenerate' }))
    fireEvent.click(await screen.findByRole('button', { name: 'settings.apiTokenCopy' }))
    expect(await screen.findByText('settings.apiTokenCopyFailed')).toBeTruthy()
  })
})

describe('host key on the card', () => {
  it('shows an unreachable host where the check ran', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url: string) =>
      url === '/api/servers'
        ? ([
            {
              id: 1,
              name: 'Seedbox',
              protocol: 'sftp',
              host: 'h.example.com',
              port: 22,
              username: 'u',
              rootPath: '/',
              maxConnections: 3,
              hostKey: 'SHA256:abc',
            },
          ] as never)
        : ([] as never),
    )
    vi.spyOn(api, 'post').mockRejectedValue(new Error('dial tcp: no route to host'))
    render(
      <QueryClientProvider client={qc()}>
        <ConfirmProvider>
          <MemoryRouter>
            <Servers />
          </MemoryRouter>
        </ConfirmProvider>
      </QueryClientProvider>,
    )
    const panel = (await screen.findByText('servers.hostKeys')).closest('article')!
    fireEvent.click(within(panel).getByRole('button', { name: 'servers.test' }))
    await waitFor(() => expect(within(panel).getByText('dial tcp: no route to host')).toBeTruthy())
  })
})

describe('match correction', () => {
  const jobs = {
    matches: [{ serverId: 1, name: 'Seedbox', source: 'tvdb', total: 1, matched: 1, unmatched: 0, manual: 0 }],
  }
  const row = { folder: '/Shows/Demo', mediaId: 7, manual: 0, source: 'tvdb', title: 'Demo' }
  function open(search: Array<unknown>) {
    const get = vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/admin/jobs') return jobs as never
      if (url.startsWith('/api/admin/matches')) return { total: 1, entries: [row] } as never
      if (url.startsWith('/api/tvdb/search')) return search as never
      return [] as never
    })
    const put = vi.spyOn(api, 'put').mockResolvedValue({})
    render(
      <QueryClientProvider client={qc()}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/1/tvdb']}>
            <Routes>
              <Route path=":server/:source" element={<MatchesPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    )
    return { get, put }
  }

  it('searches TVDB for a TVDB row and files the pick under that source', async () => {
    const { get, put } = open([{ id: 99, title: { romaji: 'Demo Show' }, seasonYear: 2020, format: 'TV' }])
    fireEvent.click(await screen.findByRole('button', { name: /settings.jobs.correct/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Demo Show/ }))
    await waitFor(() => expect(put).toHaveBeenCalled())
    expect(get.mock.calls.some(([u]) => String(u).startsWith('/api/tvdb/search?kind=series'))).toBe(true)
    expect(put.mock.calls[0]?.[1]).toEqual({ folder: '/Shows/Demo', mediaId: 99, source: 'tvdb' })
  })

  it('keeps the row source for "no match" and says when a search found nothing', async () => {
    const { put } = open([])
    fireEvent.click(await screen.findByRole('button', { name: /settings.jobs.correct/ }))
    expect(await screen.findByText(/settings.jobs.correctNone/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'settings.jobs.noMatch' }))
    await waitFor(() => expect(put).toHaveBeenCalled())
    expect(put.mock.calls[0]?.[1]).toEqual({ folder: '/Shows/Demo', mediaId: 0, source: 'tvdb' })
  })
})
