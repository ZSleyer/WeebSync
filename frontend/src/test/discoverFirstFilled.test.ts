import { describe, expect, it } from 'vitest'
import { firstFilled } from '../pages/Suggestions'

describe('the section /discover opens on a desktop', () => {
  it('is the first one that has entries', () => {
    expect(firstFilled({ watchlist: 0, recommended: 0, trending: 2, upgrades: 1 })).toBe('trending')
  })

  it('is the first section when none has entries or the counts are not there', () => {
    expect(firstFilled({ watchlist: 0, trending: 0 })).toBe('watchlist')
    expect(firstFilled({})).toBe('watchlist')
  })

  it('skips the hidden list and the assistant', () => {
    expect(firstFilled({ ignored: 5, assistant: 1 })).toBe('watchlist')
  })
})
