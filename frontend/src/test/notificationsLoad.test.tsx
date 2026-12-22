import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Notifications from '../pages/settings/Notifications'
import { api } from '../api'
import * as push from '../push'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k }) as never,
}))

afterEach(() => vi.restoreAllMocks())

function setup(get: (url: string) => unknown) {
  vi.spyOn(push, 'pushSupported').mockReturnValue(true)
  vi.spyOn(push, 'pushSubscription').mockResolvedValue(null)
  vi.spyOn(api, 'get').mockImplementation(async (url: string) => get(url) as never)
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Notifications />
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

describe('notification categories', () => {
  // a failed load used to leave only the push switch, as if nothing else existed
  it('says when the preferences did not load, with a retry', async () => {
    setup((url) => {
      if (url === '/api/auth/me') return { email: 'a@b.c' }
      throw new Error('offline')
    })
    expect(await screen.findByText('settings.loadFailed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.loadRetry' })).toBeInTheDocument()
  })

  // a category set to push reaches nobody while this browser has push off
  it('warns when a category is set to push but this device is off', async () => {
    setup((url) => {
      if (url === '/api/auth/me') return { email: 'a@b.c' }
      if (url === '/api/auth/email-prefs') return { enabled: [], available: [], smtpAvailable: true }
      return { push: ['download'], available: ['download'], pushAvailable: true, freq: 'instant' }
    })
    expect(await screen.findByText('settings.pushDeviceOff')).toBeInTheDocument()
  })
})
