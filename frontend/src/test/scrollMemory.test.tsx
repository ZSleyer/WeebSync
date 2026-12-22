import { act, render, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ScrollMemory from '../components/ScrollMemory'

// a phone: the wide query matches nothing
const shell = (initial: string) =>
  render(
    <MemoryRouter initialEntries={[initial]}>
      <div className="app-shell">
        <header className="ws-top" />
        <main>
          <section id="detected" />
        </main>
      </div>
      <ScrollMemory />
    </MemoryRouter>,
  )

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  // an unmounting screen writes its place back: none of that may reach the next test
  sessionStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

describe('ScrollMemory on a phone', () => {
  it('puts the position back on <main> only, never on the document', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    sessionStorage.setItem('weebsync.scroll.default', '120')
    const { container } = shell('/')
    const main = container.querySelector('main')!
    await waitFor(() => expect(main.scrollTop).toBe(120))
    // moving the document slid the shell, and its top bar, out of view
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('scrolls to a #hash inside <main>, not through the document', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    const into = vi.fn()
    Element.prototype.scrollIntoView = into
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: this.id === 'detected' ? 400 : 100, height: 10 } as DOMRect
    })
    const { container } = shell('/settings#detected')
    const main = container.querySelector('main')!
    await waitFor(() => expect(main.scrollTop).toBe(300))
    expect(into).not.toHaveBeenCalled()
    expect(scrollTo).not.toHaveBeenCalled()
  })
})

describe('ScrollMemory across a replaced URL', () => {
  it('keeps the place of a list whose filter was typed, for the way back', () => {
    let go!: ReturnType<typeof useNavigate>
    let at = ''
    function Probe() {
      go = useNavigate()
      at = useLocation().key
      return null
    }
    const { container } = render(
      <MemoryRouter initialEntries={['/files']}>
        <div className="app-shell">
          <main />
        </div>
        <Probe />
        <ScrollMemory />
      </MemoryRouter>,
    )
    const main = container.querySelector('main')!
    main.scrollTop = 300
    main.dispatchEvent(new Event('scroll'))
    // the filter goes into the query with replace: a new entry, no scroll event
    act(() => void go('/files?q=a', { replace: true }))
    const replaced = at
    act(() => void go('/title/1'))
    expect(sessionStorage.getItem(`weebsync.scroll.${replaced}`)).toBe('300')
  })
})

describe('ScrollMemory with blocked storage', () => {
  it('survives a sessionStorage that throws on read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    expect(() => shell('/')).not.toThrow()
  })
})
