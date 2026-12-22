import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { ToastProvider } from '../components/toast'
import Files from '../pages/Files'
import { SeriesModalProvider } from '../components/SeriesModal'
import { ConfirmProvider } from '../components/confirm'
import { api, type Entry } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }) as never,
}))

const entry = (path: string, isDir: boolean): Entry => ({
  name: path.slice(path.lastIndexOf('/') + 1),
  path,
  isDir,
  size: 1,
  modTime: '2026-09-01T00:00:00Z',
})

// a server whose root folder is /data: its top level is asked for without a
// path and lists /data/...
const remote: Record<string, Entry[]> = {
  '': [entry('/data/Show', true)],
  '/data/Show': [entry('/data/Show/ep01.mkv', false)],
}
const local: Record<string, Entry[]> = { 'WEB/Show': [entry('/WEB/Show/ep01.mkv', false)] }
let scoped = false
const unmatched = [{ entry: entry('/data/Show', true), source: 'anilist' }]

function mount(url: string) {
  vi.spyOn(api, 'get').mockImplementation(async (u: string) => {
    const p = new URLSearchParams(u.split('?')[1] ?? '').get('path') ?? ''
    if (u === '/api/auth/me') return { id: 1, email: 'chisato@da.jp', isAdmin: true }
    if (u === '/api/servers') return [{ id: 1, name: 'srv' }]
    if (u.includes('/catalog/scope')) return { scope: scoped ? 'anime' : '' }
    if (u.includes('/catalog')) return { scope: 'anime', items: p === '' ? unmatched : [] }
    if (u.startsWith('/api/servers/1/browse')) return remote[p] ?? []
    if (u.startsWith('/api/browse/local')) return local[p] ?? []
    return []
  })
  const page = (
    <SeriesModalProvider>
      <Files />
    </SeriesModalProvider>
  )
  const router = createMemoryRouter([{ path: '/files', element: page }], { initialEntries: [url] })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <RouterProvider router={router} />
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  )
  return router
}

const pick = async () => fireEvent.click(await screen.findByRole('button', { name: 'remote.selectItem' }))
const bar = () => screen.findByRole('region', { name: 'remote.selectionBar' })

beforeEach(() => {
  scoped = false
})
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('picking in Files', () => {
  it('picks a folder on the top level of a server with a root folder', async () => {
    mount('/files?server=1')
    await pick()
    expect(within(await bar()).getByText('Show')).toBeInTheDocument()
  })

  it('picks the folder in view, and drops the pick in another folder', async () => {
    const router = mount('/files?server=1&path=data/Show')
    await pick()
    await bar()
    await act(() => router.navigate('/files?server=1'))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'remote.selectionBar' })).toBeNull())
  })

  it('renames the folder in view and moves along to its new name', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    const router = mount('/files?source=local&path=WEB/Show')
    await pick()
    fireEvent.click(await within(await bar()).findByRole('button', { name: 'local.renameItem' }))
    const field = await screen.findByRole('textbox', { name: 'local.renameField' })
    fireEvent.change(field, { target: { value: 'Show 2' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(router.state.location.search).toBe('?source=local&path=WEB%2FShow+2'))
    expect(post).toHaveBeenCalledWith('/api/browse/local/rename', { path: '/WEB/Show', name: 'Show 2' })
  })

  it('offers no ticking of rows for the folder in view, which has none', async () => {
    mount('/files?source=local&path=WEB/Show')
    await pick()
    await within(await bar()).findByRole('button', { name: 'local.renameItem' })
    expect(screen.queryByRole('button', { name: 'files.selectMany' })).toBeNull()
  })

  it('goes up once the folder in view is deleted', async () => {
    vi.spyOn(api, 'del').mockResolvedValue({})
    const router = mount('/files?source=local&path=WEB/Show')
    await pick()
    fireEvent.click((await screen.findAllByRole('button', { name: 'local.deleteItem' }))[0])
    fireEvent.click(await screen.findByRole('button', { name: 'files.deleteForever' }))
    await waitFor(() => expect(router.state.location.search).toBe('?source=local&path=WEB'))
  })

  it('shows the files of a catalog folder that holds nothing else', async () => {
    scoped = true
    mount('/files?server=1&path=data/Show')
    fireEvent.click(await screen.findByRole('button', { name: 'remote.showFiles' }))
    expect(await screen.findByText('ep01.mkv')).toBeInTheDocument()
  })

  it('opens a folder without a match by its name', async () => {
    scoped = true
    const router = mount('/files?server=1')
    fireEvent.click(await screen.findByRole('button', { name: 'Show' }))
    await waitFor(() => expect(router.state.location.search).toBe('?server=1&path=data%2FShow'))
  })
})
