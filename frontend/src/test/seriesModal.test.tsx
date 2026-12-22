import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  BrowserRouter,
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  Link,
  useNavigate,
} from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import {
  SeriesCardView,
  SeriesModalProvider,
  TITLE_PATH,
  useSeriesModal,
  type SeriesTarget,
} from '../components/SeriesModal'
import { api, type Media, type Watch } from '../api'

// keys instead of strings, with the name interpolated where a label carries one
vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () =>
    ({
      t: (k: string, o?: Record<string, unknown>) => (o?.name ? `${k}:${o.name}` : k),
      i18n: { language: 'de' },
    }) as never,
}))

const media = {
  id: 7,
  title: { romaji: 'Frieren', english: 'Frieren' },
  coverImage: { large: '/c.jpg' },
  bannerImage: '',
  episodes: 28,
  seasonYear: 2023,
  format: 'TV',
  status: 'FINISHED',
  averageScore: 90,
  genres: ['Adventure'],
  description: 'Eine Elfe.',
} as Media
const sequel = { id: 8, title: { romaji: 'Frieren 2' }, coverImage: { large: '/d.jpg' }, seasonYear: 2026 } as Media
const watch = (id: number): Watch =>
  ({
    id,
    serverName: 'srv',
    remotePath: `/x/Frieren${id}`,
    localPath: '/media',
    mediaSource: 'anilist',
    media,
    localFiles: 10,
    active: 0,
    complete: false,
    lastResult: '',
    lastUploading: 0,
    lastQueued: 0,
    nextCheck: 0,
    lastCheck: '',
    langWaiting: 0,
    waiting: false,
  }) as unknown as Watch

let target: SeriesTarget = { id: 7, media }
// a page as the catalog is one: it owns a form and shows it inside the card
// when the card's action asks for it
let formClosed = 0
function Opener() {
  const { open } = useSeriesModal()
  const [form, setForm] = useState(false)
  const back = useNavigate()
  return (
    <>
      <button onClick={() => open(target)}>öffnen</button>
      <button
        onClick={() =>
          open({
            ...target,
            actions: [{ key: 'sync', label: 'Jetzt syncen', primary: true, onClick: () => setForm(true) }],
          })
        }
      >
        mit Formular
      </button>
      <Link to="/elsewhere">weg</Link>
      <button onClick={() => back(-1)}>zurück</button>
      {form && (
        <SeriesCardView
          title="Sync-Formular"
          onClose={() => {
            formClosed++
            setForm(false)
          }}
        >
          {(v) => (
            <div className={`dialog-body ${v.className}`}>
              <p>Formularinhalt</p>
            </div>
          )}
        </SeriesCardView>
      )}
    </>
  )
}

function app(at = '/') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <SeriesModalProvider>
          <Routes>
            <Route path="/" element={<Opener />} />
            <Route path={TITLE_PATH} element={<Opener />} />
            <Route path="/elsewhere" element={<p>anderswo</p>} />
          </Routes>
        </SeriesModalProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

// routes the card's requests: the watch list, the extras, the reviews, a
// related record
function serve({
  watches = [] as Watch[],
  extras = undefined as unknown,
  reviews = { reviews: [] },
  episodes = [] as unknown[],
  files = [] as unknown[],
  probe = undefined as unknown,
} = {}) {
  return vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url.startsWith('/api/watches/') && url.endsWith('/episodes')) return { episodes }
    if (url.startsWith('/api/browse/local')) return url.includes('Season') ? [] : files
    if (url.startsWith('/api/play/info') && probe) return probe
    if (url === '/api/watches') return watches
    if (url.startsWith('/api/media/extras')) {
      if (extras === undefined) throw new Error('502 down')
      return extras
    }
    if (url.startsWith('/api/media/reviews')) return reviews
    if (url === '/api/anilist/media/8') return { ...sequel, description: 'Teil zwei.' }
    if (url === '/api/anilist/media/7') return media
    if (url.startsWith('/api/watches/') && url.endsWith('/episodes')) return { episodes: [] }
    if (url.startsWith('/api/browse/local')) return []
    throw new Error('unexpected ' + url)
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  target = { id: 7, media }
})

describe('series page without a record', () => {
  it('says so and offers a retry when the title cannot be fetched', async () => {
    let fail = true
    vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/watches') return []
      if (url === '/api/anilist/media/9') {
        if (fail) throw new Error('429')
        return { ...media, id: 9, description: 'Geladen.' }
      }
      if (url.startsWith('/api/media/extras')) throw new Error('502 down')
      if (url.startsWith('/api/media/reviews')) return { reviews: [] }
      return []
    })
    target = { id: 9 }
    app()
    fireEvent.click(screen.getByRole('button', { name: 'öffnen' }))
    const retry = await screen.findByRole('button', { name: 'thread.retry' })
    expect(retry.closest('[role="status"]')).toHaveTextContent('series.unavailable')
    // no record, no title hint: the page still has a name
    expect(screen.getByRole('dialog', { name: 'series.untitled' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('series.untitled')
    fail = false
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Geladen.'))
    expect(screen.queryByRole('button', { name: 'thread.retry' })).toBeNull()
  })

  it('does not claim a related title has no description when its fetch failed', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/watches') return []
      if (url === '/api/anilist/media/8') throw new Error('429')
      if (url.startsWith('/api/media/extras')) throw new Error('502 down')
      if (url.startsWith('/api/media/reviews')) return { reviews: [] }
      return []
    })
    target = { id: 8, media: sequel }
    app()
    fireEvent.click(screen.getByRole('button', { name: 'öffnen' }))
    const page = await screen.findByRole('dialog')
    await waitFor(() => expect(page).toHaveTextContent('series.unavailable'))
    expect(page).not.toHaveTextContent('series.noDesc')
  })
})

describe('series page banner', () => {
  const banner = () => document.querySelector<HTMLImageElement>('.ws-d-banner img')
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'öffnen' }))

  it('keeps the AniList banner and never asks for a backdrop', async () => {
    const get = serve()
    target = { id: 7, media: { ...media, bannerImage: '/anilist-banner.jpg' } as Media }
    app()
    open()
    await waitFor(() => expect(banner()?.getAttribute('src')).toBe('/anilist-banner.jpg'))
    expect(get.mock.calls.some(([u]) => String(u).startsWith('/api/media/backdrop'))).toBe(false)
  })

  it('does without art when the backdrop answers 502, and asks again on the next visit', async () => {
    const base = serve()
    let status = 502
    base.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/media/backdrop')) {
        if (status === 502) throw new Error('502 bad gateway')
        return { url: '/tmdb-backdrop.jpg', large: '' }
      }
      if (url === '/api/watches') return []
      if (url === '/api/anilist/media/7') return media
      if (url.startsWith('/api/media/reviews')) return { reviews: [] }
      if (url.startsWith('/api/media/extras')) throw new Error('502 down')
      return []
    })
    app()
    open()
    const page = await screen.findByRole('dialog')
    await waitFor(() => expect(base.mock.calls.some(([u]) => String(u).startsWith('/api/media/backdrop'))).toBe(true))
    expect(page).toHaveTextContent('Frieren')
    expect(banner()).toBeNull()
    fireEvent.keyDown(page, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // an error is no data: the 24 h staleTime must not hold the failure
    status = 200
    // the page leaves through the history: let that settle before the next visit
    await act(async () => new Promise((r) => setTimeout(r, 300)))
    open()
    await screen.findByRole('dialog')
    await waitFor(() => expect(banner()?.getAttribute('src')).toBe('/tmdb-backdrop.jpg'))
    expect(base.mock.calls.filter(([u]) => String(u).startsWith('/api/media/backdrop'))).toHaveLength(2)
  })
})

// An IntersectionObserver the test drives: jsdom has none, and the card then
// loads everything at once - which is what the other tests rely on.
class FakeIO {
  static all: FakeIO[] = []
  els = new Set<Element>()
  cb: IntersectionObserverCallback
  opts: IntersectionObserverInit
  constructor(cb: IntersectionObserverCallback, opts: IntersectionObserverInit = {}) {
    this.cb = cb
    this.opts = opts
    FakeIO.all.push(this)
  }
  observe(el: Element) {
    this.els.add(el)
  }
  unobserve(el: Element) {
    this.els.delete(el)
  }
  disconnect() {
    this.els.clear()
  }
  fire(el: Element, isIntersecting: boolean) {
    act(() => this.cb([{ target: el, isIntersecting } as IntersectionObserverEntry], this as never))
  }
}
const observers = () => {
  const live = FakeIO.all.filter((o) => o.els.size > 0)
  return {
    spy: live.find((o) => o.opts.rootMargin?.includes('-55%'))!,
    ahead: live.find((o) => o.opts.rootMargin?.endsWith('100% 0px'))!,
  }
}

// the series page's section by its jump link: the section ids come from useId
const sectionOf = (name: string) =>
  document.getElementById(screen.getByRole('link', { name }).getAttribute('href')!.slice(1))!

// the real history: the router keeps its step counter in history.state.idx
let legacy = false // the old way: close, then go at once
function FilesRow() {
  const series = useSeriesModal()
  const go = useNavigate()
  return (
    <button
      onClick={() => {
        if (legacy) {
          series.close()
          go('/elsewhere')
        } else series.close(() => go('/elsewhere'))
      }}
    >
      Dateien
    </button>
  )
}
function browserApp() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <SeriesModalProvider>
          <Routes>
            <Route
              path="/"
              element={
                <>
                  <Opener />
                  <FilesRow />
                </>
              }
            />
            <Route path="/elsewhere" element={<p>anderswo</p>} />
          </Routes>
        </SeriesModalProvider>
      </BrowserRouter>
    </QueryClientProvider>,
  )
}
const idx = () => (history.state as { idx?: number } | null)?.idx
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 200))
  })
async function landsOnTarget(base: number | undefined) {
  await waitFor(() => expect(screen.getByText('anderswo')).toBeInTheDocument())
  await settle()
  expect(screen.getByText('anderswo')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(idx()).toBe((base ?? 0) + 1)
  act(() => history.back())
  await waitFor(() => expect(screen.getByText('öffnen')).toBeInTheDocument())
  await settle()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(idx()).toBe(base)
}

describe('close then go (real history)', () => {
  afterEach(() => {
    legacy = false
    history.replaceState(null, '', '/')
  })

  it('leaves a plain card for the target in one step', async () => {
    serve()
    browserApp()
    const base = idx()
    fireEvent.click(screen.getByText('öffnen'))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByText('Dateien'))
    await landsOnTarget(base)
    expect(location.pathname).toBe('/')
  })

  it('leaves a card with a related title opened on top', async () => {
    serve({
      extras: {
        relations: [{ relationType: 'SEQUEL', node: sequel }],
        recommendations: [],
        characters: [],
        links: [],
        threads: [],
      },
    })
    browserApp()
    const base = idx()
    fireEvent.click(screen.getByText('öffnen'))
    fireEvent.click(await screen.findByRole('button', { name: /Frieren 2/ }))
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Frieren 2'))
    expect(idx()).toBe((base ?? 0) + 2)
    fireEvent.click(screen.getByText('Dateien'))
    await landsOnTarget(base)
    expect(location.pathname).toBe('/')
  })

  it('leaves a card with a form open in it', async () => {
    serve()
    browserApp()
    const base = idx()
    fireEvent.click(screen.getByText('mit Formular'))
    fireEvent.click(await screen.findByRole('button', { name: 'Jetzt syncen' }))
    await screen.findByText('Formularinhalt')
    expect(idx()).toBe((base ?? 0) + 2)
    fireEvent.click(screen.getByText('Dateien'))
    await landsOnTarget(base)
    expect(location.pathname).toBe('/')
  })

  it('does not step over a page the location already moved to', async () => {
    serve()
    browserApp()
    const base = idx()
    fireEvent.click(screen.getByText('öffnen'))
    await screen.findByRole('dialog')
    // a link followed within the frame of the close: the step back must not
    // run over it, and the target of the close is no longer wanted
    fireEvent.click(screen.getByText('Dateien'))
    fireEvent.click(screen.getByText('weg'))
    await settle()
    expect(screen.getByText('anderswo')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(idx()).toBe((base ?? 0) + 2)
  })
})

describe('SeriesModalProvider', () => {
  it('opens the one series page with the record and the caller rows', async () => {
    serve()
    target = { id: 7, media, extra: <p>Versionen: 2</p> }
    app()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByText('öffnen'))
    const page = screen.getByRole('dialog', { name: 'Frieren' })
    expect(page).toHaveTextContent('Frieren')
    // the first frame is the head alone, the overview follows
    expect(page).not.toHaveTextContent('Eine Elfe.')
    await waitFor(() => expect(page).toHaveTextContent('Eine Elfe.'))
    expect(page).toHaveTextContent('Versionen: 2')
  })

  it('closes when the route changes', () => {
    serve()
    app()
    fireEvent.click(screen.getByText('öffnen'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByText('weg'))
    expect(screen.getByText('anderswo')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('covers the content column, non-modal, hides the page under it and gives focus back', async () => {
    serve()
    app()
    const opener = screen.getByText('öffnen')
    opener.focus()
    fireEvent.click(opener)
    const page = screen.getByRole('dialog', { name: 'Frieren' })
    // no modal: no <dialog>, no scrim; the sidebar and tab bar stay usable
    expect(document.querySelector('dialog')).toBeNull()
    expect(page).toHaveAttribute('aria-modal', 'false')
    // a frame after the commit, not inside the opening commit
    await waitFor(() => expect(page).toHaveFocus())
    // the shell hides <main> while this is set
    expect(document.documentElement.dataset.overlay).toBe('series')

    // the next cover swaps what the page holds
    target = { id: 8, media: { ...sequel, description: 'Teil zwei.' } }
    opener.focus()
    fireEvent.click(opener)
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Teil zwei.'))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    // Escape from inside goes back, out of the page, and focus returns
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.documentElement.dataset.overlay).toBeUndefined()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it('lists the episodes of every watch, the lead first, the others in the aside', async () => {
    serve({ watches: [watch(1), watch(2), { ...watch(3), media: { ...media, id: 99 } }] })
    target = { id: 7, media, watchId: 2 }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const link = await screen.findByRole('link', { name: /series.tab.episodes/ })
    const section = sectionOf('series.tab.episodes')
    // the watch the caller came from leads
    await waitFor(() =>
      expect(
        within(section)
          .getAllByRole('heading', { level: 2 })
          .map((h) => h.textContent),
      ).toEqual(['Frieren2', 'Frieren1']),
    )
    expect(screen.getByRole('region', { name: 'series.moreWatches' })).toHaveTextContent('/x/Frieren1')
    // the page stays at its title: the episodes are not jumped to
    expect(link).not.toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('link', { name: /series.tab.overview/ })).toHaveAttribute('aria-current', 'true')
  })

  it('says where the auto-sync stands in one sentence and offers the missing episodes', async () => {
    serve({
      watches: [
        {
          ...watch(1),
          missing: [
            { s: 1, e: 4 },
            { s: 1, e: 5 },
          ],
          nextAiringAt: 1_900_000_000,
          nextEpisode: 12,
        } as Watch,
      ],
    })
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const sync = await screen.findByRole('region', { name: 'series.sync.label' })
    expect(within(sync).getByText('series.sync.gaps')).toBeInTheDocument()
    // one check control: the header's, which says what it will load
    expect(screen.getAllByRole('button', { name: 'series.sync.load' })).toHaveLength(1)
  })

  it('has no episodes section without a watch or files and says so when the source is down', async () => {
    serve({ watches: [] })
    app()
    fireEvent.click(screen.getByText('öffnen'))
    expect(screen.queryByRole('link', { name: /series.tab.episodes/ })).toBeNull()
    // one page: cast, similar and community stand under the overview
    const cast = sectionOf('series.tab.cast')
    await waitFor(() => expect(within(cast).getByRole('status')).toHaveTextContent('series.unavailable'))
    expect(within(cast).queryByText('app.loading')).toBeNull()
  })

  it('marks the section in view and jumps to a section from the row', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIO)
    const get = serve({
      extras: {
        relations: [],
        recommendations: [],
        characters: [{ name: 'Fern', voiceActor: 'Kana Ichinose', role: 'MAIN' }],
        links: [],
        threads: [],
      },
    })
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const link = (name: string) => screen.getByRole('link', { name })
    expect(link('series.tab.overview')).toHaveAttribute('aria-current', 'true')
    // the lazy sections wait until they come near
    const extrasAsked = () => get.mock.calls.some(([u]) => u.startsWith('/api/media/extras'))
    expect(extrasAsked()).toBe(false)
    // the observers read sizes, so they are set up a frame after the commit
    await waitFor(() => expect(observers().ahead).toBeDefined())
    const { spy, ahead } = observers()
    ahead.fire(sectionOf('series.tab.cast'), true)
    expect(await screen.findByText('Fern')).toBeInTheDocument()
    expect(screen.getByText('series.role.MAIN')).toBeInTheDocument()
    expect(extrasAsked()).toBe(true)

    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockReturnValue(400)
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(5000)
    spy.fire(sectionOf('series.tab.overview'), false)
    spy.fire(sectionOf('series.tab.cast'), true)
    expect(link('series.tab.cast')).toHaveAttribute('aria-current', 'true')
    expect(link('series.tab.overview')).not.toHaveAttribute('aria-current')

    // a jump marks its target and takes the focus there
    fireEvent.click(link('series.tab.community'))
    expect(link('series.tab.community')).toHaveAttribute('aria-current', 'true')
    expect(sectionOf('series.tab.community')).toHaveFocus()
  })

  it('opens a related title on top, says where it came from and finds its way back', async () => {
    serve({
      extras: {
        relations: [{ relationType: 'SEQUEL', node: sequel }],
        recommendations: [{ ...sequel, id: 9, title: { romaji: 'Dungeon Meshi' }, rating: 412 }],
        characters: [],
        links: [],
        threads: [],
      },
    })
    app()
    fireEvent.click(screen.getByText('öffnen'))
    // the vote count of a recommendation
    expect(await screen.findByText(/\+412/)).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /Frieren 2/ }))
    const page = screen.getByRole('dialog')
    expect(page).toHaveTextContent('Frieren 2')
    expect(page).toHaveTextContent('series.from')
    // the trimmed node is completed by a fetch of the record
    await waitFor(() => expect(page).toHaveTextContent('Teil zwei.'))
    fireEvent.click(screen.getByRole('button', { name: 'series.backLabel' }))
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Eine Elfe.'))
  })

  it('puts the caller actions in the hero, the rare ones behind the menu, and no close button', () => {
    serve()
    const sync = vi.fn()
    const files = vi.fn()
    target = {
      id: 7,
      media,
      actions: [
        { key: 'files', label: 'Dateien zeigen', more: true, onClick: files },
        { key: 'sync', label: 'Jetzt syncen', primary: true, onClick: sync },
        { key: 'watch', label: 'Auto-Sync', onClick: () => {} },
      ],
    }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const acts = screen.getByRole('dialog').querySelector<HTMLElement>('.ws-d-acts')!
    const buttons = within(acts).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['Jetzt syncen', 'Auto-Sync', ''])
    expect(screen.queryByRole('button', { name: 'common.close' })).toBeNull()
    fireEvent.click(within(acts).getByRole('button', { name: 'Jetzt syncen' }))
    expect(sync).toHaveBeenCalledTimes(1)
    fireEvent.click(within(acts).getByRole('button', { name: 'series.moreActions:Frieren' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Dateien zeigen' }))
    expect(files).toHaveBeenCalledTimes(1)
  })

  it('offers checking and editing a watch of the title, back leaves', async () => {
    serve({ watches: [{ ...watch(1), serverId: 1 } as Watch] })
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    target = { id: 7, media, watchId: 1 }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const acts = await waitFor(() => {
      const a = screen.getByRole('dialog').querySelector<HTMLElement>('.ws-d-acts')!
      expect(within(a).getByRole('button', { name: /servers.edit/ })).toBeInTheDocument()
      return a
    })
    fireEvent.click(within(acts).getByRole('button', { name: /watch.checkNow/ }))
    expect(post).toHaveBeenCalledWith('/api/watches/1/check?wait=1')
    fireEvent.click(screen.getByRole('button', { name: 'series.backLabel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('slides a page form in inside the page and comes back to it', async () => {
    serve()
    formClosed = 0
    app()
    fireEvent.click(screen.getByText('mit Formular'))
    screen.getByRole('button', { name: 'Jetzt syncen' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt syncen' }))
    // one page, now holding the form instead of the sections
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const page = screen.getByRole('dialog')
    expect(within(page).getByRole('heading', { name: 'Sync-Formular' })).toBeInTheDocument()
    expect(within(page).queryByRole('navigation', { name: 'series.sectionsLabel' })).toBeNull()
    expect(screen.getByRole('button', { name: 'watch.backToCard' })).toHaveFocus()

    // back: the page again, focus on the action that asked
    fireEvent.click(screen.getByRole('button', { name: 'watch.backToCard' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Sync-Formular' })).toBeNull())
    expect(screen.getByRole('navigation', { name: 'series.sectionsLabel' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Jetzt syncen' })).toHaveFocus()
    expect(formClosed).toBe(1)

    // Escape leaves the form first, then the page
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt syncen' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(formClosed).toBe(2))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('opens on a history entry of its own: back closes it, a related title is one more step', async () => {
    serve({
      extras: {
        relations: [{ relationType: 'SEQUEL', node: sequel }],
        recommendations: [],
        characters: [],
        links: [],
        threads: [],
      },
    })
    app()
    fireEvent.click(screen.getByText('öffnen'))
    fireEvent.click(await screen.findByRole('button', { name: /Frieren 2/ }))
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Teil zwei.'))
    // the browser's back: first the title before, then the page
    fireEvent.click(screen.getByText('zurück'))
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Eine Elfe.'))
    fireEvent.click(screen.getByText('zurück'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('closes, then goes to a page: the step back does not undo the way', async () => {
    serve()
    function Row() {
      const series = useSeriesModal()
      const go = useNavigate()
      return <button onClick={() => series.close(() => go('/elsewhere'))}>Dateien</button>
    }
    target = { id: 7, media, extra: <Row /> }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    fireEvent.click(await screen.findByRole('button', { name: 'Dateien' }))
    await waitFor(() => expect(screen.getByText('anderswo')).toBeInTheDocument())
    expect(screen.queryByRole('dialog')).toBeNull()
    // let the deferred step back (if any) run: the page must stay
    await new Promise((r) => setTimeout(r, 100))
    expect(screen.getByText('anderswo')).toBeInTheDocument()
    expect(screen.queryByText('öffnen')).toBeNull()
  })

  it('opens from its own URL over the page and leaves to the dashboard', async () => {
    serve()
    app('/title/anilist/7')
    // nothing handed over: the record comes from the provider
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Eine Elfe.'))
    fireEvent.click(screen.getByRole('button', { name: 'series.backLabel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // The page always opens at its title: an old shared link with ?ep= and a
  // caller still handing a section, an episode or a file land nowhere.
  const twoEpisodes = () =>
    serve({
      watches: [{ ...watch(1), serverId: 1 } as Watch],
      episodes: [
        { season: 1, episode: 2, have: true, title: 'Zwei' },
        { season: 1, episode: 3, have: true, title: 'Drei' },
      ],
      files: [
        { name: 'Frieren S01E02.mkv', path: '/media/Frieren S01E02.mkv', isDir: false, size: 1e9, modTime: '' },
        { name: 'Frieren S01E03.mkv', path: '/media/Frieren S01E03.mkv', isDir: false, size: 2e9, modTime: '' },
      ],
      probe: { video: { height: 1080, width: 1920, codec: 'hevc' }, audio: [{ lang: 'ja' }], subs: [{ lang: 'de' }] },
    })
  // every scroll the page could make: an element into view or a vertical
  // scrollTo (a section jump); the jump row's sideways centering is no landing
  const watchScrolls = () => {
    const into = vi.spyOn(Element.prototype, 'scrollIntoView')
    const had = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo')
    const to = vi.fn()
    Element.prototype.scrollTo = to as never
    onTestFinished(() => {
      if (had) Object.defineProperty(Element.prototype, 'scrollTo', had)
      else delete (Element.prototype as { scrollTo?: unknown }).scrollTo
    })
    return {
      into: () => into.mock.contexts,
      down: () => to.mock.calls.filter(([o]) => !!o && typeof o === 'object' && 'top' in o),
    }
  }
  const atTheTitle = async (scrolls: ReturnType<typeof watchScrolls>) => {
    const three = await screen.findByRole('button', { name: 'series.ep.facts:Drei' })
    // past the time a landing focused its row
    await act(async () => new Promise((r) => setTimeout(r, 600)))
    expect(three).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: 'series.ep.facts:Zwei' })).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector('[data-hit]')).toBeNull()
    expect(document.activeElement?.matches('.ws-ep-tog')).toBe(false)
    expect(screen.getByRole('dialog')).toHaveFocus()
    expect(screen.getByRole('link', { name: /series.tab.overview/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('link', { name: /series.tab.episodes/ })).not.toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Frieren')
    expect(scrolls.into()).toEqual([])
    expect(scrolls.down()).toEqual([])
    return three
  }

  it('opens an old ?ep= link at the title: no scroll, no facts, no focused episode', async () => {
    const scrolls = watchScrolls()
    twoEpisodes()
    app('/title/anilist/7?ep=3&s=1')
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Eine Elfe.'))
    const three = await atTheTitle(scrolls)
    // the facts open on the reader's click: the file and, from the probe, the picture
    fireEvent.click(three)
    expect(three).toHaveAttribute('aria-expanded', 'true')
    const facts = document.getElementById(three.getAttribute('aria-controls')!)!
    expect(facts).toHaveTextContent('Frieren S01E03.mkv')
    await waitFor(() => expect(facts).toHaveTextContent('1080p'))
    // play stays a button of its own
    expect(screen.getByRole('button', { name: 'series.ep.play:Drei' })).toBeInTheDocument()
  })

  it.each([
    ['a section', { tab: 'episodes' }],
    ['an episode', { episode: 3, season: 1 }],
    ['a played file', { tab: 'episodes', playPath: '/media/Frieren S01E03.mkv' }],
  ])('opens at the title when a caller still hands %s', async (_n, legacy) => {
    const scrolls = watchScrolls()
    twoEpisodes()
    target = { id: 7, media, ...legacy } as SeriesTarget
    app()
    fireEvent.click(screen.getByText('öffnen'))
    expect(screen.getByRole('dialog', { name: 'Frieren' })).toBeInTheDocument()
    await atTheTitle(scrolls)
  })

  it('notes the dub progress above the episodes and marks local episodes without the dub', async () => {
    const dub = { lang: 'Ger', have: 1, total: 2, next: { s: 1, e: 3 } }
    serve({
      watches: [{ ...watch(1), serverId: 1, dubProgress: dub } as Watch],
      episodes: [
        { season: 1, episode: 2, have: true, title: 'Zwei' },
        { season: 1, episode: 3, have: true, title: 'Drei' },
      ],
      files: [
        { name: 'Frieren S01E02.mkv', path: '/media/Frieren S01E02.mkv', isDir: false, size: 1e9, modTime: '' },
        { name: 'Frieren S01E03.mkv', path: '/media/Frieren S01E03.mkv', isDir: false, size: 2e9, modTime: '' },
      ],
    })
    target = { id: 7, media }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const three = (await screen.findByRole('button', { name: 'series.ep.facts:Drei' })).closest('li')!
    expect(three).toHaveTextContent('series.ep.noDub')
    expect(screen.getByRole('button', { name: 'series.ep.facts:Zwei' }).closest('li')).not.toHaveTextContent(
      'series.ep.noDub',
    )
    expect(document.body).toHaveTextContent('watch.dubProgressNoDate')
  })

  it('shows no dub note without dub progress', async () => {
    serve({
      watches: [{ ...watch(1), serverId: 1 } as Watch],
      episodes: [{ season: 1, episode: 3, have: true, title: 'Drei' }],
      files: [{ name: 'Frieren S01E03.mkv', path: '/media/Frieren S01E03.mkv', isDir: false, size: 2e9, modTime: '' }],
    })
    target = { id: 7, media }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    await screen.findByRole('button', { name: 'series.ep.facts:Drei' })
    expect(document.body).not.toHaveTextContent('watch.dubProgress')
    expect(document.body).not.toHaveTextContent('series.ep.noDub')
  })

  it('opens straight into the watch editor when asked and comes back to the page', async () => {
    serve({ watches: [{ ...watch(1), serverId: 1, template: '', pattern: '' } as Watch] })
    target = { id: 7, media, edit: true }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    expect(await screen.findByRole('heading', { name: 'watch.editTitle' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'series.sectionsLabel' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'watch.backToCard' }))
    expect(await screen.findByRole('navigation', { name: 'series.sectionsLabel' })).toBeInTheDocument()
  })

  it('swaps the page for the watch editor in place and comes back to it', async () => {
    serve({ watches: [{ ...watch(1), serverId: 1, template: '', pattern: '' } as Watch] })
    target = { id: 7, media }
    app()
    fireEvent.click(screen.getByText('öffnen'))
    const openEditor = async () => {
      const edit = await screen.findByRole('button', { name: /servers.edit/ })
      edit.focus()
      fireEvent.click(edit)
    }
    await openEditor()

    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    // one header: the page's bar names the editor and leads back, the form
    // repeats neither
    expect(screen.getAllByRole('heading', { name: 'watch.editTitle' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'watch.backToCard' })).toHaveLength(1)
    expect(screen.getAllByText('watch.editTitle')).toHaveLength(1)
    expect(screen.queryByRole('navigation', { name: 'series.sectionsLabel' })).toBeNull()
    expect(screen.getByRole('button', { name: 'watch.backToCard' })).toHaveFocus()

    // nothing changed: the back arrow goes straight to the page, focus on edit
    fireEvent.click(screen.getByRole('button', { name: 'watch.backToCard' }))
    expect(await screen.findByRole('navigation', { name: 'series.sectionsLabel' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /servers.edit/ })).toHaveFocus()

    // unsaved changes: the guard asks, and a declined confirm keeps the editor
    await openEditor()
    fireEvent.change(document.getElementById('watch-fromep')!, { target: { value: '42' } })
    fireEvent.click(screen.getByRole('button', { name: 'watch.backToCard' }))
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.getByRole('heading', { name: 'watch.editTitle' })).toBeInTheDocument()
  })

  it('shows its own URL in the address bar while the page stays the location', async () => {
    serve()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const router = createMemoryRouter(
      [
        {
          path: '/',
          element: (
            <SeriesModalProvider>
              <Opener />
            </SeriesModalProvider>
          ),
        },
      ],
      { initialEntries: ['/'] },
    )
    render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByText('öffnen'))
    await waitFor(() => expect(router.state.location.mask?.pathname).toBe('/title/anilist/7'))
    expect(router.state.location.pathname).toBe('/')
    expect(screen.getByRole('dialog')).toHaveTextContent('Frieren')
  })
})
