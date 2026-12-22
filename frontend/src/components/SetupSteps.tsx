import { useState, type ChangeEvent, type CSSProperties, type FormEvent, type ReactNode, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleCheck } from 'lucide-react'
import { Button, Help, Input, Segmented } from 'fluid-lycoris'
import { api, fmtBytes, keyConflictOf, type DiskUsage, type KeyConflict, type SystemStatus } from '../api'
import HostKeyPrompt from './HostKeyPrompt'
import { useSettingsForm, EnvBadge } from '../pages/settings/useSettingsForm'
import LegacyImport from './LegacyImport'
import { GlobalLimitInput } from './QueueManager'
import PlexServerSignIn from './PlexServerSignIn'
import JellyfinQuickConnect from './JellyfinQuickConnect'
import Loading from './Loading'
import '../pages/settings/settings.css' // .sf-disc for the folded fallback

// The setup steps that need a session: import, server, storage, metadata.
// Split out of Setup.tsx only so its settings query mounts after the account
// exists - the wizard frame, the step indicator and the step order live there.
export type RestStep = 'import' | 'server' | 'storage' | 'meta'

/** What the steps after the account left behind, for the closing summary. */
export interface SetupSummary {
  server?: string
  imported: boolean
  roots: number
  meta: string[]
}

// 409 from /test = SSH host key unknown or changed; nothing is pinned until the
// user reviews the fingerprint (same contract as the servers page).

/** A step's heading: the wizard moves focus here on every step change. */
export function SetupHeading({ headingRef, children }: { headingRef: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <h2 ref={headingRef} tabIndex={-1} className="ws-su-h">
      {children}
    </h2>
  )
}

/**
 * The wizard's one footer, sticking to the bottom edge: back at the left, then
 * skip on an optional step and the step's main action at the right.
 */
export function SetupFoot({
  onBack,
  onSkip,
  skipLabel,
  error,
  children,
}: {
  onBack?: () => void
  onSkip?: () => void
  skipLabel?: string
  error?: ReactNode
  children?: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <div className="ws-su-foot">
      <div className="ws-su-foot-in">
        {error && (
          <p id="setup-error" className="ws-login-err" role="alert">
            {error}
          </p>
        )}
        {onBack && <Button onClick={onBack}>{t('setup.back')}</Button>}
        <span className="ws-su-sp" />
        {onSkip && <Button onClick={onSkip}>{skipLabel ?? t('setup.skip')}</Button>}
        {children}
      </div>
    </div>
  )
}

/**
 * A wizard field's label, with its explanation behind a question mark beside
 * it (never inside the label, which would become part of its name) and an
 * optional badge at the row's end.
 */
export function SetupLabel({
  label,
  htmlFor,
  id,
  help,
  helpId,
  badge,
}: {
  label: string
  htmlFor?: string
  id?: string
  help?: ReactNode
  helpId?: string
  badge?: ReactNode
}) {
  return (
    <span className="ws-lbl-row">
      <span className="ws-lbl-h">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="ws-lbl">
            {label}
          </label>
        ) : (
          <span id={id} className="ws-lbl">
            {label}
          </span>
        )}
        {help && (
          <Help id={helpId} about={label}>
            {help}
          </Help>
        )}
      </span>
      {badge}
    </span>
  )
}

type Protocol = 'sftp' | 'ftps'

// the disk a root lives on: the status lists each filesystem once, with the
// other library paths that share it
const diskOf = (disks: DiskUsage[] | undefined, root: string) =>
  disks?.find((d) => d.path === root || d.paths?.includes(root))

export default function SetupSteps({
  step,
  onGo: go,
  onFinish,
  headingRef,
}: {
  step: RestStep
  onGo: (s: RestStep) => void
  onFinish: (summary: SetupSummary) => void
  /** the wizard moves focus here on every step change */
  headingRef: Ref<HTMLHeadingElement>
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { form, set, save, locked, isError, refetch } = useSettingsForm()
  // the free space next to each root; the endpoint is admin-gated and the
  // wizard's account is the admin, a refusal just leaves the meters out
  const { data: status } = useQuery<SystemStatus>({
    queryKey: ['status', 'setup'],
    queryFn: () => api.get('/api/status'),
    retry: false,
    enabled: step === 'storage',
  })

  const [serverId, setServerId] = useState(0)
  const [serverName, setServerName] = useState('')
  const [protocol, setProtocol] = useState<Protocol>('sftp')
  const [srvErr, setSrvErr] = useState('')
  const [testing, setTesting] = useState(false)
  // the connection test passed: only then is the server settled and the form
  // locked; a failed test leaves it open to correct and test again
  const [srvOk, setSrvOk] = useState(false)
  const [keyConflict, setKeyConflict] = useState<KeyConflict | null>(null)
  const [busy, setBusy] = useState(false)
  // an import already created the server, so that step has nothing left to ask
  const [imported, setImported] = useState(false)
  // the server fields live here, not in the DOM: this component stays mounted
  // across the steps, and the inputs unmount with the step
  const [srv, setSrv] = useState({ name: '', host: '', port: '', username: '', password: '', rootPath: '/' })
  const setSrvField = (k: keyof typeof srv) => (e: ChangeEvent<HTMLInputElement>) =>
    setSrv((o) => ({ ...o, [k]: e.target.value }))

  // a step's own refusals are stale on the next one
  const onGo = (s: RestStep) => {
    setSrvErr('')
    save.reset()
    go(s)
  }

  const next = () => {
    if (step === 'import') return onGo(imported ? 'storage' : 'server')
    if (step === 'server') return onGo('storage')
    if (step === 'storage') return onGo('meta')
    finish()
  }
  // the account exists from step 01 on, so the way back ends at the import
  const back = () => {
    if (step === 'server') return onGo('import')
    if (step === 'storage') return onGo(imported ? 'import' : 'server')
    if (step === 'meta') return onGo('storage')
  }

  // one save at the end covers whatever the storage and metadata steps changed,
  // and marks the wizard done so it never reopens
  const finish = () => {
    const meta = (
      [
        ['anilistClientId', 'AniList'],
        ['tmdbApiKey', 'TMDB'],
        ['tvdbApiKey', 'TVDB'],
        ['plexUrl', 'Plex'],
        ['jellyfinUrl', 'Jellyfin'],
      ] as const
    ).flatMap(([k, name]) =>
      form?.[k] || (k === 'tmdbApiKey' && form?.tmdbApiKeySet) || (k === 'tvdbApiKey' && form?.tvdbApiKeySet)
        ? [name]
        : [],
    )
    const summary: SetupSummary = {
      server: srvOk ? serverName : undefined,
      imported,
      roots: form?.downloadRoots?.length ?? 0,
      meta,
    }
    if (!form) return onFinish(summary)
    // a refused save stays on this step with its reason (shown in the footer):
    // before, it reported "setup complete" with nothing stored
    save.mutate({ ...form, onboardingDone: true }, { onSuccess: () => onFinish(summary) })
  }

  const testServer = async (id: number) => {
    setTesting(true)
    setSrvErr('')
    setKeyConflict(null)
    try {
      await api.post(`/api/servers/${id}/test`)
      setSrvOk(true)
    } catch (e) {
      const kc = keyConflictOf(e)
      if (kc) setKeyConflict(kc)
      else setSrvErr(t('setup.serverTestFailed', { msg: e instanceof Error ? e.message : t('app.error') }))
    } finally {
      setTesting(false)
    }
  }

  const createServer = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setSrvErr('')
    const body = {
      name: srv.name,
      protocol,
      host: srv.host,
      port: Number(srv.port) || 0,
      username: srv.username,
      password: srv.password,
      rootPath: srv.rootPath,
      maxConnections: 3,
    }
    try {
      // a second try corrects the server the first one created
      let id = serverId
      if (id) await api.put(`/api/servers/${id}`, body)
      else id = (await api.post<{ id: number }>('/api/servers', body)).id
      setServerId(id)
      setServerName(body.name)
      qc.invalidateQueries({ queryKey: ['servers'] })
      await testServer(id)
    } catch (err) {
      setSrvErr(err instanceof Error ? err.message : t('app.error'))
    } finally {
      setBusy(false)
    }
  }

  const saveError = save.error ? t('setup.finishFailed', { msg: save.error.message }) : undefined
  const nextButton = (
    <Button variant="primary" disabled={save.isPending} onClick={next}>
      {t('setup.continue')}
    </Button>
  )

  if (step === 'import')
    return (
      <section key="import" className="ws-su-step" aria-labelledby="su-h">
        <div className="ws-su-body ws-su-body--wide">
          <SetupHeading headingRef={headingRef}>
            <span id="su-h">{t('setup.importTitle')}</span>
          </SetupHeading>
          {/* stay put after importing so its result summary stays readable */}
          <LegacyImport onDone={() => setImported(true)} />
        </div>
        <SetupFoot onSkip={imported ? undefined : next} error={saveError}>
          {imported && nextButton}
        </SetupFoot>
      </section>
    )

  if (step === 'server') {
    const pending = busy || testing
    return (
      <form key="server" className="ws-su-step" onSubmit={createServer} aria-labelledby="su-h">
        <div className="ws-su-body">
          <SetupHeading headingRef={headingRef}>
            <span id="su-h">{t('setup.serverTitle')}</span>
          </SetupHeading>
          <SetupLabel label={t('servers.protocol')} help={t('setup.serverHint')} />
          <Segmented
            aria-label={t('servers.protocol')}
            size="md"
            className="w-full"
            value={protocol}
            onChange={setProtocol}
            // locked with the other fields once the test passed
            options={[
              { value: 'sftp', label: 'SFTP', disabled: srvOk },
              { value: 'ftps', label: 'FTPS', disabled: srvOk },
            ]}
          />
          <label htmlFor="su-name" className="ws-lbl">
            {t('servers.name')}
          </label>
          <Input id="su-name" name="name" required disabled={srvOk} value={srv.name} onChange={setSrvField('name')} />
          <div className="ws-su-hp">
            <div>
              <label htmlFor="su-host" className="ws-lbl">
                {t('servers.host')}
              </label>
              <Input
                id="su-host"
                kind="host"
                name="host"
                className="font-mono"
                required
                disabled={srvOk}
                value={srv.host}
                onChange={setSrvField('host')}
              />
            </div>
            <div>
              <SetupLabel
                label={t('servers.port')}
                htmlFor="su-port"
                help={protocol === 'ftps' ? t('servers.tlsHint') : undefined}
              />
              <Input
                id="su-port"
                enterKeyHint="next"
                name="port"
                className="font-mono"
                inputMode="numeric"
                pattern="[0-9]*"
                placeholder={protocol === 'sftp' ? '22' : '21 / 990'}
                disabled={srvOk}
                value={srv.port}
                onChange={setSrvField('port')}
              />
            </div>
          </div>
          <div className="ws-su-2">
            <div>
              <label htmlFor="su-user" className="ws-lbl">
                {t('servers.user')}
              </label>
              <Input
                id="su-user"
                kind="username"
                name="username"
                className="font-mono"
                required
                disabled={srvOk}
                value={srv.username}
                onChange={setSrvField('username')}
              />
            </div>
            <div>
              <label htmlFor="su-pass" className="ws-lbl">
                {t('servers.password')}
              </label>
              {/* on a retry an empty password keeps the one already stored */}
              <Input
                id="su-pass"
                name="password"
                type="password"
                required={!serverId}
                autoComplete="new-password"
                disabled={srvOk}
                value={srv.password}
                onChange={setSrvField('password')}
              />
            </div>
          </div>
          <label htmlFor="su-root" className="ws-lbl">
            {t('servers.rootPath')}
          </label>
          <Input
            id="su-root"
            kind="path"
            name="rootPath"
            className="font-mono"
            disabled={srvOk}
            value={srv.rootPath}
            onChange={setSrvField('rootPath')}
          />
          {testing && (
            <p className="ws-quiet mt-3" role="status">
              {t('setup.serverTesting')}
            </p>
          )}
          {srvOk && (
            <p className="ws-su-ok" role="status">
              <CircleCheck aria-hidden size={18} />
              {t('setup.serverOk')}
            </p>
          )}
          {keyConflict && (
            <HostKeyPrompt
              className="mt-4"
              serverId={serverId}
              conflict={keyConflict}
              onAccepted={() => testServer(serverId)}
              onRejected={() => setKeyConflict(null)}
            />
          )}
        </div>
        <SetupFoot onBack={back} onSkip={srvOk ? undefined : next} error={srvErr || saveError}>
          {srvOk ? (
            nextButton
          ) : (
            <Button type="submit" variant="primary" disabled={pending}>
              {serverId ? t('setup.serverRetry') : t('setup.serverCreate')}
            </Button>
          )}
        </SetupFoot>
      </form>
    )
  }

  if (step === 'storage' && form)
    return (
      <section key="storage" className="ws-su-step" aria-labelledby="su-h">
        <div className="ws-su-body">
          <SetupHeading headingRef={headingRef}>
            <span id="su-h">{t('setup.storageTitle')}</span>
          </SetupHeading>
          <SetupLabel label={t('setup.roots')} id="su-roots" help={t('setup.storageHint')} />
          <ul className="ws-su-disks" aria-labelledby="su-roots">
            {form.downloadRoots?.map((r) => {
              const d = diskOf(status?.disks, r)
              return (
                <li key={r}>
                  <span className="ws-su-path">{r}</span>
                  {d && d.totalBytes > 0 && (
                    <>
                      <span className="ws-quiet">{t('setup.free', { size: fmtBytes(d.freeBytes) })}</span>
                      <span
                        className="ws-su-meter"
                        role="meter"
                        aria-label={t('setup.used', { path: r })}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round((d.usedBytes / d.totalBytes) * 100)}
                      >
                        <span style={{ '--f': d.usedBytes / d.totalBytes } as CSSProperties} />
                      </span>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
          {!form.downloadsEnvSet && (
            <p className="ws-su-warn" role="note">
              {t('setup.rootsWarn')}
            </p>
          )}
          <div className="ws-su-2">
            <div>
              <label htmlFor="su-interval" className="ws-lbl">
                {t('settings.watchInterval')}
              </label>
              <Input
                id="su-interval"
                inputMode="numeric"
                className="font-mono"
                value={form.watchIntervalMin || ''}
                onChange={(e) => set('watchIntervalMin', Math.trunc(Number(e.target.value.replace(/\D/g, ''))))}
              />
            </div>
            <div>
              <label htmlFor="su-parallel" className="ws-lbl">
                {t('settings.maxConcurrent')}
              </label>
              <Input
                id="su-parallel"
                inputMode="numeric"
                className="font-mono"
                value={form.maxConcurrent || ''}
                onChange={(e) => set('maxConcurrent', Math.trunc(Number(e.target.value.replace(/\D/g, ''))))}
              />
            </div>
          </div>
          {/* saved at once, like the same field in the settings and the transfer sheet */}
          <GlobalLimitInput caption />
        </div>
        <SetupFoot onBack={back} error={saveError}>
          {nextButton}
        </SetupFoot>
      </section>
    )

  type MetaKey =
    | 'tmdbApiKey'
    | 'tvdbApiKey'
    | 'plexUrl'
    | 'plexToken'
    | 'jellyfinUrl'
    | 'jellyfinToken'
    | 'anilistClientId'
    | 'anilistClientSecret'
  const field = (key: MetaKey, label: string, type: 'text' | 'password') => (
    <div key={key}>
      <span className="ws-lbl-row">
        <label htmlFor={`su-${key}`} className="ws-lbl">
          {t(label)}
        </label>
        <EnvBadge show={locked(key)} />
      </span>
      <Input
        id={`su-${key}`}
        kind="code"
        type={type}
        className="font-mono"
        autoComplete="off"
        disabled={locked(key)}
        value={form?.[key] ?? ''}
        onChange={(e) => set(key, e.target.value)}
      />
    </div>
  )
  if (step === 'meta' && form)
    return (
      <section key="meta" className="ws-su-step" aria-labelledby="su-h">
        <div className="ws-su-body ws-su-body--wide">
          <SetupHeading headingRef={headingRef}>
            <span id="su-h">{t('setup.metaTitle')}</span>
          </SetupHeading>
          <p className="ws-quiet">{t('setup.metaHint')}</p>
          {/* the sign-ins come first; typing a URL and a token is the fallback
              and stays folded unless the environment already set one */}
          {!locked('plexUrl') && !locked('plexToken') && (
            <div className="mb-4">
              <span className="ws-lbl">Plex</span>
              <PlexServerSignIn
                connected={!!form.plexUrl && !!form.plexTokenSet}
                onConnected={(res) => set('plexUrl', res.url)}
              />
            </div>
          )}
          {/* Quick Connect asks the server for a code, so only its address is
              needed up front */}
          <div className="mb-4 space-y-2">
            <span className="ws-lbl">Jellyfin</span>
            {field('jellyfinUrl', 'settings.jellyfinUrl', 'text')}
            {!locked('jellyfinToken') && (
              <JellyfinQuickConnect
                server={form.jellyfinUrl}
                disabled={!form.jellyfinUrl}
                label={t('settings.jellyfinSignIn')}
              />
            )}
          </div>
          <details
            className="sf-disc mb-4"
            open={locked('plexUrl') || locked('plexToken') || locked('jellyfinToken') || undefined}
          >
            <summary>{t('setup.metaManual')}</summary>
            <div className="ws-su-2 mt-2">
              {field('plexUrl', 'settings.plexUrl', 'text')}
              {field('plexToken', 'settings.plexToken', 'password')}
              {field('jellyfinToken', 'settings.jellyfinToken', 'password')}
            </div>
          </details>
          <div className="ws-su-2">
            {field('tmdbApiKey', 'settings.tmdbApiKey', 'password')}
            {field('tvdbApiKey', 'settings.tvdbApiKey', 'password')}
            {field('anilistClientId', 'settings.anilistClientId', 'text')}
            {field('anilistClientSecret', 'settings.anilistClientSecret', 'password')}
          </div>
        </div>
        <SetupFoot onBack={back} error={saveError}>
          {nextButton}
        </SetupFoot>
      </section>
    )

  // the settings have not arrived (a slow or failed request): the step says so
  // and keeps the way back, instead of an empty page under a rail that stands on it
  return (
    <section key={step} className="ws-su-step" aria-labelledby="su-h">
      <div className="ws-su-body">
        <SetupHeading headingRef={headingRef}>
          <span id="su-h">{t(step === 'storage' ? 'setup.storageTitle' : 'setup.metaTitle')}</span>
        </SetupHeading>
        {isError ? (
          <>
            <p className="ws-login-err" role="alert">
              {t('app.error')}
            </p>
            <Button onClick={() => void refetch()}>{t('app.tryAgain')}</Button>
          </>
        ) : (
          <Loading />
        )}
      </div>
      <SetupFoot onBack={back} />
    </section>
  )
}
