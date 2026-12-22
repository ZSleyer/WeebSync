import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { CatalogWhy } from '../components/CatalogWhy'
import { api } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }) as never,
}))

afterEach(() => vi.restoreAllMocks())

describe('CatalogWhy rules link', () => {
  it('closes the dialog and then navigates to the rules on a plain click', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ candidates: [], queries: [] } as never)
    const onClose = vi.fn()
    const router = createMemoryRouter(
      [
        { path: '/', element: <CatalogWhy serverId={0} folder="Anime/Show" onClose={onClose} /> },
        { path: '/rules', element: <p>rules</p> },
      ],
      { initialEntries: ['/'] },
    )
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('link', { name: 'explain.rulesLink.match' }))
    expect(onClose).toHaveBeenCalled()
    await waitFor(() => expect(router.state.location.pathname).toBe('/rules'))
    expect(router.state.location.hash).toBe('#match')
  })
})
