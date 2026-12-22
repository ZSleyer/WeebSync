import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Smartphone } from 'lucide-react'
import { Button } from 'fluid-lycoris'
import makeQR from 'qrcode-generator'
import { copyText } from '../clipboard'
import { useToast } from './toast'

/** The modules of a QR code for `text`, as one SVG path in module units. */
export function qrPath(text: string): { size: number; d: string } {
  const q = makeQR(0, 'M')
  q.addData(text)
  q.make()
  const size = q.getModuleCount()
  let d = ''
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`
  return { size, d }
}

/**
 * The way onto the phone, at the foot of the sidebar instead of a banner over
 * every page: a line that opens a QR code of this address, to scan, open and
 * install. It is one quiet line and stays, so the way is never lost.
 */
export default function PhoneHint() {
  const { t } = useTranslation()
  const toast = useToast()
  const url = window.location.origin
  const qr = useMemo(() => qrPath(url), [url])

  const copy = () =>
    copyText(url).then((ok) =>
      toast(ok ? { message: t('files.pathCopied') } : { message: t('files.copyFailed'), error: true }),
    )

  return (
    <>
      <button type="button" popoverTarget="phone-hint" className="ws-side-link">
        <Smartphone aria-hidden size="1.25em" className="shrink-0" />
        {t('tips.phone')}
      </button>
      <div id="phone-hint" popover="auto" role="dialog" aria-labelledby="phone-hint-title" className="t-phone-pop">
        <p id="phone-hint-title" className="font-semibold text-t-primary">
          {t('tips.phoneTitle')}
        </p>
        <svg
          viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`}
          role="img"
          aria-label={t('tips.phoneQr')}
          className="mx-auto my-3 block size-44 rounded-md bg-white"
          shapeRendering="crispEdges"
        >
          <path d={qr.d} fill="#000" />
        </svg>
        <p className="text-sm text-pretty text-t-secondary">{t('tips.mobileUi')}</p>
        <div className="mt-3 flex items-center justify-between gap-2 border-t border-border-subtle pt-3">
          <span className="min-w-0 truncate font-mono text-xs text-t-secondary">{url.replace(/^https?:\/\//, '')}</span>
          <Button size="sm" onClick={copy}>
            <Copy aria-hidden size="1em" className="mr-1 inline align-[-0.125em]" />
            {t('tips.copy')}
          </Button>
        </div>
      </div>
    </>
  )
}
