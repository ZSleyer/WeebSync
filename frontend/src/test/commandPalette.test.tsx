import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CalendarDays, LayoutDashboard } from 'lucide-react'
import CommandPalette, { groupHits } from '../components/CommandPalette'
import { SeriesModalProvider } from '../components/SeriesModal'
import { api } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k }) as never,
}))

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

const PAGES = [
  { to: '/', key: 'nav.dashboard', icon: LayoutDashboard },
  { to: '/calendar', key: 'nav.calendar', icon: CalendarDays },
  // the rules page is a page entry of the shell, not a settings section
  { to: '/rules', key: 'settings.nav.rules', icon: CalendarDays },
]

function FilesProbe() {
  const { search } = useLocation()
  return <p>files {search}</p>
}

function PathProbe() {
  const { pathname } = useLocation()
  return <p>at {pathname}</p>
}

function Harness() {
  const [open, setOpen] = useState(false)
  return <CommandPalette pages={PAGES} open={open} onOpenChange={setOpen} />
}

const app = (isAdmin = false, searchFails = false) => {
  vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/auth/me') return { email: 'a@b.c', isAdmin }
    if (url === '/api/watches') return []
    if (url === '/api/servers') return [{ id: 3, name: 'seedbox', color: 'violet' }]
    if (searchFails && url.startsWith('/api/search')) throw new Error('offline')
    if (url.startsWith('/api/search?q=frieren'))
      return {
        results: [
          { serverId: 3, serverName: 'seedbox', path: '/anime/Frieren/ep1.mkv', name: 'ep1.mkv', isDir: false },
          { serverId: 0, path: '/media/Frieren', name: 'Frieren', isDir: true },
        ],
      }
    return {}
  })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <SeriesModalProvider>
          <Harness />
          <Routes>
            <Route path="/" element={<p>home</p>} />
            <Route path="/calendar" element={<p>calendar page</p>} />
            <Route path="/settings/*" element={<p>settings page</p>} />
            <Route path="/files" element={<FilesProbe />} />
            <Route path="/discover/*" element={<PathProbe />} />
            <Route path="/rules" element={<PathProbe />} />
          </Routes>
        </SeriesModalProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('CommandPalette', () => {
  it('opens on Ctrl+K and goes where Enter points', async () => {
    app()
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const field = await screen.findByRole('combobox')
    fireEvent.change(field, { target: { value: 'calendar' } })
    expect(screen.getByRole('option', { name: /nav\.calendar/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await screen.findByText('calendar page')).toBeInTheDocument()
    // and remembers it for the empty field next time
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await screen.findByRole('combobox')
    expect(screen.getByRole('option', { name: /nav\.calendar/ })).toBeInTheDocument()
  })

  it('does not take Enter that confirms an IME candidate for a command', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const field = await screen.findByRole('combobox')
    fireEvent.change(field, { target: { value: 'calendar' } })
    // composing (isComposing) and the keyCode 229 variant where isComposing is already false
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
    expect(screen.queryByText('calendar page')).toBeNull()
    expect(screen.getByRole('combobox')).toBeInTheDocument()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await screen.findByText('calendar page')).toBeInTheDocument()
  })

  it('says when the file search failed instead of "nothing found"', async () => {
    app(false, true)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'zzzzqq' } })
    expect(await screen.findByText('palette.searchFailed')).toBeInTheDocument()
    expect(screen.queryByText('palette.none')).toBeNull()
  })

  it('lists a settings panel only for whoever may open its section', async () => {
    app(false)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'settings.plex' } })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('option', { name: /settings\.plex/ })).toBeNull()
  })

  it('lists the panel for an admin', async () => {
    app(true)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'settings.plex' } })
    expect(await screen.findByRole('option', { name: /settings\.plex/ })).toBeInTheDocument()
  })

  it('finds files in the server indexes and the local library, and opens their folder', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'frieren' } })
    // a file opens the folder it lies in, on its own server
    fireEvent.click(await screen.findByRole('option', { name: /ep1\.mkv.*seedbox/ }))
    expect(await screen.findByText('files ?server=3&path=anime%2FFrieren')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'frieren' } })
    fireEvent.click(await screen.findByRole('option', { name: /Frieren.*palette\.local/ }))
    expect(await screen.findByText('files ?source=local&path=media%2FFrieren')).toBeInTheDocument()
  })

  it('offers what there is to discover on an empty field', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await screen.findByRole('combobox')
    expect(screen.getByText('palette.discover')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /suggestions\.tabWatchlist/ }))
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(await screen.findByText('at /discover/merkliste')).toBeInTheDocument()
  })

  it('keeps a recent section from before Entdecken moved to /discover', async () => {
    localStorage.setItem('weebsync.palette.recent', JSON.stringify(['/suggestions/upgrades']))
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await screen.findByRole('combobox')
    expect(screen.getByText('palette.recent')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('option', { name: /suggestions\.tabUpgrades/ })[0])
    expect(await screen.findByText('at /discover/upgrades')).toBeInTheDocument()
  })

  it('lists the main pages while the field is empty, before the Discover sections', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await screen.findByRole('combobox')
    const pages = await screen.findByText('palette.groups.pages')
    const discover = screen.getByText('palette.discover')
    expect(pages.compareDocumentPosition(discover) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('option', { name: /calendar/ })).toBeInTheDocument()
  })

  it('leads to the rules page of their own', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'settings.nav.rules' } })
    fireEvent.click(await screen.findByRole('option', { name: /settings\.nav\.rules/ }))
    expect(await screen.findByText('at /rules')).toBeInTheDocument()
  })

  it('forgets a recent entry, by its button or by Delete', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'calendar' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    await screen.findByText('calendar page')
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await screen.findByRole('combobox')
    fireEvent.click(screen.getByRole('button', { name: 'palette.forget' }))
    expect(screen.queryByText('palette.recent')).toBeNull()
    expect(JSON.parse(localStorage.getItem('weebsync.palette.recent') ?? '[]')).toEqual([])
  })

  it('groups typed hits by kind, pages first, the series under their own heading', async () => {
    app()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'nav' } })
    const pages = await screen.findByText('palette.groups.pages')
    const settings = screen.getByText('palette.groups.settings')
    expect(pages.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('groupHits', () => {
  const e = (group: 'pages' | 'series' | 'settings', label: string) => ({ group, label })
  it('keeps the group order and puts a match at the start first inside a group', () => {
    const hits = groupHits(
      [e('settings', 'Plex'), e('series', 'One Piece'), e('pages', 'Kalender'), e('series', 'Piece of Cake')],
      'piece',
    )
    expect(hits.map((h) => h.label)).toEqual(['Piece of Cake', 'One Piece'])
  })
  it('caps the series at six', () => {
    const many = Array.from({ length: 9 }, (_, i) => e('series', `Show ${i}`))
    expect(groupHits(many, 'show')).toHaveLength(6)
  })

  it("navigates only after the palette's own history step has landed", async () => {
    app()
    // a back() that never lands on its own, so the order is ours to drive
    vi.spyOn(history, 'back').mockImplementation(() => {})
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const field = await screen.findByRole('combobox')
    expect(history.state?.wsDialog).toBeTruthy()
    fireEvent.change(field, { target: { value: 'calendar' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(screen.queryByText('calendar page')).toBeNull()
    history.replaceState(null, '')
    window.dispatchEvent(new PopStateEvent('popstate'))
    // under the 400 ms fallback, so only the popstate path can pass this
    expect(await screen.findByText('calendar page', {}, { timeout: 300 })).toBeInTheDocument()
  })

  it("opens a file hit's folder only after the palette's history step has landed", async () => {
    app()
    vi.spyOn(history, 'back').mockImplementation(() => {})
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'frieren' } })
    fireEvent.click(await screen.findByRole('option', { name: /ep1\.mkv.*seedbox/ }))
    expect(screen.queryByText(/^files /)).toBeNull()
    history.replaceState(null, '')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(await screen.findByText('files ?server=3&path=anime%2FFrieren', {}, { timeout: 300 })).toBeInTheDocument()
  })
})
