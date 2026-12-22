import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useVisibleNeedCount, type useNeedsData } from '../pages/today/useNeedsData'
import { editGone, restoreHidden } from '../pages/today/needStore'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (k: string) => k }) as never,
}))

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  act(() => restoreHidden())
})

const data = (over: Record<string, unknown> = {}) =>
  ({
    now: Date.parse('2026-10-14T12:00:00Z'),
    downloads: [],
    watches: [],
    detected: 0,
    ftpServers: [],
    ...over,
  }) as unknown as ReturnType<typeof useNeedsData>

describe('the count behind the hero and the app badge', () => {
  it('counts a plain-FTP server like the list does', () => {
    const { result } = renderHook(() =>
      useVisibleNeedCount(data({ ftpServers: [{ id: 4, name: 'S', protocol: 'ftp' }] })),
    )
    expect(result.current).toBe(1)
  })

  it('drops a row that waits on its toast and takes it back with the undo', () => {
    const { result } = renderHook(() => useVisibleNeedCount(data({ detected: 3 })))
    expect(result.current).toBe(1)
    act(() => editGone((g) => void g.add('marks-detected')))
    expect(result.current).toBe(0)
    act(() => editGone((g) => void g.delete('marks-detected')))
    expect(result.current).toBe(1)
  })
})
