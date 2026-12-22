import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trans, useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { Badge, Button, Input, Select, SettingsField, Switch } from 'fluid-lycoris'
import './integrations.css'
import { api, ApiError, type PlexAccount as PlexAccountT, type PlexLinkStart } from '../../api'
import { useAiModels } from '../../hooks'
import { FieldIssue, SaveBar, useSettingsForm, type SettingsState } from './useSettingsForm'
import { EnvChip, ListSetting, LoadGate, SecretSetting, SettingsPanel, SwitchSetting, TextSetting } from './ui'
import { UnsavedGuard } from '../../hooks/useUnsavedGuard'
import { useConfirm } from '../../components/confirm'
import { useFailToast } from '../../components/toast'
import PlexServerSignIn from '../../components/PlexServerSignIn'
import JellyfinQuickConnect from '../../components/JellyfinQuickConnect'
import { copyText } from '../../clipboard'
import { ANILIST_ME, Ok } from './LinkedAccounts'
import { useHashPanel } from './maintenance'

// The status queries, shared by the panels and the strip on top so
// React Query serves both from one request. The user's own AniList and
// TMDB accounts live under Account; the strip reads their cached state.
interface TvdbMe {
  configured: boolean
  connected: boolean
  error?: string
}
interface AnimescheduleMe {
  configured: boolean
  connected: boolean
  error?: string
}
interface PlexMe {
  configured: boolean
  connected: boolean
  username?: string
  server?: string
  error?: string
  kind?: 'plex' | 'jellyfin'
  choose?: boolean
  auth?: 'signin' | 'token' | 'env'
}
interface AiStatus {
  configured: boolean
  connected?: boolean
  error?: string
}
const TVDB_ME = { queryKey: ['tvdb-me'], queryFn: () => api.get<TvdbMe>('/api/tvdb/me') }
const ANIMESCHEDULE_ME = {
  queryKey: ['animeschedule-me'],
  queryFn: () => api.get<AnimescheduleMe>('/api/animeschedule/me'),
}
const PLEX_ME = { queryKey: ['plex-me'], queryFn: () => api.get<PlexMe>('/api/plex/me') }
const AI_STATUS = { queryKey: ['ai-status'], queryFn: () => api.get<AiStatus>('/api/ai/status') }

export default function Integrations() {
  const { t } = useTranslation()
  useHashPanel()
  const { form, set, save, saved, locked, dirty, issue, reset, clearSecret, isError, refetch } = useSettingsForm()
  const media = useQuery(PLEX_ME).data
  if (!form) return <LoadGate error={isError} onRetry={() => refetch()} />
  // the sign-in is the way in; the fields by hand are the fallback and stay
  // folded unless that is how the server is connected right now
  const manual = (kind: 'plex' | 'jellyfin') =>
    !!media?.configured && (media.kind ?? 'plex') === kind && media.auth === 'token'
  const plexSet = form.plexTokenSet && !!form.plexUrl
  const jellyfinSet = form.jellyfinTokenSet && !!form.jellyfinUrl
  // the server the library features run on right now, as the backend sees it
  const active = media?.configured ? (media.kind ?? 'plex') : ''
  const inactive = (kind: 'plex' | 'jellyfin') =>
    active && active !== kind ? (
      <p className="text-ctl-sm text-t-muted">
        {t('settings.mediaServerInactive', { active: active === 'plex' ? 'Plex' : 'Jellyfin' })}
      </p>
    ) : null
  // the library options belong to whichever media server is in use (Plex wins
  // when both are set), so they show under that server's panel
  const library = (
    <>
      <PlexSections
        value={form.plexSections}
        onChange={(v) => set('plexSections', v)}
        sources={form.plexSectionSources}
        onSources={(v) => set('plexSectionSources', v)}
        anime={form.plexSectionAnime}
        onAnime={(v) => set('plexSectionAnime', v)}
        tvdb={form.tvdbApiKeySet}
        libraries={form.plexLibraries}
        issue={issue('plexSections') ?? issue('plexSectionSources') ?? issue('plexSectionAnime')}
      />
      <ListSetting
        label={t('settings.plexRoots')}
        hint={t('settings.plexRootsHint')}
        rows={3}
        placeholder={'/media/anime => /mnt/disk1/anime\n/media/serien => /mnt/disk2/serien'}
        value={form.plexRoots}
        issue={issue('plexRoots')}
        onChange={(v) => set('plexRoots', v)}
      />
      <SwitchSetting
        label={t('settings.plexSkipOwned')}
        hint={t('settings.plexSkipOwnedHint')}
        checked={form.plexSkipOwned}
        issue={issue('plexSkipOwned')}
        onChange={(v) => set('plexSkipOwned', v)}
      />
    </>
  )

  // one panel per provider, the connection status as its first line and the
  // fields below it, so the page scans as "what is set up" before "how"
  return (
    <>
      <UnsavedGuard dirty={dirty} />
      <SettingsPanel id="anilist" title="AniList">
        <AnilistOwnApp form={form} set={set} locked={locked} clearSecret={clearSecret} issue={issue} />
      </SettingsPanel>

      <SettingsPanel id="tmdb" title="TMDB">
        <SecretSetting
          label={t('settings.tmdbApiKey')}
          hint={
            <>
              {t('settings.tmdbApiKeyHint')} {t('settings.tmdbApiKeyMissing')}
            </>
          }
          env={locked('tmdbApiKey')}
          stored={form.tmdbApiKeySet}
          value={form.tmdbApiKey ?? ''}
          issue={issue('tmdbApiKey')}
          onChange={(v) => set('tmdbApiKey', v)}
          onRemove={() => clearSecret('tmdbApiKey')}
        />
      </SettingsPanel>

      <SettingsPanel id="tvdb" title="TVDB">
        <TvdbAccount />
        <SecretSetting
          label={t('settings.tvdbApiKey')}
          hint={t('settings.tvdbApiKeyHint')}
          env={locked('tvdbApiKey')}
          stored={form.tvdbApiKeySet}
          value={form.tvdbApiKey ?? ''}
          issue={issue('tvdbApiKey')}
          onChange={(v) => set('tvdbApiKey', v)}
          onRemove={() => clearSecret('tvdbApiKey')}
        />
      </SettingsPanel>

      <SettingsPanel id="animeschedule" title="AnimeSchedule">
        <AnimescheduleAccount />
        <SecretSetting
          label={t('settings.animescheduleToken')}
          hint={t('settings.animescheduleTokenHint')}
          env={locked('animescheduleToken')}
          stored={form.animescheduleTokenSet}
          value={form.animescheduleToken ?? ''}
          issue={issue('animescheduleToken')}
          onChange={(v) => set('animescheduleToken', v)}
          onRemove={() => clearSecret('animescheduleToken')}
        />
      </SettingsPanel>

      {plexSet && jellyfinSet && (
        <SettingsPanel id="media" title={t('settings.mediaServer')}>
          {media?.choose && (
            <p className="text-ctl-sm text-err" role="alert">
              {t('settings.mediaServerChoose')}
            </p>
          )}
          <SettingsField
            label={t('settings.mediaServerUse')}
            hint={t('settings.mediaServerHint')}
            htmlFor="media-server"
          >
            <Select
              id="media-server"
              value={form.mediaServer}
              disabled={locked('mediaServer')}
              aria-invalid={issue('mediaServer') ? true : undefined}
              aria-describedby={issue('mediaServer') ? 'media-server-i' : undefined}
              onChange={(e) => set('mediaServer', e.target.value)}
            >
              {!form.mediaServer && (
                <option value="" hidden>
                  {t('settings.mediaServerPick')}
                </option>
              )}
              <option value="plex">Plex</option>
              <option value="jellyfin">Jellyfin</option>
            </Select>
            <FieldIssue id="media-server-i" msg={issue('mediaServer')} />
          </SettingsField>
        </SettingsPanel>
      )}

      <SettingsPanel id="plex" title="Plex">
        <PlexAccount kind="plex" />
        {inactive('plex')}
        {!locked('plexUrl') && !locked('plexToken') && (
          <PlexRow label={t('settings.plexRowServer')}>
            <PlexServerSignIn
              connected={form.plexTokenSet && !!form.plexUrl}
              onConnected={(res) => set('plexUrl', res.url)}
            />
          </PlexRow>
        )}
        {active !== 'jellyfin' && !media?.choose && (
          <PlexRow label={t('settings.plexRowWatchlist')}>
            <PlexWatchlistAccount />
          </PlexRow>
        )}
        {/* the sign-in fills both; by hand for a server plex.tv does not list,
            or an address it does not know */}
        <details className="sf-disc" open={locked('plexUrl') || locked('plexToken') || manual('plex') || undefined}>
          <summary>{t('settings.plexManual')}</summary>
          <TextSetting
            label={t('settings.plexUrl')}
            env={locked('plexUrl')}
            mono
            placeholder="https://plex.example.com"
            value={form.plexUrl}
            issue={issue('plexUrl')}
            onChange={(v) => set('plexUrl', v)}
          />
          <SecretSetting
            label={t('settings.plexToken')}
            hint={t('settings.plexTokenHint')}
            env={locked('plexToken')}
            stored={form.plexTokenSet}
            value={form.plexToken ?? ''}
            issue={issue('plexToken')}
            onChange={(v) => set('plexToken', v)}
            onRemove={() => clearSecret('plexToken')}
          />
        </details>
        {active === 'plex' && library}
      </SettingsPanel>

      <SettingsPanel id="jellyfin" title="Jellyfin">
        <PlexAccount kind="jellyfin" />
        {inactive('jellyfin')}
        <TextSetting
          label={t('settings.jellyfinUrl')}
          hint={t('settings.jellyfinUrlFirst')}
          env={locked('jellyfinUrl')}
          issue={issue('jellyfinUrl')}
          mono
          placeholder="https://jellyfin.example.com"
          value={form.jellyfinUrl}
          onChange={(v) => set('jellyfinUrl', v)}
        />
        {!locked('jellyfinUrl') && !locked('jellyfinToken') && (
          <JellyfinQuickConnect
            server={form.jellyfinUrl}
            disabled={!form.jellyfinUrl}
            label={jellyfinSet ? t('settings.jellyfinSignInOther') : t('settings.jellyfinSignIn')}
          />
        )}
        {active === 'jellyfin' && <JellyfinFavoritesAccount />}
        {/* by hand: an API key from the Jellyfin dashboard, for a server with
            Quick Connect switched off */}
        <details className="sf-disc" open={locked('jellyfinToken') || manual('jellyfin') || undefined}>
          <summary>{t('settings.jellyfinManual')}</summary>
          <SecretSetting
            label={t('settings.jellyfinToken')}
            hint={t('settings.jellyfinTokenHint')}
            env={locked('jellyfinToken')}
            stored={form.jellyfinTokenSet}
            value={form.jellyfinToken ?? ''}
            issue={issue('jellyfinToken')}
            onChange={(v) => set('jellyfinToken', v)}
            onRemove={() => clearSecret('jellyfinToken')}
          />
        </details>
        {active === 'jellyfin' && library}
      </SettingsPanel>

      <ArrPanel form={form} set={set} issue={issue} />

      <SettingsPanel id="ai" title={t('settings.ai')}>
        <AiAccount />
        <TextSetting
          label={t('settings.aiBaseUrl')}
          hint={t('settings.aiBaseUrlHint')}
          env={locked('aiBaseUrl')}
          issue={issue('aiBaseUrl')}
          mono
          placeholder="http://litellm.example.com:4000/v1"
          value={form.aiBaseUrl}
          onChange={(v) => set('aiBaseUrl', v)}
        />
        <SecretSetting
          label={t('settings.aiApiKey')}
          hint={t('settings.aiApiKeyHint')}
          env={locked('aiApiKey')}
          stored={form.aiApiKeySet}
          value={form.aiApiKey ?? ''}
          issue={issue('aiApiKey')}
          onChange={(v) => set('aiApiKey', v)}
          onRemove={() => clearSecret('aiApiKey')}
        />
        <AiModelField
          value={form.aiModel}
          locked={locked('aiModel')}
          issue={issue('aiModel')}
          onChange={(m) => set('aiModel', m)}
        />
        <TextSetting
          label={t('settings.aiSearchUrl')}
          hint={t('settings.aiSearchUrlHint')}
          env={locked('aiSearchUrl')}
          issue={issue('aiSearchUrl')}
          mono
          placeholder="http://searxng.example.com:8080"
          value={form.aiSearchUrl}
          onChange={(v) => set('aiSearchUrl', v)}
        />
      </SettingsPanel>

      <SettingsPanel id="homeassistant" title={t('settings.homeAssistant')}>
        <TextSetting
          label={t('settings.haWebhookUrl')}
          hint={t('settings.haWebhookUrlHint')}
          issue={issue('haWebhookUrl')}
          mono
          placeholder="http://homeassistant.local:8123/api/webhook/weebsync"
          value={form.haWebhookUrl}
          onChange={(v) => set('haWebhookUrl', v)}
        />
        <p className="t-sf-h">
          <Link className="t-link" to="/settings/security#api-token">
            {t('settings.linkApiToken')}
          </Link>
        </p>
      </SettingsPanel>

      <SaveBar form={form} save={save} saved={saved} dirty={dirty} reset={reset} />
    </>
  )
}

// A labelled row of the Plex panel: the server sign-in and the own watchlist
// both go through plex.tv, so each says what it is for.
function PlexRow({ label, children }: { label: string; children: ReactNode }) {
  const id = useId()
  return (
    <div role="group" aria-labelledby={id} className="mt-3 grid gap-1">
      <p id={id} className="t-sf-h font-medium">
        {label}
      </p>
      {children}
    </div>
  )
}

// Plex library sections: pick which to use and choose the metadata source
// per library (AniList for anime, TMDB for live action). A library without a
// stored choice defaults to AniList when its title contains "anime".
interface PlexSection {
  key: string
  type: string
  title: string
  agent?: string // Plex scanner agent, e.g. tv.plex.agents.series | com.plexapp.agents.hama
  provider?: string // catalog Plex uses for this library: tvdb | tmdb | ''
  ordering?: string // raw showOrdering value, shown as a tooltip
}

// combined source: AniList metadata plus TVDB aired mapping
const ANILIST_TVDB = 'anilist+tvdb'

// TVDB is offered as a third source for show libraries only, and only with a
// key configured: Plex carries no tvdb guid for movies and TVDB has no
// collections, so there is nothing to suggest for a movie library.
function PlexSections({
  value,
  onChange,
  sources,
  onSources,
  anime,
  onAnime,
  tvdb,
  libraries,
  issue,
}: {
  value: string
  onChange: (v: string) => void
  sources: string
  onSources: (v: string) => void
  anime: string
  onAnime: (v: string) => void
  tvdb: boolean
  libraries?: { title: string; roots: string[] }[] // auto-detected local mounts per library
  /** what the save refused about the sections, sources or anime flags */
  issue?: string
}) {
  const { t } = useTranslation()
  const { data: sections = [], error } = useQuery<PlexSection[]>({
    queryKey: ['plex-sections'],
    queryFn: () => api.get('/api/plex/sections'),
    retry: false,
  })
  const selected = new Set(
    value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  const srcMap = new Map(
    sources
      .split(',')
      .map((kv) => kv.trim())
      .filter((kv) => kv.includes(':'))
      .map((kv) => [kv.slice(0, kv.indexOf(':')), kv.slice(kv.indexOf(':') + 1)] as [string, string]),
  )
  // mirrors DefaultSectionSource in the backend: anime keeps AniList, the rest
  // follows the catalog Plex itself uses. An anime library that Plex orders by
  // TVDB starts with the combined source, so the aired mapping is prepared.
  const defaultSource = (s: PlexSection) => {
    const anime = s.title.toLowerCase().includes('anime')
    if (anime) return s.provider === 'tvdb' && s.type === 'show' ? ANILIST_TVDB : 'anilist'
    if (s.type === 'movie') return 'tmdb'
    return s.provider || 'tmdb'
  }
  const sourceOf = (s: PlexSection) => srcMap.get(s.key) ?? defaultSource(s)
  const writeSources = (map: Map<string, string>) =>
    onSources([...map.entries()].map(([k, v]) => `${k}:${v}`).join(','))

  // Which libraries hold anime. Asked explicitly because nothing else answers
  // it reliably: Plex has never heard of AniList, so an anime library is
  // normally scanned and ordered by TVDB like any other. Mirrors sectionKind in
  // the backend - the title and the AniDB-backed legacy agents only preselect.
  const animeMap = new Map(
    anime
      .split(',')
      .map((kv) => kv.trim())
      .filter((kv) => kv.includes(':'))
      .map((kv) => [kv.slice(0, kv.indexOf(':')), kv.slice(kv.indexOf(':') + 1)] as [string, string]),
  )
  const defaultAnime = (s: PlexSection) => {
    const agent = (s.agent ?? '').toLowerCase()
    return s.title.toLowerCase().includes('anime') || agent.includes('hama') || agent.includes('anidb')
  }
  const isAnime = (s: PlexSection) => (animeMap.has(s.key) ? animeMap.get(s.key) === '1' : defaultAnime(s))
  const writeAnime = (map: Map<string, string>) => onAnime([...map.entries()].map(([k, v]) => `${k}:${v}`).join(','))
  const toggle = (s: PlexSection) => {
    const next = new Set(selected)
    const nextSrc = new Map(srcMap)
    const nextAnime = new Map(animeMap)
    if (next.has(s.key)) {
      next.delete(s.key)
      nextSrc.delete(s.key)
      nextAnime.delete(s.key)
    } else {
      next.add(s.key)
      // store the preselection explicitly so the backend never guesses
      nextSrc.set(s.key, defaultSource(s))
      nextAnime.set(s.key, defaultAnime(s) ? '1' : '0')
    }
    onChange([...next].join(','))
    writeSources(nextSrc)
    writeAnime(nextAnime)
  }
  const rootsOf = (s: PlexSection) => libraries?.find((l) => l.title === s.title)?.roots ?? []
  // explicit roles: settings.css turns each row into a grid on a phone, which drops the implicit table roles in Chromium and WebKit
  /* eslint-disable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role */
  return (
    <SettingsField label={t('settings.plexSections')} hint={t('settings.plexSectionsHint')}>
      {error ? (
        <p className="sf-issue" role="alert">
          {(error as Error).message}
        </p>
      ) : (
        <table className="cat-t cat-t--lib" role="table" aria-describedby={issue ? 'plex-sections-i' : undefined}>
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">
                {t('settings.svc_library')}
              </th>
              <th scope="col" role="columnheader">
                {t('settings.svc_source')}
              </th>
              <th scope="col" role="columnheader" className="c">
                {t('settings.plexSectionAnime')}
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {sections.map((s) => {
              const on = selected.has(s.key)
              return (
                <tr key={s.key} role="row">
                  <td role="cell">
                    <label>
                      <Switch checked={on} onChange={() => toggle(s)} />
                      <span className="min-w-0">
                        <span className="block">{s.title}</span>
                        {/* the kind, and what Plex itself uses, so the
                            preselection is traceable */}
                        <span className="block text-ctl-sm text-t-muted" title={s.ordering}>
                          {s.type === 'movie' ? t('settings.plexMovies') : t('settings.plexShows')}
                          {s.provider && ` · ${t('settings.plexUses', { name: s.provider.toUpperCase() })}`}
                        </span>
                      </span>
                    </label>
                    {/* auto-detected local mounts for this library */}
                    {rootsOf(s).length > 0 && (
                      <ul className="mt-1 space-y-0.5 pl-[3.25rem] font-mono text-ctl-sm wrap-anywhere text-t-muted">
                        {rootsOf(s).map((p) => (
                          <li key={p}>{p}</li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td role="cell">
                    {on && (
                      <div className="grid gap-1">
                        <Select
                          size="sm"
                          aria-label={t('settings.plexSource', { name: s.title })}
                          value={sourceOf(s) === ANILIST_TVDB ? 'anilist' : sourceOf(s)}
                          onChange={(e) => {
                            const nextSrc = new Map(srcMap)
                            // keep the aired-mapping choice when switching to AniList
                            const keep = e.target.value === 'anilist' && sourceOf(s) === ANILIST_TVDB
                            nextSrc.set(s.key, keep ? ANILIST_TVDB : e.target.value)
                            writeSources(nextSrc)
                          }}
                        >
                          <option value="anilist">AniList</option>
                          <option value="tmdb">TMDB</option>
                          {/* the stored choice stays an option when its key is gone,
                              else the select shows another one and picking it is no change */}
                          {((tvdb && s.type === 'show') || sourceOf(s) === 'tvdb') && (
                            <option value="tvdb">TVDB</option>
                          )}
                        </Select>
                        {/* AniList for metadata, TVDB for the aired season
                            mapping: the pairing endless series need */}
                        {tvdb && s.type === 'show' && sourceOf(s).startsWith('anilist') && (
                          <Switch
                            label={t('settings.plexAiredMapping')}
                            labelClassName="text-ctl-sm text-t-secondary"
                            checked={sourceOf(s) === ANILIST_TVDB}
                            onChange={(e) => {
                              const nextSrc = new Map(srcMap)
                              nextSrc.set(s.key, e.target.checked ? ANILIST_TVDB : 'anilist')
                              writeSources(nextSrc)
                            }}
                          />
                        )}
                      </div>
                    )}
                  </td>
                  <td role="cell" className="c">
                    {on && (
                      <Switch
                        aria-label={t('settings.svc_isAnime', { name: s.title })}
                        checked={isAnime(s)}
                        onChange={(e) => {
                          const nextAnime = new Map(animeMap)
                          nextAnime.set(s.key, e.target.checked ? '1' : '0')
                          writeAnime(nextAnime)
                        }}
                      />
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <FieldIssue id="plex-sections-i" msg={issue} />
    </SettingsField>
  )
}
/* eslint-enable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role */

// Own AniList app: only needed when the built-in client id doesn't fit (own
// branding, own rate limit). Collapsed unless any of the three values is
// already set.
function AnilistOwnApp({
  form,
  set,
  locked,
  clearSecret,
  issue,
}: {
  form: SettingsState
  set: <K extends keyof SettingsState>(k: K, v: SettingsState[K]) => void
  locked: (k: keyof SettingsState) => boolean
  clearSecret: (k: keyof SettingsState) => void
  issue: (k: keyof SettingsState) => string | undefined
}) {
  const { t } = useTranslation()
  const { data } = useQuery(ANILIST_ME)
  // opened by what is saved when the page loads, then left to the user:
  // following the fields would fold it under the cursor while one is emptied
  const [open] = useState(() => !!form.anilistClientId || form.anilistSecretSet || !!form.anilistRedirectUrl)
  return (
    <details className="sf-disc" open={open || undefined}>
      <summary>{t('settings.anilistOwnApp')}</summary>
      <div className="sf-2">
        <TextSetting
          label={t('settings.anilistClientId')}
          env={locked('anilistClientId')}
          mono
          value={form.anilistClientId}
          issue={issue('anilistClientId')}
          onChange={(v) => set('anilistClientId', v)}
        />
        <SecretSetting
          label={t('settings.anilistClientSecret')}
          env={locked('anilistClientSecret')}
          stored={form.anilistSecretSet}
          value={form.anilistClientSecret ?? ''}
          issue={issue('anilistClientSecret')}
          onChange={(v) => set('anilistClientSecret', v)}
          onRemove={() => clearSecret('anilistClientSecret')}
        />
      </div>
      <TextSetting
        label={t('settings.anilistRedirectUrl')}
        note={t('settings.anilistClientHint')}
        mono
        placeholder={`${window.location.origin}/api/anilist/callback`}
        value={form.anilistRedirectUrl}
        issue={issue('anilistRedirectUrl')}
        onChange={(v) => set('anilistRedirectUrl', v)}
      />
      {/* the OAuth connect button is the user's, under Account, once this is saved */}
      {data?.configured && (
        <p className="sf-note">
          <Link className="t-link" to="/settings/account#anilist">
            {t('settings.anilistConnectInAccount')}
          </Link>
        </p>
      )}
    </details>
  )
}

// Plex connection status: the stored URL/token are checked against the server
// root, which also names the server and the linked plex.tv account. No connect
// button - Plex is configured by pasting a token above.
// PlexWatchlistAccount drives the plex.tv PIN link flow for the personal
// watchlist (separate from the instance-wide server token above): start a PIN,
// open the plex.tv auth page, poll until the user authorises.
function PlexWatchlistAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data } = useQuery<PlexAccountT>({ queryKey: ['plex-account'], queryFn: () => api.get('/api/plex/account') })
  const [pin, setPin] = useState<PlexLinkStart | null>(null)
  const [expired, setExpired] = useState(false)
  const timer = useRef<ReturnType<typeof setInterval>>(undefined)
  const fail = useFailToast()

  // false once the panel is gone: a start still awaiting must not begin polling
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      clearInterval(timer.current)
    }
  }, [])

  const start = async () => {
    // the tab opens inside the click, while the browser still counts it as
    // the user's own; it gets its address once the server has answered
    const tab = window.open('', '_blank')
    let p: PlexLinkStart
    try {
      p = await api.post<PlexLinkStart>('/api/plex/link/start')
    } catch (e) {
      tab?.close()
      return fail(e)
    }
    if (!alive.current) return tab?.close()
    setPin(p)
    setExpired(false)
    if (tab) {
      tab.opener = null
      tab.location.href = p.url
    }
    clearInterval(timer.current)
    // the server forgets a link request after ten minutes and answers 404
    // from then on; polling stops there instead of asking every 2 s forever
    const until = Date.now() + 10 * 60_000
    const giveUp = () => {
      clearInterval(timer.current)
      setPin(null)
      setExpired(true)
    }
    timer.current = setInterval(async () => {
      if (Date.now() > until) return giveUp()
      try {
        const res = await api.get<PlexAccountT>(`/api/plex/link/poll?id=${p.id}`)
        if (res.linked) {
          clearInterval(timer.current)
          setPin(null)
          qc.invalidateQueries({ queryKey: ['plex-account'] })
        }
      } catch (e) {
        // plex.tv unreachable for a moment: the next round asks again
        if (e instanceof ApiError && e.status === 404) giveUp()
      }
    }, 2000)
  }

  const unlink = async () => {
    try {
      await api.del('/api/plex/account')
    } catch (e) {
      return fail(e)
    }
    qc.invalidateQueries({ queryKey: ['plex-account'] })
  }
  const cancel = () => {
    clearInterval(timer.current)
    setPin(null)
  }

  return (
    <div className="sf-acts">
      {data?.linked ? (
        <>
          <Ok>
            <Trans i18nKey="settings.svc_watchlistAs" values={{ user: data.user }} components={{ b: <b /> }} />
          </Ok>
          <Button size="sm" onClick={unlink}>
            {t('settings.plexWatchlistUnlink')}
          </Button>
        </>
      ) : pin ? (
        <>
          {/* the way on when the browser held the tab back */}
          <a className="t-link" href={pin.url} target="_blank" rel="noreferrer">
            {t('settings.plexOpenTab')}
          </a>
          <Button size="sm" onClick={cancel}>
            {t('common.cancel')}
          </Button>
        </>
      ) : (
        <Button size="sm" onClick={start}>
          {t('settings.plexWatchlistLink')}
        </Button>
      )}
      {/* there before its text, so a screen reader announces the code and the outcome */}
      <span role="status" className="empty:hidden">
        {pin
          ? t('settings.plexWatchlistPending', { code: pin.code })
          : expired
            ? t('settings.plexWatchlistExpired')
            : null}
      </span>
    </div>
  )
}

// JellyfinFavoritesAccount links the user's own Jellyfin account by Quick
// Connect; its favourites are the watchlist a plex.tv account gives with Plex.
function JellyfinFavoritesAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data } = useQuery<PlexAccountT>({ queryKey: ['plex-account'], queryFn: () => api.get('/api/plex/account') })
  const fail = useFailToast()
  const unlink = async () => {
    try {
      await api.del('/api/plex/account')
    } catch (e) {
      return fail(e)
    }
    qc.invalidateQueries({ queryKey: ['plex-account'] })
  }
  if (data?.linked) {
    return (
      <div className="sf-acts">
        <Ok>
          <Trans i18nKey="settings.svc_watchlistAs" values={{ user: data.user }} components={{ b: <b /> }} />
        </Ok>
        <Button size="sm" onClick={unlink}>
          {t('settings.plexWatchlistUnlink')}
        </Button>
      </div>
    )
  }
  return <JellyfinQuickConnect label={t('settings.jellyfinFavoritesLink')} />
}

// PlexAccount is the connection status line of the server panel named by kind;
// the other panel stays quiet while that server is the one in use.
function PlexAccount({ kind }: { kind: 'plex' | 'jellyfin' }) {
  const { t } = useTranslation()
  const { data } = useQuery(PLEX_ME)
  if (!data || data.choose) return null // the choice panel speaks for both
  if (data.configured && (data.kind ?? 'plex') !== kind) return null
  if (!data.configured && kind === 'jellyfin') return <span>{t('settings.jellyfinNotConfigured')}</span>
  return (
    <div className="sf-acts">
      {data.connected ? (
        // carries a user name and a server name, so its length is the user's,
        // not the designer's - it may run over two lines on a phone
        <Ok>
          <Trans
            i18nKey={data.username ? 'settings.svc_plexAs' : 'settings.svc_plexTo'}
            values={{ user: data.username, server: data.server }}
            components={{ b: <b /> }}
          />
        </Ok>
      ) : data.configured ? (
        <span className="text-ctl-sm text-err" role="alert">
          {data.error}
        </span>
      ) : (
        <span>{t('settings.plexNotConfigured')}</span>
      )}
    </div>
  )
}

// TVDB connection status. The v4 login returns a bare token, so there is no
// account name to show - only whether the key is accepted.
// WeebSync as a source for Sonarr/Radarr (via Prowlarr or directly): one key
// switches the indexer and the download client on, nothing runs without it.
// The key stays readable here: it goes into three apps, and one that was gone
// after a reload got regenerated, which cut all of them off. The folder and
// the path mapping are ordinary settings and go through the save bar.
function ArrPanel({
  form,
  set,
  issue,
}: {
  form: SettingsState
  set: <K extends keyof SettingsState>(k: K, v: SettingsState[K]) => void
  issue: (k: keyof SettingsState) => string | undefined
}) {
  const { t } = useTranslation()
  const confirm = useConfirm()
  const qc = useQueryClient()
  const [copied, setCopied] = useState('')
  const [error, setError] = useState('')
  const refresh = () => qc.invalidateQueries({ queryKey: ['settings'] })
  const generate = useMutation({
    mutationFn: () => api.post<{ token: string }>('/api/settings/arr-key'),
    onSuccess: (out) => {
      qc.setQueryData(['arr-key'], out)
      setError('')
      refresh()
    },
    onError: (e: Error) => setError(e.message),
  })
  const revoke = useMutation({
    mutationFn: () => api.del('/api/settings/arr-key'),
    onSuccess: () => {
      qc.removeQueries({ queryKey: ['arr-key'] })
      refresh()
    },
    onError: (e: Error) => setError(e.message),
  })
  // the form is a one-shot copy; the live settings follow generate/revoke
  const { data: live } = useQuery<SettingsState>({ queryKey: ['settings'], queryFn: () => api.get('/api/settings') })
  const on = live?.arrKeySet ?? form.arrKeySet
  // 404 for a key minted before keys were kept: only its hash exists
  const stored = useQuery({
    queryKey: ['arr-key'],
    queryFn: () => api.get<{ token: string }>('/api/settings/arr-key'),
    enabled: on,
    retry: false,
  })
  const key = on ? (stored.data?.token ?? '') : ''
  const legacy = on && stored.error instanceof ApiError && stored.error.status === 404
  const origin = window.location.origin
  const host = window.location.hostname
  const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80')
  const copy = async (what: string, value: string) => {
    const ok = await copyText(value)
    setCopied(ok ? what : '')
    setError(ok ? '' : t('settings.arrCopyFailed'))
  }
  const rows: [string, string, string][] = [
    ['indexer', t('settings.arrIndexerUrl'), `${origin}/api/arr/newznab`],
    ['clientHost', t('settings.arrClientHost'), host],
    ['clientPort', t('settings.arrClientPort'), port],
    ['clientBase', t('settings.arrClientBase'), '/api/arr/sab'],
  ]
  return (
    <SettingsPanel
      id="arr"
      title="Sonarr / Radarr"
      badge={<Badge tone={on ? 'ok' : 'neutral'}>{on ? t('settings.arrOn') : t('settings.arrOff')}</Badge>}
      desc={t('settings.arrIntro')}
    >
      <div className="sf-acts">
        <Button
          size="sm"
          disabled={generate.isPending}
          onClick={async () => {
            if (!on || (await confirm({ message: t('settings.arrConfirmRegenerate'), destructive: true })))
              generate.mutate()
          }}
        >
          {on ? t('settings.arrKeyRegenerate') : t('settings.arrKeyGenerate')}
        </Button>
        {on && (
          <Button
            size="sm"
            variant="danger"
            disabled={revoke.isPending}
            onClick={async () => {
              if (await confirm({ message: t('settings.arrConfirmOff'), destructive: true })) revoke.mutate()
            }}
          >
            {t('settings.arrTurnOff')}
          </Button>
        )}
      </div>
      {key && (
        <SettingsField label={t('settings.arrKeyShowOnce')} htmlFor="arr-key">
          <div className="sec-row">
            <Input
              id="arr-key"
              kind="code"
              className="font-mono"
              readOnly
              value={key}
              onFocus={(e) => e.target.select()}
            />
            <Button
              size="sm"
              className="shrink-0"
              aria-label={`${t('settings.apiTokenCopy')}: ${t('settings.arrKeyShowOnce')}`}
              onClick={() => copy('key', key)}
            >
              {t('settings.apiTokenCopy')}
            </Button>
          </div>
        </SettingsField>
      )}
      {legacy && <p className="sf-note text-warn">{t('settings.arrKeyLegacy')}</p>}
      {on && !form.arrCompleteDir.trim() && (
        <p className="sf-note text-warn" role="alert">
          {t('settings.arrCompleteDirMissing')}
        </p>
      )}
      {on && (
        <>
          <TextSetting
            label={t('settings.arrCompleteDir')}
            hint={t('settings.arrCompleteDirHint')}
            mono
            placeholder="/media/downloads"
            value={form.arrCompleteDir}
            issue={issue('arrCompleteDir')}
            onChange={(v) => set('arrCompleteDir', v)}
          />
          <ListSetting
            label={t('settings.arrRoots')}
            hint={t('settings.arrRootsHint')}
            rows={2}
            placeholder="/data => /mnt/media"
            value={form.arrRoots}
            issue={issue('arrRoots')}
            onChange={(v) => set('arrRoots', v)}
          />
          <SettingsField label={t('settings.arrSetup')} hint={t('settings.arrSetupHint')}>
            <dl className="int-copy">
              {rows.map(([id, label, value]) => (
                <div key={id}>
                  <dt>{label}</dt>
                  <dd>
                    <code>{value}</code>
                    <Button
                      size="sm"
                      className="shrink-0"
                      aria-label={`${t('settings.apiTokenCopy')}: ${label}`}
                      onClick={() => copy(id, value)}
                    >
                      {t('settings.apiTokenCopy')}
                    </Button>
                  </dd>
                </div>
              ))}
            </dl>
          </SettingsField>
        </>
      )}
      {copied && (
        <p className="sf-note text-ok" role="status">
          {t('settings.apiTokenCopied')}
        </p>
      )}
      {error && (
        <p className="sf-issue" role="alert">
          {error}
        </p>
      )}
    </SettingsPanel>
  )
}

function TvdbAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [testing, setTesting] = useState(false)
  const fail = useFailToast()
  const { data } = useQuery(TVDB_ME)
  // force=1 bypasses the backend's 24h token cache, so a changed key is
  // actually re-tested. fetchQuery writes into the same cache entry.
  const test = async () => {
    setTesting(true)
    try {
      await qc.fetchQuery({
        queryKey: TVDB_ME.queryKey,
        queryFn: () => api.get<TvdbMe>('/api/tvdb/me?force=1'),
        staleTime: 0,
      })
    } catch (e) {
      fail(e)
    } finally {
      setTesting(false)
    }
  }
  if (!data || (!data.configured && !data.error)) return null
  return (
    <div className="sf-acts">
      {data.connected ? (
        <Ok>{t('settings.tvdbConnected')}</Ok>
      ) : data.configured ? (
        <span className="text-ctl-sm text-err" role="alert">
          {data.error}
        </span>
      ) : null}
      {data.configured && (
        <Button size="sm" disabled={testing} onClick={test}>
          {t('settings.tvdbTest')}
        </Button>
      )}
    </div>
  )
}

function AnimescheduleAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [testing, setTesting] = useState(false)
  const fail = useFailToast()
  const { data } = useQuery(ANIMESCHEDULE_ME)
  // the backend caches nothing here; fetchQuery only writes into the same
  // cache entry so the badge changes
  const test = async () => {
    setTesting(true)
    try {
      await qc.fetchQuery({
        queryKey: ANIMESCHEDULE_ME.queryKey,
        queryFn: () => api.get<AnimescheduleMe>('/api/animeschedule/me?force=1'),
        staleTime: 0,
      })
    } catch (e) {
      fail(e)
    } finally {
      setTesting(false)
    }
  }
  if (!data || (!data.configured && !data.error)) return null
  return (
    <div className="sf-acts">
      {data.connected ? (
        <Ok>{t('settings.animescheduleConnected')}</Ok>
      ) : data.configured ? (
        <span className="text-ctl-sm text-err" role="alert">
          {data.error}
        </span>
      ) : null}
      {data.configured && (
        <Button size="sm" disabled={testing} onClick={test}>
          {t('settings.animescheduleTest')}
        </Button>
      )}
    </div>
  )
}

// The model field: a dropdown of what the saved endpoint serves, with the
// stored value kept as an option when the list no longer has it; a plain
// input while no list is available (endpoint not saved yet, or failing).
function AiModelField({
  value,
  locked,
  issue,
  onChange,
}: {
  value: string
  locked: boolean
  issue?: string
  onChange: (m: string) => void
}) {
  const { t } = useTranslation()
  const { data, isFetching, refetch } = useAiModels()
  const models = data?.models ?? []
  const options = value && !models.includes(value) ? [value, ...models] : models
  return (
    <SettingsField
      label={t('settings.aiModel')}
      htmlFor="ai-model"
      hint={t('settings.aiModelHint')}
      badge={<EnvChip show={locked} />}
    >
      <div className="sec-row">
        {options.length > 0 ? (
          <Select
            id="ai-model"
            className="font-mono"
            wrapperClassName="min-w-0 flex-1"
            value={value}
            disabled={locked}
            aria-invalid={issue ? true : undefined}
            aria-describedby={issue ? 'ai-model-i' : undefined}
            onChange={(e) => onChange(e.target.value)}
          >
            {options.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        ) : (
          <Input
            id="ai-model"
            kind="code"
            className="font-mono"
            placeholder="gpt-4o-mini"
            value={value}
            readOnly={locked}
            aria-invalid={issue ? true : undefined}
            aria-describedby={issue ? 'ai-model-i' : undefined}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
        {data && (
          <Button size="sm" className="shrink-0" disabled={isFetching} onClick={() => refetch()}>
            {t('settings.aiModelsReload')}
          </Button>
        )}
      </div>
      <FieldIssue id="ai-model-i" msg={issue} />
      {data?.error && (
        <p className="sf-issue" role="alert">
          {data.error}
        </p>
      )}
    </SettingsField>
  )
}

// Connection state of the assistant endpoint; the test button lists the
// endpoint's models, which exercises URL and key without spending tokens.
function AiAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [testing, setTesting] = useState(false)
  const fail = useFailToast()
  const { data } = useQuery(AI_STATUS)
  const test = async () => {
    setTesting(true)
    try {
      await qc.fetchQuery({
        queryKey: AI_STATUS.queryKey,
        queryFn: () => api.get<AiStatus>('/api/ai/status?force=1'),
        staleTime: 0,
      })
    } catch (e) {
      fail(e)
    } finally {
      setTesting(false)
    }
  }
  if (!data || (!data.configured && !data.error)) return null
  return (
    <div className="sf-acts">
      {data.connected ? (
        <Ok>{t('settings.aiConnected')}</Ok>
      ) : data.error ? (
        <span className="text-ctl-sm text-err" role="alert">
          {data.error}
        </span>
      ) : null}
      {data.configured && (
        <Button size="sm" disabled={testing} onClick={test}>
          {t('settings.aiTest')}
        </Button>
      )}
    </div>
  )
}
