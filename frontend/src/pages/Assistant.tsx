import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowUp,
  Check,
  ChevronDown,
  Globe,
  History,
  ImagePlus,
  Mic,
  Plus,
  RefreshCw,
  Square,
  Telescope,
  TriangleAlert,
  Trash2,
  X,
} from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { Button, Dialog, Help, IconButton, Menu, MenuItem, Rows, useMediaQuery, useMenu } from 'fluid-lycoris'
import {
  api,
  mediaTitle,
  streamAiChat,
  suggestionSource,
  syncOutcome,
  type AiCard,
  type AiChatSummary,
  type AiChatMessage,
  type AiProposal,
  type SyncResult,
  type UpgradeDims,
  type UpgradeSuggestion,
  type UpgradeVariant,
} from '../api'
import UpgradeCard, { type SyncRequest } from '../components/UpgradeCard'
import { CoverImg } from '../components/SmartImg'
import { Hint } from '../components/RenameOptions'
import { coverSet } from '../images'
import { discoverPath } from '../discoverRoutes'
import { EmptyNote, useUpgradeLoad } from './DiscoverParts'
import { usePersistedQuery } from '../hooks'
import { useSeriesModal } from '../components/SeriesModal'
import Markdown from '../components/Markdown'
import { useAiModels, useAiStatus, useAuth } from '../hooks'
import PageActions, { WIDE_MQ } from '../components/PageActions'
import WatchDialog, { type WatchFields } from '../components/WatchDialog'
import { applyDefaults, suggestionKind, useWatchDefaults } from '../components/watchDefaults'
import { subfolderMode, subfolderTargetDir } from '../components/useTargetFolder'
import { useUndoableRemove, useFailToast, useToast } from '../components/toast'

// stripWrittenCall drops a tool call a small model wrote out instead of
// calling it, recommend(titles=[...]): the server turned that into cards
const stripWrittenCall = (s: string) =>
  s.replace(/\b(?:recommend|show_upgrades|propose)\((?:[^()]|\([^()]*\))*\)/g, '').trim()

// One turn of the conversation as rendered. Proposals hang off the assistant
// turn that produced them; `done` marks a card the user already confirmed.
// A step is one entry of the thinking transcript: a stretch of the model's
// reasoning, or a tool call with its arguments and the result it got back.
type Step =
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; name: string; params?: Record<string, unknown>; stats?: Record<string, unknown> }

interface Turn {
  role: 'user' | 'assistant'
  content: string
  /** data URLs of the pictures on a user turn */
  images?: string[]
  proposals?: (AiProposal & { done?: boolean; error?: string })[]
  cards?: AiCard[]
  /** titles the answer names, with their records: the names link into the catalog */
  links?: AiCard[]
  upgrades?: UpgradeSuggestion[]
  steps?: Step[]
  stepsOpen?: boolean
  stepsTouched?: boolean // the user toggled the transcript; leave it alone
  tool?: string // the tool currently running, while streaming
  error?: string
}

// addStep appends to the transcript, merging consecutive reasoning deltas.
function addStep(tr: Turn, step: Step): Turn {
  const steps = [...(tr.steps ?? [])]
  const lastStep = steps[steps.length - 1]
  if (step.kind === 'reasoning' && lastStep?.kind === 'reasoning') {
    steps[steps.length - 1] = { kind: 'reasoning', text: lastStep.text + step.text }
  } else {
    steps.push(step)
  }
  return { ...tr, steps }
}

// modelChip is the name on the composer's pill. The list spells a model as
// "DeepSeek V4 Pro (Cloud Deep-Reasoning)" - the parenthesis says what it is
// good for, which belongs in the menu, not in a chip beside the text field.
// The full name stays in the pill's title and in the menu.
const modelChip = (m: string) => m.replace(/\s*\([^()]*\)\s*$/, '') || m

// what to say when a dictation ends with nothing. The recognizer's codes are
// the only way to tell a refused microphone from a speech service that could
// not be reached; anything unlisted keeps its code, which is what a report
// needs.
const DICTATE_ERRORS: Record<string, string> = {
  'not-allowed': 'assistant.dictateBlocked',
  'service-not-allowed': 'assistant.dictateBlocked',
  'audio-capture': 'assistant.dictateNoMic',
  'no-speech': 'assistant.dictateNothing',
  network: 'assistant.dictateNetwork',
  'language-not-supported': 'assistant.dictateLang',
}

// pictures one message carries
const MAX_IMAGES = 4
const EXAMPLES = ['seasonal', 'watch', 'upgrade'] as const

// The assistant chats over the user's own data and can only propose: every
// card opens the ordinary watch dialog, and what the dialog saves goes
// through the same endpoints the Suggestions page uses. The conversation
// lives in sessionStorage per user: gone with the tab, never in the DB. The
// model pick is per user too (localStorage), the admin's setting is the default.
export default function Assistant() {
  const fail = useFailToast()
  const toast = useToast()
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const { data: user } = useAuth()
  const { data: status } = useAiStatus()
  const { data: models } = useAiModels(!!status?.configured)
  const wide = useMediaQuery(WIDE_MQ)
  const uid = user?.id ?? 0
  const storageKey = `weebsync.ai.${uid}`
  const modelKey = `weebsync.ai.model.${uid}`
  const [turns, setTurns] = useState<Turn[]>(() => {
    try {
      const v = sessionStorage.getItem(`weebsync.ai.${uid}`)
      return v ? (JSON.parse(v) as Turn[]) : []
    } catch {
      return []
    }
  })
  const [model, setModel] = useState(() => {
    try {
      return localStorage.getItem(`weebsync.ai.model.${uid}`) ?? ''
    } catch {
      return ''
    }
  })
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  // the saved chat this conversation belongs to; null until the first save
  const chatKey = `weebsync.ai.chat.${uid}`
  const [chatId, setChatId] = useState<number | null>(() => {
    try {
      const v = sessionStorage.getItem(chatKey)
      return v ? Number(v) : null
    } catch {
      return null
    }
  })
  // read by a removal that lands seconds later, after the user may have
  // opened another chat
  const chatIdRef = useRef(chatId)
  useEffect(() => {
    chatIdRef.current = chatId
  }, [chatId])
  // bumped whenever another conversation takes the screen (opened or new):
  // a stream, a save or a create-all started before only writes back to
  // the conversation it started in
  const convRef = useRef(0)
  const turnsRef = useRef(turns)
  const [attachments, setAttachments] = useState<string[]>([])
  // the saved chats: a sheet on a phone, a panel beside the chat on a
  // desktop that may stay open while chatting - remembered per device
  const [histPanel, setHistPanel] = useState(() => {
    try {
      return localStorage.getItem(HIST_KEY) === '1'
    } catch {
      return false
    }
  })
  const [histSheet, setHistSheet] = useState(false)
  const histOpen = wide ? histPanel : histSheet
  const setHistOpen = (open: boolean) => {
    if (!wide) return setHistSheet(open)
    setHistPanel(open)
    try {
      localStorage.setItem(HIST_KEY, open ? '1' : '0')
    } catch {
      /* storage off: the panel just forgets */
    }
  }
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  // one line that grows with the text, up to a few lines, then scrolls
  const taRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`
  }, [input])
  // the dictation line wraps and scrolls; what was said last is what the
  // speaker is checking, so it stays in view
  const sayRef = useRef<HTMLSpanElement>(null)
  const { open: addOpen, setOpen: setAddOpen, ref: addRef, anchor: addAnchor, anchorStyle: addAnchorStyle } = useMenu()
  const dictation = useDictation(i18n.language)
  useEffect(() => {
    const el = sayRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [dictation.text])
  // web search and research are switched on per user from the add menu and
  // stay on; research implies the search. Only offered with a search set up.
  const toolsKey = `weebsync.ai.tools.${uid}`
  const [webTools, setWebTools] = useState<{ search: boolean; research: boolean }>(() => {
    try {
      return { search: false, research: false, ...JSON.parse(localStorage.getItem(toolsKey) ?? '{}') }
    } catch {
      return { search: false, research: false }
    }
  })
  const setTools = (patch: Partial<typeof webTools>) =>
    setWebTools((w) => {
      const next = { ...w, ...patch }
      try {
        localStorage.setItem(toolsKey, JSON.stringify(next))
      } catch {
        /* best effort */
      }
      return next
    })
  const webReady = !!status?.webSearch
  // follow-ups typed while an answer is still streaming: they wait here and
  // go out one by one once the stream ends, with the finished answer in
  // their history
  const [queue, setQueue] = useState<string[]>([])
  const [notice, setNotice] = useState('')
  const [open, setOpen] = useState<{ turn: number; idx: number } | null>(null)
  // the cards the assistant shows open the app's one title card
  const { open: openSeries } = useSeriesModal()
  const setCard = (c: AiCard) => openSeries({ source: c.source, id: c.media.id, media: c.media })
  const setDetail = (u: UpgradeSuggestion) =>
    openSeries({ source: suggestionSource(u), id: u.media!.id, media: u.media, title: u.title })
  const [upSync, setUpSync] = useState<SyncRequest | null>(null)
  const { data: defaults } = useWatchDefaults()
  const loadUpgrade = useUpgradeLoad()
  const removeLater = useUndoableRemove()
  const [choice, setChoice] = useState<Record<string, UpgradeVariant>>({})
  const { data: dims } = usePersistedQuery<UpgradeDims>('upgrade-dims', () => api.get('/api/auth/upgrade-dims'))
  const abortRef = useRef<AbortController | null>(null)
  // the running answer's held-back cards, for a switch that cuts it off
  const pendingRef = useRef<Pending | null>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const {
    open: modelOpen,
    setOpen: setModelOpen,
    ref: modelRef,
    anchor: modelAnchor,
    anchorStyle: modelAnchorStyle,
  } = useMenu()

  useEffect(() => {
    turnsRef.current = turns
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(turns))
    } catch {
      /* storage full/blocked - the chat still works for this page load */
    }
    // keep the newest turn in view while it streams
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }, [turns, storageKey])
  useEffect(() => () => abortRef.current?.abort(), [])

  // a pick that the endpoint no longer serves falls back to the default
  const modelList = models?.models ?? []
  const effectiveModel = model && (modelList.length === 0 || modelList.includes(model)) ? model : ''
  const pickModel = (m: string) => {
    setModel(m)
    try {
      if (m) localStorage.setItem(modelKey, m)
      else localStorage.removeItem(modelKey)
    } catch {
      /* best effort */
    }
  }

  // the conversation is saved once a stream is over: a new chat gets its row,
  // a known one is replaced. Nothing is written while an answer streams.
  const savedRef = useRef('')
  useEffect(() => {
    try {
      if (chatId) sessionStorage.setItem(chatKey, String(chatId))
      else sessionStorage.removeItem(chatKey)
    } catch {
      /* best effort */
    }
  }, [chatId, chatKey])
  const saveChat = async (id: number | null, list: Turn[]) => {
    const first = list.find((tr) => tr.role === 'user')
    const title = (first?.content.trim() || t('assistant.untitled')).slice(0, 80)
    if (id) await api.put(`/api/ai/chats/${id}`, { title, turns: list })
    else id = (await api.post<{ id: number }>('/api/ai/chats', { title, turns: list })).id
    qc.invalidateQueries({ queryKey: ['ai-chats'] })
    return id
  }
  useEffect(() => {
    if (streaming || turns.length === 0) return
    const json = JSON.stringify(turns)
    if (json === savedRef.current) return
    const timer = setTimeout(async () => {
      const conv = convRef.current
      savedRef.current = json
      try {
        const id = await saveChat(chatId, turns)
        // a new chat's row id answers after the user may have moved on
        if (conv === convRef.current) setChatId(id)
      } catch {
        if (conv === convRef.current) savedRef.current = '' // try again with the next change
      }
    }, 800)
    return () => clearTimeout(timer)
    // saveChat only reads t and qc
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turns, streaming, chatId, qc, t])

  // another conversation takes the screen: the running answer stops, and
  // what this one holds that is not saved yet (an answer cut off here, or
  // one still inside the autosave delay) is saved to it on the way out
  const leaveChat = (keep: boolean) => {
    convRef.current++
    abortRef.current?.abort()
    const held = pendingRef.current
    pendingRef.current = null
    const left = turnsRef.current
    if (!keep || left.length === 0 || (!held && JSON.stringify(left) === savedRef.current)) return
    const last = left.length - 1
    void saveChat(
      chatIdRef.current,
      left.map((tr, i) => (i !== last ? tr : held ? withPending(tr, held) : { ...tr, tool: undefined })),
    ).catch(() => {})
  }
  const newChat = (keep = true) => {
    leaveChat(keep)
    setTurns([])
    setQueue([])
    setAttachments([])
    setChatId(null)
    savedRef.current = ''
    setNotice('')
  }
  const openChat = async (id: number) => {
    // the open chat is newer here than its saved copy: reloading it would drop
    // the latest exchange
    if (id === chatIdRef.current) return setHistSheet(false)
    let c: { id: number; turns: Turn[] }
    try {
      c = await api.get<{ id: number; turns: Turn[] }>(`/api/ai/chats/${id}`)
    } catch (e) {
      return fail(e)
    }
    leaveChat(true)
    setQueue([])
    setTurns(c.turns)
    savedRef.current = JSON.stringify(c.turns)
    setChatId(c.id)
    // the sheet covers the chat it opened; the panel sits beside it
    setHistSheet(false)
  }
  // gone from the list at once, with an undo line; the open chat makes way
  // for a new one only once the removal has gone through
  const deleteChat = (id: number) =>
    removeLater<AiChatSummary>({
      key: ['ai-chats'],
      match: (c) => c.id === id,
      message: t('assistant.chatDeleted'),
      remove: () =>
        api.del(`/api/ai/chats/${id}`).then(() => {
          if (id === chatIdRef.current) newChat(false)
        }),
    })

  const patchLast = (fn: (turn: Turn) => Turn) =>
    setTurns((prev) => prev.map((tr, i) => (i === prev.length - 1 ? fn(tr) : tr)))

  const send = async (raw?: string) => {
    const text = (raw ?? input).trim()
    // pictures go with the message typed now; a follow-up during a stream
    // is text only, its pictures stay in the composer for the next turn
    const images = raw === undefined && !streaming ? attachments : []
    if (!text && images.length === 0) return
    if (streaming) {
      // queued here, and offered to the running answer: taken on, it comes
      // back as a steer event and leaves the queue; otherwise it goes out
      // as a turn of its own once the stream ends
      setQueue((q) => [...q, text])
      setInput('')
      api.post('/api/ai/steer', { text }).catch(() => {})
      return
    }
    const history: AiChatMessage[] = [...turns, { role: 'user' as const, content: text, images }]
      .filter((tr) => tr.content.trim() || tr.images?.length)
      .map((tr) => ({ role: tr.role, content: tr.content, images: tr.images?.length ? tr.images : undefined }))
    setInput('')
    setNotice('')
    dictation.dismissError()
    if (images.length) setAttachments([])
    setTurns((prev) => [
      ...prev,
      { role: 'user', content: text, images: images.length ? images : undefined },
      { role: 'assistant', content: '' },
    ])
    setStreaming(true)
    const conv = convRef.current
    // once the user opened another chat, nothing of this answer goes there
    const patch = (fn: (turn: Turn) => Turn) => {
      if (conv === convRef.current) patchLast(fn)
    }
    const ac = new AbortController()
    abortRef.current = ac
    // cards and proposals arrive while tools run, before the answer is
    // written; shown right away they push the streaming text around. They
    // wait here and land below the answer once the stream ends, however it
    // ends (done, error, abort) - nothing accepted gets lost
    const pending: Pending = { proposals: [], cards: [], upgrades: [] }
    pendingRef.current = pending
    try {
      await streamAiChat(
        history,
        (ev) => {
          switch (ev.type) {
            case 'delta':
              patch((tr) => ({ ...tr, content: tr.content + ev.text, tool: undefined }))
              break
            case 'reasoning':
              patch((tr) => ({
                ...addStep(tr, { kind: 'reasoning', text: ev.text }),
                stepsOpen: tr.stepsTouched ? tr.stepsOpen : true,
              }))
              break
            case 'tool': {
              // what the model said before calling a tool is its narration:
              // it belongs to the transcript, the answer starts after the tools
              patch((tr) => {
                const narrated = tr.content.trim() ? addStep(tr, { kind: 'reasoning', text: tr.content.trim() }) : tr
                return {
                  ...addStep({ ...narrated, content: '' }, { kind: 'tool', name: ev.name, params: ev.params }),
                  tool: ev.name,
                  stepsOpen: tr.stepsTouched ? tr.stepsOpen : true,
                }
              })
              break
            }
            case 'tool_done':
              patch((tr) => {
                const steps = [...(tr.steps ?? [])]
                for (let i = steps.length - 1; i >= 0; i--) {
                  const st = steps[i]
                  if (st.kind === 'tool' && st.name === ev.name && st.stats === undefined) {
                    steps[i] = { ...st, stats: ev.stats ?? {} }
                    break
                  }
                }
                return { ...tr, steps }
              })
              break
            case 'proposal': {
              const { type: _t, ...p } = ev
              pending.proposals.push(p)
              break
            }
            case 'cards':
              pending.cards.push(...ev.cards)
              break
            case 'links':
              patch((tr) => ({ ...tr, links: ev.cards }))
              break
            case 'upgrades': {
              // the upgrades tool and show_upgrades may both name a card
              const have = new Set(pending.upgrades.map((u) => u.key))
              pending.upgrades.push(...ev.upgrades.filter((u) => !have.has(u.key)))
              break
            }
            case 'steer':
              // the answer so far stays as it is; the follow-up becomes a
              // user turn and what the model says next lands after it
              setQueue((q) => {
                const i = q.indexOf(ev.text)
                return i < 0 ? q : q.filter((_, j) => j !== i)
              })
              if (conv !== convRef.current) break
              setTurns((prev) => [
                ...prev.map((tr, i) =>
                  i === prev.length - 1
                    ? { ...tr, tool: undefined, stepsOpen: tr.stepsTouched ? tr.stepsOpen : false }
                    : tr,
                ),
                { role: 'user', content: ev.text },
                { role: 'assistant', content: '' },
              ])
              break
            case 'error':
              patch((tr) => ({ ...tr, error: ev.message, tool: undefined }))
              break
            case 'done':
              // the transcript stays open while it is being written and folds
              // away with the answer, unless the user toggled it themselves
              patch((tr) => ({ ...tr, tool: undefined, stepsOpen: tr.stepsTouched ? tr.stepsOpen : false }))
              break
          }
        },
        ac.signal,
        effectiveModel,
        webReady
          ? {
              tools: webTools.search || webTools.research ? ['web_search'] : [],
              mode: webTools.research ? 'research' : undefined,
            }
          : {},
      )
    } catch (e) {
      if (!ac.signal.aborted) {
        patch((tr) => ({ ...tr, error: e instanceof Error ? e.message : String(e), tool: undefined }))
      }
    } finally {
      patch((tr) => withPending(tr, pending))
      if (pendingRef.current === pending) pendingRef.current = null
      setStreaming(false)
      if (abortRef.current === ac) abortRef.current = null
    }
  }

  // the next waiting follow-up goes out as soon as the stream is over; an
  // effect rather than a call from the stream's end, so it sees the turns
  // the stream left behind. The render it triggers is the point: it is the
  // next turn starting, not a value that could be derived
  const sendNextQueued = useEffectEvent(() => {
    const [next, ...rest] = queue
    setQueue(rest)
    void send(next)
  })
  useEffect(() => {
    if (streaming || queue.length === 0) return
    // eslint-disable-next-line react/set-state-in-effect
    sendNextQueued()
  }, [streaming, queue.length])

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter that confirms an IME composition (kana, hanzi, hangul) is not a send.
    // isComposing: https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/isComposing
    // (read 2026-10-24); Safari fires compositionend first, so that keydown
    // only shows as the legacy keyCode 229
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  // every open proposal of one answer in one go. No confirm: the button
  // names the count, each card shows its target, and every created watch
  // can be removed again like any other. Each goes through the same
  // endpoint the dialog uses, one after the other; a failure lands on its
  // card, the rest go on.
  const [creatingAll, setCreatingAll] = useState(false)
  const creatingRef = useRef(false)
  const createAll = async (ti: number) => {
    const open = (turns[ti]?.proposals ?? []).map((p, idx) => ({ p, idx })).filter(({ p }) => !p.done && !p.unverified)
    // a second click while the first run goes would create everything twice
    if (open.length < 2 || creatingRef.current) return
    creatingRef.current = true
    setCreatingAll(true)
    const conv = convRef.current
    let ok = 0
    let failed = 0
    for (const { p, idx } of open) {
      let error = ''
      try {
        if (p.kind === 'watch') {
          await api.post('/api/watches', { serverId: p.serverId, ...p.fields })
        } else {
          const r = await api.post<SyncResult>('/api/downloads/sync', { serverId: p.serverId, ...p.fields })
          error = syncOutcome(r, t) ?? ''
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
      if (error) failed++
      else ok++
      if (conv !== convRef.current) continue
      setTurns((prev) =>
        prev.map((tr, i) =>
          i === ti
            ? {
                ...tr,
                proposals: tr.proposals?.map((q, j) =>
                  j === idx ? { ...q, done: !error, error: error || undefined } : q,
                ),
              }
            : tr,
        ),
      )
    }
    creatingRef.current = false
    setCreatingAll(false)
    qc.invalidateQueries({ queryKey: ['watches'] })
    qc.invalidateQueries({ queryKey: ['downloads'] })
    if (conv === convRef.current) setNotice(t('assistant.createdCount', { ok, failed }))
  }

  if (status && !status.configured) {
    return (
      <EmptyNote
        title={t('assistant.unconfigured')}
        sub={
          user?.isAdmin ? (
            <Link to="/settings/integrations#ai" className="t-link">
              {t('assistant.unconfiguredAdmin')}
            </Link>
          ) : undefined
        }
      />
    )
  }

  const current = open ? turns[open.turn]?.proposals?.[open.idx] : undefined
  const last = turns.length - 1
  const empty = turns.length === 0
  const defaultModel = models?.default ?? status?.model ?? ''
  // whether the model in use reads pictures: true, false, or null when the
  // endpoint does not say - then attaching is allowed and the model's error
  // is the answer
  const modelInUse = effectiveModel || defaultModel
  const vision: boolean | null = models?.vision?.[modelInUse] ?? null
  const addImages = async (files: Iterable<File>) => {
    if (vision === false) return
    const next: string[] = []
    let skipped = false
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue
      try {
        next.push(await shrinkImage(f))
      } catch {
        skipped = true // unreadable picture
      }
    }
    if (next.length > Math.max(0, MAX_IMAGES - attachments.length)) skipped = true
    if (next.length) setAttachments((a) => [...a, ...next].slice(0, MAX_IMAGES))
    if (skipped) toast({ message: t('assistant.imagesSkipped', { max: MAX_IMAGES }), error: true })
  }

  // the saved chats and a new chat: in the app bar on a phone, at the top
  // right of the chat on a desktop; the new chat once there is one to leave
  const actions = (
    <PageActions>
      <div className="flex items-center justify-end gap-1">
        <IconButton
          aria-label={t('assistant.history')}
          title={t('assistant.history')}
          aria-pressed={wide ? histOpen : undefined}
          onClick={() => setHistOpen(!histOpen)}
        >
          <History aria-hidden size="1.2em" />
        </IconButton>
        {!empty && (
          <IconButton aria-label={t('assistant.clear')} title={t('assistant.clear')} onClick={() => newChat()}>
            <Plus aria-hidden size="1.2em" />
          </IconButton>
        )}
      </div>
    </PageActions>
  )

  // The composer: one box sticky at the foot. On a phone two rows, the text
  // on top and the controls under it (a row of buttons beside the field left
  // it two words wide); from 64rem one row: add, text, model, dictation, send.
  // Pictures land here by drop, paste, the menu or a phone's camera.
  const composer = (
    <>
      {notice && (
        <p className="as-ok mb-2" role="status">
          <Check aria-hidden size="1em" />
          {notice}
        </p>
      )}
      <form
        className="as-comp"
        data-drag={dragging || undefined}
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
        onDragOver={(e) => {
          if (vision === false) return
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          void addImages(e.dataTransfer.files)
        }}
      >
        {attachments.length > 0 && (
          <ul className="as-att">
            {attachments.map((src, i) => (
              <li key={i}>
                <img src={src} alt="" />
                <button
                  type="button"
                  aria-label={t('assistant.removeImage')}
                  onClick={() => setAttachments((a) => a.filter((_, j) => j !== i))}
                >
                  <X aria-hidden size="0.8em" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div ref={addRef} style={addAnchorStyle}>
          <IconButton
            aria-label={t('assistant.add')}
            title={t('assistant.add')}
            aria-haspopup="menu"
            aria-expanded={addOpen}
            onClick={() => setAddOpen((o) => !o)}
          >
            <Plus aria-hidden size="1.3em" />
          </IconButton>
          {addOpen && (
            <Menu kind="menu" anchor={addAnchor} placement="top-start" aria-label={t('assistant.add')}>
              <MenuItem
                aria-disabled={vision === false}
                onClick={() => {
                  setAddOpen(false)
                  if (vision !== false) fileRef.current?.click()
                }}
              >
                <span className="flex items-center gap-2">
                  <ImagePlus aria-hidden size="1em" className={vision === false ? 'opacity-50' : ''} />
                  <span className="grid">
                    <span className={vision === false ? 'opacity-50' : ''}>{t('assistant.addPhoto')}</span>
                    {vision === false && <span className="text-xs text-t-muted">{t('assistant.attachNoVision')}</span>}
                  </span>
                </span>
              </MenuItem>
              <li role="separator" className="my-1 border-t border-border-subtle" />
              <MenuItem
                selected={webTools.search || webTools.research}
                aria-disabled={!webReady}
                data-keep-open
                trailing={
                  (webTools.search || webTools.research) && <Check aria-hidden size="1.2em" className="shrink-0" />
                }
                onClick={() => {
                  if (!webReady) return
                  // switching the search off takes research with it
                  setTools(webTools.search || webTools.research ? { search: false, research: false } : { search: true })
                }}
              >
                <span className="flex items-center gap-2">
                  <Globe aria-hidden size="1em" className={webReady ? '' : 'opacity-50'} />
                  <span className="grid">
                    <span className={webReady ? '' : 'opacity-50'}>{t('assistant.webSearch')}</span>
                    {!webReady && <span className="text-xs text-t-muted">{t('assistant.webSearchOff')}</span>}
                  </span>
                </span>
              </MenuItem>
              <MenuItem
                selected={webTools.research}
                aria-disabled={!webReady}
                data-keep-open
                trailing={webTools.research && <Check aria-hidden size="1.2em" className="shrink-0" />}
                onClick={() => {
                  if (!webReady) return
                  setTools(webTools.research ? { research: false } : { search: true, research: true })
                }}
              >
                <span className="flex items-center gap-2">
                  <Telescope aria-hidden size="1em" className={webReady ? '' : 'opacity-50'} />
                  <span className="grid">
                    <span className={webReady ? '' : 'opacity-50'}>{t('assistant.research')}</span>
                    <span className="text-xs text-t-muted">
                      {t(webReady ? 'assistant.researchHint' : 'assistant.webSearchOff')}
                    </span>
                  </span>
                </span>
              </MenuItem>
            </Menu>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            className="sr-only"
            tabIndex={-1}
            onChange={(e) => {
              void addImages(e.target.files ?? [])
              e.target.value = ''
            }}
          />
        </div>
        {dictation.active ? (
          // three lines at most, scrolled to the end: the words just spoken
          // are the ones being checked
          <p className="as-say" aria-live="polite">
            <span ref={sayRef} data-empty={dictation.text ? undefined : ''}>
              {dictation.text || t('assistant.listening')}
            </span>
            <span className="ai-dots mb-1.5 shrink-0" aria-hidden>
              <i />
              <i />
              <i />
            </span>
          </p>
        ) : (
          <label className="as-field">
            <span className="sr-only">{t('assistant.message')}</span>
            <textarea
              ref={taRef}
              rows={1}
              placeholder={streaming ? t('assistant.placeholderQueue') : t('assistant.placeholder')}
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                if (dictation.error) dictation.dismissError()
              }}
              onKeyDown={onKey}
              onPaste={(e) => {
                const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
                if (files.length) {
                  e.preventDefault()
                  void addImages(files)
                }
              }}
              // not on a phone: focusing on arrival raises the keyboard and
              // shrinks the whole shell before anything was read
              autoFocus={wide}
            />
          </label>
        )}
        {/* the model in use as quiet text; a menu only when there is a choice */}
        {modelList.length > 1 ? (
          <div className="min-w-0" ref={modelRef} style={modelAnchorStyle}>
            <button
              type="button"
              className="as-model"
              aria-haspopup="listbox"
              aria-expanded={modelOpen}
              aria-label={`${t('assistant.model')}: ${modelInUse}`}
              title={modelInUse}
              onClick={() => setModelOpen((o) => !o)}
            >
              <span className="truncate">{modelChip(modelInUse)}</span>
              <ChevronDown aria-hidden size="1em" className="shrink-0" />
            </button>
            {modelOpen && (
              <Menu anchor={modelAnchor} placement="top-start" aria-label={t('assistant.model')}>
                {['', ...modelList.filter((m) => m !== defaultModel)].map((m) => (
                  <MenuItem
                    key={m}
                    selected={effectiveModel === m}
                    trailing={<Check aria-hidden size="1.2em" className="shrink-0" />}
                    onClick={() => {
                      pickModel(m)
                      setModelOpen(false)
                    }}
                  >
                    <span className="font-mono text-xs wrap-anywhere">
                      {m || t('assistant.modelDefault', { model: defaultModel })}
                    </span>
                  </MenuItem>
                ))}
              </Menu>
            )}
          </div>
        ) : (
          modelInUse && (
            <>
              <span className="as-model">{modelChip(modelInUse)}</span>
              {modelChip(modelInUse) !== modelInUse && <Hint text={modelInUse} about={modelChip(modelInUse)} />}
            </>
          )
        )}
        {webReady && (webTools.search || webTools.research) && (
          <span className="as-web" title={t(webTools.research ? 'assistant.research' : 'assistant.webSearch')}>
            {webTools.research ? <Telescope aria-hidden size="1em" /> : <Globe aria-hidden size="1em" />}
            <span className="sr-only">{t(webTools.research ? 'assistant.research' : 'assistant.webSearch')}</span>
          </span>
        )}
        <span className="as-end">
          {dictation.active ? (
            <>
              <IconButton
                aria-label={t('assistant.dictateCancel')}
                title={t('assistant.dictateCancel')}
                onClick={dictation.cancel}
              >
                <X aria-hidden size="1.3em" />
              </IconButton>
              <button
                type="button"
                className="as-send"
                aria-label={t('assistant.dictateDone')}
                title={t('assistant.dictateDone')}
                onClick={() => {
                  const said = dictation.accept()
                  if (said) setInput((v) => (v ? `${v} ${said}` : said))
                }}
              >
                <Check aria-hidden size="1.2em" />
              </button>
            </>
          ) : (
            <>
              {dictation.supported && !streaming && (
                <IconButton
                  aria-label={t('assistant.dictate')}
                  title={t('assistant.dictate')}
                  onClick={dictation.start}
                >
                  <Mic aria-hidden size="1.3em" />
                </IconButton>
              )}
              {/* stop sits where send does: a text button under the box was easy to miss */}
              {streaming && (
                <button
                  type="button"
                  className="as-send as-stop"
                  aria-label={t('assistant.stop')}
                  title={t('assistant.stop')}
                  onClick={() => abortRef.current?.abort()}
                >
                  <Square aria-hidden size="1em" />
                </button>
              )}
              {(!streaming || input.trim()) && (
                <button
                  type="submit"
                  className="as-send"
                  aria-label={t('assistant.send')}
                  title={t('assistant.send')}
                  disabled={!(input.trim() || attachments.length > 0)}
                >
                  <ArrowUp aria-hidden size="1.2em" />
                </button>
              )}
            </>
          )}
        </span>
      </form>
      {dictation.error && dictation.error !== 'aborted' && (
        <p className="as-dict-err" role="alert">
          {t(DICTATE_ERRORS[dictation.error] ?? 'assistant.dictateFailed', { code: dictation.error })}
        </p>
      )}
    </>
  )

  return (
    <div className="page-fill as-wrap">
      <div className="as-main">
        {actions}
        <div ref={logRef} role="log" aria-live="polite" aria-label={t('assistant.title')} className="as-log">
          {empty ? (
            // left aligned: the question, what the assistant knows, and three
            // whole questions to start with
            <div className="as-hello">
              <div className="as-hello-head">
                <h2>
                  <span className="t-wipe">{t('assistant.greeting')}</span>
                </h2>
                <Help about={t('assistant.greeting')}>{t('assistant.intro')}</Help>
              </div>
              <ul className="as-ex">
                {EXAMPLES.map((k) => (
                  <li key={k}>
                    <button type="button" className="as-exq" onClick={() => void send(t(`assistant.examples.${k}`))}>
                      {t(`assistant.examples.${k}`)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <ol className="as-turns">
              {turns.map((tr, ti) =>
                tr.role === 'user' ? (
                  <li key={ti} className="ai-turn as-u-row">
                    <div className="as-u">
                      <span className="sr-only">{t('assistant.you')}: </span>
                      {tr.images?.length ? (
                        <ul className="mb-2 flex flex-wrap gap-2">
                          {tr.images.map((src, i) => (
                            <li key={i}>
                              <img src={src} alt="" className="max-h-40 max-w-full rounded-md" />
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {tr.content && <p className="whitespace-pre-wrap wrap-break-word">{tr.content}</p>}
                    </div>
                  </li>
                ) : (
                  <li key={ti} className="ai-turn as-a">
                    <span className="sr-only">{t('assistant.title')}: </span>
                    {tr.steps?.length ? (
                      <details
                        className="as-steps"
                        open={tr.stepsOpen ?? false}
                        onToggle={(e) => {
                          const isOpen = (e.target as HTMLDetailsElement).open
                          setTurns((prev) =>
                            prev.map((x, i) =>
                              i === ti && isOpen !== (x.stepsOpen ?? false)
                                ? { ...x, stepsOpen: isOpen, stepsTouched: true }
                                : x,
                            ),
                          )
                        }}
                      >
                        <summary>
                          {streaming && ti === last
                            ? t('assistant.working')
                            : t('assistant.stepsDone', { count: tr.steps.length })}
                        </summary>
                        <ol>
                          {tr.steps.map((st, si) =>
                            st.kind === 'reasoning' ? (
                              <li key={si} className="reason">
                                {st.text}
                              </li>
                            ) : (
                              <li key={si}>
                                {toolSentence(t, st.name, 'start', st.params)}
                                {st.stats !== undefined && ` ${toolSentence(t, st.name, 'done', st.stats)}`}
                              </li>
                            ),
                          )}
                        </ol>
                      </details>
                    ) : null}
                    {tr.content && (
                      <div className="min-w-0 leading-relaxed">
                        <Markdown
                          text={stripWrittenCall(tr.content)}
                          titles={(tr.links ?? []).flatMap((c) =>
                            [c.media.title.preferred, c.media.title.english, c.media.title.romaji]
                              .filter((x): x is string => !!x)
                              .map((title) => ({ title, onClick: () => setCard(c) })),
                          )}
                        >
                          {streaming && ti === last && !tr.tool && <span className="ai-cursor" aria-hidden />}
                        </Markdown>
                      </div>
                    )}
                    {tr.tool && (
                      <p className="as-status">
                        <RefreshCw aria-hidden size="1em" className="animate-spin motion-reduce:animate-none" />
                        {t('assistant.toolRunning', {
                          name: t(`assistant.tools.${tr.tool}`, { defaultValue: tr.tool }),
                        })}
                      </p>
                    )}
                    {!tr.content && !tr.tool && !tr.error && streaming && ti === last && (
                      <p className="as-status">
                        <span className="ai-dots" aria-hidden>
                          <i />
                          <i />
                          <i />
                        </span>
                        {t('assistant.thinking')}
                      </p>
                    )}
                    {tr.error && (
                      <p className="as-err" role="alert">
                        {t('assistant.error')}: {tr.error}
                      </p>
                    )}
                    {tr.cards?.length ? (
                      <ul className="as-media">
                        {tr.cards.map((c) => (
                          <li key={`${c.source}:${c.media.id}`}>
                            <button
                              type="button"
                              onClick={() => setCard(c)}
                              aria-label={t('remote.detailsFor', { name: mediaTitle(c.media) })}
                            >
                              <span className="as-cov">
                                <CoverImg
                                  set={coverSet(c.media.coverImage)}
                                  tint={c.media.coverImage?.color}
                                  title={mediaTitle(c.media)}
                                  sizes="2.5rem"
                                />
                              </span>
                              <span className="as-mt">
                                <b>{mediaTitle(c.media)}</b>
                                <span>
                                  {[
                                    c.media.seasonYear > 0 ? String(c.media.seasonYear) : '',
                                    c.media.studios?.[0] ?? '',
                                    c.why ?? '',
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {tr.upgrades?.length ? (
                      <Rows>
                        {tr.upgrades.map((u) => (
                          <UpgradeCard
                            key={u.key}
                            u={u}
                            dims={dims}
                            chosen={choice[u.key] ?? u.to}
                            onChoose={(o) => setChoice((c) => ({ ...c, [u.key]: o }))}
                            onLoad={(r, replaceOld) => loadUpgrade(r, u, replaceOld)}
                            onSync={(r) =>
                              setUpSync({
                                ...r,
                                initial: applyDefaults(r.initial, suggestionKind(u.category), defaults),
                              })
                            }
                            onDetails={setDetail}
                          />
                        ))}
                      </Rows>
                    ) : null}
                    {tr.upgrades?.length ? (
                      <p>
                        <Link to={discoverPath('upgrades')} className="t-link">
                          {t('assistant.allUpgrades')}
                        </Link>
                      </p>
                    ) : null}
                    {tr.proposals?.map((p, pi) => (
                      <ProposalCard key={pi} p={p} onOpen={() => setOpen({ turn: ti, idx: pi })} />
                    ))}
                    {(tr.proposals?.filter((p) => !p.done && !p.unverified).length ?? 0) >= 2 && (
                      <Button
                        variant="primary"
                        className="justify-self-start"
                        aria-disabled={creatingAll || undefined}
                        onClick={() => void createAll(ti)}
                      >
                        {t('assistant.createAll', {
                          count: tr.proposals!.filter((p) => !p.done && !p.unverified).length,
                        })}
                      </Button>
                    )}
                  </li>
                ),
              )}
              {queue.map((q, i) => (
                <li key={`q-${i}-${q}`} className="ai-turn as-u-row">
                  <IconButton
                    size="sm"
                    aria-label={t('assistant.dequeue')}
                    title={t('assistant.dequeue')}
                    onClick={() => setQueue((qs) => qs.filter((_, j) => j !== i))}
                  >
                    <X aria-hidden size="1em" />
                  </IconButton>
                  <p className="as-u queued whitespace-pre-wrap wrap-break-word">
                    <span className="sr-only">{t('assistant.you')}: </span>
                    {q}
                    <span className="mt-1 block text-xs">{t('assistant.queued')}</span>
                  </p>
                </li>
              ))}
            </ol>
          )}
        </div>
        {composer}
      </div>
      {histOpen &&
        (wide ? (
          // not modal: the chat stays usable beside it
          <aside
            aria-label={t('assistant.history')}
            className="as-hist"
            onKeyDown={(e) => e.key === 'Escape' && setHistOpen(false)}
          >
            <ChatHistory current={chatId} onOpen={(id) => void openChat(id)} onDelete={(id) => void deleteChat(id)} />
          </aside>
        ) : (
          <Dialog aria-label={t('assistant.history')} onClose={() => setHistSheet(false)}>
            <ChatHistory current={chatId} onOpen={(id) => void openChat(id)} onDelete={(id) => void deleteChat(id)} />
          </Dialog>
        ))}
      {upSync && (
        <WatchDialog
          title={upSync.name}
          serverId={upSync.serverId}
          initial={upSync.initial}
          info={upSync.info}
          saveLabel={t('discover.once')}
          onSave={async (f) => {
            const r = await api.post<SyncResult>('/api/downloads/sync', { serverId: upSync.serverId, ...f })
            const why = syncOutcome(r, t)
            if (why) return why
            qc.invalidateQueries({ queryKey: ['downloads'] })
            setNotice(t('remote.queued', { count: r.queued }))
          }}
          onClose={() => setUpSync(null)}
        />
      )}
      {open && current && (
        <WatchDialog
          title={current.title}
          serverId={current.serverId}
          initial={current.fields as unknown as WatchFields}
          info={current.info}
          saveLabel={current.kind === 'watch' ? undefined : t('discover.once')}
          onSave={async (f) => {
            if (current.kind === 'watch') {
              await api.post('/api/watches', { serverId: current.serverId, ...f })
              qc.invalidateQueries({ queryKey: ['watches'] })
              setNotice(t('watch.created'))
            } else {
              const r = await api.post<SyncResult>('/api/downloads/sync', { serverId: current.serverId, ...f })
              const why = syncOutcome(r, t)
              if (why) return why
              qc.invalidateQueries({ queryKey: ['downloads'] })
              setNotice(t('remote.queued', { count: r.queued }))
            }
            setTurns((prev) =>
              prev.map((tr, i) =>
                i === open.turn
                  ? { ...tr, proposals: tr.proposals?.map((p, j) => (j === open.idx ? { ...p, done: true } : p)) }
                  : tr,
              ),
            )
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  )
}

// Pending holds what an answer's tools delivered while it streams; it joins
// the last turn once the stream ends (or the chat is left mid-answer).
type Pending = { proposals: NonNullable<Turn['proposals']>; cards: AiCard[]; upgrades: UpgradeSuggestion[] }

function withPending(tr: Turn, p: Pending): Turn {
  return {
    ...tr,
    tool: undefined,
    proposals: p.proposals.length ? [...(tr.proposals ?? []), ...p.proposals] : tr.proposals,
    cards: p.cards.length ? [...(tr.cards ?? []), ...p.cards] : tr.cards,
    upgrades: p.upgrades.length ? [...(tr.upgrades ?? []), ...p.upgrades] : tr.upgrades,
  }
}

// toolSentence phrases one transcript step from the tool's name, the
// parameters it was called with and the stats its result yielded. The
// locale carries one template per tool and phase; a tool without one gets
// the generic line.
function toolSentence(
  t: (k: string, o?: Record<string, unknown>) => string,
  name: string,
  phase: 'start' | 'done',
  data?: Record<string, unknown>,
): string {
  const d: Record<string, unknown> = { names: '', skippedNames: '', ...data }
  if (phase === 'done' && typeof d.error === 'string') return t('assistant.transcript.error', { error: d.error })
  let variant: string = phase
  if (phase === 'done' && name === 'recommend' && typeof d.skipped === 'number' && d.skipped > 0)
    variant = 'doneSkipped'
  if (phase === 'done' && name === 'propose' && d.ok === false) variant = 'rejected'
  const key = `assistant.transcript.${name}.${variant}`
  const generic =
    phase === 'start'
      ? t('assistant.transcript.generic.start', { name })
      : t('assistant.transcript.generic.done', { name })
  return t(key, { ...d, defaultValue: generic })
}

// targetOf is where a proposal lands: the target folder plus the subfolder the
// sync creates - the remote folder's name, or the series title. Same rule the
// dialog applies when the user confirms, so the card cannot promise a folder
// the sync does not use.
function targetOf(p: AiProposal): string {
  const f = p.fields
  return subfolderTargetDir(
    f.localPath || '?',
    p.remotePath,
    subfolderMode(f),
    p.title,
    f.subfolderSeparator ?? '',
    f.seasonFolder ?? '',
  )
}

function ProposalCard({ p, onOpen }: { p: AiProposal & { done?: boolean; error?: string }; onOpen: () => void }) {
  const { t } = useTranslation()
  return (
    // a proposal the server has checked: where it comes from, where it goes
    // and how it is named; the button opens the usual dialog to confirm
    <div className="as-prop">
      <h3>{p.title}</h3>
      {p.unverified && (
        <p className="as-unv">
          <TriangleAlert aria-hidden size="1em" />
          {t('assistant.unverified')}
        </p>
      )}
      <dl className="fi-dl">
        <dt>{t('assistant.source')}</dt>
        <dd className="mono">
          {p.serverName}: {p.remotePath}
        </dd>
        <dt>{t('assistant.target')}</dt>
        <dd className="mono">{targetOf(p)}</dd>
        {p.fields.template && (
          <>
            <dt>{t('assistant.template')}</dt>
            <dd className="mono">{p.fields.template}</dd>
          </>
        )}
      </dl>
      {p.info?.length ? (
        <ul>
          {p.info.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      ) : null}
      {p.error && (
        <p className="as-err" role="alert">
          {p.error}
        </p>
      )}
      {p.done ? (
        <p className="as-ok">
          <Check aria-hidden size="1em" />
          {t('assistant.done')}
        </p>
      ) : (
        <Button variant="primary" onClick={onOpen}>
          {p.kind === 'watch' ? t('assistant.create') : t('assistant.queue')}
        </Button>
      )}
    </div>
  )
}

const HIST_KEY = 'weebsync.ai.history'

// ChatHistory lists the saved chats, newest change first: open one, or
// delete it. The one on screen is marked.
function ChatHistory({
  current,
  onOpen,
  onDelete,
}: {
  current: number | null
  onOpen: (id: number) => void
  onDelete: (id: number) => void
}) {
  const { t } = useTranslation()
  const { data: chats } = useQuery<AiChatSummary[]>({ queryKey: ['ai-chats'], queryFn: () => api.get('/api/ai/chats') })
  return (
    <div className="p-4">
      <h2 className="font-display font-semibold tracking-wider">{t('assistant.history')}</h2>
      {chats && chats.length === 0 && <p className="mt-3 text-sm text-t-muted">{t('assistant.historyEmpty')}</p>}
      <ul className="t-scroll mt-3 max-h-[60vh] divide-y divide-border-subtle">
        {chats?.map((c) => (
          <li key={c.id} className="flex items-center gap-2 py-1">
            <button
              type="button"
              className={`flex min-w-0 flex-1 flex-col py-1.5 text-left ${c.id === current ? 'text-accent' : 'text-t-secondary hover:text-t-primary'}`}
              onClick={() => onOpen(c.id)}
            >
              <span className="truncate text-sm">{c.title || t('assistant.untitled')}</span>
              <span className="font-mono text-ctl-sm text-t-muted">
                {new Date(c.updatedAt.replace(' ', 'T') + 'Z').toLocaleString()}
              </span>
            </button>
            <Button
              size="sm"
              aria-label={t('assistant.deleteChat')}
              title={t('assistant.deleteChat')}
              onClick={() => onDelete(c.id)}
            >
              <Trash2 aria-hidden size="1em" />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

// shrinkImage scales a picture to at most 1280px on its long side and
// returns it as a JPEG data URL: what a vision model needs, and small enough
// to travel in the history with every later message.
async function shrinkImage(file: File): Promise<string> {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale)
  canvas.height = Math.round(bmp.height * scale)
  canvas.getContext('2d')?.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  bmp.close()
  return canvas.toDataURL('image/jpeg', 0.85)
}

// useDictation wraps the browser's speech recognition (Chrome, Edge, Safari;
// Firefox has none, then the mic stays hidden). Words arrive as they are
// spoken; accept hands them over, cancel drops them.
// ponytail: the browser's own recognition, a transcription model behind
// the endpoint if a browser without it matters
interface Recognizer {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult:
    | ((e: {
        resultIndex: number
        results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>
      }) => void)
    | null
  onend: (() => void) | null
  onerror: ((e: { error?: string }) => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}
function useDictation(lang: string) {
  const Ctor =
    (window as unknown as { SpeechRecognition?: new () => Recognizer; webkitSpeechRecognition?: new () => Recognizer })
      .SpeechRecognition ??
    (window as unknown as { webkitSpeechRecognition?: new () => Recognizer }).webkitSpeechRecognition
  const [active, setActive] = useState(false)
  const [text, setText] = useState('')
  // why a session ended with nothing: a refused microphone and an unreachable
  // speech service look identical on screen, and the recognizer's own code is
  // the only thing that tells them apart
  const [error, setError] = useState('')
  const rec = useRef<Recognizer | null>(null)
  const final = useRef('')
  useEffect(() => () => rec.current?.abort(), [])
  // dropping the handlers before the abort keeps our own stop out of onend and
  // onerror: they are for the browser ending the session, not for the user
  const stop = () => {
    const r = rec.current
    if (r) {
      r.onresult = null
      r.onend = null
      r.onerror = null
      r.abort()
    }
    rec.current = null
    setActive(false)
  }
  return {
    supported: !!Ctor,
    active,
    text,
    error,
    start: () => {
      if (!Ctor) return
      setError('')
      const r = new Ctor()
      r.lang = lang.startsWith('de') ? 'de-DE' : 'en-US'
      r.continuous = true
      r.interimResults = true
      final.current = ''
      setText('')
      r.onresult = (e) => {
        let interim = ''
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i]
          if (res.isFinal) final.current += res[0].transcript
          else interim += res[0].transcript
        }
        setText((final.current + interim).trim())
      }
      // the browser ends a session on its own after a silence: what was said
      // stays on screen until it is accepted or dropped. With nothing
      // recognised there is nothing to accept, so the panel closes and says
      // so - it used to sit on "listening" while nothing was listening
      r.onend = () => {
        rec.current = null
        if (final.current) return
        setActive(false)
        setError((prev) => prev || 'no-speech')
      }
      r.onerror = (e) => {
        rec.current = null
        setActive(false)
        setError(e?.error || 'error')
      }
      try {
        r.start()
      } catch {
        // a recognizer that is already running throws here; nothing listens
        setError('error')
        return
      }
      rec.current = r
      setActive(true)
    },
    accept: () => {
      const said = text
      stop()
      setText('')
      setError('')
      return said
    },
    cancel: () => {
      stop()
      setText('')
      setError('')
    },
    dismissError: () => setError(''),
  }
}
