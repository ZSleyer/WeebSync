import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Notifications from '../pages/settings/Notifications'
import { api } from '../api'
import { pushSubscription, subscribePush } from '../push'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k }) as never,
}))

// a ready that never settles, like a browser without a registered worker
const never = new Promise<ServiceWorkerRegistration>(() => {})
let sw: {
  ready: Promise<ServiceWorkerRegistration>
  getRegistration: ReturnType<typeof vi.fn>
  register: ReturnType<typeof vi.fn>
}

beforeEach(() => {
  sw = {
    ready: never,
    getRegistration: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockRejectedValue(new Error('blocked')),
  }
  Object.defineProperty(navigator, 'serviceWorker', { value: sw, configurable: true })
  vi.stubGlobal('PushManager', function PushManager() {})
  vi.stubGlobal('Notification', { requestPermission: vi.fn().mockResolvedValue('granted') })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

describe('push without a service worker', () => {
  it('reads no subscription instead of waiting for a worker that never comes', async () => {
    await expect(pushSubscription()).resolves.toBeNull()
  })

  it('fails with noworker when none can be registered', async () => {
    await expect(subscribePush()).resolves.toBe('noworker')
  })

  it('registers a missing worker and uses it once it is active', async () => {
    const sub = { toJSON: () => ({ endpoint: 'https://push.example.com/x' }) }
    const reg = { active: {}, pushManager: { subscribe: vi.fn().mockResolvedValue(sub) } }
    sw.register.mockResolvedValue(reg)
    vi.spyOn(api, 'get').mockResolvedValue({ key: 'AAAA' } as never)
    const post = vi.spyOn(api, 'post').mockResolvedValue({} as never)
    await expect(subscribePush()).resolves.toBe('ok')
    expect(sw.register).toHaveBeenCalledWith('/sw.js', { updateViaCache: 'none' })
    expect(post).toHaveBeenCalledWith('/api/push/subscribe', { endpoint: 'https://push.example.com/x' })
  })

  // first visit: the worker is registered but still installing
  it('waits for a worker that is still installing', async () => {
    const sub = { toJSON: () => ({ endpoint: 'e' }) }
    const reg = { active: null, pushManager: { subscribe: vi.fn().mockResolvedValue(sub) } }
    sw.getRegistration.mockResolvedValue(reg)
    sw.ready = new Promise((resolve) => setTimeout(() => resolve(reg as never), 20))
    vi.spyOn(api, 'get').mockResolvedValue({ key: 'AAAA' } as never)
    vi.spyOn(api, 'post').mockResolvedValue({} as never)
    await expect(subscribePush()).resolves.toBe('ok')
    expect(reg.pushManager.subscribe).toHaveBeenCalled()
  })

  it('gives up on an installing worker that never activates', async () => {
    vi.useFakeTimers()
    sw.getRegistration.mockResolvedValue({ active: null })
    const result = subscribePush()
    await vi.advanceTimersByTimeAsync(20000)
    await expect(result).resolves.toBe('noworker')
  })

  it('shows the message in settings and leaves the switch off', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/auth/me') return { email: 'a@b.c' } as never
      if (url === '/api/auth/email-prefs') return { enabled: [], available: [], smtpAvailable: true } as never
      return { push: [], available: [], pushAvailable: true, freq: 'instant' } as never
    })
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Notifications />
        </QueryClientProvider>
      </MemoryRouter>,
    )
    const sw1 = await screen.findByRole('switch', { name: 'settings.pushEnable' })
    fireEvent.click(sw1)
    expect(await screen.findByText('settings.pushNoWorker')).toBeInTheDocument()
    await waitFor(() => expect(sw1).not.toBeChecked())
  })
})
