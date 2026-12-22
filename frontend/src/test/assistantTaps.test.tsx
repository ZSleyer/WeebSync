import { useState, type ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import Assistant from '../pages/Assistant'
import { api } from '../api'
import { SeriesModalProvider } from '../components/SeriesModal'
import { ToastProvider } from '../components/toast'
import { AppBarActions } from '../components/PageActions'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'de' } }) as never,
}))

// jsdom has no scrolling
Element.prototype.scrollTo = () => {}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

// the phone's app bar slot, where the history button lives
function Bar({ children }: { children: ReactNode }) {
  const [node, setNode] = useState<HTMLElement | null>(null)
  return (
    <AppBarActions.Provider value={node}>
      <div ref={setNode} />
      {children}
    </AppBarActions.Provider>
  )
}

function setup() {
  // an open chat 5 whose newest exchange is not saved yet
  sessionStorage.setItem('weebsync.ai.chat.0', '5')
  sessionStorage.setItem(
    'weebsync.ai.0',
    JSON.stringify([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'newest answer' },
    ]),
  )
  const get = vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/ai/status') return { configured: true, model: 'm' } as never
    if (url === '/api/ai/chats') return [{ id: 5, title: 'first', updatedAt: '2026-01-01 00:00:00' }] as never
    if (url === '/api/ai/chats/5') return { id: 5, turns: [{ role: 'user', content: 'first' }] } as never
    return [] as never
  })
  vi.spyOn(api, 'put').mockResolvedValue({})
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ToastProvider>
          <SeriesModalProvider>
            <Bar>
              <Assistant />
            </Bar>
          </SeriesModalProvider>
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return get
}

describe('Assistant taps that must have an effect', () => {
  it('does not reload the open chat from its older saved copy', async () => {
    const get = setup()
    fireEvent.click(await screen.findByRole('button', { name: 'assistant.history' }))
    fireEvent.click(await screen.findByRole('button', { name: /first/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(get).not.toHaveBeenCalledWith('/api/ai/chats/5')
    expect(screen.getByText('newest answer')).toBeTruthy()
  })

  it('offers no send button while streaming with only pictures attached', async () => {
    setup()
    const picture = new File(['x'], 'a.png', { type: 'image/png' })
    vi.stubGlobal('createImageBitmap', async () => ({ width: 10, height: 10, close() {} }))
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AA')
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(() => {}))
    const box = await screen.findByPlaceholderText('assistant.placeholder')
    fireEvent.paste(box, { clipboardData: { files: [picture], items: [], getData: () => '' } })
    await screen.findByRole('button', { name: 'assistant.removeImage' })
    // idle: pictures alone can be sent
    expect(screen.getByRole('button', { name: 'assistant.send' })).toBeTruthy()
    fireEvent.change(box, { target: { value: 'go' } })
    fireEvent.submit(box.closest('form')!)
    await screen.findByRole('button', { name: 'assistant.stop' })
    // a second picture while the answer streams: nothing could be sent with it
    fireEvent.paste(box, { clipboardData: { files: [picture], items: [], getData: () => '' } })
    await screen.findByRole('button', { name: 'assistant.removeImage' })
    expect(screen.queryByRole('button', { name: 'assistant.send' })).toBeNull()
  })

  it('says so when pictures past the fourth are dropped', async () => {
    setup()
    vi.stubGlobal('createImageBitmap', async () => ({ width: 10, height: 10, close() {} }))
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AA')
    const box = await screen.findByPlaceholderText('assistant.placeholder')
    const files = Array.from({ length: 5 }, (_, i) => new File(['x'], `${i}.png`, { type: 'image/png' }))
    fireEvent.paste(box, { clipboardData: { files, items: [], getData: () => '' } })
    expect(await screen.findByText('assistant.imagesSkipped')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'assistant.removeImage' })).toHaveLength(4)
  })
})
