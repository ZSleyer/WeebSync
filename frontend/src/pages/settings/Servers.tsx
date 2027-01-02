import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router'
import { Plus, Server, ShieldAlert } from 'lucide-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Badge, Button, Field, Help, Input, Select } from 'fluid-lycoris'
import { api, keyConflictOf, type KeyConflict, type ServerInfo } from '../../api'
import { useConfirm } from '../../components/confirm'
import { BackLink } from '../../components/BackLink'
import Loading from '../../components/Loading'
import { PageFooter } from '../../components/PageActions'
import { useBack } from '../../components/playLinks'
import { UnsavedGuard } from '../../hooks/useUnsavedGuard'
import FtpsMigrateDialog from '../../components/FtpsMigrate'
import HostKeyPrompt from '../../components/HostKeyPrompt'
import { useAuth } from '../../hooks'
import { DetectedMarks } from './DetectedMarks'
import { SettingsPanel } from './ui'
import { useHashPanel } from './maintenance'
import { ScopeRules } from './Matching'
import { SERVER_ICONS, ServerIcon } from '../../components/serverIcon'
import {
  LOCAL_DEFAULT,
  localColor,
  serverColor,
  setLocalColor,
  SOURCE_COLORS,
  tint,
  type SourceColorName,
} from '../../components/sourceColor'

export default function Servers() {
  const { t } = useTranslation()
  useHashPanel()
  const confirm = useConfirm()
  const qc = useQueryClient()
  const { data: user } = useAuth()
  const { data: servers = [] } = useQuery<ServerInfo[]>({
    queryKey: ['servers'],
    queryFn: () => api.get('/api/servers'),
  })
  const navigate = useNavigate()
  const [migrating, setMigrating] = useState<ServerInfo | null>(null)
  const [testResult, setTestResult] = useState<Record<number, string>>({})

  const del = useMutation({
    mutationFn: (id: number) => api.del(`/api/servers/${id}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ['servers'] }),
  })

  // 409 on /test = SSH host key or FTPS certificate unknown or changed; the test itself never
  // trusts anything - the user reviews old/new fingerprints and accepts or
  // rejects explicitly
  const [keyConflict, setKeyConflict] = useState<Record<number, KeyConflict | undefined>>({})

  const test = async (id: number) => {
    setTestResult((r) => ({ ...r, [id]: '…' }))
    setKeyConflict((m) => ({ ...m, [id]: undefined }))
    try {
      await api.post(`/api/servers/${id}/test`)
      setTestResult((r) => ({ ...r, [id]: 'ok' }))
    } catch (e) {
      const kc = keyConflictOf(e)
      if (kc) setKeyConflict((m) => ({ ...m, [id]: kc }))
      else qc.invalidateQueries({ queryKey: ['servers'] })
      setTestResult((r) => ({ ...r, [id]: e instanceof Error ? e.message : t('app.error') }))
    }
  }

  // reject just dismisses the prompt; accept pins the key and tests again
  const rejectKey = (id: number) => {
    setKeyConflict((m) => ({ ...m, [id]: undefined }))
    setTestResult((r) => ({ ...r, [id]: t('servers.hostKeyRejected') }))
  }

  const status = (id: number) => {
    const r = testResult[id]
    if (!r) return null
    if (r === '…') return <Badge>{t('servers.testing')}</Badge>
    return r === 'ok' ? (
      <Badge tone="ok">{t('servers.connected')}</Badge>
    ) : (
      <Badge tone="err">{t('servers.failed')}</Badge>
    )
  }
  const ftp = servers.filter((s) => s.protocol === 'ftp')

  return (
    <>
      {/* plain FTP is gone: every such server is listed with the one action that fixes it */}
      {ftp.length > 0 && (
        <section className="srv-ftp" role="alert" aria-labelledby="srv-ftp-h">
          <h2 id="srv-ftp-h">
            <ShieldAlert aria-hidden size="1.1em" />
            {t('servers.ftpBannerTitle', { count: ftp.length })}
          </h2>
          <p>{t('servers.ftpBannerBody')}</p>
          <ul>
            {ftp.map((s) => (
              <li key={s.id}>
                <span>
                  <strong>{s.name}</strong> <span className="font-mono">{s.host}</span>
                </span>
                <Button size="sm" variant="primary" onClick={() => setMigrating(s)}>
                  {t('servers.migrate.act')}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {/* an admin finds the marks WeebSync set with the index and the matches */}
      {!user?.isAdmin && <DetectedMarks />}
      {/* a phone has the name in its app bar already */}
      <SettingsPanel title={<span className="max-lg:sr-only">{t('nav.servers')}</span>}>
        {servers.length === 0 && <p className="sf-note">{t('servers.none')}</p>}
        {servers.map((s) => (
          <article key={s.id} className="srv" aria-labelledby={`srv-${s.id}`}>
            <div className="srv-h">
              <span className="srv-ic" aria-hidden style={tint(serverColor(s.id, s.color))}>
                {s.icon ? <ServerIcon name={s.icon} size="1.25rem" /> : <Server size="1.25rem" />}
              </span>
              <div className="t">
                <strong id={`srv-${s.id}`}>{s.name}</strong>
                <span className="font-mono">
                  {s.protocol} · {s.username}@{s.host}:{s.port} · {s.rootPath}
                </span>
              </div>
              <span aria-live="polite">{status(s.id)}</span>
            </div>
            {/* the key WeebSync trusts for this server; a check that meets another one asks right below */}
            {/* an FTPS server has one only when its certificate was accepted by hand */}
            {(s.protocol === 'sftp' || s.hostKey) && (
              <details className="srv-key">
                <summary>
                  {t(s.protocol === 'sftp' ? 'servers.hostKeys' : 'servers.certPinned')}
                  {!s.hostKey && <span className="text-warn"> · {t('servers.hostKeyNone')}</span>}
                </summary>
                <p>{t(s.protocol === 'sftp' ? 'servers.hostKeysHint' : 'servers.certPinnedHint')}</p>
                {s.hostKey && <code className="block font-mono text-ctl-sm break-all text-t-muted">{s.hostKey}</code>}
              </details>
            )}
            <div className="sf-acts">
              {s.protocol === 'ftp' && (
                <Button size="sm" variant="primary" onClick={() => setMigrating(s)}>
                  {t('servers.migrate.act')}
                </Button>
              )}
              <Button size="sm" onClick={() => test(s.id)} disabled={testResult[s.id] === '…'}>
                {testResult[s.id] === '…' ? t('servers.testing') : t('servers.test')}
              </Button>
              <Button size="sm" onClick={() => navigate(String(s.id))}>
                {t('servers.edit')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={async () => {
                  if (await confirm({ message: t('servers.confirmDelete', { name: s.name }), destructive: true }))
                    del.mutate(s.id)
                }}
              >
                {t('servers.delete')}
              </Button>
              <span className="text-ctl-sm text-t-muted">{t('servers.maxConn', { n: s.maxConnections })}</span>
            </div>
            {testResult[s.id] && testResult[s.id] !== 'ok' && testResult[s.id] !== '…' && !keyConflict[s.id] && (
              <p className="sf-issue mt-2 wrap-anywhere" role="alert">
                {testResult[s.id]}
              </p>
            )}
            {keyConflict[s.id] && (
              <HostKeyPrompt
                className="mt-2"
                serverId={s.id}
                conflict={keyConflict[s.id]!}
                onAccepted={() => {
                  qc.invalidateQueries({ queryKey: ['servers'] })
                  void test(s.id)
                }}
                onRejected={() => rejectKey(s.id)}
              />
            )}
          </article>
        ))}
        <div className="sf-acts">
          <Button variant="primary" onClick={() => navigate('new')}>
            <Plus aria-hidden size="1em" />
            {t('servers.add')}
          </Button>
        </div>
      </SettingsPanel>

      <SettingsPanel id="local-color" title={t('servers.localColor')} desc={t('servers.localColorHint')}>
        <LocalColor />
      </SettingsPanel>

      {/* an admin finds the folder rules with the index and the matches */}
      {!user?.isAdmin && <ScopeRules />}
      {migrating && <FtpsMigrateDialog server={migrating} onClose={() => setMigrating(null)} />}
    </>
  )
}

/**
 * The add and edit screen of a server: a page of its own under the list, as
 * the matches and the stores are, since it is a long form that wants the room
 * (and the browser's back) rather than a box over the list. /new adds,
 * /:id edits.
 */
export function ServerFormPage() {
  const { id } = useParams()
  const { data: servers } = useQuery<ServerInfo[]>({
    queryKey: ['servers'],
    queryFn: () => api.get('/api/servers'),
  })
  if (id === undefined) return <ServerForm editing={null} />
  if (!servers) return <Loading page />
  const editing = servers.find((s) => String(s.id) === id)
  if (!editing) return <Navigate to="/settings/servers" replace />
  return <ServerForm editing={editing} />
}

const FORM_ID = 'server-form'

function ServerForm({ editing }: { editing: ServerInfo | null }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const goBack = useBack('/settings/servers')
  const [error, setError] = useState('')
  const [protocol, setProtocol] = useState<ServerInfo['protocol']>(
    editing?.protocol === 'ftp' ? 'ftps' : (editing?.protocol ?? 'sftp'),
  )
  const [icon, setIcon] = useState(editing?.icon ?? '')
  const [color, setColor] = useState(editing?.color ?? '')
  const [port, setPort] = useState(String(editing?.port || ''))
  // the port the old protocol would have used is not the new one's: drop it so
  // the placeholder default applies, keep a port the user chose
  const pickProtocol = (next: ServerInfo['protocol']) => {
    if (port === (protocol === 'ftps' ? '21' : '22') || (protocol === 'ftps' && port === '990')) setPort('')
    setProtocol(next)
  }
  // uncontrolled form: any input change marks it dirty for the leave guard;
  // the icon and colour pickers are buttons, not inputs, so they mark it
  // themselves (a form change event never fires for them)
  const [dirty, setDirty] = useState(false)
  const pickIcon = (v: string) => {
    setIcon(v)
    setDirty(true)
  }
  const pickColor = (v: string) => {
    setColor(v)
    setDirty(true)
  }
  // a second Enter or click while the first save is in flight would create
  // the server twice; the ref closes the gap before the disabled re-render
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  // leave only once the guard has seen the form clean: navigating in the
  // same tick as setDirty(false) would still be blocked
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    if (saved) goBack()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved])

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (busyRef.current) return
    const fd = new FormData(e.currentTarget)
    const body = {
      name: fd.get('name'),
      protocol: fd.get('protocol'),
      host: fd.get('host'),
      port: Number(fd.get('port')) || 0,
      username: fd.get('username'),
      password: fd.get('password'),
      rootPath: fd.get('rootPath'),
      maxConnections: Number(fd.get('maxConnections')) || 3,
      icon,
      color,
    }
    setError('')
    busyRef.current = true
    setBusy(true)
    try {
      if (editing) await api.put(`/api/servers/${editing.id}`, body)
      else await api.post('/api/servers', body)
      qc.invalidateQueries({ queryKey: ['servers'] })
      setDirty(false)
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div>
      <UnsavedGuard dirty={dirty} />
      <header className="set-sub max-lg:sr-only">
        <h2 className="flex items-center gap-2">
          {/* a phone has the title and the way back in its app bar */}
          <BackLink to="/settings/servers" className="-ml-2 max-lg:hidden!" />
          {editing ? t('servers.editTitle') : t('servers.newTitle')}
        </h2>
      </header>
      <form id={FORM_ID} onSubmit={submit} onChange={() => setDirty(true)} className="srv-form">
        <Field label={t('servers.name')} className="sm:col-span-2">
          <Input name="name" required defaultValue={editing?.name} />
        </Field>
        {/* the picture the source switch shows for this server; none = its name */}
        <Field label={t('servers.icon')} className="sm:col-span-2">
          <ChoiceGrid
            label={t('servers.icon')}
            value={icon}
            onChange={pickIcon}
            options={[
              { value: '', label: t('servers.iconNone'), wide: true },
              ...Object.keys(SERVER_ICONS).map((k) => ({
                value: k,
                name: k.replace('-', ' '),
                label: <ServerIcon name={k} aria-hidden size="1.25em" />,
              })),
            ]}
          />
        </Field>
        {/* the tint of this server's entries where sources meet, e.g. in the search */}
        <Field label={t('servers.color')} className="sm:col-span-2">
          <ColorChoice value={color} onChange={pickColor} auto={editing ? serverColor(editing.id) : undefined} />
        </Field>
        <Field label={t('servers.protocol')}>
          <Select
            name="protocol"
            value={protocol}
            onChange={(e) => pickProtocol(e.target.value as ServerInfo['protocol'])}
          >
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
            placeholder={protocol === 'ftps' ? '21 / 990' : '22'}
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
          {protocol === 'ftps' && <p className="mt-1 text-xs text-t-muted">{t('servers.tlsHint')}</p>}
        </Field>
        <Field label={t('servers.host')} className="sm:col-span-2">
          <Input name="host" kind="host" className="font-mono" required defaultValue={editing?.host} />
        </Field>
        <Field label={t('servers.user')}>
          <Input name="username" kind="username" className="font-mono" required defaultValue={editing?.username} />
        </Field>
        <Field label={t('servers.password')}>
          <Input
            name="password"
            type="password"
            placeholder={editing ? t('servers.unchanged') : ''}
            required={!editing}
            autoComplete="new-password"
          />
        </Field>
        <Field label={t('servers.rootPath')} className="sm:col-span-2">
          <Input name="rootPath" kind="path" className="font-mono" defaultValue={editing?.rootPath ?? '/'} />
        </Field>
        <Field
          label={t('servers.maxConnections')}
          hint={<Help about={t('servers.maxConnections')}>{t('servers.maxConnectionsHint')}</Help>}
          className="sm:col-span-2"
        >
          <Input
            name="maxConnections"
            type="number"
            min={1}
            max={10}
            className="w-24"
            defaultValue={editing?.maxConnections ?? 3}
          />
        </Field>
        {error && (
          <p className="sf-issue sm:col-span-2" role="alert">
            {error}
          </p>
        )}
      </form>
      {/* the shell's footer row on a phone, under the form on a desktop */}
      <PageFooter>
        <div className="set-save justify-end" role="region" aria-label={t('servers.save')}>
          <Button onClick={goBack} disabled={busy}>
            {t('servers.cancel')}
          </Button>
          <Button type="submit" form={FORM_ID} variant="primary" disabled={busy}>
            {t('servers.save')}
          </Button>
        </div>
      </PageFooter>
    </div>
  )
}

interface Choice {
  value: string
  label: ReactNode
  /** the accessible name when the label is only a picture */
  name?: string
  /** takes two cells: a word next to the pictures */
  wide?: boolean
}

/**
 * A pick among pictures or dots as an even grid: twelve cells, six to a row
 * on a phone and one row on a wide screen, the word option taking two. A
 * wrapping segmented control left its last item alone on a row.
 */
function ChoiceGrid({
  label,
  value,
  onChange,
  options,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  options: Choice[]
}) {
  return (
    <div role="group" aria-label={label} className="srv-pick">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          aria-label={o.name}
          className={o.wide ? 'wide' : undefined}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** The tints to pick from, as dots; "auto" keeps the one taken from the id. */
function ColorChoice({
  label,
  value,
  onChange,
  auto,
}: {
  label?: string
  value: string
  onChange: (v: string) => void
  auto?: SourceColorName
}) {
  const { t } = useTranslation()
  return (
    <ChoiceGrid
      label={label ?? t('servers.color')}
      value={value}
      onChange={onChange}
      options={[
        {
          value: '',
          wide: true,
          label: (
            <span className="inline-flex items-center gap-1.5">
              {auto && <span aria-hidden className="t-src-dot" style={tint(auto)} />}
              {t('servers.colorAuto')}
            </span>
          ),
        },
        ...(Object.keys(SOURCE_COLORS) as SourceColorName[]).map((k) => ({
          value: k,
          name: t(`servers.colors.${k}`),
          label: <span aria-hidden className="t-src-dot srv-dot" style={tint(k)} />,
        })),
      ]}
    />
  )
}

// the local library has no server row; its tint is a look of this device
function LocalColor() {
  const { t } = useTranslation()
  const [value, setValue] = useState<string>(localColor)
  return (
    <ColorChoice
      label={t('servers.localColor')}
      value={value === LOCAL_DEFAULT ? '' : value}
      auto={LOCAL_DEFAULT}
      onChange={(v) => {
        const next = (v || LOCAL_DEFAULT) as SourceColorName
        setLocalColor(next)
        setValue(next)
      }}
    />
  )
}
