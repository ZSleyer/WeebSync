import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WatchForm, type WatchFields } from '../components/WatchDialog'
import { MemoryRouter } from 'react-router'
import { api, ApiError } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.id ? `${k}:${o.id}` : k) }) as never,
}))

// the real dialog searches providers; here a pick is one button
vi.mock('../components/Rematch', () => ({
  RematchDialog: ({ onPicked }: { onPicked: (id: number) => void }) => (
    <button type="button" onClick={() => onPicked(77)}>
      pick
    </button>
  ),
}))

afterEach(() => vi.restoreAllMocks())

const initial = {
  remotePath: '/Anime/Show',
  localPath: 'Anime/Show',
  mode: 'template',
  template: '',
  pattern: '',
  replacement: '',
  separator: '',
  titleOverride: '',
  subfolder: false,
  mediaId: 0,
  mediaSource: 'anilist',
  fromEpisode: 0,
  airedMapping: false,
  renameProvider: '',
  renameOrdering: '',
  renameTitleLang: '',
  renameSeriesId: 0,
  wantDub: '',
  wantSub: '',
  plexAudioLang: '',
  plexSubLang: '',
} as WatchFields

function setup(
  onSave: (f: WatchFields) => Promise<void | string>,
  over: Partial<WatchFields> = {},
  watchId?: number,
  folder: object = [],
) {
  vi.spyOn(api, 'get').mockImplementation(
    async (url: string) =>
      (url.includes('/languages')
        ? { dub: [], sub: [] }
        : url.includes('explain')
          ? { source: 'tmdb' }
          : url.includes('watch-defaults')
            ? folder
            : []) as never,
  )
  vi.spyOn(api, 'post').mockResolvedValue([] as never)
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <WatchForm
          title="t"
          serverId={1}
          watchId={watchId}
          initial={{ ...initial, ...over }}
          onSave={onSave}
          onClose={() => {}}
          onGuard={() => {}}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  )
  return () => fireEvent.click(screen.getByRole('button', { name: /settings\.save/ }))
}

describe('WatchForm', () => {
  it('fills in the default template when renaming is switched on', async () => {
    const onSave = vi.fn(async (_f: WatchFields) => undefined)
    const save = setup(onSave)
    fireEvent.click(screen.getByRole('switch', { name: 'watch.renameToggle' }))
    expect(screen.getByLabelText('watch.template')).toHaveValue('{title} - S{season:02}E{episode:02}')
    save()
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0][0]).toMatchObject({ template: '{title} - S{season:02}E{episode:02}' })
  })

  it('names a film like a film', async () => {
    const onSave = vi.fn(async (_f: WatchFields) => undefined)
    const save = setup(onSave, {}, undefined, { kind: 'anime-movie', title: 'Film', year: 2016 })
    await waitFor(() => expect(screen.queryByLabelText('watch.fromEpisode')).toBeNull())
    fireEvent.click(screen.getByRole('switch', { name: 'watch.renameToggle' }))
    expect(screen.getByLabelText('watch.template')).toHaveValue('{title} (2016)')
    expect(screen.queryByRole('button', { name: 'rename.presetPlex' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'watch.airedMapping' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'rename.presetFilmTags' }))
    save()
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0][0]).toMatchObject({ template: '{title} (2016) [{dub}][{resolution}]' })
  })

  it('does not drop a regex rule without a pattern silently', async () => {
    const onSave = vi.fn(async (_f: WatchFields) => undefined)
    const save = setup(onSave, { mode: 'regex', pattern: 'x' })
    fireEvent.change(screen.getByLabelText('rename.pattern'), { target: { value: '' } })
    save()
    expect((await screen.findByRole('alert')).textContent).toContain('watch.patternRequired')
    expect(onSave).not.toHaveBeenCalled()
  })

  // a server with a relative root folder lists relative paths: they stay
  it.each([
    ['/Anime/Show/', '/Anime/Show'],
    ['//Anime/Show', '/Anime/Show'],
    ['/', '/'],
    ['Anime/Show/', 'Anime/Show'],
  ])('saves the remote path %s as %s', async (typed, saved) => {
    const onSave = vi.fn(async (_f: WatchFields) => undefined)
    const save = setup(onSave, { remotePath: typed })
    save()
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0][0].remotePath).toBe(saved)
  })

  it('shows a refused save in the footer, beside the save button', async () => {
    const save = setup(async () => {
      throw new Error('disk is full')
    })
    save()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('disk is full')
    expect(alert.closest('footer')).not.toBeNull()
  })

  it('turns the backend 409 into a sentence and a way to the existing watch', async () => {
    const save = setup(async () => {
      throw new ApiError(409, 'watch already exists')
    })
    save()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('watch.alreadyExists')
    expect(alert.textContent).not.toContain('watch already exists')
    expect(alert.querySelector('a')?.getAttribute('href')).toBe('/watches')
  })

  it('says where the files land while the local target is empty', () => {
    setup(async () => undefined, { localPath: '' })
    expect(screen.getByText('remote.syncTarget')).toBeInTheDocument()
  })

  it('follows a changed match instead of the snapshot it opened with', async () => {
    setup(async () => undefined, {}, 5)
    expect(screen.getByText('watch.matchNone')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'watch.matchChange' }))
    fireEvent.click(await screen.findByRole('button', { name: 'pick' }))
    expect(await screen.findByText('watch.matchNow:77')).toBeInTheDocument()
  })
})
