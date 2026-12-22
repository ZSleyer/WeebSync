import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { Button, Help, Row, Rows, Select } from 'fluid-lycoris'
import { api, type JobsStatus } from '../../api'
import { jobFamily, jobLabel } from '../../jobs'
import {
  fmtLogTime,
  LOG_COLOR,
  LOG_LEVELS,
  useAdminJobs,
  useHashPanel,
  type LogLevel,
  type LogLine,
} from './maintenance'
import { LoadGate, SettingsPanel } from './ui'
import './maintenance.css'

// LogPanel is the admin live log: an SSE stream of backend records (backlog
// first, then live) with a runtime level switch, a client-side level filter,
// pause and clear. Modelled on useEvents (hooks.ts) but keeps its own capped
// buffer instead of a react-query cache. Lines that arrive during a pause wait
// in a second buffer, so resuming continues where the view stopped.
const CAP = 500
const capped = (lines: LogLine[]) => (lines.length > CAP ? lines.slice(lines.length - CAP) : lines)

function LogPanel({ level }: { level: LogLevel }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [lines, setLines] = useState<LogLine[]>([])
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState<LogLevel | 'all'>('all')
  const pausedRef = useRef(false)
  const waiting = useRef<LogLine[]>([])
  const logRef = useRef<HTMLPreElement>(null)

  const setLevel = useMutation({
    mutationFn: (lvl: LogLevel) => api.put('/api/admin/loglevel', { level: lvl }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['adminJobs'] }),
  })

  useEffect(() => {
    const es = new EventSource('/api/admin/logs/stream')
    es.onmessage = (ev) => {
      let line: LogLine
      try {
        line = JSON.parse(ev.data)
      } catch {
        return // ignore keepalive/malformed frames
      }
      // capped so a chatty trace level can't grow the DOM unbounded
      if (pausedRef.current) waiting.current = capped([...waiting.current, line])
      else setLines((old) => capped([...old, line]))
    }
    // a 401 (expired session) otherwise reconnect-loops forever; re-check auth
    es.onerror = () => qc.invalidateQueries({ queryKey: ['me'] })
    return () => es.close()
  }, [qc])

  const togglePause = () => {
    if (pausedRef.current) {
      const late = waiting.current
      waiting.current = []
      setLines((old) => capped([...old, ...late]))
    }
    pausedRef.current = !pausedRef.current
    setPaused(pausedRef.current)
  }

  const shown = filter === 'all' ? lines : lines.filter((l) => l.level === filter)

  // follow the newest line. Keyed on the buffer itself, not its length: at
  // the cap the length stops changing while lines keep arriving. The log box
  // scrolls itself; scrollIntoView would drag the whole page along
  useEffect(() => {
    const box = logRef.current
    if (!paused && box) box.scrollTop = box.scrollHeight
  }, [lines, filter, paused])

  const fmtAttrs = (a?: Record<string, unknown>) =>
    a
      ? Object.entries(a)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' ')
      : ''

  return (
    <SettingsPanel id="log" title={t('settings.jobs.logs.title')} desc={t('settings.jobs.logs.hint')}>
      <div className="log-bar">
        <span className="flex items-center gap-1">
          <label className="flex items-center gap-2 text-ctl-sm text-t-muted">
            {t('settings.jobs.logs.level')}
            <Select
              size="sm"
              value={level}
              disabled={setLevel.isPending}
              onChange={(e) => setLevel.mutate(e.target.value as LogLevel)}
            >
              {LOG_LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </Select>
          </label>
          <Help about={t('settings.jobs.logs.level')}>{t('settings.jobs.logs.levelHelp')}</Help>
        </span>
        <label className="flex items-center gap-2 text-ctl-sm text-t-muted">
          {t('settings.jobs.logs.filter')}
          <Select size="sm" value={filter} onChange={(e) => setFilter(e.target.value as LogLevel | 'all')}>
            <option value="all">{t('settings.jobs.logs.showAll')}</option>
            {LOG_LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </Select>
        </label>
        <Button size="sm" aria-pressed={paused} onClick={togglePause}>
          {paused ? t('settings.jobs.logs.resume') : t('settings.jobs.logs.pause')}
        </Button>
        <Button size="sm" onClick={() => setLines([])}>
          {t('settings.jobs.logs.clear')}
        </Button>
      </div>
      {/* a scrolling region a keyboard has to reach: focusable, named (axe
          scrollable-region-focusable) */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <pre ref={logRef} className="log" role="log" tabIndex={0} aria-label={t('settings.jobs.logs.title')}>
        {shown.length === 0
          ? t('settings.jobs.logs.empty')
          : shown.map((l, i) => (
              <div key={i}>
                <span className="opacity-70">{fmtLogTime(l.ts)}</span>{' '}
                <span className={`${LOG_COLOR[l.level] ?? ''} font-semibold uppercase`}>{l.level}</span> {l.msg}
                {l.attrs && Object.keys(l.attrs).length > 0 && <span className="opacity-70"> {fmtAttrs(l.attrs)}</span>}
              </div>
            ))}
      </pre>
    </SettingsPanel>
  )
}

// Tasks and log: what runs right now and what is held, then the live stream
// of the backend's records. The index, the matches and the data inventory
// have sections of their own.
export default function Jobs() {
  const { t } = useTranslation()
  useHashPanel()
  const qc = useQueryClient()
  const [error, setError] = useState('')
  const { data, isError, refetch } = useAdminJobs()
  // the paused set lives on the small status endpoint, which the dashboard
  // reads too - one source, so the two views cannot disagree
  const { data: jobsStatus } = useQuery<JobsStatus>({
    queryKey: ['jobs', 'status'],
    queryFn: () => api.get('/api/jobs'),
    refetchInterval: 5000,
  })
  // Holding a task is two things at once, because that is what "make it stop"
  // means: the family stops starting, and the pass that is running right now is
  // cancelled. Resuming only lifts the first - the next sweep starts it again.
  const hold = useMutation({
    mutationFn: async ({ family, paused }: { family: string; paused: boolean }) => {
      await api.post('/api/admin/jobs/pause', { family, paused })
      if (paused) await api.post(`/api/admin/jobs/${family}/stop`)
    },
    onSuccess: () => {
      setError('')
      qc.invalidateQueries({ queryKey: ['adminJobs'] })
      qc.invalidateQueries({ queryKey: ['jobs', 'status'] })
    },
    onError: (e: Error) => setError(e.message),
  })

  if (!data) return <LoadGate error={isError} onRetry={() => void refetch()} />
  const held = jobsStatus?.paused ?? []
  const idle = data.running.length === 0 && held.length === 0

  return (
    <>
      {error && (
        <p className="sf-issue mb-3" role="alert">
          {error}
        </p>
      )}
      <SettingsPanel
        id="activity"
        title={t('settings.jobs.activity')}
        desc={`${t('settings.jobs.hint')} ${t('jobs.pausedNote')}`}
      >
        {idle ? (
          <p className="sf-note">{t('settings.jobs.idleLine')}</p>
        ) : (
          <Rows dense>
            {data.running.map((job) => {
              const name = jobLabel(t, jobFamily(job))
              return (
                <Row
                  key={job}
                  leading={<span className="run-dot" />}
                  title={name}
                  sub={t('settings.jobs.running')}
                  trailing={
                    <Button
                      size="sm"
                      title={t('jobs.holdHint')}
                      aria-label={`${t('jobs.hold')}: ${name}`}
                      disabled={hold.isPending}
                      onClick={() => hold.mutate({ family: jobFamily(job), paused: true })}
                    >
                      {t('jobs.hold')}
                    </Button>
                  }
                />
              )
            })}
            {held.map((family) => (
              <Row
                key={family}
                leading={<span className="run-dot held" />}
                title={jobLabel(t, family)}
                sub={t('jobs.paused')}
                trailing={
                  <Button
                    size="sm"
                    aria-label={`${t('jobs.resume')}: ${jobLabel(t, family)}`}
                    disabled={hold.isPending}
                    onClick={() => hold.mutate({ family, paused: false })}
                  >
                    {t('jobs.resume')}
                  </Button>
                }
              />
            ))}
          </Rows>
        )}
        <p className="sf-note">
          {t('settings.jobs.watchSummary', { count: data.watch.count, min: data.watch.intervalMin })}
          {' · '}
          <Link className="t-link" to="/settings/sync#schedule">
            {t('settings.jobs.changeInterval')}
          </Link>
          {data.matchQueue > 0 && <> · {t('settings.jobs.queue', { count: data.matchQueue })}</>}
        </p>
      </SettingsPanel>

      <LogPanel level={data.logLevel} />
    </>
  )
}
