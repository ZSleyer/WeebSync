import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Setup, { type Step } from '../pages/Setup'
import { api } from '../api'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'de' } }) as never,
}))

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

const SETTINGS = { watchIntervalMin: 5, maxConcurrent: 2, globalRateLimit: 0, downloadRoots: ['/d'], envLocked: [] }

const renderSetup = (initialStep: Step) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Setup initialStep={initialStep} />
    </QueryClientProvider>,
  )

const h2 = () => screen.getByRole('heading', { level: 2 }).textContent

describe('Setup wizard keeps its state across steps', () => {
  it('keeps unsaved storage edits when the next step is left again', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(SETTINGS)
    renderSetup('storage')
    const interval = await screen.findByLabelText('settings.watchInterval')
    fireEvent.change(interval, { target: { value: '15' } })
    fireEvent.click(screen.getByRole('button', { name: 'setup.continue' }))
    expect(h2()).toBe('setup.metaTitle')
    fireEvent.click(screen.getByRole('button', { name: 'setup.back' }))
    expect(((await screen.findByLabelText('settings.watchInterval')) as HTMLInputElement).value).toBe('15')
  })

  it('shows the typed server fields again after going back to the step', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(SETTINGS)
    renderSetup('server')
    fireEvent.change(screen.getByLabelText('servers.name'), { target: { value: 'Seedbox' } })
    fireEvent.click(screen.getByRole('button', { name: 'setup.skip' }))
    await screen.findByLabelText('settings.watchInterval')
    fireEvent.click(screen.getByRole('button', { name: 'setup.back' }))
    expect((screen.getByLabelText('servers.name') as HTMLInputElement).value).toBe('Seedbox')
  })
})

describe('Setup OIDC step', () => {
  it('lets Skip past a provider that failed discovery and takes the stored issuer out', async () => {
    const issuer = 'https://idp.example.com'
    let stored = ''
    vi.spyOn(api, 'get').mockImplementation(async (url: string) =>
      url === '/api/settings' ? { oidcIssuer: stored } : {},
    )
    const put = vi.spyOn(api, 'put').mockImplementation(async (_u: string, body: unknown) => {
      stored = (body as { oidcIssuer: string }).oidcIssuer
      // the server keeps the issuer even though discovery failed
      return stored ? { oidcError: 'discovery failed' } : {}
    })
    renderSetup('oidc')
    fireEvent.change(screen.getByLabelText('settings.oidcIssuer'), { target: { value: issuer } })
    fireEvent.click(screen.getByRole('button', { name: 'setup.continue' }))
    expect(await screen.findByText('discovery failed')).toBeTruthy()
    expect(h2()).toBe('setup.oidcTitle')

    fireEvent.click(screen.getByRole('button', { name: 'setup.skip' }))
    await waitFor(() => expect(h2()).toBe('setup.importTitle'))
    expect(put.mock.calls.at(-1)?.[1]).toMatchObject({ oidcIssuer: '' })
  })

  it('does not clear an issuer that was there before this run', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url: string) =>
      url === '/api/settings' ? { oidcIssuer: 'https://old.example.com' } : {},
    )
    const put = vi.spyOn(api, 'put').mockResolvedValue({ oidcError: 'discovery failed' })
    renderSetup('oidc')
    fireEvent.click(screen.getByRole('button', { name: 'setup.skip' }))
    await waitFor(() => expect(h2()).toBe('setup.importTitle'))
    expect(put.mock.calls[0]?.[1]).toMatchObject({ oidcIssuer: 'https://old.example.com' })
  })
})
