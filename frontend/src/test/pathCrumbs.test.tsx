import type { ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PathCrumbs } from '../components/FileBrowser'
import { api } from '../api'

function crumbs(after?: ReactNode) {
  vi.spyOn(api, 'get').mockResolvedValue([])
  const onNavigate = vi.fn()
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <PathCrumbs
        path="Show/Season 01"
        onNavigate={onNavigate}
        fetchPath={(p) => p}
        queryKey={['local']}
        after={after}
      />
    </QueryClientProvider>,
  )
  return { onNavigate, row: view.container.querySelector('.ws-crumbs-row') as HTMLElement }
}

const editor = () => screen.queryByRole('combobox', { name: 'remote.editPath' })

afterEach(() => vi.restoreAllMocks())

describe('PathCrumbs', () => {
  it('commits a typed path without submitting a form around it', () => {
    const outer = vi.fn((e: { preventDefault: () => void }) => e.preventDefault())
    const onNavigate = vi.fn()
    vi.spyOn(api, 'get').mockResolvedValue([])
    render(
      <QueryClientProvider client={new QueryClient()}>
        <form onSubmit={outer}>
          <PathCrumbs path="a" onNavigate={onNavigate} fetchPath={(p) => p} queryKey={['local']} />
        </form>
      </QueryClientProvider>,
    )
    fireEvent.click(document.querySelector('.ws-crumbs-row') as HTMLElement)
    fireEvent.change(editor()!, { target: { value: 'b/c' } })
    fireEvent.click(screen.getByRole('button', { name: 'files.openPath' }))
    expect(onNavigate).toHaveBeenCalledWith('b/c')
    fireEvent.click(document.querySelector('.ws-crumbs-row') as HTMLElement)
    fireEvent.change(editor()!, { target: { value: 'd' } })
    fireEvent.keyDown(editor()!, { key: 'Enter' })
    expect(onNavigate).toHaveBeenLastCalledWith('d')
    expect(outer).not.toHaveBeenCalled()
  })

  it('leaves the editor without going anywhere: cancel, or an unchanged path', () => {
    const { row, onNavigate } = crumbs()
    fireEvent.click(row)
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(editor()).toBeNull()
    fireEvent.click(row)
    fireEvent.click(screen.getByRole('button', { name: 'files.openPath' }))
    expect(editor()).toBeNull()
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('opens the path editor from the empty space of the row', () => {
    const { row } = crumbs()
    expect(editor()).toBeNull()
    fireEvent.click(row)
    expect(editor()).toHaveValue('Show/Season 01')
  })

  it('opens it from the empty part of the crumbs too', () => {
    crumbs()
    const nav = screen.getByRole('navigation')
    fireEvent.pointerDown(nav)
    fireEvent.click(nav)
    expect(editor()).toHaveValue('Show/Season 01')
  })

  it('does not open it after a press that began on a crumb', () => {
    const { onNavigate } = crumbs()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Show' }))
    fireEvent.click(screen.getByRole('navigation'))
    expect(editor()).toBeNull()
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('does not open it over a text selection', () => {
    const { row } = crumbs()
    const range = document.createRange()
    range.selectNodeContents(screen.getByRole('button', { name: 'Show' }))
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    fireEvent.pointerDown(row)
    fireEvent.click(row)
    expect(editor()).toBeNull()
    window.getSelection()?.removeAllRanges()
  })

  it('navigates from a parent crumb instead', () => {
    const { onNavigate } = crumbs()
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    expect(onNavigate).toHaveBeenCalledWith('Show')
    expect(editor()).toBeNull()
  })

  it('keeps the slot out of the row click', () => {
    const onSlot = vi.fn()
    crumbs(<button onClick={onSlot}>mark</button>)
    fireEvent.click(screen.getByRole('button', { name: 'mark' }))
    expect(onSlot).toHaveBeenCalled()
    expect(editor()).toBeNull()
  })

  it('offers no editing where it is off', () => {
    const { container } = render(<PathCrumbs path="a" onNavigate={() => {}} />)
    const row = container.querySelector('.ws-crumbs-row')!
    expect(row).not.toHaveClass('ws-crumbs-row--edit')
    expect(screen.queryByRole('button', { name: 'remote.editPath' })).toBeNull()
    fireEvent.pointerDown(row)
    fireEvent.click(row)
    expect(container.querySelector('input')).toBeNull()
  })
})

// jsdom lays nothing out: the strip is 300px wide with 1000px of crumbs, and
// the folder in view starts `hereLeft` px into the crumbs
function layout(hereLeft: number) {
  const left = new WeakMap<Element, number>()
  const strip = (el: Element) => el.classList.contains('ws-crumbs')
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return strip(this) ? 1000 : 0
  })
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return strip(this) ? 300 : 0
  })
  vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(function (this: Element) {
    return left.get(this) ?? 0
  })
  vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (this: Element, v: number) {
    left.set(this, v)
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    // viewport position: where it sits in the crumbs, minus how far they are scrolled
    const x = this.hasAttribute('aria-current') ? hereLeft - (left.get(this.parentElement!) ?? 0) : 0
    return { left: x, right: x, top: 0, bottom: 0, width: 0, height: 0, x, y: 0, toJSON: () => ({}) } as DOMRect
  })
}

describe('PathCrumbs scroll position', () => {
  it('shows the start of a folder name too long for the strip, not its tail', () => {
    // the folder starts at 500 and runs to the end at 1000: wider than the strip
    layout(500)
    crumbs()
    const nav = screen.getByRole('navigation')
    // its start sits just past the 2rem fade (16px root in jsdom)
    expect(nav.scrollLeft).toBe(500 - 32)
    expect(nav).toHaveAttribute('data-cut')
    expect(nav).toHaveAttribute('data-cut-end')
  })

  it('scrolls to the end when the folder fits', () => {
    // starts at 900, 100px wide: fits behind the fade with the end in view
    layout(900)
    crumbs()
    const nav = screen.getByRole('navigation')
    expect(nav.scrollLeft).toBe(700)
    expect(nav).toHaveAttribute('data-cut')
    expect(nav).not.toHaveAttribute('data-cut-end')
  })
})
