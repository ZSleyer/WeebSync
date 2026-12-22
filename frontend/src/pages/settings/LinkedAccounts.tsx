import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trans, useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { Button, Help, Input, SettingsField } from 'fluid-lycoris'
import { api } from '../../api'
import { useAuth } from '../../hooks'
import { useFailToast } from '../../components/toast'
import { SettingsPanel, SwitchSetting } from './ui'
import './integrations.css'

export interface AnilistMe {
  configured: boolean
  clientId?: string
  connected: boolean
  name?: string
  expiresAt?: string
  allow?: { list: boolean; social: boolean }
}
export interface TmdbMe {
  configured: boolean
  keyValid: boolean
  connected: boolean
  username?: string
  error?: string
}
export const ANILIST_ME = { queryKey: ['anilist-me'], queryFn: () => api.get<AnilistMe>('/api/anilist/me') }
export const TMDB_ME = { queryKey: ['tmdb-me'], queryFn: () => api.get<TmdbMe>('/api/tmdb/me') }

// a working connection, as a line with a dot
export const Ok = ({ children }: { children: ReactNode }) => <span className="int-ok">{children}</span>

/**
 * The user's own AniList and TMDB accounts: connect, what may be written,
 * disconnect. They belong to the signed-in user, not to the instance, so
 * every user finds them here; the keys and the own AniList app stay with the
 * admin under Services.
 */
export default function LinkedAccounts() {
  const { t } = useTranslation()
  return (
    <SettingsPanel title={t('account.linkedTitle')}>
      <div id="anilist" className="grid gap-2" role="group" aria-labelledby="linked-anilist">
        <h4 id="linked-anilist" className="m-0 text-ctl-sm font-medium">
          AniList
        </h4>
        <AnilistAccount />
        <AnilistWrites />
      </div>
      <div id="tmdb" className="mt-4 grid gap-2" role="group" aria-labelledby="linked-tmdb">
        <h4 id="linked-tmdb" className="m-0 text-ctl-sm font-medium">
          TMDB
        </h4>
        <TmdbAccount />
      </div>
    </SettingsPanel>
  )
}

// Linked TMDB account of the current user (v3 request-token flow). The
// watchlist suggestions need it; trending works with the API key alone.
function TmdbAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [error, setError] = useState('')
  const { data } = useQuery(TMDB_ME)
  const admin = !!useAuth().data?.isAdmin
  if (!data) return null
  return (
    <div className="sf-acts">
      {data.connected ? (
        <>
          <Ok>
            <Trans i18nKey="settings.svc_connectedAs" values={{ name: data.username }} components={{ b: <b /> }} />
          </Ok>
          <Button
            size="sm"
            onClick={async () => {
              try {
                await api.del('/api/tmdb/connect')
                setError('')
                qc.invalidateQueries({ queryKey: ['tmdb-me'] })
                qc.invalidateQueries({ queryKey: ['tmdb-suggestions'] })
              } catch (err) {
                setError(err instanceof Error ? err.message : t('app.error'))
              }
            }}
          >
            {t('settings.tmdbDisconnect')}
          </Button>
        </>
      ) : (
        <>
          {/* the key alone already drives matching and trending, so its state
              is shown even without a linked account */}
          {data.keyValid && <Ok>{t('settings.tmdbConnected')}</Ok>}
          {data.configured && !data.keyValid && (
            <span className="text-ctl-sm text-err" role="alert">
              {data.error}
            </span>
          )}
          <Button size="sm" disabled={!data.configured} onClick={() => (window.location.href = '/api/tmdb/connect')}>
            {t('settings.tmdbConnect')}
          </Button>
          {!data.configured &&
            (admin ? (
              <Link className="t-link" to="/settings/integrations#tmdb">
                {t('settings.tmdbConnectHintAdmin')}
              </Link>
            ) : (
              <Help about="TMDB">{t('settings.tmdbConnectHint')}</Help>
            ))}
        </>
      )}
      {error && (
        <span className="text-ctl-sm text-err" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}

/**
 * What WeebSync may change on the linked AniList account, one switch each,
 * off until the user turns it on. Saved at once, not with a form: a
 * permission is a decision of its own, not a draft. What each one allows
 * stays in view, it is the consequence of switching it on.
 */
function AnilistWrites() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const fail = useFailToast()
  const { data } = useQuery(ANILIST_ME)
  const save = useMutation({
    mutationFn: (patch: { list?: boolean; social?: boolean }) =>
      api.put<{ list: boolean; social: boolean }>('/api/anilist/permissions', patch),
    onMutate: (patch) => {
      const prev = qc.getQueryData<AnilistMe>(['anilist-me'])
      if (prev)
        qc.setQueryData<AnilistMe>(['anilist-me'], {
          ...prev,
          allow: { list: false, social: false, ...prev.allow, ...patch },
        })
      return prev
    },
    onError: (e, _patch, prev) => {
      if (prev) qc.setQueryData(['anilist-me'], prev)
      fail(e)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['anilist-me'] }),
  })
  if (!data?.connected) return null
  return (
    <div id="anilist-writes" className="grid gap-1">
      <SwitchSetting
        label={t('settings.anilistWriteList')}
        note={t('settings.anilistWriteListHint')}
        checked={!!data.allow?.list}
        onChange={(v) => save.mutate({ list: v })}
      />
      <SwitchSetting
        label={t('settings.anilistWriteSocial')}
        note={t('settings.anilistWriteSocialHint')}
        checked={!!data.allow?.social}
        onChange={(v) => save.mutate({ social: v })}
      />
    </div>
  )
}

// Linked AniList account of the current user. The token path works with the
// built-in client id, so nothing has to be configured first; with an own app
// saved (Services, admin) the OAuth button joins it. Tokens live about a
// year, so an expiry hint prompts re-connect.
function AnilistAccount() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [error, setError] = useState('')
  const [pinToken, setPinToken] = useState('')
  const { data } = useQuery(ANILIST_ME)
  const connectPin = useMutation({
    mutationFn: () => api.post('/api/anilist/token', { token: pinToken }),
    onSuccess: () => {
      setPinToken('')
      setError('')
      qc.invalidateQueries({ queryKey: ['anilist-me'] })
      qc.invalidateQueries({ queryKey: ['anilist-suggestions'] })
    },
    onError: (e: Error) => setError(e.message),
  })
  const [now] = useState(() => Date.now())
  if (!data) return null
  const expires = data.expiresAt ? Date.parse(data.expiresAt.replace(' ', 'T') + 'Z') : 0
  const expiringSoon = expires > 0 && expires - now < 30 * 86_400_000
  return (
    <div className="sf-acts">
      {data.connected ? (
        <>
          <Ok>
            <Trans i18nKey="settings.svc_connectedAs" values={{ name: data.name }} components={{ b: <b /> }} />
          </Ok>
          {expires > 0 && (
            <span className={expiringSoon ? 'text-warn' : ''}>
              {t('settings.anilistExpires', { date: new Date(expires).toLocaleDateString() })}
              {expiringSoon && ` ${t('settings.anilistReconnect')}`}
            </span>
          )}
          <Button
            size="sm"
            onClick={async () => {
              try {
                await api.del('/api/anilist/connect')
                setError('')
                qc.invalidateQueries({ queryKey: ['anilist-me'] })
                qc.invalidateQueries({ queryKey: ['anilist-suggestions'] })
              } catch (err) {
                setError(err instanceof Error ? err.message : t('app.error'))
              }
            }}
          >
            {t('settings.anilistDisconnect')}
          </Button>
          {error && (
            <span className="text-ctl-sm text-err" role="alert">
              {error}
            </span>
          )}
        </>
      ) : (
        <div className="grid w-full grid-cols-1 gap-2">
          {data.configured && (
            <div className="sf-acts">
              <Button size="sm" onClick={() => (window.location.href = '/api/anilist/connect')}>
                {t('settings.anilistConnect')}
              </Button>
            </div>
          )}
          <SettingsField
            label={t('settings.anilistPinLabel')}
            htmlFor="anilist-pin"
            className="!mt-0"
            hint={data.clientId ? undefined : t('settings.anilistPinHint')}
            note={
              data.clientId ? (
                <a
                  className="t-link"
                  href={`https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(data.clientId)}&response_type=token`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('settings.anilistPinGet')}
                </a>
              ) : undefined
            }
          >
            <div className="sec-row">
              <Input
                id="anilist-pin"
                className="font-mono"
                type="password"
                autoComplete="off"
                placeholder={t('settings.anilistPinPlaceholder')}
                value={pinToken}
                onChange={(e) => setPinToken(e.target.value)}
              />
              <Button
                size="sm"
                className="shrink-0"
                disabled={!pinToken.trim() || connectPin.isPending}
                onClick={() => connectPin.mutate()}
              >
                {t('settings.anilistPinConnect')}
              </Button>
            </div>
          </SettingsField>
          {error && (
            <span className="text-ctl-sm text-err" role="alert">
              {error}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
