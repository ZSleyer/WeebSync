import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, EmptyState, PageHeader, SectionHeading } from 'fluid-lycoris'
import { useToast } from '../components/toast'
import { LoadError } from './today/LoadError'
import { useNeedList } from './today/NeedRows'
import { groupNeeds } from './today/needs'
import { restoreHidden } from './today/needStore'
import { useNeedsData } from './today/useNeedsData'
import './today/today.css'

/**
 * "Braucht dich" in full: every need, grouped by what it asks of the user -
 * problems to fix, decisions to take, and what Auto-Sync holds back. The rows
 * are Today's own (same swipe, detail sheet, hide and undo), and so is the
 * list they come from: the count here is the count on the app icon.
 */
export default function NeedsPage() {
  const { t } = useTranslation()
  const toast = useToast()
  const root = useRef<HTMLDivElement>(null)
  const { downloads, isLoading, meta, watches, watchesLoading, detected, plexToken, mediaChoose, failed, retry } =
    useNeedsData()
  const loading = isLoading || watchesLoading
  const { shown, row, dialog, hiddenCount } = useNeedList({
    downloads,
    meta,
    watches,
    detected,
    plexToken,
    mediaChoose,
  })
  const groups = groupNeeds(shown)
  // each group's first row index, so the rows count on across groups
  const starts = groups.map((_, gi) => groups.slice(0, gi).reduce((sum, g) => sum + g.needs.length, 0))
  // the button that was pressed leaves with the line it sat in: focus goes to
  // the first row that came back, and the toast says how many did
  const restore = () => {
    toast({ message: t('needs.restored', { count: hiddenCount }) })
    restoreHidden()
    requestAnimationFrame(() => {
      const first = root.current?.querySelector<HTMLElement>('.td-needs a, .td-needs button')
      ;(first ?? root.current)?.focus()
    })
  }
  return (
    <div ref={root} tabIndex={-1} className="flex flex-col outline-none">
      <PageHeader className="mb-4" title={t('needs.title')} />
      <LoadError failed={failed && !loading && groups.length === 0} onRetry={retry} />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
        {loading ? (
          <ul className="t-rows td-needs">
            {[0, 1, 2].map((i) => (
              <li key={i} aria-hidden className="td-sk-row" />
            ))}
          </ul>
        ) : groups.length === 0 ? (
          !failed && <EmptyState label={t('needs.empty')}>{t('needs.emptyHint')}</EmptyState>
        ) : (
          groups.map((g, gi) => (
            <section key={g.group} aria-labelledby={`needs-${g.group}`}>
              <SectionHeading
                id={`needs-${g.group}`}
                title={t(`needs.group.${g.group}`)}
                tone={g.group === 'sync' ? 'accent-2' : 'accent'}
                action={<span className="td-count">{g.needs.length}</span>}
              />
              <ul className="t-rows td-needs">{g.needs.map((n, i) => row(n, starts[gi] + i))}</ul>
            </section>
          ))
        )}
      </div>
      {!loading && hiddenCount > 0 && (
        <p className="mt-6 flex flex-wrap items-center gap-x-3 text-sm text-fg-3">
          {t('needs.hiddenCount', { count: hiddenCount })}
          <Button size="sm" onClick={restore}>
            {t('needs.restore')}
          </Button>
        </p>
      )}
      {dialog}
    </div>
  )
}
