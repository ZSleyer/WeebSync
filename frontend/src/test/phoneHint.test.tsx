import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PhoneHint, { qrPath } from '../components/PhoneHint'
import { api } from '../api'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))
const toast = vi.fn()
vi.mock('../components/toast', () => ({ useToast: () => toast }))

describe('qrPath', () => {
  it('draws a version-sized code with its three finder squares', () => {
    const { size, d } = qrPath('https://weebsync.example.com')
    expect(size).toBe(29) // version 3 at level M holds this address
    // the top-left finder starts with a dark module at the very corner
    expect(d.startsWith('M0 0h1v1h-1z')).toBe(true)
  })
})

describe('PhoneHint', () => {
  afterEach(() => vi.restoreAllMocks())

  const mount = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <PhoneHint />
      </QueryClientProvider>,
    )
    return qc
  }

  it('stays reachable after an old "do not show again"', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ dismissed: ['mobile-ui'] })
    mount()
    expect(await screen.findByText('tips.phone')).toBeInTheDocument()
  })

  it('copies the address over plain http, where there is no Clipboard API', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ dismissed: [] })
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    const exec = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true })
    toast.mockClear()
    mount()
    await screen.findByText('tips.phone')
    fireEvent.click(screen.getByRole('button', { name: /tips\.copy/, hidden: true }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ message: 'files.pathCopied' }))
    expect(exec).toHaveBeenCalledWith('copy')
  })

  it('says so when copying is impossible', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ dismissed: [] })
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true })
    toast.mockClear()
    mount()
    await screen.findByText('tips.phone')
    fireEvent.click(screen.getByRole('button', { name: /tips\.copy/, hidden: true }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ message: 'files.copyFailed', error: true }))
  })
})
