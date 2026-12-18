/**
 * Review mode: the site in a frame, its comments beside it. Signed-in members of the instance
 * review anyone's site they can open; the owner too. The site's own responses are untouched: the
 * frame is the site as everyone sees it (its sign-in cookie is the app's, on the shared parent
 * domain, so private sites load too).
 *
 * The frame holds the review shell (`/_fling/review.html` on the site's origin), which frames the
 * site and talks to this page over the review bridge (@fling/shared/review-bridge). The shell
 * reports where the frame is (path and hash route, through SPA navigation), keeps it on the site,
 * turns a click or a drag into an anchor when placing a pin, reports text the reviewer selects
 * (which pins the new comment to it, unless they placed a pin), draws the pins and other
 * reviewers' pointers, and says when a pin is clicked. This page owns the data: new comments attach to the path the
 * shell reports, and the path bar and `?path=` follow it. With the `live` capability, the site's
 * live room (useLive) shows who else is reviewing, where they point, and refetches comments as
 * soon as anyone changes them.
 *
 * With the `forms` capability and a site whose live version has forms, page-kind responses leave
 * the threads and pins for a tab of their own, named after the config's title, and the composer
 * offers the comment-kind forms that apply to the page as types of comment
 * (components/review/Forms.tsx).
 *
 * With the `servers` capability, while the live version has a site server, a banner above the
 * frame says that what each reviewer sees may differ and that what they do on it is real.
 *
 * The comments panel sits beside the frame while the frame keeps most of the width, and over the
 * site as a sheet from the bottom when it can't (the stylesheet's container query decides, and
 * says so in `--review-sheet`). The reviewer shows and hides it from the header; the choice is
 * kept per browser, and a thread link or a clicked pin shows it. Beside the frame its width is
 * the reviewer's (dragged on its edge, kept per browser); as a sheet it snaps to a few heights
 * (components/review/PanelResizer.tsx).
 *
 * The panel lists the page's threads, or every page's grouped by page, each page's page notes
 * (comments with no pin) first, filtered and sorted by its Filter menu, with what others wrote
 * since the reviewer was last here marked unread. The pointer over a thread marks its pin, and
 * over a pin its thread. The keyboard shortcuts (lib/review-shortcuts.ts) work from the page and,
 * forwarded by the shell, from the frame; `?` lists them. "Hand to your agent" copies a prompt
 * that sends an AI assistant to the open comments through Fling's tools.
 */
import {
  type CommentAnchor,
  type CommentList,
  type CommentThread,
  commentThreads,
  type PageMessage,
  pageMessage,
  reviewShellUrl,
  reviewUrl,
  ShellMessageSchema,
} from '@fling/shared'
import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftRightIcon,
  ChatBubbleOvalLeftIcon,
  DocumentTextIcon,
  EllipsisHorizontalIcon,
  EyeIcon,
  EyeSlashIcon,
  MapPinIcon,
  QuestionMarkCircleIcon,
  ServerIcon,
  SparklesIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline'
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { LogoMark } from '../components/LogoMark'
import { Composer } from '../components/review/Composer'
import { FilterMenu } from '../components/review/FilterMenu'
import { FormsPanel } from '../components/review/Forms'
import { HelpModal } from '../components/review/HelpModal'
import { PanelResizer } from '../components/review/PanelResizer'
import { replyFieldId, Thread } from '../components/review/Thread'
import ThemeToggle from '../components/ThemeToggle'
import { UserMenu } from '../components/UserMenu'
import { useInstance } from '../hooks/instance'
import {
  useCommentActions,
  useComments,
  useForms,
  useMe,
  useMentionCheck,
  useResponses,
} from '../hooks/queries'
import { type Live, useLive } from '../hooks/useLive'
import { useLocalStoragePreference } from '../hooks/useLocalStoragePreference'
import { ApiError, errorMessage } from '../lib/api'
import { copyText } from '../lib/clipboard'
import { formsOfKind, hasKind, myProgress, responsesHref, splitPageResponses } from '../lib/forms'
import { DEFAULT_INSTANCE_NAME } from '../lib/instance'
import {
  cursorsAt,
  dropExited,
  initials,
  type PresenceCircle,
  presenceCircles,
  reconcileCircles,
  type ShownCircle,
} from '../lib/live'
import {
  agentPrompt,
  clampPanelWidth,
  type FrameLocation,
  frameUrl,
  groupByPage,
  involves,
  linkHost,
  listedIds,
  mentions,
  mentionsToCheck,
  openCountsByPath,
  openThreadCount,
  PANEL_CHOICE_KEY,
  PANEL_DEFAULT_REM,
  PANEL_WIDTH_KEY,
  type PanelChoice,
  panelChoice,
  panelOpen,
  panelWidthBounds,
  pinNumbers,
  pinsFor,
  reviewTarget,
  SHEET_SNAPS,
  type SheetSnap,
  seenKey,
  sortThreads,
  stepThread,
  type ThreadFilter,
  type ThreadSort,
  type ThreadStatus,
  targetString,
  threadLink,
  threadSort,
  unreadIds,
  unreadThreadCount,
  visibleThreads,
} from '../lib/review'
import { isTyping, type ShortcutAction, shortcutFor } from '../lib/review-shortcuts'
import { showToast } from '../lib/toast'

/** The id of the pin being placed, before its comment exists. */
const NEW_PIN = 'new'

/** The comments panel's id, for the toggle's `aria-controls`. */
const PANEL_ID = 'review-comments'

/** The localStorage key of the order the reviewer lists threads in. */
const SORT_KEY = 'reviewSort'

/**
 * Whether the comments panel is a sheet over the site, as the stylesheet's container query on the
 * review body decides (`--review-sheet: 1` on the frame), so the layout's threshold lives in CSS;
 * and the review body's width, which bounds the panel's.
 */
function useSheetLayout(
  body: RefObject<HTMLElement | null>,
  probe: RefObject<HTMLElement | null>
): { sheet: boolean; width: number } {
  const [layout, setLayout] = useState({ sheet: false, width: 0 })
  useLayoutEffect(() => {
    const container = body.current
    const el = probe.current
    if (!container || !el) return
    const read = () => {
      const sheet = getComputedStyle(el).getPropertyValue('--review-sheet').trim() === '1'
      const width = container.clientWidth
      setLayout(l => (l.sheet === sheet && l.width === width ? l : { sheet, width }))
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(container)
    return () => observer.disconnect()
  }, [body, probe])
  return layout
}

export default function Review() {
  const name = useParams().name ?? ''
  const instance = useInstance()
  const commentsOn = instance?.capabilities.comments === true
  const live = useLive(name, commentsOn && instance?.capabilities.live === true)
  const comments = useComments(name, { live: live.connected })

  if (instance && !commentsOn) {
    return <Message title="Review mode is off">This instance has comments turned off.</Message>
  }
  if (comments.isPending) {
    return (
      <div className="grid min-h-dvh place-items-center app-canvas">
        <span className="loading loading-spinner loading-md text-muted" role="status" />
      </div>
    )
  }
  if (comments.isError) {
    const missing = comments.error instanceof ApiError && comments.error.status === 404
    return (
      <Message title={missing ? `No site named "${name}"` : 'Could not load the review'}>
        {missing
          ? 'It may have been deleted or renamed, or it is not one you can review.'
          : errorMessage(comments.error)}
      </Message>
    )
  }
  return (
    <ReviewSession
      name={name}
      list={comments.data}
      live={live}
      formsOn={instance?.capabilities.forms === true}
    />
  )
}

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid min-h-dvh place-items-center app-canvas p-4">
      <div className="surface-panel max-w-md space-y-3 text-center">
        <h1 className="text-lg">{title}</h1>
        <p className="text-sm text-secondary">{children}</p>
        <Link to="/" className="btn btn-sm">
          <ArrowLeftIcon className="h-4 w-4" aria-hidden /> Your sites
        </Link>
      </div>
    </div>
  )
}

function ReviewSession({
  name,
  list,
  live,
  formsOn,
}: {
  name: string
  list: CommentList
  live: Live
  formsOn: boolean
}) {
  const [params, setParams] = useSearchParams()
  // The shell loads once, on the page asked for; after that it navigates itself and reports.
  const [initial] = useState(() => reviewTarget(params.get('path')))
  const [shellSrc] = useState(() => reviewShellUrl(list.site.url, targetString(initial)))
  const siteOrigin = new URL(list.site.url).origin
  const instance = useInstance()
  const serverBanner = instance?.capabilities.servers === true && list.site.hasServer === true
  const appOrigin = instance?.appOrigin ?? window.location.origin
  const frame = useRef<HTMLIFrameElement>(null)
  const [ready, setReady] = useState(false)
  const [at, setAt] = useState<FrameLocation>(initial)
  const atRef = useRef(at)
  atRef.current = at

  const [draftPath, setDraftPath] = useState(targetString(initial))
  const [scope, setScope] = useState<'page' | 'all'>('page')
  const [status, setStatus] = useState<ThreadStatus>('open')
  const [onlyMine, setOnlyMine] = useState(false)
  const [mentionsMe, setMentionsMe] = useState(false)
  const [sort, setSort] = useLocalStoragePreference<ThreadSort>(
    SORT_KEY,
    'page',
    String,
    threadSort
  )
  const [showPins, setShowPins] = useState(true)
  const [placing, setPlacing] = useState(false)
  // The new comment's pin: placed (a spot or a box), or taken from text selected in the page.
  const [pin, setPin] = useState<{
    anchor: CommentAnchor
    at: FrameLocation
    from: 'placed' | 'selection'
    /** the text as selected in the page, for copying it */
    text?: string
  } | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // The thread whose pin the pointer is over in the page.
  const [pinHovered, setPinHovered] = useState<string | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)

  // The site's forms: page-kind responses go to the forms tab, out of the threads and pins.
  const email = useMe().data?.email
  const config = useForms(name, formsOn).data?.config ?? null
  // Mentions the server says reached no one show as plain text, not as chips.
  const toCheck = useMemo(
    () => mentionsToCheck(list.comments, list.names, email),
    [list.comments, list.names, email]
  )
  const cannotSee = useMentionCheck(name, toCheck).data
  const unreached = useMemo(() => new Set(cannotSee ?? []), [cannotSee])
  const split = useMemo(() => splitPageResponses(list.comments, config), [list.comments, config])
  const { pageResponses } = split
  const pageForms = hasKind(config, 'page')
  const responses = useResponses(name, pageForms)
  const progress = useMemo(
    () =>
      responses.data ? myProgress(config, responses.data.progress, pageResponses, email) : null,
    [responses.data, config, pageResponses, email]
  )
  const [tab, setTab] = useState<'comments' | 'forms'>('comments')
  const formsTab = pageForms && config !== null && tab === 'forms'

  // Unread: what others wrote since this browser last had the review open, less what has been
  // looked at since. Leaving (or hiding) the page counts as having seen it all.
  const [seenAt] = useState(() => {
    try {
      return localStorage.getItem(seenKey(name))
    } catch {
      return null
    }
  })
  const [read, setRead] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    const save = () => {
      try {
        localStorage.setItem(seenKey(name), new Date().toISOString())
      } catch {}
    }
    if (seenAt === null) save()
    window.addEventListener('pagehide', save)
    return () => {
      save()
      window.removeEventListener('pagehide', save)
    }
  }, [name, seenAt])

  const threads = useMemo(() => commentThreads(split.comments), [split.comments])
  const filter = useMemo<ThreadFilter>(
    () => ({
      status,
      mine: onlyMine && email ? email : null,
      mentions: mentionsMe && email ? email : null,
    }),
    [status, onlyMine, mentionsMe, email]
  )
  const unread = useMemo(
    () => unreadIds(threads, { seenAt, me: email, read }),
    [threads, seenAt, email, read]
  )
  const numbers = useMemo(() => pinNumbers(threads), [threads])
  const groups = useMemo(
    () =>
      groupByPage(
        sortThreads(
          visibleThreads(threads, { path: scope === 'page' ? at.path : null, filter }),
          sort,
          unread
        ),
        threads
      ),
    [threads, scope, at.path, filter, sort, unread]
  )
  const listed = useMemo(() => listedIds(groups), [groups])
  const counts = openCountsByPath(threads)
  const openCount = openThreadCount(threads)
  const unreadCount = unreadThreadCount(threads, unread)

  // The comments panel: the reviewer's choice in this browser, shown for this visit by anything
  // that points at a thread. As a sheet it steps aside while a pin is placed, so the page is free.
  const body = useRef<HTMLDivElement>(null)
  const frameBox = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const { sheet, width: bodyWidth } = useSheetLayout(body, frameBox)
  const [choice, setChoice] = useLocalStoragePreference<PanelChoice>(
    PANEL_CHOICE_KEY,
    'auto',
    String,
    panelChoice
  )
  const [revealed, setRevealed] = useState(false)
  const panelWanted = panelOpen({ choice, revealed, sheet })
  const panelShown = panelWanted && !(sheet && placing)
  const togglePanel = () => {
    if (sheet && placing) {
      setPlacing(false)
      return
    }
    setChoice(panelWanted ? 'closed' : 'open')
    setRevealed(false)
  }
  // Its width beside the frame (kept per browser), and its height as a sheet.
  const rem = useRootFontSize()
  const [storedWidth, setStoredWidth] = useLocalStoragePreference<number>(
    PANEL_WIDTH_KEY,
    PANEL_DEFAULT_REM * rem,
    String,
    Number
  )
  const bounds = panelWidthBounds(bodyWidth, rem)
  const panelWidth = clampPanelWidth(storedWidth, bodyWidth, rem)
  const [snap, setSnap] = useState<SheetSnap>('half')

  // On a narrow header the path bar, reload, open, presence and theme fold behind one button. The
  // stylesheet decides when; outside it the button is hidden and the tools are always shown.
  const toolsButton = useRef<HTMLButtonElement>(null)
  const [toolsOpen, setToolsOpen] = useState(false)
  useEffect(() => {
    if (!toolsOpen) return
    const close = (e: Event) => {
      const t = e.target as Node | null
      if (
        t &&
        (document.getElementById('review-tools')?.contains(t) || toolsButton.current?.contains(t))
      )
        return
      setToolsOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setToolsOpen(false)
      toolsButton.current?.focus()
    }
    // A tap in the frame moves focus into it, which blurs this window.
    window.addEventListener('blur', close)
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('blur', close)
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [toolsOpen])

  // Bumped to bring the composer into view and focus it (a pin placed, text selected).
  const [composeRequest, setComposeRequest] = useState(0)
  // Bumped to focus the selected thread's reply box (R).
  const [replyRequest, setReplyRequest] = useState(0)

  const hidePanel = () => {
    setChoice('closed')
    setRevealed(false)
    toggle.current?.focus()
  }

  const post = useCallback(
    (m: Parameters<typeof pageMessage>[0]) => {
      frame.current?.contentWindow?.postMessage(pageMessage(m) satisfies PageMessage, siteOrigin)
    },
    [siteOrigin]
  )

  const go = useCallback(
    (next: string) => {
      const target = reviewTarget(next)
      setDraftPath(targetString(target))
      post({ type: 'navigate', path: targetString(target) })
    },
    [post]
  )

  const select = useCallback(
    (id: string | null) => {
      setSelectedId(id)
      if (!id) return
      setRead(r => (r.has(id) ? r : new Set(r).add(id)))
      const thread = threads.find(t => t.comment.id === id)
      if (!thread) return
      const { anchor, path } = thread.comment
      const target = { path, hash: anchor?.hash ?? '' }
      const here = atRef.current
      if (path !== here.path || (anchor && target.hash !== here.hash)) go(targetString(target))
      if (anchor) post({ type: 'focusPin', id })
    },
    [threads, go, post]
  )

  /** Show a thread the filter or scope may hide: widen them so it is listed, then select it. */
  const reveal = useCallback(
    (thread: CommentThread) => {
      if (thread.comment.path !== atRef.current.path) setScope('all')
      if (thread.comment.resolvedAt !== null) setStatus(s => (s === 'open' ? 'all' : s))
      else setStatus(s => (s === 'resolved' ? 'all' : s))
      if (email && !involves(thread, email)) setOnlyMine(false)
      if (email && !mentions(thread, email)) setMentionsMe(false)
      setTab('comments')
      setRevealed(true)
    },
    [email]
  )

  const actions = useCommentActions(name)

  // The shortcuts (lib/review-shortcuts.ts), from this page's keys and the frame's.
  const shortcut = useRef<(action: ShortcutAction) => void>(() => {})
  shortcut.current = action => {
    switch (action) {
      case 'next':
      case 'previous': {
        const id = stepThread(listed, selectedId, action === 'next' ? 1 : -1)
        if (!id) break
        setTab('comments')
        setRevealed(true)
        select(id)
        break
      }
      case 'reply':
        if (!selectedId || !list.can.create) break
        setRevealed(true)
        setReplyRequest(n => n + 1)
        break
      case 'resolve': {
        const thread = threads.find(t => t.comment.id === selectedId)
        if (!thread || !list.can.resolve) break
        const resolved = thread.comment.resolvedAt === null
        actions.resolve.mutate(
          { id: thread.comment.id, resolved },
          {
            onSuccess: () =>
              showToast(resolved ? 'Thread resolved' : 'Thread reopened', 'success', 2500),
          }
        )
        break
      }
      case 'comment':
        if (!list.can.create) break
        setTab('comments')
        setPlacing(p => !p)
        break
      case 'togglePins':
        setShowPins(p => !p)
        break
      case 'help':
        setHelpOpen(o => !o)
        break
      case 'close':
        setPlacing(false)
        setSelectedId(null)
        break
    }
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = shortcutFor(e)
      if (!action || e.defaultPrevented || e.repeat) return
      // A dialog (help, a confirmation) has the keyboard to itself.
      if (document.querySelector('dialog[open]')) return
      if (action !== 'close' && isTyping(e.target)) return
      if (action !== 'close') e.preventDefault()
      shortcut.current(action)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // The shell's messages: only from the site's origin, only from this frame, only well-formed.
  const handlers = useRef<(m: ReturnType<typeof ShellMessageSchema.parse>) => void>(() => {})
  handlers.current = m => {
    switch (m.type) {
      case 'ready':
        setReady(true)
        break
      case 'location': {
        const next = { path: m.path, hash: m.hash }
        setAt(next)
        setDraftPath(targetString(next))
        // Follow the frame without a history entry per step inside the site.
        setParams(next.path === '/' && !next.hash ? {} : { path: targetString(next) }, {
          replace: true,
        })
        break
      }
      case 'pinPlaced':
        // Alt places a pin without comment mode, so the page checks here who may comment.
        if (!list.can.create) break
        setTab('comments')
        setPin({ anchor: m.anchor, at: atRef.current, from: 'placed' })
        setPlacing(false)
        setRevealed(true)
        setComposeRequest(n => n + 1)
        break
      case 'textSelected':
        // Selecting text pins the new comment to it, but never moves a pin the reviewer placed.
        // While the reviewer answers a form, a selection is theirs to copy: the page keeps
        // focus and the panel stays on the form.
        if (!list.can.create || formsTab) break
        setTab('comments')
        setPin(p =>
          p?.from === 'placed'
            ? p
            : {
                anchor: m.anchor,
                at: atRef.current,
                from: 'selection',
                ...(m.text ? { text: m.text } : {}),
              }
        )
        // The panel opens on the composer, holding the quote and focused, ready to type. The
        // frame reports a selection only once it has settled, so on a phone this follows the
        // reviewer lifting their finger from the handles.
        setRevealed(true)
        setComposeRequest(n => n + 1)
        break
      case 'pinAdjusted': {
        // The new comment's pin, moved or resized before it is posted: the composer keeps focus.
        if (m.id === NEW_PIN) {
          setPin(p => (p && !p.anchor.quote ? { ...p, anchor: m.anchor } : p))
          break
        }
        // A thread of the reviewer's own: moved at once, put back if the server refuses.
        const thread = threads.find(t => t.comment.id === m.id)
        if (!thread?.comment.canEdit || !thread.comment.anchor || thread.comment.anchor.quote) break
        actions.movePin.mutate({ id: m.id, anchor: m.anchor })
        break
      }
      case 'pinCancelled':
        setPlacing(false)
        break
      case 'pinClicked': {
        if (m.id === NEW_PIN) break
        const thread = threads.find(t => t.comment.id === m.id)
        if (!thread) break
        reveal(thread)
        setSelectedId(m.id)
        setRead(r => (r.has(m.id) ? r : new Set(r).add(m.id)))
        break
      }
      case 'pinHovered':
        setPinHovered(m.id)
        break
      case 'shortcut': {
        if (document.querySelector('dialog[open]')) break
        const action = shortcutFor({ key: m.key })
        if (action) shortcut.current(action)
        break
      }
      case 'cursor':
        live.sendCursor(atRef.current, m.anchor)
        break
      case 'blocked':
        showToast(`That link leaves the site: ${linkHost(m.href)}`, 'info', 8000, {
          action: { label: 'Open in new tab', href: m.href },
        })
        break
      case 'leftSite':
        showToast(
          m.href
            ? `This page redirects off the site, to ${linkHost(m.href)}`
            : 'This page leaves the site as it opens, so it can’t be shown here',
          'info',
          10000,
          m.href ? { action: { label: 'Open in new tab', href: m.href } } : undefined
        )
        break
      case 'escape':
        // Esc in the page unselects its text (the shell did), and the new comment lets go of it.
        setSelectedId(null)
        setPlacing(false)
        setPin(p => (p?.from === 'selection' ? null : p))
        break
    }
  }
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== siteOrigin || e.source !== frame.current?.contentWindow) return
      const parsed = ShellMessageSchema.safeParse(e.data)
      if (parsed.success) handlers.current(parsed.data)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [siteOrigin])

  // What the shell draws, sent whenever it changes (and when the shell says it is ready).
  const pins = useMemo(() => {
    if (!showPins) return []
    const draft = pin && pin.at.path === at.path && pin.at.hash === at.hash ? pin : null
    // One pin is adjustable at a time: the new comment's, else the selected thread's if it's ours.
    const adjustDraft = draft !== null && !draft.anchor.quote
    const drawn = pinsFor(threads, at, { filter, selectedId, adjust: !adjustDraft })
    if (draft) {
      drawn.push({
        id: NEW_PIN,
        n: numbers.size + 1,
        anchor: draft.anchor,
        selected: true,
        resolved: false,
        ...(adjustDraft ? { adjustable: true } : {}),
      })
    }
    return drawn
  }, [threads, at, filter, selectedId, showPins, pin, numbers])
  const cursors = useMemo(() => cursorsAt(live.peers, at), [live.peers, at])
  useEffect(() => {
    if (ready) post({ type: 'pins', pins })
  }, [ready, pins, post])
  useEffect(() => {
    if (ready) post({ type: 'cursors', cursors })
  }, [ready, cursors, post])
  useEffect(() => {
    if (ready) post({ type: 'placing', on: placing })
  }, [ready, placing, post])
  const hoverPin = useCallback((id: string | null) => post({ type: 'hoverPin', id }), [post])

  // Text selected in the page stays selected while the new comment holds it: when the comment is
  // posted, cancelled or pinned elsewhere, the page unselects it.
  const heldSelection = useRef(false)
  useEffect(() => {
    const holds = pin?.from === 'selection'
    if (heldSelection.current && !holds && ready) post({ type: 'clearSelection' })
    heldSelection.current = holds
  }, [pin, ready, post])

  // A pin belongs to the page it was placed on: moving on drops it.
  useEffect(() => {
    setPin(p => (p && (p.at.path !== at.path || p.at.hash !== at.hash) ? null : p))
  }, [at])

  useEffect(() => {
    if (selectedId && panelShown) {
      document
        .getElementById(`thread-${selectedId}`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [selectedId, panelShown])

  useEffect(() => {
    if (replyRequest === 0 || !selectedId) return
    document.getElementById(replyFieldId(selectedId))?.focus()
  }, [replyRequest, selectedId])

  // A link to a thread (`&thread=<id>`, as notification emails make) selects it once the shell is
  // ready and the thread is listed.
  const [linkedThread, setLinkedThread] = useState(() => params.get('thread'))
  useEffect(() => {
    if (!linkedThread || !ready) return
    // A page-kind response is shown on its page's forms tab.
    const response = pageResponses.find(c => c.id === linkedThread)
    if (response) {
      setLinkedThread(null)
      setTab('forms')
      setRevealed(true)
      if (response.path !== atRef.current.path) go(response.path)
      return
    }
    const thread = threads.find(t => t.comment.id === linkedThread)
    if (!thread) return
    setLinkedThread(null)
    reveal(thread)
    select(linkedThread)
  }, [linkedThread, ready, threads, select, pageResponses, go, reveal])

  const handOff = () => {
    const prompt = agentPrompt({ open: openCount, name, reviewUrl: reviewUrl(appOrigin, name) })
    copyText(prompt).then(
      () =>
        showToast(
          'Prompt copied. Paste it into your AI assistant where Fling is connected.',
          'success',
          6000
        ),
      () => showToast('Could not copy the prompt', 'error')
    )
  }

  const instanceName = instance?.name ?? DEFAULT_INSTANCE_NAME
  const statusWord = status === 'all' ? '' : `${status} `

  return (
    <div className="review-layout app-canvas">
      <header className="review-header app-header border-b">
        <div className="review-header-row">
          <Link
            to="/"
            className="btn btn-ghost btn-sm gap-2 px-2"
            aria-label={`${instanceName}: back to your sites`}
          >
            <LogoMark className="w-6 h-6" />
            <span className="review-brand font-semibold tracking-tight">{instanceName}</span>
          </Link>
          <span className="review-divider" aria-hidden />
          <h1 className="review-title">
            <span className="review-title-label">Review </span>
            <span className="font-mono text-sm">{list.site.name}</span>
          </h1>
          <button
            ref={toolsButton}
            type="button"
            className="review-tools-button btn btn-ghost btn-sm btn-square"
            aria-label="Page, reload, open and help"
            title="Page, reload, open and help"
            aria-expanded={toolsOpen}
            aria-controls="review-tools"
            onClick={() => setToolsOpen(o => !o)}
          >
            <EllipsisHorizontalIcon className="h-5 w-5" aria-hidden />
          </button>
          <div id="review-tools" className="review-tools" data-open={toolsOpen || undefined}>
            <form
              className="review-pathbar join"
              onSubmit={(e: { preventDefault(): void }) => {
                e.preventDefault()
                go(draftPath)
                setToolsOpen(false)
              }}
            >
              <label className="sr-only" htmlFor="review-path">
                Page path
              </label>
              <input
                id="review-path"
                className="input input-sm join-item font-mono"
                value={draftPath}
                onChange={e => setDraftPath(e.target.value)}
                spellCheck={false}
                autoComplete="off"
              />
              <button type="submit" className="btn btn-sm join-item">
                Go
              </button>
            </form>
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-square"
              aria-label="Reload the page"
              title="Reload the page"
              onClick={() => post({ type: 'reload' })}
            >
              <ArrowPathIcon className="h-4 w-4" aria-hidden />
            </button>
            <a
              href={frameUrl(list.site.url, targetString(at))}
              target="_blank"
              rel="noreferrer"
              className="btn btn-ghost btn-sm"
            >
              <ArrowTopRightOnSquareIcon className="h-4 w-4" aria-hidden />
              Open
              <span className="sr-only">(opens in a new tab)</span>
            </a>
            <Presence live={live} at={at} />
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-square"
              aria-label="Show the pins"
              title={showPins ? 'Hide the pins (Shift+C)' : 'Show the pins (Shift+C)'}
              aria-pressed={showPins}
              onClick={() => setShowPins(p => !p)}
            >
              {showPins ? (
                <EyeIcon className="h-4 w-4" aria-hidden />
              ) : (
                <EyeSlashIcon className="h-4 w-4" aria-hidden />
              )}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-square"
              aria-label="Help and shortcuts"
              title="Help and shortcuts (?)"
              onClick={() => {
                setToolsOpen(false)
                setHelpOpen(true)
              }}
            >
              <QuestionMarkCircleIcon className="h-4 w-4" aria-hidden />
            </button>
            <ThemeToggle />
          </div>
          <UserMenu />
          {list.can.create && (
            <button
              type="button"
              className={`btn btn-sm gap-1.5 ${placing ? 'btn-active' : 'btn-ghost'}`}
              aria-pressed={placing}
              title="Comment mode (C): click a spot, drag a box or select text in the page"
              onClick={() => {
                setTab('comments')
                setPlacing(p => !p)
              }}
            >
              <ChatBubbleOvalLeftIcon className="h-4 w-4" aria-hidden />
              <span className="review-toggle-label">Comment</span>
            </button>
          )}
          <button
            ref={toggle}
            type="button"
            className={`review-toggle btn btn-sm gap-1.5 ${panelShown ? 'btn-active' : 'btn-ghost'}`}
            aria-expanded={panelShown}
            aria-controls={PANEL_ID}
            title={panelShown ? 'Hide the comments' : 'Show the comments'}
            onClick={togglePanel}
          >
            <ChatBubbleLeftRightIcon className="h-4 w-4" aria-hidden />
            <span className="review-toggle-label">Comments</span>
            <span className="review-count">
              {openCount}
              <span className="sr-only"> open</span>
            </span>
            {unreadCount > 0 && (
              <span className="review-unread-dot" title={`${unreadCount} with something new`}>
                <span className="sr-only">, {unreadCount} unread</span>
              </span>
            )}
          </button>
        </div>
      </header>

      {serverBanner && (
        <p className="review-banner" role="note">
          <ServerIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            This site has its own server. What you see may differ from what other reviewers see, and
            actions you take on it are real.
          </span>
        </p>
      )}
      <div
        ref={body}
        className="review-body"
        style={{ '--review-panel-w': `${panelWidth}px` } as CSSProperties}
      >
        <div ref={frameBox} className="review-frame">
          <iframe
            ref={frame}
            title={`${list.site.name}${at.path}`}
            src={shellSrc}
            // Another origin, so allow-same-origin gives it nothing of the app's; without
            // allow-top-navigation the site can't navigate the review page away.
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>

        <aside
          id={PANEL_ID}
          className="review-aside"
          aria-labelledby="review-comments-title"
          hidden={!panelShown}
          style={{ '--review-sheet-h': `${SHEET_SNAPS[snap] * 100}%` } as CSSProperties}
        >
          <PanelResizer
            sheet={sheet}
            width={panelWidth}
            bounds={bounds}
            defaultWidth={PANEL_DEFAULT_REM * rem}
            onWidth={setStoredWidth}
            snap={snap}
            onSnap={setSnap}
            container={() => body.current}
            controls={PANEL_ID}
          />
          <div className="review-panel-head">
            <h2 id="review-comments-title" className={pageForms ? 'sr-only' : 'review-panel-title'}>
              Comments
            </h2>
            {pageForms && config ? (
              <div role="tablist" className="tabs tabs-box tabs-sm" aria-label="Show">
                <button
                  type="button"
                  role="tab"
                  id="review-tab-comments"
                  aria-selected={!formsTab}
                  aria-controls="review-tabpanel"
                  className={`tab gap-1.5 ${formsTab ? '' : 'tab-active'}`}
                  onClick={() => setTab('comments')}
                >
                  Comments
                  <span className="review-count text-xs">
                    {openCount}
                    <span className="sr-only"> open</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  id="review-tab-forms"
                  aria-selected={formsTab}
                  aria-controls="review-tabpanel"
                  className={`tab gap-1.5 ${formsTab ? 'tab-active' : ''}`}
                  onClick={() => setTab('forms')}
                >
                  {config.title}
                  {progress && progress.pages.length > 0 && (
                    <span className="review-count text-xs">
                      {progress.done.length}/{progress.pages.length}
                      <span className="sr-only"> pages done</span>
                    </span>
                  )}
                </button>
              </div>
            ) : (
              <span
                className="review-panel-count"
                title={
                  unreadCount > 0
                    ? `${openCount} open, ${unreadCount} with something new`
                    : `${openCount} open`
                }
              >
                {openCount}
                <span className="sr-only"> open</span>
              </span>
            )}
            <span className="ms-auto flex items-center gap-1">
              {openCount > 0 && (
                <button
                  type="button"
                  className="review-handoff"
                  title="Copy a prompt that has your AI assistant work through the open comments"
                  onClick={handOff}
                >
                  <SparklesIcon aria-hidden />
                  <span className="review-handoff-label">Hand to your agent</span>
                </button>
              )}
              <button
                type="button"
                className="review-icon-button"
                aria-label="Hide the comments"
                title="Hide the comments"
                aria-expanded={panelShown}
                aria-controls={PANEL_ID}
                onClick={hidePanel}
              >
                <XMarkIcon className="h-4 w-4" aria-hidden />
              </button>
            </span>
          </div>
          <div className="review-panel-tools" hidden={formsTab}>
            <div className="review-segmented" role="group" aria-label="Which comments">
              <button
                type="button"
                aria-pressed={scope === 'page'}
                onClick={() => setScope('page')}
              >
                This page
              </button>
              <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
                All pages
              </button>
            </div>
            <FilterMenu
              status={status}
              mine={onlyMine}
              mentionsMe={mentionsMe}
              sort={sort}
              canMine={email !== undefined}
              onStatus={setStatus}
              onMine={setOnlyMine}
              onMentionsMe={setMentionsMe}
              onSort={setSort}
            />
            {config && !pageForms && (
              <Link to={responsesHref(name)} className="link text-xs">
                {config.title}
              </Link>
            )}
          </div>

          <div
            className="review-threads"
            {...(pageForms && {
              id: 'review-tabpanel',
              role: 'tabpanel',
              'aria-labelledby': formsTab ? 'review-tab-forms' : 'review-tab-comments',
            })}
          >
            {formsTab && config ? (
              <FormsPanel
                name={name}
                config={config}
                path={at.path}
                pageResponses={pageResponses}
                email={email}
                canCreate={list.can.create}
                progress={progress}
                onGo={go}
              />
            ) : (
              <>
                <Composer
                  name={name}
                  path={at.path}
                  canCreate={list.can.create}
                  pin={pin?.anchor ?? null}
                  selectedText={pin?.text ?? pin?.anchor.quote}
                  placing={placing}
                  focusRequest={composeRequest}
                  onPlacing={setPlacing}
                  onClearPin={() => setPin(null)}
                  forms={formsOfKind(config, at.path, 'comment')}
                  me={email}
                />
                {groups.length === 0 ? (
                  <div className="space-y-2 px-4 py-6 text-center text-sm text-secondary">
                    <ChatBubbleLeftRightIcon className="mx-auto h-6 w-6 text-muted" aria-hidden />
                    <p>
                      {scope === 'page'
                        ? `No ${statusWord}comments on ${at.path}.`
                        : `No ${statusWord}comments yet.`}
                    </p>
                    {scope === 'page' && status === 'open' && counts.size > 0 && (
                      <p>
                        Other pages have some:{' '}
                        {[...counts.entries()].map(([p, n], i) => (
                          <span key={p}>
                            {i > 0 && ', '}
                            <button type="button" className="link" onClick={() => go(p)}>
                              {p}
                            </button>{' '}
                            ({n})
                          </span>
                        ))}
                      </p>
                    )}
                  </div>
                ) : (
                  groups.map(g => (
                    <section
                      key={g.path}
                      className="review-group"
                      aria-label={`Comments on ${g.path}`}
                    >
                      {scope === 'all' && (
                        <h3 className="review-group-head">
                          <button
                            type="button"
                            className="min-w-0 truncate font-mono"
                            title={`Go to ${g.path}`}
                            onClick={() => go(g.path)}
                          >
                            {g.path}
                          </button>
                          <span className="review-section-count">
                            · {g.open}
                            <span className="sr-only"> open</span>
                          </span>
                        </h3>
                      )}
                      {[
                        { kind: 'notes', label: 'Page notes', list: g.notes },
                        { kind: 'pins', label: 'Pins', list: g.pinned },
                      ].map(
                        part =>
                          part.list.length > 0 && (
                            <div key={part.kind}>
                              {(part.kind === 'notes' || g.notes.length > 0) && (
                                <h4 className="review-subhead">
                                  {part.kind === 'notes' ? (
                                    <DocumentTextIcon className="h-3 w-3" aria-hidden />
                                  ) : (
                                    <MapPinIcon className="h-3 w-3" aria-hidden />
                                  )}
                                  {part.label}
                                  <span className="review-section-count">· {part.list.length}</span>
                                </h4>
                              )}
                              <ol className="review-thread-list">
                                {part.list.map(t => (
                                  <Thread
                                    key={t.comment.id}
                                    name={name}
                                    thread={t}
                                    number={numbers.get(t.comment.id) ?? null}
                                    list={list}
                                    selected={t.comment.id === selectedId}
                                    hovered={t.comment.id === pinHovered}
                                    unread={unread}
                                    link={threadLink(
                                      reviewUrl(
                                        appOrigin,
                                        name,
                                        `${t.comment.path}${t.comment.anchor?.hash ?? ''}`
                                      ),
                                      t.comment.id
                                    )}
                                    onSelect={() => select(t.comment.id)}
                                    onHover={on => hoverPin(on ? t.comment.id : null)}
                                    config={config}
                                    me={email}
                                    unreached={unreached}
                                  />
                                ))}
                              </ol>
                            </div>
                          )
                      )}
                    </section>
                  ))
                )}
              </>
            )}
          </div>
        </aside>
      </div>
      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  )
}

/** The root font size in CSS px, for the panel's limits in rem. */
function useRootFontSize(): number {
  const [rem] = useState(() => {
    const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    return Number.isFinite(size) && size > 0 ? size : 16
  })
  return rem
}

/**
 * Who has the review open: a row of overlapping circles (picture or initials, in their colour),
 * you first, one per person however many tabs; people on other pages dimmed; past five, a "+N"
 * that lists everyone. Circles emerge as people arrive and shrink away as they leave.
 */
function Presence({ live, at }: { live: Live; at: FrameLocation }) {
  const { you, peers } = live
  const circles = useMemo(
    () => (you ? presenceCircles({ you, peers }, at) : { shown: [], more: [] }),
    [you, peers, at]
  )
  const [drawn, setDrawn] = useState<ShownCircle[]>([])
  const [listing, setListing] = useState(false)
  useEffect(() => setDrawn(d => reconcileCircles(d, circles.shown)), [circles.shown])
  // Drop leaving circles even if their animation never reports its end (a hidden tab).
  const leaving = drawn.some(d => d.phase === 'exit')
  useEffect(() => {
    if (!leaving) return
    const t = setTimeout(() => setDrawn(d => d.filter(x => x.phase !== 'exit')), 1000)
    return () => clearTimeout(t)
  }, [leaving])

  const everyone = [...circles.shown, ...circles.more]
  return (
    <div className="review-presence ms-auto">
      <p className="sr-only" aria-live="polite">
        {live.announcement}
      </p>
      <ul className="flex items-center" aria-label="Reviewing now">
        {drawn.map(d => (
          <li
            key={d.circle.key}
            className={`review-avatar-slot is-${d.phase}`}
            style={{ '--delay': `${d.delay}ms`, '--peer': d.circle.colour } as CSSProperties}
            onAnimationEnd={e => {
              if (d.phase === 'exit' && e.target === e.currentTarget) {
                setDrawn(x => dropExited(x, d.circle.key))
              }
            }}
          >
            <Avatar circle={d.circle} />
          </li>
        ))}
        {circles.more.length > 0 && (
          <li className="review-avatar-slot relative">
            <button
              type="button"
              className="review-avatar review-avatar-more"
              aria-expanded={listing}
              aria-label={`${circles.more.length} more: show everyone`}
              title="Everyone reviewing"
              onClick={() => setListing(l => !l)}
              onFocus={() => setListing(true)}
              onBlur={() => setListing(false)}
            >
              +{circles.more.length}
            </button>
            {listing && (
              <ul className="review-presence-list surface-panel">
                {everyone.map(c => (
                  <li key={c.key} className="flex items-center gap-2">
                    <span
                      className="review-presence-dot"
                      style={{ backgroundColor: c.colour }}
                      aria-hidden
                    />
                    {circleLabel(c)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        )}
      </ul>
    </div>
  )
}

const circleLabel = (c: PresenceCircle) =>
  `${c.name}${c.you ? ' (you)' : ''}${c.page ? ` · on ${c.page}` : ''}`

function Avatar({ circle }: { circle: PresenceCircle }) {
  const [broken, setBroken] = useState(false)
  const label = circleLabel(circle)
  const picture = circle.picture && !broken ? circle.picture : null
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`review-avatar ${circle.here ? '' : 'is-away'} ${picture ? 'has-picture' : ''}`}
      style={{ backgroundColor: circle.colour }}
    >
      {picture ? (
        <img src={picture} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
      ) : (
        initials(circle.name)
      )}
    </span>
  )
}
