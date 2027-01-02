import { useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from 'fluid-lycoris'
import { api, type KeyConflict } from '../api'

const REVIEW_TEXT: Record<KeyConflict['code'], string> = {
  host_key_unknown: 'servers.hostKeyUnknown',
  host_key_mismatch: 'servers.hostKeyChanged',
  cert_unknown: 'servers.certUnknown',
  cert_mismatch: 'servers.certChanged',
}

// HostKeyPrompt is the review a server's SSH host key, or an FTPS certificate
// that does not verify, gets before it is trusted: the fingerprints, and accept or reject. It sits wherever a dial ran
// into the key - the connection test, the file listing, the catalog - so the
// user is not sent to the settings to find the one button that asks.
export default function HostKeyPrompt({
  serverId,
  conflict,
  onAccepted,
  onRejected,
  className,
}: {
  serverId: number
  conflict: KeyConflict
  /** the key is pinned; the caller retries what failed */
  onAccepted: () => void
  onRejected: () => void
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const cert = conflict.cert
  const day = (d: string) => new Date(d).toLocaleDateString(i18n.language, { dateStyle: 'medium' })
  const [error, setError] = useState('')
  // the review opens where the check ran, maybe below the fold: bring it into
  // view and let the keyboard start in it
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    box.current?.scrollIntoView?.({ block: 'center' })
    box.current?.focus({ preventScroll: true })
  }, [])
  const accept = async () => {
    setError('')
    try {
      await api.post(`/api/servers/${serverId}/trust-hostkey`, { key: conflict.newKey })
      onAccepted()
    } catch (e) {
      setError(e instanceof Error ? e.message : t('app.error'))
    }
  }
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={['rounded-lg border border-err/40 p-3 text-xs', className].filter(Boolean).join(' ')}
      role="alert"
    >
      <p className="mb-2 text-t-muted">{t(REVIEW_TEXT[conflict.code])}</p>
      {cert && (
        <dl className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-t-muted">{t('servers.certSubject')}</dt>
          <dd className="wrap-anywhere">{cert.subject}</dd>
          <dt className="text-t-muted">{t('servers.certIssuer')}</dt>
          <dd className="wrap-anywhere">{cert.selfSigned ? t('servers.certSelfSigned') : cert.issuer}</dd>
          <dt className="text-t-muted">{t('servers.certValid')}</dt>
          <dd>
            {t('servers.certRange', { from: day(cert.notBefore), to: day(cert.notAfter) })}
            {cert.expired && <strong className="text-err"> · {t('servers.certExpired')}</strong>}
          </dd>
        </dl>
      )}
      {conflict.oldFingerprint && (
        <p className="font-mono">
          <span className="text-t-muted">{t('servers.hostKeyOld')}: </span>
          <span className="break-all">{conflict.oldFingerprint}</span>
        </p>
      )}
      <p className="mb-2 font-mono">
        <span className="text-t-muted">{t('servers.hostKeyNew')}: </span>
        <span className="break-all">{conflict.newFingerprint}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="danger" onClick={accept}>
          <ShieldCheck aria-hidden size="1em" className="mr-1 inline align-[-0.125em]" />
          {t(cert ? 'servers.certAccept' : 'servers.hostKeyAccept')}
        </Button>
        <Button size="sm" onClick={onRejected}>
          {t('servers.hostKeyReject')}
        </Button>
      </div>
      {error && <p className="mt-2 text-err">{error}</p>}
    </div>
  )
}
