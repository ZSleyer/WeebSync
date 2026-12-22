import { useEffect, useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { Button, Help, Select, SettingsField, Switch } from 'fluid-lycoris'
import { api } from '../../api'
import { useFailToast } from '../../components/toast'
import { useAuth, useWholeSave } from '../../hooks'
import { UnsavedGuard } from '../../hooks/useUnsavedGuard'
import { pushSubscription, pushSupported, subscribePush, unsubscribePush } from '../../push'
import { LoadGate, SettingsPanel, SwitchSetting } from './ui'
import { SaveBar, useSettingsForm } from './useSettingsForm'
import { useHashPanel } from './maintenance'
import Smtp from './Smtp'

// Each change saves at once (no save bar): the push switch, every category
// switch and the delivery cadence. The admin's mail server sits at the end,
// where "email is not set up" points to it, and saves with its own bar.
export default function Notifications() {
  const admin = !!useAuth().data?.isAdmin
  useHashPanel()
  const push = useDevicePush()
  return (
    <>
      <PushSection push={push} />
      <CategoriesSection push={push} admin={admin} />
      {admin && <EmailServer />}
    </>
  )
}

// The admin half: the mail server and the address mails link to, one form.
function EmailServer() {
  const { form, set, save, saved, locked, dirty, reset, clearSecret, issue, isError, refetch } = useSettingsForm()
  if (!form) return <LoadGate error={isError} onRetry={() => refetch()} />
  return (
    <>
      <UnsavedGuard dirty={dirty} />
      <Smtp form={form} set={set} locked={locked} dirty={dirty} clearSecret={clearSecret} issue={issue} />
      <SaveBar form={form} save={save} saved={saved} dirty={dirty} reset={reset} />
    </>
  )
}

interface EmailPrefs {
  enabled: string[]
  available: string[]
  smtpAvailable: boolean
}

interface NotifyPrefs {
  push: string[]
  available: string[]
  pushAvailable: boolean
  freq: string
}

type PushState = 'ok' | 'denied' | 'unsupported' | 'noworker' | ''

// This browser's push subscription: whether it is on, and why it cannot be.
// The categories table needs it too, to say when a category set to push
// reaches nobody here.
function useDevicePush() {
  const [enabled, setEnabled] = useState(false)
  const [state, setState] = useState<PushState>(() => (pushSupported() ? '' : 'unsupported'))
  const fail = useFailToast()
  useEffect(() => {
    pushSubscription()
      .then((s) => setEnabled(!!s))
      .catch(() => {})
  }, [])

  const toggle = async (on: boolean) => {
    try {
      if (on) {
        const r = await subscribePush()
        setState(r)
        setEnabled(r === 'ok')
      } else {
        await unsubscribePush()
        setEnabled(false)
        setState('')
      }
    } catch (e) {
      // subscribe/unsubscribe failed (API or PushManager): say so, and reflect reality
      fail(e)
      setEnabled(!!(await pushSubscription().catch(() => null)))
    }
  }
  return { enabled, state, toggle }
}

function PushSection({ push }: { push: ReturnType<typeof useDevicePush> }) {
  const { t } = useTranslation()
  const { enabled, state, toggle } = push
  const [sent, setSent] = useState(false)
  const fail = useFailToast()

  const sendTest = async () => {
    setSent(false)
    try {
      await api.post('/api/push/test', {})
      setSent(true)
    } catch (e) {
      fail(e)
    }
  }
  // iOS only has web push for an app on the home screen. iPadOS reports a Mac user agent.
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

  return (
    <SettingsPanel title={t('settings.push')}>
      <SwitchSetting
        label={t('settings.pushEnable')}
        hint={t('settings.pushHint')}
        checked={enabled}
        disabled={state === 'unsupported'}
        onChange={(on) => void toggle(on)}
      />
      {enabled && (
        <div className="sf-acts">
          <Button size="sm" onClick={sendTest}>
            {t('settings.pushTest')}
          </Button>
          <span role="status" className="text-ctl-sm text-t-muted empty:hidden">
            {sent ? t('settings.pushTestSent') : ''}
          </span>
        </div>
      )}
      {state === 'denied' && (
        <p className="sf-note text-err" role="alert">
          {t('settings.pushDenied')} <Help about={t('settings.pushEnable')}>{t('settings.pushDeniedHelp')}</Help>
        </p>
      )}
      {state === 'noworker' && (
        <p className="sf-note text-err" role="alert">
          {t('settings.pushNoWorker')}
        </p>
      )}
      {state === 'unsupported' && (
        <p className="sf-note">{ios ? t('settings.pushUnsupportedIos') : t('settings.pushUnsupported')}</p>
      )}
    </SettingsPanel>
  )
}

/**
 * The categories as rows, the channels as columns: what this user hears
 * about by push and by mail, in one table. A channel the instance has not
 * set up stays visible but off, with a note under the table why.
 */
export function categoryRows(push: string[], email: string[]): string[] {
  return [...push, ...email.filter((c) => !push.includes(c))]
}

function CategoriesSection({ push, admin }: { push: ReturnType<typeof useDevicePush>; admin: boolean }) {
  const { t } = useTranslation()
  const freqId = useId()
  const {
    data: mail,
    isError: mailFailed,
    refetch: refetchMail,
  } = useQuery<EmailPrefs>({
    queryKey: ['email-prefs'],
    queryFn: () => api.get('/api/auth/email-prefs'),
  })
  const {
    data: notify,
    isError: notifyFailed,
    refetch: refetchNotify,
  } = useQuery<NotifyPrefs>({
    queryKey: ['notify-prefs'],
    queryFn: () => api.get('/api/auth/notify-prefs'),
  })
  const saveMail = useWholeSave<EmailPrefs>('email-prefs', (p) =>
    api.put('/api/auth/email-prefs', { enabled: p.enabled }),
  )
  const update = useWholeSave<NotifyPrefs>('notify-prefs', (p) =>
    api.put('/api/auth/notify-prefs', { push: p.push, freq: p.freq }),
  )
  if (!mail || !notify) {
    return (
      <LoadGate
        error={mailFailed || notifyFailed}
        onRetry={() => {
          void refetchMail()
          void refetchNotify()
        }}
      />
    )
  }

  const mailOn = mail.enabled ?? []
  const toggleMail = (cat: string, on: boolean) =>
    saveMail((p) => {
      const cur = p.enabled ?? []
      return { ...p, enabled: on ? [...cur.filter((c) => c !== cat), cat] : cur.filter((c) => c !== cat) }
    })
  const togglePush = (cat: string) =>
    update((p) => ({ ...p, push: p.push.includes(cat) ? p.push.filter((c) => c !== cat) : [...p.push, cat] }))
  const rows = categoryRows(notify.available ?? [], mail.available ?? [])

  return (
    <>
      <SettingsPanel title={t('settings.notifyWhat')}>
        <table className="cat-t">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">{t('settings.notifyCategory')}</span>
              </th>
              <th scope="col" className="c">
                {t('settings.channelPush')}
              </th>
              <th scope="col" className="c">
                {t('settings.channelEmail')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((cat) => {
              const name = t(`settings.emailCat_${cat}`)
              const pushCan = notify.pushAvailable && notify.available.includes(cat)
              const mailCan = mail.smtpAvailable && (mail.available ?? []).includes(cat)
              return (
                <tr key={cat}>
                  <th scope="row" className="font-normal">
                    {name}
                  </th>
                  <td className="c">
                    <Switch
                      aria-label={t('settings.catByPush', { cat: name })}
                      checked={pushCan && notify.push.includes(cat)}
                      disabled={!pushCan}
                      onChange={() => togglePush(cat)}
                    />
                  </td>
                  <td className="c">
                    <Switch
                      aria-label={t('settings.catByEmail', { cat: name })}
                      checked={mailCan && mailOn.includes(cat)}
                      disabled={!mailCan}
                      onChange={(e) => toggleMail(cat, e.target.checked)}
                    />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {!notify.pushAvailable && <p className="sf-note">{t('settings.pushUnavailable')}</p>}
        {/* a category set to push reaches nobody here while this browser has push off */}
        {notify.pushAvailable && !push.enabled && notify.push.length > 0 && (
          <p className="sf-note text-warn">{t('settings.pushDeviceOff')}</p>
        )}
        {!mail.smtpAvailable && (
          <p className="sf-note">
            {admin ? (
              <>
                {t('settings.emailNotConfiguredAdmin')}{' '}
                <Link className="t-link" to="#email">
                  {t('settings.email')}
                </Link>
              </>
            ) : (
              t('settings.emailNotConfigured')
            )}
          </p>
        )}
      </SettingsPanel>
      {/* the cadence batches mail as well as push, so it is not a push setting */}
      <SettingsPanel title={t('settings.notifyDelivery')}>
        <SettingsField label={t('settings.notifyFreq')} htmlFor={freqId} hint={t('settings.notifyFreqHint')}>
          <Select id={freqId} value={notify.freq} onChange={(e) => update((p) => ({ ...p, freq: e.target.value }))}>
            <option value="instant">{t('settings.freqInstant')}</option>
            <option value="hourly">{t('settings.freqHourly')}</option>
            <option value="daily">{t('settings.freqDaily')}</option>
          </Select>
        </SettingsField>
      </SettingsPanel>
    </>
  )
}
