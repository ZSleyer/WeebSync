import { useState, type FormEvent } from 'react'
import { AlertTriangle, Check, FileJson, Upload } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Button, ButtonLabel, Field, Help, Input, Select } from 'fluid-lycoris'
import { api, type ServerInfo } from '../api'
import PathInput from './PathInput'

// One-shot migration from BastianGanze/weebsync, the separate Node project this
// one is a reimplementation of - NOT an older release of this app, so every
// text names the upstream project and links it. The user picks its config.json,
// the server converts it into a preview, and only the reviewed plan is written.
// That project spoke plain FTP only, so the server suggestion starts at SFTP
// and says why.
export const UPSTREAM_URL = 'https://github.com/BastianGanze/weebsync'

// a part of the plan: a sentence-case heading, no chip
const HEAD = 'm-0 font-display text-[length:var(--fs-body)] font-semibold text-t-primary'

export interface LegacyWatchPlan {
  id: string
  remotePath: string
  localPath: string
  mode: string
  template: string
  titleOverride: string
  pattern: string
  replacement: string
  fromEpisode: number
  offset: number
  warnings?: string[]
  error?: string
}

export interface LegacyPlan {
  server: {
    name: string
    protocol: string
    host: string
    port: number
    username: string
    oldPort: number
    hasPassword: boolean
  }
  watches: LegacyWatchPlan[]
  intervalMin: number
  warnings?: string[]
  dropped?: string[]
}

export default function LegacyImport({
  onDone,
  headingLevel = 3,
}: {
  onDone?: (serverId: number) => void
  /** the level of the plan's part headings: 3 under a page's h2, 4 inside a settings panel */
  headingLevel?: 3 | 4
}) {
  const { t } = useTranslation()
  const H = headingLevel === 4 ? 'h4' : 'h3'
  const qc = useQueryClient()
  const { data: servers = [] } = useQuery<ServerInfo[]>({
    queryKey: ['servers'],
    queryFn: () => api.get('/api/servers'),
  })
  // the raw parsed config stays around: changing the local root re-runs the
  // conversion server-side instead of patching paths in the browser
  const [cfg, setCfg] = useState<unknown>(null)
  const [plan, setPlan] = useState<LegacyPlan | null>(null)
  const [localRoot, setLocalRoot] = useState('')
  // the root the shown plan was converted with: the paths in it are only as
  // new as this, whatever the field says by now
  const [planRoot, setPlanRoot] = useState('')
  const [serverId, setServerId] = useState(0) // 0 = create a new one
  const [password, setPassword] = useState('')
  const [skipped, setSkipped] = useState<Record<string, boolean>>({})
  const [fromEp, setFromEp] = useState<Record<string, number>>({})
  const [protocol, setProtocol] = useState('sftp')
  // null until the user types a port: until then it follows the protocol
  const [portEdit, setPortEdit] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ imported: number; skipped: number; errors: string[] } | null>(null)

  const preview = async (config: unknown, root: string) => {
    setBusy(true)
    setError('')
    try {
      const p = await api.post<LegacyPlan>('/api/import/legacy', { config, dryRun: true, localRoot: root })
      setPlan(p)
      setPlanRoot(root)
    } catch (e) {
      setError(e instanceof Error ? e.message : t('app.error'))
    } finally {
      setBusy(false)
    }
  }

  const pickFile = async (file: File) => {
    setResult(null)
    try {
      const config = JSON.parse(await file.text())
      setCfg(config)
      // the old file stores the password in clear text; prefill it from the
      // parsed copy in the browser - the API never echoes secrets back
      setPassword((config as { server?: { password?: string } })?.server?.password ?? '')
      await preview(config, localRoot)
    } catch {
      setError(t('legacy.errParse'))
    }
  }

  const commit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!plan) return
    // a folder typed but not applied: convert again and stop, so the paths
    // that would be written are the ones in front of the user
    if (localRoot !== planRoot) {
      await preview(cfg, localRoot)
      return
    }
    const fd = new FormData(e.currentTarget)
    setBusy(true)
    setError('')
    try {
      const res = await api.post<{ serverId: number; imported: number; skipped: number; errors: string[] }>(
        '/api/import/legacy',
        {
          serverId,
          server:
            serverId === 0
              ? {
                  name: String(fd.get('name') ?? ''),
                  protocol: String(fd.get('protocol') ?? 'sftp'),
                  host: String(fd.get('host') ?? ''),
                  port: Number(fd.get('port')) || 0,
                  username: String(fd.get('username') ?? ''),
                  password,
                  rootPath: String(fd.get('rootPath') ?? '/'),
                  maxConnections: 3,
                }
              : undefined,
          intervalMin: plan.intervalMin,
          watches: plan.watches
            .filter((w) => !skipped[w.id] && !w.error)
            .map((w) => ({ ...w, fromEpisode: fromEp[w.id] ?? w.fromEpisode })),
        },
      )
      setResult(res)
      qc.invalidateQueries({ queryKey: ['servers'] })
      qc.invalidateQueries({ queryKey: ['watches'] })
      onDone?.(res.serverId)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'))
    } finally {
      setBusy(false)
    }
  }

  const errorBox = error && (
    <p className="mt-2 text-sm text-err" role="alert">
      {error}
    </p>
  )

  if (result) {
    return (
      <div className="mt-2">
        <p className="mb-2 flex items-center gap-2 text-sm text-ok" role="status">
          <Check aria-hidden size="1em" />
          {t('legacy.doneCount', { imported: result.imported, skipped: result.skipped })}
        </p>
        {result.errors.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs text-warn">
            {result.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  if (!plan) {
    return (
      <div className="mt-2">
        {errorBox}
        <div className="flex items-center gap-2">
          {/* the real input is sr-only, so mirror its focus ring onto the label */}
          <ButtonLabel variant="primary">
            <Upload aria-hidden size="1em" className="mr-2" />
            {t('legacy.pickFile')}
            <input
              type="file"
              accept="application/json,.json"
              className="sr-only"
              onChange={(e) => e.target.files?.[0] && pickFile(e.target.files[0])}
            />
          </ButtonLabel>
          <Help about={t('legacy.title')}>
            <span className="block">{t('legacy.intro')}</span>
            <span className="mt-1 block">{t('legacy.pickFileHint')}</span>
            <span className="mt-1 block">
              {t('legacy.upstreamNote')}{' '}
              <a className="underline" href={UPSTREAM_URL} target="_blank" rel="noreferrer noopener">
                {UPSTREAM_URL.replace('https://', '')}
              </a>
            </span>
          </Help>
        </div>
      </div>
    )
  }

  return (
    <form className="space-y-5" onSubmit={commit}>
      {/* sits directly on the hatched wizard background, so it needs an opaque
          fill of its own - a 5% tint would let the pattern show through */}
      <div className="rounded-md border border-warn/40 bg-bg-card px-4 py-3" role="note">
        <p className="flex items-start gap-2 text-sm text-warn">
          <AlertTriangle aria-hidden size="1em" className="mt-0.5 shrink-0" />
          <span>{t('legacy.warnFtp', { port: plan.server.oldPort || 21 })}</span>
        </p>
      </div>

      <section className="ws-legacy-part space-y-3">
        <H className={HEAD}>{t('legacy.serverSection')}</H>
        {servers.length > 0 && (
          <Field label={t('legacy.targetServer')} className="block">
            <Select value={serverId} onChange={(e) => setServerId(Number(e.target.value))}>
              <option value={0}>{t('legacy.newServer')}</option>
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.protocol})
                </option>
              ))}
            </Select>
          </Field>
        )}
        {serverId === 0 && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('servers.name')} className="sm:col-span-2">
              <Input name="name" required defaultValue={plan.server.name} />
            </Field>
            <Field label={t('servers.protocol')}>
              <Select name="protocol" value={protocol} onChange={(e) => setProtocol(e.target.value)}>
                <option value="sftp">SFTP (SSH)</option>
                <option value="ftps">FTPS (TLS)</option>
              </Select>
            </Field>
            <Field label={t('servers.port')}>
              <Input
                name="port"
                className="font-mono"
                type="number"
                min={1}
                max={65535}
                value={portEdit ?? (protocol === 'ftps' ? '21' : String(plan.server.port || 22))}
                onChange={(e) => setPortEdit(e.target.value)}
                placeholder={protocol === 'ftps' ? '21 / 990' : '22'}
              />
              {protocol === 'ftps' && <p className="mt-1 text-xs text-t-muted">{t('servers.tlsHint')}</p>}
            </Field>
            <Field label={t('servers.host')} className="sm:col-span-2">
              <Input name="host" kind="host" className="font-mono" required defaultValue={plan.server.host} />
            </Field>
            <Field label={t('servers.user')}>
              <Input
                name="username"
                kind="username"
                className="font-mono"
                required
                defaultValue={plan.server.username}
              />
            </Field>
            <Field label={t('servers.password')}>
              <Input
                name="password"
                type="password"
                required
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            <Field label={t('servers.rootPath')} className="sm:col-span-2">
              <Input name="rootPath" kind="path" className="font-mono" defaultValue="/" />
            </Field>
            <p className="sm:col-span-2 text-xs text-t-muted">
              {plan.server.hasPassword ? t('legacy.passwordCarried') : t('legacy.passwordMissing')}
            </p>
          </div>
        )}
      </section>

      <section className="ws-legacy-part space-y-3">
        <H className={HEAD}>{t('legacy.targetSection')}</H>
        <label className="mb-1 block w-fit text-xs text-t-muted" htmlFor="legacy-root">
          {t('legacy.localRoot')}
        </label>
        <div className="flex items-stretch gap-2">
          <PathInput
            id="legacy-root"
            value={localRoot}
            onChange={setLocalRoot}
            onCommit={(v) => {
              setLocalRoot(v)
              preview(cfg, v)
            }}
            fetchPath={(p) => `/api/browse/local?path=${encodeURIComponent(p.replace(/^\/+/, ''))}`}
            queryKey={['local']}
            ariaLabel={t('legacy.localRoot')}
          />
          <Button className="shrink-0" disabled={busy} onClick={() => preview(cfg, localRoot)}>
            {t('legacy.applyRoot')}
          </Button>
        </div>
        <p className="text-xs text-t-muted">{t('legacy.localRootHint')}</p>
        <p className="text-xs text-t-muted">{t('legacy.intervalInfo', { min: plan.intervalMin })}</p>
        {(plan.dropped?.length ?? 0) > 0 && (
          <p className="text-xs text-t-muted">{t('legacy.dropped', { keys: plan.dropped?.join(', ') })}</p>
        )}
      </section>

      <section className="ws-legacy-part space-y-3">
        <H className={HEAD}>{t('legacy.watchSection')}</H>
        <p className="text-xs text-t-muted">{t('legacy.filterInfo')}</p>
        <ul className="divide-y divide-border-subtle border-y border-border-subtle">
          {plan.watches.map((w) => (
            <li key={w.id} className="py-3">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={!skipped[w.id] && !w.error}
                  disabled={!!w.error}
                  onChange={(e) => setSkipped((s) => ({ ...s, [w.id]: !e.target.checked }))}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 font-display">
                    <FileJson aria-hidden size="1em" className="shrink-0 text-t-muted" />
                    {w.id || t('legacy.unnamed')}
                  </span>
                  <span className="mt-1 block truncate font-mono text-ctl-sm text-t-muted">
                    {w.remotePath} → {w.localPath || '?'}
                  </span>
                  <span className="mt-1 block font-mono text-ctl-sm text-t-secondary">
                    {w.mode === 'regex' ? `${w.pattern} → ${w.replacement}` : w.template || t('legacy.noRename')}
                  </span>
                  {w.error && <span className="mt-1 block text-ctl-sm text-err">{t(`legacy.${w.error}`)}</span>}
                  {w.warnings?.map((g) => (
                    <span key={g} className="mt-1 block text-ctl-sm text-warn">
                      {t(`legacy.${g}`)}
                    </span>
                  ))}
                </span>
              </label>
              {/* only a positive offset means absolute numbering (episode 1156
                  of an endless series); a negative one just shifts a part */}
              {w.offset > 0 && (
                /* not <Field>: that one bakes in text-xs, this caption is 11px */
                <label className="t-field mt-2 block pl-6 text-ctl-sm text-t-muted">
                  {t('legacy.fromEpisode', { offset: w.offset })}
                  <Input
                    type="number"
                    min={0}
                    className="w-24 font-mono"
                    value={fromEp[w.id] ?? w.fromEpisode}
                    onChange={(e) => setFromEp((f) => ({ ...f, [w.id]: Number(e.target.value) || 0 }))}
                  />
                </label>
              )}
            </li>
          ))}
        </ul>
      </section>

      {errorBox}
      <div className="flex justify-end gap-2">
        <Button onClick={() => setPlan(null)} disabled={busy}>
          {t('legacy.restart')}
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {localRoot !== planRoot ? t('legacy.applyRoot') : t('legacy.commit')}
        </Button>
      </div>
    </form>
  )
}
