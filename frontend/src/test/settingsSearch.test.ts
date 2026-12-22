import { describe, expect, it } from 'vitest'
import type { TFunction } from 'i18next'
import { filterGroups, PANELS, type SettingsGroup } from '../pages/settings/SettingsLayout'
import { refusalText, saveErrorText } from '../pages/settings/useSettingsForm'

// keys answer with their own name, so the tests read the key that was asked for
const t = ((k: string, o?: Record<string, string>) => (o ? `${k}:${JSON.stringify(o)}` : k)) as unknown as TFunction
const word = (k: string) => k.split('.').at(-1)!
const label = (k: string) => `label-${word(k)}`

const groups: SettingsGroup[] = [
  {
    label: 'g',
    items: [
      { to: 'account', key: 'nav.account', icon: (() => null) as never, hint: 'hub.account' },
      { to: 'integrations', key: 'nav.integrations', icon: (() => null) as never, hint: 'hub.integrations' },
    ],
  },
]
const names: Record<string, string> = {
  'nav.account': 'Konto',
  'hub.account': 'Passwort, AniList und TMDB',
  'nav.integrations': 'Dienste',
  'hub.integrations': 'Schlüssel',
  'account.passwordTitle': 'Passwort',
  'settings.tmdbApiKey': 'TMDB API-Key',
}
const tr = (k: string) => names[k] ?? label(k)

describe('settings search', () => {
  it('finds the panels that lived only inside long pages', () => {
    const tos = PANELS.map((p) => p.to)
    for (const to of ['account#password', 'security#network', 'integrations#arr', 'sync#transfer', 'matching#rules'])
      expect(tos).toContain(to)
  })

  it('lists the panel and not its section when only the hint of the section holds the word', () => {
    const hit = filterGroups(groups, 'passwort', tr, true)[0].items
    expect(hit.map((i) => i.to)).toEqual(['account#password'])
  })

  it('still lists the section when its own name holds the word', () => {
    const hit = filterGroups(groups, 'konto', tr, true)[0].items
    expect(hit.map((i) => i.to)).toContain('account')
  })
})

describe('refusals of a save', () => {
  it('puts the refusals a field can run into in the app language', () => {
    expect(refusalText('must be 1-20', t)).toBe('settings.refusal.range:{"min":"1","max":"20"}')
    expect(refusalText('must be >= 0', t)).toBe('settings.refusal.nonNegative')
    expect(refusalText('must be a valid email address', t)).toBe('settings.refusal.email')
    expect(refusalText('something new', t)).toBe('something new')
  })

  it('points the save bar at a field that shows its own refusal, and says the rest as it is', () => {
    expect(saveErrorText('maxConcurrent: must be 1-20', t)).toBe('settings.refusal.marked')
    expect(saveErrorText('globalRateLimit: must be >= 0', t)).toBe('globalRateLimit: must be >= 0')
    expect(saveErrorText('network down', t)).toBe('network down')
  })
})
