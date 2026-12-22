import { useState } from 'react'
import { useMutation, useQuery, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Button } from 'fluid-lycoris'
import { PageFooter } from '../../components/PageActions'
import { api } from '../../api'
import { EnvChip } from './ui'

export interface SettingsState {
  baseUrl: string
  maxConcurrent: number
  globalRateLimit: number
  watchIntervalMin: number
  registrationDisabled: boolean
  trustedNetworks: string
  /** proxies whose X-Forwarded-* headers are believed; empty = none */
  trustedProxies: string
  forceHttps: boolean
  authMode: 'password' | 'oidc-only' | 'oidc-auto'
  anilistClientId: string
  anilistSecretSet: boolean
  anilistClientSecret?: string
  anilistRedirectUrl: string
  tmdbApiKeySet: boolean
  tmdbApiKey?: string
  tvdbApiKeySet: boolean
  tvdbApiKey?: string
  animescheduleTokenSet: boolean
  animescheduleToken?: string
  aiBaseUrl: string
  aiModel: string
  aiApiKeySet: boolean
  aiApiKey?: string
  aiSearchUrl: string
  haWebhookUrl: string
  plexUrl: string
  plexTokenSet: boolean
  plexToken?: string
  plexSections: string
  plexSectionSources: string
  plexSectionAnime: string // csv of key:0|1 - does this library hold anime
  plexRoots: string
  plexSkipOwned: boolean
  geoipEnabled: boolean
  jellyfinUrl: string
  jellyfinTokenSet: boolean
  jellyfinToken?: string
  mediaServer: string // plex | jellyfin, "" while none is chosen
  arrKeySet: boolean // read-only: the Sonarr/Radarr source is on
  arrCompleteDir: string
  arrRoots: string
  plexLibRoots: string // read-only: auto-detected from Plex library locations (flat)
  plexLibraries?: { title: string; roots: string[] }[] // read-only: grouped by library
  oidcProviderName: string
  oidcIssuer: string
  oidcClientId: string
  oidcRedirectUrl: string
  oidcClientSecretSet: boolean
  oidcClientSecret?: string
  oidcClaim: string
  oidcAdminValues: string
  oidcUserValues: string
  oidcEnabled: boolean
  oidcError?: string
  smtpHost: string
  smtpPort: number
  smtpUsername: string
  smtpFrom: string
  smtpSecurity: 'starttls' | 'tls' | 'none'
  smtpPasswordSet: boolean
  smtpPassword?: string
  apiTokenSet?: boolean
  downloadRoots?: string[] // read-only: local dirs files may be written to
  downloadsEnvSet?: boolean // read-only: WEEBSYNC_DOWNLOADS is set
  onboardingDone?: boolean // first-run wizard finished; write-once
  envLocked: string[]
  // read-only: field -> why its stored value fails the check a save would run
  fieldIssues?: Record<string, string>
}

// secrets are write-only: "" keeps the stored value, "-" clears it (clearSecret)
const BLANK_SECRETS = {
  anilistClientSecret: '',
  tmdbApiKey: '',
  tvdbApiKey: '',
  animescheduleToken: '',
  aiApiKey: '',
  plexToken: '',
  jellyfinToken: '',
  oidcClientSecret: '',
  smtpPassword: '',
}

// Shared admin form: each settings sub-page seeds from GET /api/settings and
// saves only the fields that differ from it. The backend keeps what a save
// leaves out and checks only what changed, so a stale tab no longer reverts
// another tab's save (edits are kept as a patch, never as a snapshot), and a value on another page that went bad since does
// not block this one.
// The refusal of one field in a save error: the backend writes "field: reason".
function refusal(msg: string | undefined, k: string): string | undefined {
  if (msg?.startsWith(`${k}:`)) return msg.slice(k.length + 1).trim()
  return undefined
}

// The server's refusals are short English phrases. The ones a field can run
// into are put into the app's language; any other text is shown as it came.
export function refusalText(reason: string, t: TFunction): string {
  const range = /^must be (\d+)-(\d+)$/.exec(reason)
  if (range) return t('settings.refusal.range', { min: range[1], max: range[2] })
  if (reason === 'must be >= 0') return t('settings.refusal.nonNegative')
  if (reason === 'must be an absolute http(s) URL') return t('settings.refusal.url')
  if (reason === 'must be a valid email address') return t('settings.refusal.email')
  if (reason.startsWith('a login needs STARTTLS')) return t('settings.refusal.smtpLogin')
  return reason
}

// Fields that show their own refusal under the input: the save bar only
// points at them instead of repeating the text.
const MARKED = new Set([
  'maxConcurrent',
  'watchIntervalMin',
  'smtpPort',
  'smtpFrom',
  'smtpSecurity',
  'baseUrl',
  'trustedNetworks',
  'trustedProxies',
  'oidcClaim',
  'authMode',
])

/** What the save bar says about a refused save: a pointer when the field says it itself. */
export function saveErrorText(msg: string, t: TFunction): string {
  const field = /^(\w+): /.exec(msg)?.[1]
  return field && MARKED.has(field) ? t('settings.refusal.marked') : msg
}

export function useSettingsForm({ enabled = true }: { enabled?: boolean } = {}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  // `enabled: false` for a page that also opens for non-admins: GET
  // /api/settings is admin-only
  const { data, isError, refetch } = useQuery<SettingsState>({
    queryKey: ['settings'],
    queryFn: () => api.get('/api/settings'),
    enabled,
  })
  // what the form shows until the first edit: the fetched state, secrets blanked
  const seeded = data ? { ...data, ...BLANK_SECRETS, oidcClaim: data.oidcClaim || 'groups' } : null
  // only the touched fields: the rest follows the fetched state, so a refetch
  // (another tab's save) is never overwritten by a stale snapshot
  const [edits, setEdits] = useState<Partial<SettingsState>>({})
  const form = seeded ? { ...seeded, ...edits } : null
  const [saved, setSaved] = useState(false)

  const refresh = (fresh: SettingsState) => {
    qc.setQueryData(['settings'], fresh)
    // dependent queries gate UI on the saved config (AniList connect button,
    // Plex sections, SMTP availability, suggestion pages) - refetch them all
    for (const key of [
      'anilist-me',
      'plex-me',
      'plex-sections',
      'plex-account',
      'email-prefs',
      'anilist-suggestions',
      'plex-suggestions',
      'tmdb-me',
      'tmdb-suggestions',
      'tvdb-me',
      'animeschedule-me',
      'ai-status',
      'ai-models',
      'me',
    ])
      qc.invalidateQueries({ queryKey: [key] })
  }

  const save = useMutation({
    meta: { silent: true },
    mutationFn: (s: SettingsState) =>
      api.put<SettingsState>(
        '/api/settings',
        // compared with the fetched state, not the seeded form: a default the
        // form fills in (oidcClaim "groups") is a change the backend has to get
        Object.fromEntries(
          Object.entries(s).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(data?.[k as keyof SettingsState])),
        ),
      ),
    onSuccess: (fresh, sent) => {
      refresh(fresh)
      // drop the edits that were sent; what was typed while the save ran stays
      setEdits((e) =>
        Object.fromEntries(
          Object.entries(e).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(sent[k as keyof SettingsState])),
        ),
      )
      setSaved(true)
      setTimeout(() => setSaved(false), 1200)
    },
  })

  // clear one secret on its own ("-"), keeping the other unsaved edits: they
  // only pick up the fresh *Set flags
  const clear = useMutation({
    mutationFn: (k: keyof SettingsState) => api.put<SettingsState>('/api/settings', { [k]: '-' }),
    onSuccess: (fresh, k) => {
      refresh(fresh)
      setEdits((e) => {
        // the *Set flags follow the fetched state; the cleared secret reads blank again
        const { [k]: _gone, ...rest } = e
        return Object.fromEntries(Object.entries(rest).filter(([n]) => !n.endsWith('Set')))
      })
    },
  })
  const clearSecret = (k: keyof SettingsState) => clear.mutate(k)

  const set = <K extends keyof SettingsState>(k: K, v: SettingsState[K]) => {
    // a refusal of this field is stale once it is edited
    if (refusal(save.error?.message, k) !== undefined) save.reset()
    setEdits((e) => ({ ...e, [k]: v }))
  }

  // field value comes from an env var: input is disabled, EnvBadge shown
  const locked = (k: keyof SettingsState) => form?.envLocked?.includes(k) ?? false

  // unsaved changes: the edits differ from the fetched state, compared with
  // the same blanked secrets
  const dirty =
    !!seeded &&
    Object.entries(edits).some(([k, v]) => JSON.stringify(v) !== JSON.stringify(seeded[k as keyof SettingsState]))

  // what is wrong with one field: the save just refused it (the backend
  // prefixes the field name), or its stored value broke since it was saved
  // (host no longer resolves); editing the field hides the latter.
  const issue = (k: keyof SettingsState) => {
    const msg = save.error?.message
    const refused = refusal(msg, k)
    if (refused !== undefined) return refusalText(refused, t)
    if (data?.fieldIssues?.[k] && form?.[k] === data[k]) return data.fieldIssues[k]
    return undefined
  }

  // drop the edits: back to the fetched state
  const reset = () => setEdits({})

  return { form, set, save, saved, locked, dirty, issue, reset, clearSecret, isError, refetch }
}

// Error line under a field, wired to its input via aria-describedby.
export function FieldIssue({ id, msg }: { id: string; msg?: string }) {
  const { t } = useTranslation()
  if (!msg) return null
  return (
    <span id={id} className="mt-1 block text-err">
      {t('settings.fieldIssue', { msg })}
    </span>
  )
}

// The ENV chip next to a field label whose value an env var forces.
export const EnvBadge = EnvChip

// The save bar: there only while something is unsaved (and for a moment
// after a save, to say it worked). Verwerfen drops the edits. On a phone it
// sits in the shell's footer row above the tab bar, on a desktop it sticks
// to the bottom of the section.
export function SaveBar({
  form,
  save,
  saved,
  dirty,
  reset,
}: {
  form: SettingsState
  save: UseMutationResult<SettingsState, Error, SettingsState>
  saved: boolean
  dirty: boolean
  reset: () => void
}) {
  return (
    <SaveBarView
      dirty={dirty}
      saved={saved}
      pending={save.isPending}
      error={save.error?.message}
      onSave={() => save.mutate(form)}
      onDiscard={() => {
        save.reset()
        reset()
      }}
    />
  )
}

/** The save bar of any form: what SaveBar draws, without the settings form. */
export function SaveBarView({
  dirty,
  saved,
  pending,
  error,
  onSave,
  onDiscard,
}: {
  dirty: boolean
  saved: boolean
  pending: boolean
  error?: string
  onSave: () => void
  onDiscard: () => void
}) {
  const { t } = useTranslation()
  const text = dirty ? t('settings.unsaved') : saved ? t('settings.saved') : ''
  // the live region is there before its text, or a screen reader never
  // announces it; the bar's own copy of the text is hidden from it
  const live = (
    <span role="status" className="sr-only">
      {text}
    </span>
  )
  if (!dirty && !saved && !error) return live
  return (
    <>
      {live}
      <PageFooter>
        <div className="set-save" role="region" aria-label={t('settings.save')}>
          <span aria-hidden>{text}</span>
          {dirty && (
            <>
              <Button onClick={onDiscard} disabled={pending}>
                {t('common.discard')}
              </Button>
              <Button variant="primary" onClick={onSave} disabled={pending}>
                {t('settings.save')}
              </Button>
            </>
          )}
          {error && <span role="alert">{saveErrorText(error, t)}</span>}
        </div>
      </PageFooter>
    </>
  )
}
