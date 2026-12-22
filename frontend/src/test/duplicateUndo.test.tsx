import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SeriesModalProvider } from '../components/SeriesModal'
import { DuplicatesSection } from '../pages/Suggestions'
import { api, ApiError } from '../api'

const toast = vi.fn()
vi.mock(import('../components/toast'), async (importOriginal) => ({
  ...(await importOriginal()),
  useToast: () => toast as never,
}))
vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'de' } }) as never,
  Trans: (({ i18nKey }: { i18nKey: string }) => i18nKey) as never,
}))

afterEach(() => {
  vi.restoreAllMocks()
  toast.mockReset()
  localStorage.clear()
})

const copy = (folder: string) => ({
  folder,
  bytes: 1,
  files: 1,
  dub: [],
  sub: [],
  soft: [],
  probed: 0,
  resRank: 0,
  serverId: 0,
})

function renderDuplicates() {
  vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/auth/me') return { id: 1, email: 'demo@example.com', isAdmin: true } as never
    if (url === '/api/suggestions')
      return {
        building: false,
        builtAt: 1,
        duplicates: [
          {
            refKey: 'dup:1',
            title: 'Show',
            category: 'anime',
            season: 1,
            keep: '/m/Show/A',
            copies: [copy('/m/Show/A'), copy('/m/Show/B')],
          },
        ],
        incomplete: [],
        recommended: [],
        trending: [],
        upgrades: [],
        watchlist: [],
      } as never
    return [] as never
  })
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SeriesModalProvider>
          <DuplicatesSection />
        </SeriesModalProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

// trash the copy, then run the undo the toast was given
async function trashAndUndo(restore: () => Promise<unknown>) {
  const post = vi.spyOn(api, 'post').mockImplementation(async (url: string, body?: unknown) => {
    if (url === '/api/suggestions/duplicates/trash')
      return { status: 'ok', trashPath: '/m/Show/.weebsync-trash/B (2)' } as never
    expect(url).toBe('/api/trash/restore')
    expect(body).toEqual({ path: '/m/Show/.weebsync-trash/B (2)' })
    return restore() as never
  })
  renderDuplicates()
  fireEvent.click(await screen.findByText('suggestions.dupTrash'))
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
  const opts = toast.mock.calls[0][0] as { undo: () => void }
  opts.undo()
  return post
}

describe('undoing a trashed duplicate', () => {
  // a copy of the same name may already wait in the trash under its own name:
  // the undo must take back exactly what this click moved
  it('restores the path the server answered with, without listing the trash', async () => {
    const post = await trashAndUndo(async () => ({ status: 'ok' }))
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/trash/restore', { path: '/m/Show/.weebsync-trash/B (2)' }),
    )
    expect(api.get).not.toHaveBeenCalledWith('/api/trash')
    expect(toast).toHaveBeenCalledTimes(1)
  })

  it('says so when the copy left the trash meanwhile', async () => {
    await trashAndUndo(async () => {
      throw new ApiError(404, 'not in the trash')
    })
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2))
    expect(toast.mock.calls[1][0]).toMatchObject({ message: 'suggestions.dupRestoreFailed', error: true })
  })

  it('reports any other failure through the failure toast, not as a vanished copy', async () => {
    const post = await trashAndUndo(async () => {
      throw new ApiError(409, 'something already sits at B')
    })
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 50))
    // only the "moved to the trash" line: no "could not be restored" claim
    expect(toast).toHaveBeenCalledTimes(1)
  })
})
