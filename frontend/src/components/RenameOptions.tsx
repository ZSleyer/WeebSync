import { useEffect, useRef, useState } from 'react'
import { ExternalLink, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Badge, Button, Input, Select, Switch, useCloseWatcher } from 'fluid-lycoris'
import { api, type Media } from '../api'

// Every two-column row of the watch dialog - here and in WatchDialog itself -
// uses this one grid, so the split between the left and right column stays put
// across sections instead of shifting from row to row.
export const ROW_GRID = 'grid gap-3 sm:grid-cols-2'

// RenameRule is the part of a rename configuration that auto-sync and the
// rename page share; a watch carries more fields on top of it.
export interface RenameRule {
  mode: string // "template" | "regex"
  template: string
  separator: string
  titleOverride: string
  pattern: string
  replacement: string
  fromEpisode: number
  airedMapping: boolean
  renameProvider: string
  renameOrdering: string
  renameTitleLang: string
  renameSeriesId: number
}

// what the rename profile endpoint reports about the matched series
export interface RenameProfile {
  detected: boolean
  provider: string
  ordering: string
  language: string
  showTitle: string
  seriesProvider: string
  seriesId: number
  seriesTitle: string
  seriesOriginal: string
  seriesUrl: string
  seriesCover: string
  seriesOverview: string
  ambiguous: boolean
  candidates?: { id: number; title: string; year: number }[]
}

export const TITLE_LANGS = ['de-DE', 'en-US', 'ja-JP', 'fr-FR', 'es-ES', 'it-IT', 'pt-BR', 'ru-RU', 'ko-KR', 'zh-CN']

// what the empty template field shows as its placeholder, and what the rule
// falls back to: a placeholder is not a value and would be saved as nothing
export const DEFAULT_TEMPLATE = '{title} - S{season:02}E{episode:02}'

export const PRESETS = [
  { key: 'rename.presetPlex', patch: { template: DEFAULT_TEMPLATE } },
  { key: 'rename.presetCompact', patch: { template: '{title}.S{season:02}E{episode:02}', separator: '.' } },
  { key: 'rename.presetGroup', patch: { template: '[{group}] {title} - {episode:02}' } },
  { key: 'rename.presetTags', patch: { template: '{title} - S{season:02}E{episode:02} [{dub}][{resolution}]' } },
]

// a folder like "Season 3" / "S02" / "Specials" - nesting "Season NN/" inside
// one of those is almost never what the user wants
const SEASON_FOLDER = /(?:season|staffel|saison|temporada|stagione)\s*\d+|^s\d{1,2}$|special/i
export const isSeasonFolder = (name: string) => SEASON_FOLDER.test(name)

// Hint renders a small "?" icon with a hover tooltip. The tooltip is portalled
// to the body with fixed positioning so the scroll container's overflow can't
// clip it and it never expands the scrollable area; it flips above the icon
// near the bottom edge and is clamped horizontally to stay on screen.
export function Hint({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; container: Element } | null>(null)
  // a tap on the ? shows it on focus; the back gesture puts it away
  useCloseWatcher(() => setPos(null), !!pos)
  // the pointer may cross the gap onto the tooltip without closing it (1.4.13)
  const timer = useRef<number>(0)
  const later = () => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setPos(null), 150)
  }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const show = () => {
    window.clearTimeout(timer.current)
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    // portal into the <dialog> (its top layer sits above everything); body
    // would render behind the modal backdrop
    const container = ref.current?.closest('dialog') ?? document.body
    const w = Math.min(256, window.innerWidth * 0.7)
    const tipH = 96
    let top = r.bottom + 4
    if (top + tipH > window.innerHeight) top = Math.max(4, r.top - tipH - 4)
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8))
    setPos({ top, left, container })
  }
  return (
    // one line tall and one icon wide whatever the button measures: its tap target
    // overflows centred, so a caption carrying a hint is no taller than one without
    <span ref={ref} className="relative ml-1 inline-flex h-[1lh] w-4 items-center justify-center align-top">
      <button
        type="button"
        className="group/hint t-iconbtn align-middle focus-visible:outline-1 focus-visible:outline-accent"
        aria-label={text}
        onMouseEnter={show}
        onMouseLeave={later}
        onFocus={show}
        onBlur={() => setPos(null)}
        onKeyDown={(e) => e.key === 'Escape' && setPos(null)}
        onClick={(e) => e.preventDefault()}
      >
        <span
          aria-hidden="true"
          className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-border-subtle text-ctl-xs leading-none text-t-secondary group-hover/hint:border-accent group-hover/hint:text-accent"
        >
          ?
        </span>
      </button>
      {pos &&
        createPortal(
          <span
            role="tooltip"
            style={{ position: 'fixed', top: pos.top, left: pos.left, width: 'min(256px, 70vw)' }}
            // keep the trigger focused while the text is clicked or selected
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => window.clearTimeout(timer.current)}
            onMouseLeave={later}
            className="z-100 rounded-md border border-border-subtle bg-bg-primary p-2 text-ctl-sm font-normal normal-case leading-snug tracking-normal text-t-secondary shadow-lg"
          >
            {text}
          </span>,
          pos.container,
        )}
    </span>
  )
}

// SeriesPicker is an inline title search for binding the rename series when the
// automatic match is ambiguous. Searches the given provider and calls onPick
// with the chosen id + title.
export function SeriesPicker({
  provider,
  initialQuery,
  onPick,
  onClose,
}: {
  provider: string
  initialQuery: string
  onPick: (id: number, title: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [q, setQ] = useState(initialQuery)
  const [results, setResults] = useState<Media[]>([])
  const path = provider === 'tmdb' ? `/api/tmdb/search?kind=tv&q=` : `/api/tvdb/search?q=`
  const [err, setErr] = useState('')
  // only the newest search may write: answers can arrive out of order
  const seq = useRef(0)
  const search = async (term: string) => {
    const mine = ++seq.current
    setErr('')
    if (!term.trim()) {
      setResults([])
      return
    }
    try {
      const found = await api.get<Media[]>(`${path}${encodeURIComponent(term)}`)
      if (mine === seq.current) setResults(found)
    } catch (e) {
      if (mine !== seq.current) return
      setResults([])
      setErr(e instanceof Error ? e.message : String(e))
    }
  }
  // live search: results update as you type (debounced)
  useEffect(() => {
    const id = setTimeout(() => void search(q), 300)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])
  return (
    <div className="t-inset mt-2">
      <div className="mb-1 flex gap-1">
        <Input
          kind="search"
          className="font-mono"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), void search(q))}
          aria-label={t('remote.search')}
        />
        <Button size="sm" onClick={() => void search(q)}>
          {t('remote.search')}
        </Button>
        <Button size="sm" onClick={onClose} aria-label={t('common.cancel')}>
          <X aria-hidden size="1.2em" />
        </Button>
      </div>
      {err && (
        <p className="px-1 py-1 text-sm text-err" role="alert">
          {err}
        </p>
      )}
      <div className="t-scroll max-h-64">
        {results.map((m) => (
          <div key={m.id} className="flex gap-2 border-b border-border-subtle/50 px-1 py-1.5">
            {m.coverImage?.large && (
              <img src={m.coverImage.large} alt="" loading="lazy" className="h-16 w-11 shrink-0 object-cover" />
            )}
            <button
              type="button"
              className="min-w-0 flex-1 text-left"
              onClick={() => onPick(m.id, m.title.romaji || m.title.english)}
            >
              <div className="text-xs">
                <span className="text-t-primary">{m.title.romaji || m.title.english}</span>
                {m.title.english && m.title.english !== m.title.romaji && (
                  <span className="text-t-muted"> ({m.title.english})</span>
                )}
                {m.seasonYear > 0 && <span className="text-t-muted"> · {m.seasonYear}</span>}
              </div>
              {m.description && <p className="mt-0.5 line-clamp-2 text-ctl-sm text-t-muted">{m.description}</p>}
            </button>
            {m.siteUrl && (
              <a
                href={m.siteUrl}
                target="_blank"
                rel="noreferrer"
                className="shrink-0 self-start text-t-muted hover:text-accent"
                aria-label={t('watch.openProvider')}
                title={t('watch.openProvider')}
                onClick={(e) => e.stopPropagation()}
              >
                <ExternalLink aria-hidden size="1em" className="inline align-[-0.125em]" />
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// TitleSearch is an AniList search box that fills the title override. Fully
// keyboard accessible: results are focusable buttons, the list closes only
// when focus leaves the whole widget (WCAG 2.1.1).
export function TitleSearch({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation()
  const [results, setResults] = useState<Media[]>([])
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const seq = useRef(0) // drop out-of-order responses while typing

  const search = async (q: string) => {
    onChange(q)
    const mySeq = ++seq.current
    if (q.length < 3) {
      setResults([])
      setOpen(false)
      return
    }
    try {
      const r = await api.get<Media[]>(`/api/anilist/search?q=${encodeURIComponent(q)}`)
      if (mySeq !== seq.current) return // a newer request superseded this one
      setResults(r)
      setOpen(true)
    } catch {
      /* ignore */
    }
  }

  const pick = (m: Media) => {
    onChange(m.title.romaji)
    setOpen(false)
  }

  return (
    <div
      ref={wrap}
      className="relative text-xs text-t-muted"
      onBlur={(e) => {
        if (!wrap.current?.contains(e.relatedTarget as Node)) setOpen(false)
      }}
      onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
    >
      <label>
        {t('rename.titleOverride')}
        <Input
          kind="search"
          type="text"
          className="mt-1"
          value={value}
          placeholder={t('rename.titlePlaceholder')}
          aria-expanded={open}
          onChange={(e) => search(e.target.value)}
        />
      </label>
      {open && results.length > 0 && (
        <ul className="t-pop absolute left-0 right-0 top-full z-50 max-h-48 overflow-y-auto rounded-lg border border-border-subtle bg-bg-card shadow-lg">
          {results.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                className="block w-full truncate px-3 py-1.5 text-left text-sm text-t-secondary hover:bg-bg-hover"
                onClick={() => pick(m)}
              >
                {m.title.romaji} <span className="text-t-muted">({m.seasonYear})</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The "count from episode N" field: which local episodes a watch counts. */
export function FromEpisodeField({
  rule,
  onChange,
  idPrefix,
}: {
  rule: Pick<RenameRule, 'fromEpisode'>
  onChange: (patch: Partial<RenameRule>) => void
  idPrefix: string
}) {
  const { t } = useTranslation()
  return (
    <div>
      <div className="mb-1 w-fit text-xs text-t-muted">
        <label htmlFor={`${idPrefix}-fromep`}>{t('watch.fromEpisode')}</label>
        <Hint text={t('watch.fromEpisodeHint')} />
      </div>
      <Input
        id={`${idPrefix}-fromep`}
        inputMode="numeric"
        className="font-mono"
        value={rule.fromEpisode || ''}
        placeholder={t('common.example', { value: '26 (Dr. Stone S4E26)' })}
        onChange={(e) => onChange({ fromEpisode: Number(e.target.value.replace(/\D/g, '')) || 0 })}
      />
    </div>
  )
}

// RenameOptions is the full rename rule editor: mode switch, template or
// regex, and the provider layer (localized title, aired-order mapping, series
// binding). Used by the watch dialog and the rename page, so both offer the
// same features - the two used to drift apart.
export default function RenameOptions({
  rule,
  onChange,
  caps,
  detected,
  idPrefix,
  seriesQuery,
  seasonFolder,
  countField = true,
}: {
  rule: RenameRule
  onChange: (patch: Partial<RenameRule>) => void
  caps?: { tvdbApiKeySet?: boolean; tmdbApiKeySet?: boolean }
  detected?: RenameProfile | null
  idPrefix: string
  // what to search for when the user opens the series picker
  seriesQuery: string
  // set when the target folder can be moved up one level; the warning and its
  // fix button only make sense where a target folder is editable
  seasonFolder?: { name: string; onUseParent: () => void } | null
  // "count from episode N" is about counting, not naming; the watch dialog
  // shows it outside the rename options, so it stays visible with rename off
  countField?: boolean
}) {
  const { t } = useTranslation()
  const [pickOpen, setPickOpen] = useState(false)
  const [pickedTitle, setPickedTitle] = useState('')

  return (
    <>
      <div className="flex gap-1" role="group" aria-label={t('rename.mode')}>
        <Button
          size="sm"
          aria-pressed={rule.mode === 'template'}
          variant={rule.mode === 'template' ? 'primary' : 'default'}
          onClick={() => onChange({ mode: 'template' })}
        >
          {t('rename.template')}
        </Button>
        <Button
          size="sm"
          aria-pressed={rule.mode === 'regex'}
          variant={rule.mode === 'regex' ? 'primary' : 'default'}
          onClick={() => onChange({ mode: 'regex' })}
        >
          {t('rename.regex')}
        </Button>
      </div>

      {rule.mode === 'template' ? (
        <>
          <div>
            <div className="mb-1 w-fit text-xs text-t-muted">
              <label htmlFor={`${idPrefix}-template`}>{t('watch.template')}</label>
              <Hint text={`${t('watch.templateHint')} ${t('watch.templatePadHint')}`} />
            </div>
            <Input
              id={`${idPrefix}-template`}
              kind="code"
              className="font-mono"
              placeholder={DEFAULT_TEMPLATE}
              value={rule.template}
              onChange={(e) => onChange({ template: e.target.value })}
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {PRESETS.map((p) => (
              <Button key={p.key} size="sm" onClick={() => onChange(p.patch)}>
                {t(p.key)}
              </Button>
            ))}
          </div>
          <div className={ROW_GRID}>
            <label className="text-xs text-t-muted">
              {t('rename.separator')}
              <Select
                wrapperClassName="mt-1"
                value={rule.separator}
                onChange={(e) => onChange({ separator: e.target.value })}
              >
                <option value="">{t('rename.sepSpace')}</option>
                <option value="_">{t('rename.sepUnderscore')}</option>
                <option value=".">{t('rename.sepDot')}</option>
                <option value="-">{t('rename.sepDash')}</option>
              </Select>
            </label>
            <TitleSearch value={rule.titleOverride} onChange={(v) => onChange({ titleOverride: v })} />
          </div>
        </>
      ) : (
        <div className={ROW_GRID}>
          <label className="text-xs text-t-muted">
            {t('rename.pattern')}
            <Input
              kind="code"
              className="mt-1 font-mono"
              value={rule.pattern}
              placeholder={'\\.S(\\d+)E(\\d+)\\.'}
              onChange={(e) => onChange({ pattern: e.target.value })}
            />
          </label>
          <label className="text-xs text-t-muted">
            {t('rename.replacement')}
            <Input
              kind="code"
              className="mt-1 font-mono"
              value={rule.replacement}
              placeholder=" - S${1}E${2}."
              onChange={(e) => onChange({ replacement: e.target.value })}
            />
          </label>
        </div>
      )}

      {countField && <FromEpisodeField rule={rule} onChange={onChange} idPrefix={idPrefix} />}

      {rule.mode === 'template' && (
        <div className="space-y-4 border-t border-border-subtle pt-4">
          <Badge className="block">{t('watch.sectionApiRename')}</Badge>
          {/* localized provider title as {title} - independent of aired mapping */}
          <div className="text-xs text-t-muted">
            <label htmlFor={`${idPrefix}-titlelang`}>{t('watch.renameTitleLang')}</label>
            <Hint text={t('watch.titleLangHint')} />
            <Select
              id={`${idPrefix}-titlelang`}
              wrapperClassName="mt-1 sm:max-w-xs"
              value={rule.renameTitleLang}
              onChange={(e) => onChange({ renameTitleLang: e.target.value })}
            >
              <option value="">{t('watch.titleLangOff')}</option>
              <option value="auto">{t('watch.langAuto')}</option>
              {TITLE_LANGS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </Select>
          </div>

          {/* endless series: resolve aired-order season/episode */}
          <div>
            <Switch
              label={t('watch.airedMapping')}
              labelClassName="text-sm text-t-secondary"
              checked={rule.airedMapping}
              onChange={(e) => {
                const on = e.target.checked
                // aired mapping wants season subfolders: prepend
                // "Season NN/" automatically when the template lacks it
                let template = rule.template
                if (on && template && !/season\s*\{season/i.test(template)) {
                  template = `Season {season:02}/${template}`
                }
                onChange({ airedMapping: on, template })
              }}
            />
            {rule.airedMapping && (
              <div className="mt-4 space-y-4">
                {detected?.detected && (
                  <p className="text-ctl-sm text-t-muted">
                    {t('watch.plexDetected', {
                      ordering: `${detected.provider || '?'} ${detected.ordering || ''}`.trim(),
                      lang: detected.language || t('watch.langAuto'),
                    })}
                  </p>
                )}
                <label className="block text-xs text-t-muted">
                  {t('watch.renameOrdering')}
                  <Select
                    wrapperClassName="mt-1 sm:max-w-xs"
                    value={
                      rule.renameProvider && rule.renameOrdering ? `${rule.renameProvider}:${rule.renameOrdering}` : ''
                    }
                    onChange={(e) => {
                      const v = e.target.value
                      if (!v) onChange({ renameProvider: '', renameOrdering: '' })
                      else {
                        const [p, o] = v.split(':')
                        onChange({ renameProvider: p, renameOrdering: o })
                      }
                    }}
                  >
                    <option value="">{t('watch.renameAuto')}</option>
                    {caps?.tvdbApiKeySet && <option value="tvdb:official">TVDB Aired</option>}
                    {caps?.tvdbApiKeySet && <option value="tvdb:dvd">TVDB DVD</option>}
                    {caps?.tvdbApiKeySet && <option value="tvdb:absolute">{t('watch.renameTvdbAbsolute')}</option>}
                    {caps?.tmdbApiKeySet && <option value="tmdb:aired">TMDB Aired</option>}
                  </Select>
                </label>
                {seasonFolder &&
                  isSeasonFolder(seasonFolder.name) &&
                  (rule.airedMapping || rule.template.includes('/')) && (
                    // target is a season folder and the template lays out
                    // folders of its own -> it would nest "Season NN/" inside
                    // it; offer to move up to the series folder. A flat
                    // template writes into the season folder, which is where a
                    // season sync is meant to land.
                    <div className="space-y-1">
                      <p className="text-ctl-sm text-warn">
                        {t('watch.localIsSeasonFolder', { folder: seasonFolder.name })}
                      </p>
                      <Button size="sm" onClick={seasonFolder.onUseParent}>
                        {t('watch.useSeriesFolder')}
                      </Button>
                    </div>
                  )}
              </div>
            )}
          </div>

          {/* series binding: needed by the localized title and/or aired mapping */}
          {(rule.renameTitleLang !== '' || rule.airedMapping) && (
            <div className="space-y-2">
              <div className="flex items-start gap-2 text-xs">
                {detected?.seriesCover && (
                  <img src={detected.seriesCover} alt="" loading="lazy" className="h-14 w-10 shrink-0 object-cover" />
                )}
                <div className="min-w-0 flex-1">
                  <span className="text-t-muted">{t('watch.renameSeries')}: </span>
                  {rule.renameSeriesId ? (
                    <span className="text-t-primary">
                      {pickedTitle || detected?.seriesTitle || `#${rule.renameSeriesId}`}
                    </span>
                  ) : detected?.ambiguous ? (
                    <Badge tone="warn">{t('watch.renameSeriesAmbiguous')}</Badge>
                  ) : (
                    <span className="text-t-primary">{detected?.seriesTitle || t('watch.renameAuto')}</span>
                  )}
                  {detected?.seriesOriginal && detected.seriesOriginal !== (pickedTitle || detected.seriesTitle) && (
                    <span className="text-t-muted"> ({detected.seriesOriginal})</span>
                  )}
                  {detected?.seriesUrl && (
                    <a
                      href={detected.seriesUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-1 text-t-muted hover:text-accent"
                      aria-label={t('watch.openProvider')}
                      title={t('watch.openProvider')}
                    >
                      <ExternalLink aria-hidden size="1em" className="inline align-[-0.125em]" />
                    </a>
                  )}
                  <Button size="sm" className="ml-2" onClick={() => setPickOpen((v) => !v)}>
                    {t('watch.renameSeriesPick')}
                  </Button>
                  {rule.renameSeriesId !== 0 && (
                    <Button
                      size="sm"
                      className="ml-1"
                      onClick={() => {
                        onChange({ renameSeriesId: 0 })
                        setPickedTitle('')
                      }}
                    >
                      {t('watch.renameAuto')}
                    </Button>
                  )}
                  {detected?.seriesOverview && (
                    <p className="mt-1 line-clamp-2 text-ctl-sm text-t-muted">{detected.seriesOverview}</p>
                  )}
                </div>
              </div>
              {pickOpen && (
                <SeriesPicker
                  provider={rule.renameProvider || detected?.seriesProvider || 'tvdb'}
                  initialQuery={detected?.showTitle || seriesQuery}
                  onPick={(id, ttl) => {
                    onChange({ renameSeriesId: id })
                    setPickedTitle(ttl)
                    setPickOpen(false)
                  }}
                  onClose={() => setPickOpen(false)}
                />
              )}
              <div className="flex items-center gap-2">
                <img
                  src="https://www.thetvdb.com/images/attribution/logo1.png"
                  alt="TheTVDB"
                  loading="lazy"
                  className="h-5 w-auto opacity-80"
                />
                <span className="text-ctl-xs text-t-muted">{t('watch.tvdbAttribution')}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )
}
