import { useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router'
import { Check, ListChecks, Pause, Play, X } from 'lucide-react'
import {
  afterBackEntry,
  Button,
  Dialog,
  IconButton,
  Progress,
  Segmented,
  SidePanel,
  useMediaQuery,
} from 'fluid-lycoris'
import { api, downloadLabel, type Download, type DownloadMeta } from '../api'
import { useAuth } from '../hooks'
import { activeMeta, GlobalLimitInput, QueueManager, RowCover, SpeedPanel } from './QueueManager'
import { WIDE_MQ } from './PageActions'
import { useFailToast } from './toast'
import { TransfersCtx, type TransferList, type Transfers } from './transfers'

/**
 * The transfers in one place, from wherever the user is: on a phone a sheet
 * rising from the bottom edge, on a desktop a panel beside the page. Both show
 * the rate over time, the whole queue's brake (pause or resume all, the global
 * rate limit for an admin) and the running and waiting downloads as rows,
 * each to pause or cancel. "Manage" lets the same rows be selected, moved and
 * limited; the finished downloads are the second list.
 */
export function TransfersProvider({ children, panel }: { children: ReactNode; panel?: HTMLElement | null }) {
  const [shown, setShown] = useState(false)
  const [list, setList] = useState<TransferList>('active')
  const wide = useMediaQuery(WIDE_MQ)
  const api = useMemo<Transfers>(
    () => ({
      open: (first = 'active') => {
        setList(first)
        setShown(true)
      },
      close: () => setShown(false),
      shown,
    }),
    [shown],
  )
  return (
    <TransfersCtx.Provider value={api}>
      {children}
      {shown && <TransferView list={list} onList={setList} wide={wide} panel={panel} onClose={() => setShown(false)} />}
    </TransfersCtx.Provider>
  )
}

function TransferView({
  list,
  onList,
  wide,
  panel,
  onClose,
}: {
  list: TransferList
  onList: (list: TransferList) => void
  wide: boolean
  panel?: HTMLElement | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const body = <TransferBody list={list} onList={onList} onClose={onClose} />
  if (wide) {
    const side = (
      <SidePanel
        aria-labelledby="transfers-title"
        onRequestClose={onClose}
        className="anim-route-push w-[clamp(24rem,28vw,28rem)] shrink-0"
      >
        <header className="flex items-center gap-2 border-b border-border-subtle px-5 py-4">
          <h2 id="transfers-title" className="flex-1 font-display font-semibold tracking-wider">
            {t('live.title')}
          </h2>
          <IconButton aria-label={t('common.close')} onClick={onClose}>
            <X aria-hidden />
          </IconButton>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{body}</div>
      </SidePanel>
    )
    return panel ? createPortal(side, panel) : side
  }
  return (
    <Dialog
      onClose={onClose}
      sheet
      aria-labelledby="transfers-title"
      closeLabel={t('common.close')}
      bodyClassName="dialog-body"
    >
      <header className="border-b border-border-subtle px-5 py-4">
        <h2 id="transfers-title" className="font-display font-semibold tracking-wider">
          {t('live.title')}
        </h2>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{body}</div>
    </Dialog>
  )
}

function TransferBody({
  list,
  onList,
  onClose,
}: {
  list: TransferList
  onList: (list: TransferList) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [manage, setManage] = useState(false)
  const qc = useQueryClient()
  const fail = useFailToast()
  const { data: downloads = [] } = useQuery<Download[]>({
    queryKey: ['downloads'],
    queryFn: () => api.get('/api/downloads'),
    refetchInterval: 5000,
  })
  const { data: meta } = useQuery<DownloadMeta>({
    queryKey: ['downloads', 'meta'],
    queryFn: () => api.get('/api/downloads/meta'),
    staleTime: 60_000,
  })
  const active = downloads
    .filter((d) => d.status === 'running' || d.status === 'queued' || d.status === 'paused')
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || a.queuePos - b.queuePos)
  const { data: user } = useAuth()
  const bulk = useMutation({
    mutationFn: (action: 'pause' | 'resume') => api.post('/api/downloads/bulk', { action, ids: [] }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: fail,
  })
  const anyActive = active.some((d) => d.status !== 'paused')
  const anyPaused = active.some((d) => d.status === 'paused')
  const act = (d: Download, verb: 'pause' | 'resume' | 'cancel') =>
    api
      .post(`/api/downloads/${d.id}/${verb}`)
      .then(() => qc.invalidateQueries({ queryKey: ['downloads'] }))
      .catch(fail)

  const activeList = (
    <>
      {active.some((d) => d.status === 'running') && <SpeedPanel downloads={active} />}
      {(active.length > 0 || manage || !!user?.isAdmin) && (
        <div className="flex flex-wrap items-center gap-2">
          {anyActive && (
            <Button size="sm" disabled={bulk.isPending} onClick={() => bulk.mutate('pause')}>
              <Pause aria-hidden size="1em" className="mr-1 inline align-[-0.125em]" />
              {t('dash.pauseAll')}
            </Button>
          )}
          {anyPaused && (
            <Button size="sm" disabled={bulk.isPending} onClick={() => bulk.mutate('resume')}>
              <Play aria-hidden size="1em" className="mr-1 inline align-[-0.125em]" />
              {t('dash.resumeAll')}
            </Button>
          )}
          {(active.length > 0 || manage) && (
            <Button size="sm" onClick={() => setManage(!manage)}>
              {manage ? (
                <Check aria-hidden size="1em" className="mr-1 inline align-[-0.125em]" />
              ) : (
                <ListChecks aria-hidden size="1em" className="mr-1 inline align-[-0.125em]" />
              )}
              {t(manage ? 'live.manageDone' : 'live.manage')}
            </Button>
          )}
          {!!user?.isAdmin && <GlobalLimitInput caption />}
        </div>
      )}
      {manage ? (
        <QueueManager key="queue" part="queue" />
      ) : active.length === 0 ? (
        <p className="text-sm text-t-secondary">{t('live.none')}</p>
      ) : (
        <ul className="divide-y divide-border-subtle">
          {active.map((d) => {
            const { label, ep, group } = downloadLabel(d, meta)
            const running = d.status === 'running'
            const pct = d.size > 0 ? (d.transferred / d.size) * 100 : 0
            return (
              <li key={d.id} className="grid grid-cols-1 gap-2 py-2.5">
                <div className="flex items-center gap-3">
                  <RowCover src={group?.cover} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-t-primary">{label}</span>
                    <span className="block text-ctl-sm text-t-muted tabular-nums">{activeMeta(t, d, ep)}</span>
                  </span>
                  <IconButton
                    aria-label={`${d.status === 'paused' ? t('dash.resume') : t('dash.pause')}: ${label}`}
                    onClick={() => act(d, d.status === 'paused' ? 'resume' : 'pause')}
                  >
                    {d.status === 'paused' ? <Play aria-hidden /> : <Pause aria-hidden />}
                  </IconButton>
                  <IconButton aria-label={t('dash.cancelRow', { name: label })} onClick={() => act(d, 'cancel')}>
                    <X aria-hidden />
                  </IconButton>
                </div>
                <Progress value={pct} size="sm" wave active={running} label={`${label} ${ep}`.trim()} />
              </li>
            )
          })}
        </ul>
      )}
    </>
  )

  return (
    // grid-cols-1 is minmax(0, 1fr): a bare grid sizes its one column to the
    // longest title and the limit row, and the sheet scrolled sideways on a phone
    <div className="grid grid-cols-1 gap-4">
      <Segmented
        aria-label={t('live.title')}
        size="md"
        value={list}
        onChange={onList}
        options={[
          { value: 'active', label: `${t('live.active')} (${active.length})` },
          { value: 'history', label: `${t('dash.history')} (${downloads.length - active.length})` },
        ]}
      />
      {list === 'history' ? (
        <>
          <QueueManager key="history" part="history" />
          <Link
            to="/history"
            className="t-link justify-self-start"
            onClick={(e) => {
              e.preventDefault()
              onClose()
              afterBackEntry(() => navigate('/history'))
            }}
          >
            {t('dash.fullHistory')}
          </Link>
        </>
      ) : (
        activeList
      )}
    </div>
  )
}
