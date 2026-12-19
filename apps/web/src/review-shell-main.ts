/**
 * The review shell (vite.review-shell.config.ts → dist-review/review-shell.html), served on every
 * sites host as /_fling/review.html. The review page (app origin) frames it; it frames the site,
 * on the site's own origin, so it can see what the review page can't and report it over the review
 * bridge (@fling/shared/review-bridge):
 *
 * - where the frame is: path, hash route and title, on every load, hash change, history step and
 *   SPA pushState/replaceState (wrapped again on every load, since each load is a new window);
 * - it keeps the frame on the site: a link or form to another origin does nothing and is reported
 *   (`blocked`; the page offers to open it in a new tab, on the reviewer's own click), same-origin
 *   `_top`/`_parent` links stay in the frame, and a load it cannot read (another origin) or of the
 *   shell itself is undone when the reviewer caused it; a page that sends the frame off the site by
 *   itself (a redirect) is not loaded again, which would only redirect again: an off-site meta
 *   refresh is cancelled as the page loads, so the page stays, and any other redirect leaves the
 *   frame blank; either way the page hears where it was going (`leftSite`);
 * - pins: placed on a click (the element under it, as an anchor) or a drag (a box, on the
 *   element that holds it), in comment mode or with Alt held, drawn where their anchors resolve now, following scroll, resizes and
 *   DOM changes; the selected one also outlines its area or highlights its quoted text; clicking
 *   one tells the page, and so does the pointer going over one (`pinHovered`), while the page
 *   names the pin whose thread the pointer is over in the panel (`hoverPin`); chips at the top and
 *   bottom edges count the pins scrolled out of view, and a click on one scrolls to the nearest;
 * - the pin the page marks adjustable (the new comment's, or a selected thread of the reviewer's
 *   own; never one on quoted text): dragging it moves it, its box's corner handles resize it,
 *   arrow keys move it (Alt: resize), drawn live and reported once it lets go (`pinAdjusted`),
 *   with its anchor made afresh as when it was placed;
 * - review mode's shortcut keys pressed in the page (lib/review-shortcuts.ts), unless the reviewer
 *   is typing, forwarded to the page (`shortcut`) without taking them from the site;
 * - text the reviewer selects in the page, as an anchor with its quote (`textSelected`; the page
 *   decides whether it becomes the new comment's pin);
 * - this reviewer's pointer, as an anchor, and other reviewers' pointers, drawn like pins;
 * - suggested edits (`suggestMode`, the `suggestEdits` capability): on the page the review page
 *   names, it reads the page's file from its own origin, finds the blocks that take suggestions
 *   (@fling/doc's editor, against the file, so nothing the page's script drew takes one), lays the
 *   suggestions it is sent over them, and while suggesting makes a clicked block editable with the
 *   editor's toolbar; each settled change goes to the page (`suggestCommit`, `suggestRevert`),
 *   which sends it to the API. Links don't navigate and selections pin nothing while suggesting;
 *   pointers still go to the room. Another page, or the mode turned off, puts the page back as
 *   published (lib/suggest-frame.ts);
 * - suggesting with others (`peersSuggesting`, from the live room): on that page it draws the
 *   others suggesting in its blocks (@fling/doc's presence: an outline and name in their colour,
 *   their caret or selection), says which block the reviewer is in and where their caret is
 *   (`suggestPresence`, throttled), and before the reviewer enters a block someone else is in,
 *   asks (the advisory lock: Cancel, or Suggest anyway);
 * - a view, once for each load of the frame whose page carries the view beacon (`countsView`): the
 *   page's own beacon does not post in a frame of its own site, so the shell posts SITE_SEEN_PATH
 *   for it, the same request from the same host, through the same routing decision and access
 *   checks. A navigation inside the frame is a new load and counts again; an SPA's is not.
 *
 * In preview mode (`?mode=preview`, `previewShellUrl`: the site page's live preview) it does none
 * of that, and counts no views: it frames the home page with its scrollbar hidden, keeps the frame on the site, and when
 * the page asks (`capture`, naming the site's current version) draws a thumbnail of it
 * (preview-capture.ts, loaded only then) and sends it back (`captured`, or `captureFailed`). It
 * only draws a page it knows to be of that version (lib/preview-version.ts): while the sites host
 * still serves an older one, it says `stale` and draws nothing.
 *
 * It trusts only messages from the app origin its `fling-app-origin` meta names, and talks only to
 * that origin. It holds no data: everything it draws, the page sends. Opened on its own (not in a
 * frame) it goes to the page it was asked to frame.
 */
import {
  type Analysis,
  analyse,
  type Block,
  caretIn,
  createPresence,
  EDITABLE,
  type Laid,
  overlay as laySuggestions,
  type Presence,
  settle,
  startSuggesting,
  unmarkSuggested,
} from '@fling/doc/html/editor'
import { normalizeCommentPath } from '@fling/shared/comments'
import {
  type BridgeCursor,
  type BridgePeerSuggesting,
  type BridgePin,
  type BridgeSuggestion,
  CAPTURE_STALE,
  isPreviewMode,
  type PageMessage,
  PageMessageSchema,
  SELECTED_TEXT_MAX,
  shellMessage,
} from '@fling/shared/review-bridge'
import { LIVE_CARET_SEND_MS, LIVE_CURSOR_INTERVAL_MS } from '@fling/shared/review-live'
import { SITE_SEEN_PATH } from '@fling/shared/route-keys'
import { notFoundAppOrigin } from './lib/app-origin'
import { frameAt, type Loaded, loadAtVersion, servedVersion } from './lib/preview-version'
import {
  adjustBox,
  anchorFor,
  type Box,
  buildSelector,
  countsView,
  framedPath,
  type Grip,
  holdsBox,
  leavesSite,
  locateQuote,
  nudge,
  offscreenPins,
  refreshTarget,
  resolveAnchor,
  type Viewport,
} from './lib/review-shell'
import { isTyping, SHORTCUT_KEYS } from './lib/review-shortcuts'
import {
  commitFor,
  elementAtChain,
  layChanges,
  layKey,
  peerIn,
  refusalCounts,
  relatedKeys,
} from './lib/suggest-frame'
import './review-shell.css'

const origin = window.location.origin
const appOrigin = notFoundAppOrigin(
  document.querySelector('meta[name="fling-app-origin"]')?.getAttribute('content'),
  window.location
)
const start = framedPath(new URLSearchParams(window.location.search).get('path'), origin)
const preview = isPreviewMode(window.location.search)

const frame = document.getElementById('site') as HTMLIFrameElement
const overlay = document.getElementById('overlay') as HTMLDivElement
const placer = document.getElementById('placer') as HTMLButtonElement
const marquee = document.getElementById('marquee') as HTMLDivElement

let pins: BridgePin[] = []
let cursors: BridgeCursor[] = []
let placing = false
let lastGood = start
// Whether the reviewer did anything (a key, a press, a page's `navigate`) since the frame's page
// loaded: a load off the site without that is the page redirecting itself.
let actedSinceLoad = false
// The frame left the site by itself and was not loaded again, until the page's next `navigate`.
let stopped = false
// Where the frame's page sends it off the site (a meta refresh), and whether the page heard so.
let leaving: string | null = null
let toldLeaving = false
const acted = () => {
  actedSinceLoad = true
}
let pendingFocus: string | null = null
let hovered: string | null = null
const pinEls = new Map<string, HTMLButtonElement>()
const areaEls = new Map<string, HTMLDivElement>()
const cursorEls = new Map<string, HTMLDivElement>()

const post = (m: Parameters<typeof shellMessage>[0]) =>
  window.parent.postMessage(shellMessage(m), appOrigin)

/** The framed site's window, when it is on this origin and is not the shell; else null. */
function site(): Window | null {
  try {
    const win = frame.contentWindow
    if (!win || win.location.origin !== origin) return null
    if (win.location.pathname === window.location.pathname) return null
    return win.document ? win : null
  } catch {
    return null
  }
}

const viewOf = (win: Window): Viewport => ({
  width: win.innerWidth,
  height: win.innerHeight,
  scrollX: win.scrollX,
  scrollY: win.scrollY,
})

function boxOf(el: Element): Box {
  const r = el.getBoundingClientRect()
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

function finder(doc: Document) {
  return (selector: string): Box | null => {
    try {
      const el = doc.querySelector(selector)
      return el ? boxOf(el) : null
    } catch {
      return null
    }
  }
}

function unique(doc: Document) {
  return (selector: string) => {
    try {
      return doc.querySelectorAll(selector).length === 1
    } catch {
      return false
    }
  }
}

/** The boxes of `quote`'s lines inside the element `selector` finds; null when it isn't there. */
function quoteFinder(doc: Document) {
  return (selector: string, quote: string): Box[] | null => {
    let root: Element | null
    try {
      root = doc.querySelector(selector)
    } catch {
      return null
    }
    if (!root) return null
    const nodes: Text[] = []
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text)
    const found = locateQuote(
      nodes.map(n => n.data),
      quote
    )
    if (!found) return null
    const range = doc.createRange()
    const [startNode, endNode] = [nodes[found.start[0]], nodes[found.end[0]]]
    if (!startNode || !endNode) return null
    range.setStart(startNode, found.start[1])
    range.setEnd(endNode, found.end[1])
    const rects = [...range.getClientRects()]
      .filter(r => r.width > 0 && r.height > 0)
      .slice(0, 100)
      .map(r => ({ left: r.left, top: r.top, width: r.width, height: r.height }))
    return rects.length ? rects : null
  }
}

/** The element and selector an anchor records, unless it is the document itself. */
function described(doc: Document, el: Element | null) {
  const selector = el && el !== doc.documentElement ? buildSelector(el, unique(doc)) : undefined
  return el && selector ? { selector, box: boxOf(el) } : null
}

/** The anchor for a point in the frame's viewport: the element under it, its box and the view. */
function anchorAt(win: Window, clientX: number, clientY: number) {
  const doc = win.document
  return anchorFor(
    { clientX, clientY },
    viewOf(win),
    win.location.hash,
    described(doc, doc.elementFromPoint(clientX, clientY))
  )
}

/** The anchor for a box drawn in the frame's viewport: on the innermost element that holds it. */
function anchorForBox(win: Window, box: Box) {
  const doc = win.document
  let el = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
  while (el && el !== doc.body && !holdsBox(boxOf(el), box)) el = el.parentElement
  return anchorFor(
    { clientX: box.left, clientY: box.top, width: box.width, height: box.height },
    viewOf(win),
    win.location.hash,
    described(doc, el)
  )
}

/** The anchor for the text selected in the page, with its quote; null when nothing is. */
function selectionAnchor(win: Window) {
  const selection = win.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const quote = selection.toString()
  if (!quote.trim()) return null
  const range = selection.getRangeAt(0)
  const r = range.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return null
  const common = range.commonAncestorContainer
  const el = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement
  return anchorFor(
    { clientX: r.left, clientY: r.top, width: r.width, height: r.height },
    viewOf(win),
    win.location.hash,
    described(win.document, el),
    quote
  )
}

// --- location and confinement ---------------------------------------------------------------

/** The frame's page as the review page names pages (normalizeCommentPath). */
const pagePath = (win: Window) =>
  normalizeCommentPath(`${win.location.pathname}${win.location.search}`) ?? '/'

function report() {
  const win = site()
  if (!win) return
  const loc = win.location
  lastGood = `${loc.pathname}${loc.search}${loc.hash}`
  post({
    type: 'location',
    path: pagePath(win),
    hash: loc.hash.slice(0, 1024),
    title: win.document.title.slice(0, 300),
  })
  scheduleDraw()
}

function onClick(e: MouseEvent) {
  if (altDrag || (e.altKey && e.button === 0)) {
    e.preventDefault()
    e.stopPropagation()
    return
  }
  // While suggesting, a click on a link places the caret (the editor stops it), off-site or not.
  if (suggesting()) return
  const target = e.target as Element | null
  const link = target?.closest?.('a[href], area[href]')
  if (!link || e.defaultPrevented) return
  let href: string
  try {
    href = new URL(link.getAttribute('href') ?? '', link.ownerDocument.baseURI).href
  } catch {
    return
  }
  if (leavesSite(href, origin)) {
    e.preventDefault()
    post({ type: 'blocked', href: href.slice(0, 2048) })
    return
  }
  const where = (link.getAttribute('target') ?? '').toLowerCase()
  if (where === '_top' || where === '_parent') {
    e.preventDefault()
    site()?.location.assign(href)
  }
}

function onSubmit(e: SubmitEvent) {
  const form = e.target as HTMLFormElement
  const action = e.submitter?.getAttribute('formaction') || form.action
  if (leavesSite(action, origin)) {
    e.preventDefault()
    post({ type: 'blocked', href: action.slice(0, 2048) })
  }
}

// --- Alt: a pin without comment mode ------------------------------------------------------------

/**
 * Alt (Option) with a mouse places a pin straight from the page: a click a spot, a drag a box,
 * as in comment mode. The site sees none of it, so an Alt-click on a link neither follows nor
 * downloads it, and the drag selects no text. The page ignores a pin from a reviewer who may not
 * comment.
 */
let altDrag = false

function onAltPointerDown(e: PointerEvent) {
  if (!e.altKey || e.button !== 0 || e.pointerType !== 'mouse' || placing) return
  e.preventDefault()
  e.stopPropagation()
  const doc = (e.target as Node).ownerDocument
  if (!doc) return
  altDrag = true
  dragFrom = { x: e.clientX, y: e.clientY }
  const move = (m: PointerEvent) => drawMarquee(m)
  const up = (u: PointerEvent) => {
    doc.removeEventListener('pointermove', move, true)
    doc.removeEventListener('pointerup', up, true)
    const box = dragBox(u)
    dragFrom = null
    marquee.hidden = true
    placeAt(u, box)
    // The click that follows this pointerup is still Alt's: onClick swallows it.
    setTimeout(() => {
      altDrag = false
    })
  }
  doc.addEventListener('pointermove', move, true)
  doc.addEventListener('pointerup', up, true)
}

function onAltMouseDown(e: MouseEvent) {
  if (e.altKey && e.button === 0) e.preventDefault()
}

// --- selecting text -----------------------------------------------------------------------------

let lastQuote = ''
let selectionTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Report a finished text selection, once per selection: after the pointer or a key lets go, or,
 * for a touch selection (made and adjusted with handles, with no pointerup), once it has settled.
 */
function checkSelection(settle = 50) {
  clearTimeout(selectionTimer)
  selectionTimer = setTimeout(() => {
    const win = site()
    if (!win || placing || suggesting()) return
    const anchor = selectionAnchor(win)
    const key = anchor ? `${anchor.selector}|${anchor.quote}|${anchor.docX},${anchor.docY}` : ''
    if (key === lastQuote) return
    lastQuote = key
    if (anchor) {
      const text = win.getSelection()?.toString().slice(0, SELECTED_TEXT_MAX)
      post({ type: 'textSelected', anchor, ...(text ? { text } : {}) })
    }
  }, settle)
}

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') {
    // The page's shortcuts work with the frame focused too; the site still gets the key.
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.defaultPrevented) return
    if (!SHORTCUT_KEYS.includes(e.key) || isTyping(e.target)) return
    post({ type: 'shortcut', key: e.key })
    return
  }
  if (placing) {
    setPlacing(false)
    post({ type: 'pinCancelled' })
    return
  }
  // Esc in a block being suggested on ends that block (the editor's), nothing more.
  if (suggesting() && isTyping(e.target)) return
  clearSelection()
  post({ type: 'escape' })
}

/** Unselect the text selected in the page, which then counts as a new selection if made again. */
function clearSelection() {
  site()?.getSelection()?.removeAllRanges()
  clearTimeout(selectionTimer)
  lastQuote = ''
}

/** Hook into a freshly loaded page of the site. */
function attach(win: Window) {
  const doc = win.document
  const history = win.history
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method]
    history[method] = function (this: History, ...args: Parameters<History['pushState']>) {
      original.apply(this, args)
      report()
    }
  }
  win.addEventListener('hashchange', report)
  win.addEventListener('popstate', report)
  win.addEventListener('scroll', scheduleDraw, { passive: true })
  win.addEventListener('resize', scheduleDraw)
  doc.addEventListener('pointerdown', onAltPointerDown, true)
  doc.addEventListener('mousedown', onAltMouseDown, true)
  doc.addEventListener('click', onClick, true)
  doc.addEventListener('submit', onSubmit, true)
  doc.addEventListener('keydown', onKey)
  doc.addEventListener('keydown', acted, true)
  doc.addEventListener('pointerdown', acted, true)
  doc.addEventListener('pointerup', () => checkSelection())
  doc.addEventListener('keyup', () => checkSelection())
  doc.addEventListener('selectionchange', () => checkSelection(600))
  doc.addEventListener('pointermove', e => trackCursor(e.clientX, e.clientY), { passive: true })
  doc.documentElement.addEventListener('pointerleave', () => trackCursor(null))
  const RO = (win as unknown as typeof globalThis).ResizeObserver
  const MO = (win as unknown as typeof globalThis).MutationObserver
  if (RO) new RO(scheduleDraw).observe(doc.documentElement)
  if (MO) {
    new MO(scheduleDraw).observe(doc.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
  }
}

frame.addEventListener('load', () => {
  if (stopped) return
  const win = site()
  if (!win) {
    // Another origin (or the shell itself) got into the frame. When the reviewer did that (a
    // script behind a button), go back to the last page of the site. When nobody did, the page
    // redirected itself, and loading it again would only redirect again, for ever: stop.
    if (actedSinceLoad) {
      actedSinceLoad = false
      frame.src = lastGood
      return
    }
    stopped = true
    frame.src = 'about:blank'
    if (!toldLeaving) post({ type: 'leftSite', href: leaving })
    return
  }
  actedSinceLoad = false
  toldLeaving = false
  leaving = cancelLeavingRefresh(win)
  if (leaving) {
    toldLeaving = true
    post({ type: 'leftSite', href: leaving })
  }
  if (preview) {
    // A picture of the page, not a window onto it: no scrollbar.
    win.document.documentElement.style.scrollbarWidth = 'none'
    loadedNext?.(win)
    loadedNext = null
    return
  }
  attach(win)
  report()
  void applySuggest().then(focusBlock)
  if (countsView(preview, win.document.scripts)) {
    try {
      navigator.sendBeacon(SITE_SEEN_PATH)
    } catch {}
  }
})

/**
 * Cancel the page's meta refresh when it would send the frame off the site, so the page stays in
 * the frame; where it was going, else null. Stopping the window cancels a refresh not yet due.
 */
function cancelLeavingRefresh(win: Window): string | null {
  for (const meta of win.document.querySelectorAll('meta[http-equiv="refresh" i]')) {
    const target = refreshTarget(meta.getAttribute('content'), win.location.href)
    if (target && leavesSite(target, origin)) {
      win.stop()
      return target.slice(0, 2048)
    }
  }
  return null
}

// --- suggested edits ----------------------------------------------------------------------------

/** The block a suggestion picked in the panel is on, to show once the frame is on its page. */
let pendingBlock: { path: string; chain: [string, number][] } | null = null

/** Scroll the picked suggestion's block into view and flash it; kept until its page is loaded. */
function focusBlock() {
  const win = site()
  if (!pendingBlock || !win || pagePath(win) !== pendingBlock.path) return
  const el = elementAtChain(win.document.body, pendingBlock.chain) as HTMLElement | null
  pendingBlock = null
  if (!el) return
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  el.animate(
    [
      { outline: '3px solid rgb(245 158 11 / 0.9)', outlineOffset: '4px' },
      { outline: '3px solid rgb(245 158 11 / 0)', outlineOffset: '10px' },
    ],
    { duration: 900, iterations: 2, easing: 'ease-out' }
  )
}

/**
 * What the review page last asked for, and what the shell has on the frame's page: the file it
 * read, the analysis of the page against it, the suggestions laid over it (by block), the
 * editor's stop while suggesting, and the block being typed in, which nothing laid replaces.
 */
let suggestMode: Extract<PageMessage, { type: 'suggestMode' }> | null = null
let suggestState: {
  win: Window
  file: string
  source: string
  analysis: Analysis
  laid: Map<string, BridgeSuggestion>
  stop: (() => void) | null
  active: string | null
  /** the block being typed in, for the caret sent to the room */
  activeBlock: Block | null
  /** others suggesting, drawn on the page */
  presence: Presence
} | null = null
/** The others suggesting now, on any page (`peersSuggesting`). */
let peersSuggesting: BridgePeerSuggesting[] = []
/** Bumped by every start and end: a file still being read for an older one is dropped. */
let suggestRun = 0

const suggesting = () => suggestState?.stop != null

/** The page's file as its own origin serves it, the bytes the analysis compares the page with. */
async function readSource(win: Window): Promise<string> {
  const res = await fetch(`${win.location.pathname}${win.location.search}`, {
    cache: 'no-store',
    credentials: 'same-origin',
  })
  if (!res.ok) throw new Error(`status ${res.status}`)
  return res.text()
}

/** Bring the frame's page in line with `suggestMode`: start, stop, and lay what it holds. */
async function applySuggest() {
  const win = site()
  const mode = suggestMode
  if (!win || !mode?.file || !(mode.on || mode.show) || pagePath(win) !== mode.path) {
    endSuggest()
    return
  }
  const file = mode.file
  if (!suggestState || suggestState.win !== win || suggestState.file !== file) {
    endSuggest()
    const run = ++suggestRun
    let source: string
    try {
      source = await readSource(win)
    } catch {
      if (run === suggestRun) {
        post({
          type: 'suggestAnalysis',
          file,
          editable: 0,
          refused: [],
          problem: 'Could not read this page’s file, so nothing on it takes suggestions.',
        })
      }
      return
    }
    if (run !== suggestRun || site() !== win) return
    const analysis = analyse(win.document, source)
    suggestState = {
      win,
      file,
      source,
      analysis,
      laid: new Map(),
      stop: null,
      active: null,
      activeBlock: null,
      presence: createPresence(win.document),
    }
    post({
      type: 'suggestAnalysis',
      file,
      editable: analysis.editable.size,
      refused: refusalCounts(analysis.refused),
    })
  }
  const st = suggestState
  const now = suggestMode
  if (!now) return
  if (now.on && !st.stop) st.stop = startEditing(st)
  if (!now.on && st.stop) {
    st.stop()
    st.stop = null
    st.active = null
  }
  relay(st)
}

/** The element of a block (or a table) by its key, on the page now. */
const elementOf = (st: NonNullable<typeof suggestState>, key: string) =>
  st.analysis.editable.get(key)?.el ?? st.analysis.tables.get(key)?.el ?? null

/** Draw the others suggesting in this page's blocks. */
function drawPeers(st: NonNullable<typeof suggestState>) {
  st.presence.draw(
    peersSuggesting.flatMap(p => {
      const el = p.file === st.file ? elementOf(st, p.block) : null
      if (!el) return []
      const caret = p.caret?.block === p.block ? p.caret : null
      return [{ id: p.id, name: p.name, colour: p.colour, el, caret }]
    })
  )
}

// This reviewer's caret in the block they are typing in, at most every LIVE_CARET_SEND_MS.
let caretSent = 0
let caretTimer: ReturnType<typeof setTimeout> | undefined

function presenceNow(st: NonNullable<typeof suggestState>) {
  const b = st.activeBlock
  const at = b ? caretIn(b.el, st.win.document.getSelection()) : null
  post({
    type: 'suggestPresence',
    file: st.file,
    block: b?.key ?? null,
    caret: b && at ? { block: b.key, ...at } : null,
  })
}

function sendCaret() {
  caretTimer = undefined
  caretSent = Date.now()
  const st = suggestState
  if (st?.activeBlock) presenceNow(st)
}

function onSuggestSelection() {
  if (!suggestState?.activeBlock || caretTimer) return
  const wait = LIVE_CARET_SEND_MS - (Date.now() - caretSent)
  if (wait <= 0) sendCaret()
  else caretTimer = setTimeout(sendCaret, wait)
}

function startEditing(st: NonNullable<typeof suggestState>) {
  const doc = st.win.document
  doc.addEventListener('selectionchange', onSuggestSelection)
  const stop = startSuggesting(doc, st.analysis, {
    onCommit(block, html) {
      if (suggestState !== st) return
      if (html === null) {
        st.laid.delete(block.key)
        post({ type: 'suggestRevert', file: st.file, blockKey: block.key })
        return
      }
      void commitFor(st.source, st.file, block, html).then(body => {
        if (body) post({ type: 'suggestCommit', ...body })
      })
    },
    onActivate(block) {
      st.active = block?.key ?? null
      st.activeBlock = block
      clearTimeout(caretTimer)
      caretTimer = undefined
      caretSent = Date.now()
      presenceNow(st)
      // What arrived while the block was being typed in is laid once it is left.
      if (!block && suggestState === st) relay(st)
    },
    async confirmEnter(block) {
      // The advisory lock: someone else is in this block (or its table).
      const peer = peerIn(peersSuggesting, st.file, block.key)
      return !peer || st.presence.ask(block.el, peer.name)
    },
  })
  return () => {
    doc.removeEventListener('selectionchange', onSuggestSelection)
    stop()
  }
}

/** Whether a laid suggestion's block holds, or is held by, the block being typed in. */
const nearActive = (st: NonNullable<typeof suggestState>, key: string) =>
  st.active !== null && relatedKeys(key, st.active)

/** Lay what the page last sent (nothing, while Show suggestions is off), leaving the active block. */
function relay(st: NonNullable<typeof suggestState>) {
  const next = suggestMode?.show ? suggestMode.suggestions : []
  const { restore, lay } = layChanges(st.laid, next)
  for (const key of restore) {
    if (nearActive(st, key)) continue
    putBack(st, key)
    st.laid.delete(key)
  }
  const laying = lay.filter(s => !nearActive(st, layKey(s)))
  laySuggestions(st.analysis, laying as Laid[])
  for (const s of laying) st.laid.set(layKey(s), s)
  if (st.stop) for (const b of st.analysis.editable.values()) b.el.setAttribute(EDITABLE, '')
  // a laid suggestion may have swapped a block's element, or moved the others'
  drawPeers(st)
}

/** Put a block (or a table) back as published, taking its suggestion's mark off. */
function putBack(st: NonNullable<typeof suggestState>, key: string) {
  const t = st.laid.get(key)?.table ? st.analysis.tables.get(key) : undefined
  if (t) {
    t.el.innerHTML = t.publishedInner
    unmarkSuggested(t.el)
    settle(st.analysis, t)
    return
  }
  const b = st.analysis.editable.get(key)
  if (!b) return
  if (b.kind === 'outer') {
    const tpl = st.win.document.createElement('template')
    tpl.innerHTML = b.publishedOuter
    const n = tpl.content.firstElementChild as HTMLElement | null
    if (n) {
      b.el.replaceWith(n)
      b.el = n
      b.kind = 'inner'
    }
  } else b.el.innerHTML = b.publishedInner
  unmarkSuggested(b.el)
}

/** Stop suggesting and put the page back as published, when it is still in the frame. */
function endSuggest() {
  suggestRun++
  const st = suggestState
  suggestState = null
  if (!st) return
  try {
    st.stop?.()
    st.presence.remove()
    if (site() === st.win) for (const key of st.laid.keys()) putBack(st, key)
  } catch {
    // The page went with its window: there is nothing left to put back.
  }
  // Gone with its window before the editor could say so: the room hears the reviewer left the block.
  if (st.active) post({ type: 'suggestPresence', file: st.file, block: null, caret: null })
}

// --- preview mode: a thumbnail ------------------------------------------------------------------

let loadedNext: ((win: Window) => void) | null = null

/** Load the home page in the frame; the window once it has loaded. */
function loadHome(): Promise<Window> {
  return new Promise<Window>(resolve => {
    loadedNext = resolve
    frame.src = start
  })
}

/** The frame's latest load of the home page, with the version it shows when that is known. */
let current: Promise<Loaded<Window>> | null = null
const reloadHome = () => {
  current = loadAtVersion(servedVersion, loadHome)
  return current
}

async function capture(versionId: string) {
  try {
    const at = await frameAt(versionId, await (current ?? reloadHome()), servedVersion, reloadHome)
    if (!('win' in at)) {
      post({ type: 'captureFailed', reason: CAPTURE_STALE })
      return
    }
    const { captureThumbnail } = await import('./preview-capture')
    post({ type: 'captured', png: await captureThumbnail(at.win), versionId })
  } catch (err) {
    post({ type: 'captureFailed', reason: String((err as Error)?.message ?? err).slice(0, 300) })
  }
}

// --- pins and cursors ---------------------------------------------------------------------------

let drawQueued = false
function scheduleDraw() {
  suggestState?.presence.refresh()
  if (drawQueued) return
  drawQueued = true
  requestAnimationFrame(() => {
    drawQueued = false
    draw()
  })
}

function place(el: HTMLElement, x: number, y: number, view: Viewport) {
  const off = x < -32 || y < -32 || x > view.width + 32 || y > view.height + 32
  el.hidden = off
  // Left and top, not a transform: a hovered pin's `scale` would multiply a transform's offset.
  el.style.left = `${Math.round(x)}px`
  el.style.top = `${Math.round(y)}px`
}

/** Outline a pin's area (a drawn box, or one box per line of quoted text); none: remove it. */
function drawArea(pin: BridgePin, rects: Box[] | undefined) {
  let el = areaEls.get(pin.id)
  if (!rects?.length) {
    el?.remove()
    areaEls.delete(pin.id)
    return
  }
  if (!el) {
    el = document.createElement('div')
    overlay.prepend(el)
    areaEls.set(pin.id, el)
  }
  el.className = `area ${pin.anchor.quote ? 'quote' : 'box'}`
  el.classList.toggle('resolved', pin.resolved)
  while (el.children.length > rects.length) el.lastElementChild?.remove()
  while (el.children.length < rects.length) el.append(document.createElement('i'))
  rects.forEach((r, i) => {
    const part = el.children[i] as HTMLElement
    part.style.transform = `translate(${Math.round(r.left)}px, ${Math.round(r.top)}px)`
    part.style.width = `${Math.round(r.width)}px`
    part.style.height = `${Math.round(r.height)}px`
  })
}

function draw() {
  const win = site()
  if (!win) {
    for (const el of [...pinEls.values(), ...areaEls.values(), ...cursorEls.values()]) {
      el.hidden = true
    }
    drawGrips(null)
    drawEdges(null)
    return
  }
  const view = viewOf(win)
  const find = finder(win.document)
  const findQuote = quoteFinder(win.document)
  for (const el of areaEls.values()) el.hidden = false

  const seen = new Set<string>()
  const points: { id: string; y: number; inDocument: boolean }[] = []
  let gripsAt: Box | null = null
  for (const pin of pins) {
    seen.add(pin.id)
    let el = pinEls.get(pin.id)
    if (!el) {
      el = document.createElement('button')
      el.type = 'button'
      el.className = 'pin'
      const id = pin.id
      const button = el
      el.addEventListener('click', () => {
        if (dragged) dragged = false
        else post({ type: 'pinClicked', id })
      })
      el.addEventListener('pointerdown', e => {
        if (adjustable()?.id === id) startAdjust(e, 'move', button)
      })
      el.addEventListener('mousedown', e => {
        if (adjustable()?.id === id) keepFocus(e)
      })
      el.addEventListener('keydown', e => {
        if (adjustable()?.id === id) adjustByKey(e)
      })
      el.addEventListener('pointerenter', () => post({ type: 'pinHovered', id }))
      el.addEventListener('pointerleave', () => post({ type: 'pinHovered', id: null }))
      overlay.append(el)
      pinEls.set(pin.id, el)
    }
    el.textContent = String(pin.n)
    el.classList.toggle('selected', pin.selected)
    el.classList.toggle('resolved', pin.resolved)
    el.classList.toggle('hovered', pin.id === hovered)
    el.setAttribute('aria-label', `Comment ${pin.n}`)
    const at = whereIs(pin, view, find, findQuote)
    const canAdjust = pin.id === adjustable()?.id
    el.classList.toggle('adjustable', canAdjust)
    place(el, at.x, at.y, view)
    points.push({ id: pin.id, y: at.y, inDocument: at.inDocument })
    // Only the selected pin shows its area: a page full of boxes and highlights hides the site.
    drawArea(pin, pin.selected ? at.rects : undefined)
    if (canAdjust) gripsAt = at.rects?.[0] ?? null
  }
  drawGrips(gripsAt)
  for (const [id, el] of pinEls) {
    if (!seen.has(id)) {
      el.remove()
      pinEls.delete(id)
    }
  }
  for (const [id, el] of areaEls) {
    if (!seen.has(id)) {
      el.remove()
      areaEls.delete(id)
    }
  }
  drawEdges(offscreenPins(points, view.height))

  seen.clear()
  for (const cursor of cursors) {
    seen.add(cursor.id)
    let el = cursorEls.get(cursor.id)
    const fresh = !el
    if (!el) {
      // A pointer that just appeared materialises: a ripple of their colour where it lands and
      // the name sliding in (styles: .cursor.enter).
      el = document.createElement('div')
      el.className = 'cursor enter'
      el.innerHTML =
        '<i class="ripple"></i><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1l5.5 14 2-5.5 5.5-2z" fill="currentColor" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/></svg><span></span>'
      cursorEls.set(cursor.id, el)
    }
    const label = el.querySelector('span')
    if (label) label.textContent = cursor.name
    if (/^[#\w(). %,/-]+$/.test(cursor.colour)) el.style.setProperty('--c', cursor.colour)
    const at = resolveAnchor(cursor.anchor, view, find)
    place(el, at.x, at.y, view)
    if (fresh) overlay.append(el)
  }
  for (const [id, el] of cursorEls) {
    if (!seen.has(id)) {
      // Gone (off the page, or out of the room): fade out, then go.
      cursorEls.delete(id)
      el.classList.remove('enter')
      el.classList.add('leaving')
      const remove = () => el.remove()
      el.addEventListener('animationend', remove, { once: true })
      setTimeout(remove, 500)
    }
  }
}

// --- adjusting a pin ----------------------------------------------------------------------------

/**
 * The page marks at most one pin adjustable: the new comment's, or a selected thread of the
 * reviewer's own. A drag inside its box moves it and a corner handle resizes it; a spot's pin is
 * dragged by the pin. Arrow keys on the focused box or pin move it (Shift: 1 px; Alt: resize from
 * the bottom-right). It is drawn live from `adjusted` and reported once: when the drag lets go,
 * or when the keys pause. A drag here is the shell's own: the site under it sees nothing, so it
 * places no pin, selects no text and moves no shared pointer.
 */

/** How far the pointer moves, in CSS px, before a press on an adjustable pin becomes a drag. */
const ADJUST_MIN = 3
/** How long the arrow keys pause before the pin's new place is reported. */
const NUDGE_SETTLE_MS = 400

const grips = document.createElement('div')
grips.className = 'grips'
grips.hidden = true
grips.tabIndex = 0
grips.setAttribute('aria-label', 'Comment box: drag to move, drag a corner or Alt+arrows to resize')
for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
  const handle = document.createElement('i')
  handle.dataset.grip = corner
  grips.append(handle)
}
overlay.append(grips)

/** The pin being moved or resized: its box in document px (a spot: no size), until it's reported. */
let adjusted: { id: string; box: Box; spot: boolean } | null = null
let drag: {
  pointerId: number
  grip: Grip
  from: { x: number; y: number }
  start: Box
  moved: boolean
} | null = null
/** A drag just ended on a pin: the click that follows it is not a click on the pin. */
let dragged = false
let nudgeTimer: ReturnType<typeof setTimeout> | undefined

const adjustable = () => pins.find(p => p.adjustable && !p.anchor.quote)

/** Where a pin is drawn now: where it is being dragged to, else where its anchor resolves. */
function whereIs(
  pin: BridgePin,
  view: Viewport,
  find: ReturnType<typeof finder>,
  findQuote: ReturnType<typeof quoteFinder>
) {
  if (adjusted?.id !== pin.id) return resolveAnchor(pin.anchor, view, find, findQuote)
  const { box, spot } = adjusted
  const [x, y] = [box.left - view.scrollX, box.top - view.scrollY]
  return {
    x,
    y,
    inDocument: true,
    rects: spot ? undefined : [{ left: x, top: y, width: box.width, height: box.height }],
  }
}

function drawGrips(rect: Box | null) {
  grips.hidden = !rect
  if (!rect) return
  grips.style.transform = `translate(${Math.round(rect.left)}px, ${Math.round(rect.top)}px)`
  grips.style.width = `${Math.round(rect.width)}px`
  grips.style.height = `${Math.round(rect.height)}px`
}

/** The adjustable pin's box now, in document px (a spot: no size), with the document's bounds. */
function adjustableBox(win: Window) {
  const pin = adjustable()
  if (!pin) return null
  const doc = win.document
  const view = viewOf(win)
  const at = whereIs(pin, view, finder(doc), quoteFinder(doc))
  const r = at.rects?.[0]
  const box = r
    ? { left: r.left + view.scrollX, top: r.top + view.scrollY, width: r.width, height: r.height }
    : { left: at.x + view.scrollX, top: at.y + view.scrollY, width: 0, height: 0 }
  const root = doc.documentElement
  const bounds = {
    left: 0,
    top: 0,
    width: Math.max(root.scrollWidth, view.width),
    height: Math.max(root.scrollHeight, view.height),
  }
  return { id: pin.id, box, spot: !r, bounds }
}

function startAdjust(e: PointerEvent, grip: Grip, target: HTMLElement) {
  const win = site()
  if (e.button !== 0 || placing || drag || !win) return
  const now = adjustableBox(win)
  if (!now || (now.spot && grip !== 'move')) return
  // Not the site's, and not a click on the pin yet.
  e.preventDefault()
  e.stopPropagation()
  clearTimeout(nudgeTimer)
  drag = {
    pointerId: e.pointerId,
    grip,
    from: { x: e.clientX, y: e.clientY },
    start: now.box,
    moved: false,
  }
  adjusted = { id: now.id, box: now.box, spot: now.spot }
  target.setPointerCapture(e.pointerId)
}

function moveAdjust(e: PointerEvent) {
  const win = site()
  if (!drag || e.pointerId !== drag.pointerId || !adjusted || !win) return
  const [dx, dy] = [e.clientX - drag.from.x, e.clientY - drag.from.y]
  if (!drag.moved && Math.abs(dx) < ADJUST_MIN && Math.abs(dy) < ADJUST_MIN) return
  drag.moved = true
  const bounds = adjustableBox(win)?.bounds
  if (!bounds) return
  adjusted = { ...adjusted, box: adjustBox(drag.start, drag.grip, dx, dy, bounds) }
  scheduleDraw()
}

function endAdjust(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.pointerId) return
  const moved = drag.moved
  drag = null
  if (moved) {
    dragged = true
    // A click follows a pointerup only on the element it began on; this one may not come.
    setTimeout(() => {
      dragged = false
    })
    commitAdjust()
  } else {
    adjusted = null
  }
}

function cancelAdjust(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.pointerId) return
  drag = null
  adjusted = null
  scheduleDraw()
}

/**
 * Report where the adjusted pin is now: its anchor made afresh, as when it was placed (the element
 * under a spot, or the one holding a box). The shell draws it there at once; the page's next pins
 * say the same.
 */
function commitAdjust() {
  const win = site()
  const done = adjusted
  adjusted = null
  if (!win || !done) return
  const view = viewOf(win)
  const at = { ...done.box, left: done.box.left - view.scrollX, top: done.box.top - view.scrollY }
  const anchor = done.spot ? anchorAt(win, at.left, at.top) : anchorForBox(win, at)
  pins = pins.map(p => (p.id === done.id ? { ...p, anchor } : p))
  post({ type: 'pinAdjusted', id: done.id, anchor })
  draw()
}

/**
 * A mouse press on the pin leaves focus where it was (the new comment's text, as a rule): dragging
 * the box is no reason to stop typing. The keyboard reaches it with Tab.
 */
function keepFocus(e: MouseEvent) {
  if (e.button === 0) e.preventDefault()
}

function adjustByKey(e: KeyboardEvent) {
  const step = nudge(e)
  const win = site()
  if (!step || drag || !win) return
  const now = adjustableBox(win)
  if (!now || (now.spot && step.grip !== 'move')) return
  // The keys are the pin's: they scroll nothing, and are no review shortcut.
  e.preventDefault()
  e.stopPropagation()
  const box = adjustBox(now.box, step.grip, step.dx, step.dy, now.bounds)
  adjusted = { id: now.id, box, spot: now.spot }
  draw()
  clearTimeout(nudgeTimer)
  nudgeTimer = setTimeout(commitAdjust, NUDGE_SETTLE_MS)
}

grips.addEventListener('pointerdown', e => {
  const grip = (e.target as HTMLElement).dataset.grip as Grip | undefined
  startAdjust(e, grip ?? 'move', grips)
})
grips.addEventListener('keydown', adjustByKey)
grips.addEventListener('mousedown', e => keepFocus(e))
// Captured pointers' events reach their element, and bubble here.
overlay.addEventListener('pointermove', moveAdjust)
overlay.addEventListener('pointerup', endAdjust)
overlay.addEventListener('pointercancel', cancelAdjust)

// --- pins out of view ---------------------------------------------------------------------------

/** The chips at the frame's top and bottom edges: "↑ n" and "↓ n" pins scrolled out of view. */
const edges = {
  above: edgeChip('above', '↑'),
  below: edgeChip('below', '↓'),
}
let edgeTargets: { above: string | null; below: string | null } = { above: null, below: null }

function edgeChip(side: 'above' | 'below', arrow: string) {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = `edge ${side}`
  el.hidden = true
  el.dataset.arrow = arrow
  el.addEventListener('click', () => {
    const id = edgeTargets[side]
    if (id) focusPin(id)
  })
  overlay.append(el)
  return el
}

function drawEdges(off: ReturnType<typeof offscreenPins> | null) {
  edgeTargets = { above: off?.above.nearest ?? null, below: off?.below.nearest ?? null }
  for (const side of ['above', 'below'] as const) {
    const el = edges[side]
    const count = off?.[side].count ?? 0
    el.hidden = count === 0
    el.textContent = `${el.dataset.arrow} ${count}`
    el.title = `${count} ${count === 1 ? 'pin' : 'pins'} ${side}: scroll to the nearest`
    el.setAttribute('aria-label', el.title)
  }
}

/** Scroll a pin into view and pulse it; false when it isn't drawn (yet). */
function focusPin(id: string): boolean {
  const win = site()
  const pin = pins.find(p => p.id === id)
  if (!win || !pin) return false
  const view = viewOf(win)
  const at = resolveAnchor(pin.anchor, view, finder(win.document), quoteFinder(win.document))
  if (at.inDocument && (at.y < 0 || at.y > view.height || at.x < 0 || at.x > view.width)) {
    win.scrollTo({
      left: Math.max(0, view.scrollX + at.x - view.width / 2),
      top: Math.max(0, view.scrollY + at.y - view.height / 2),
      behavior: 'smooth',
    })
  }
  draw()
  const el = pinEls.get(id)
  if (el) {
    el.classList.remove('pulse')
    void el.offsetWidth
    el.classList.add('pulse')
  }
  return true
}

overlay.addEventListener('animationend', e => (e.target as Element).classList.remove('pulse'))

// --- this reviewer's pointer -----------------------------------------------------------------

let lastSent = 0
let cursorTimer: ReturnType<typeof setTimeout> | undefined
let latest: { x: number; y: number } | null = null

function sendCursor() {
  cursorTimer = undefined
  lastSent = Date.now()
  const win = site()
  post({ type: 'cursor', anchor: win && latest ? anchorAt(win, latest.x, latest.y) : null })
}

function trackCursor(x: number | null, y?: number) {
  latest = x === null || y === undefined ? null : { x, y }
  if (cursorTimer) return
  const wait = LIVE_CURSOR_INTERVAL_MS - (Date.now() - lastSent)
  if (wait <= 0) sendCursor()
  else cursorTimer = setTimeout(sendCursor, wait)
}

// --- placing a pin ------------------------------------------------------------------------------

/** How far the pointer moves, in CSS px, before a click becomes a drawn box. */
const DRAG_MIN = 6

let dragFrom: { x: number; y: number } | null = null

function setPlacing(on: boolean) {
  placing = on
  placer.hidden = !on
  dragFrom = null
  marquee.hidden = true
  if (on) placer.focus()
}

function dragBox(e: PointerEvent): Box | null {
  if (!dragFrom) return null
  const box = {
    left: Math.min(dragFrom.x, e.clientX),
    top: Math.min(dragFrom.y, e.clientY),
    width: Math.abs(e.clientX - dragFrom.x),
    height: Math.abs(e.clientY - dragFrom.y),
  }
  return box.width < DRAG_MIN && box.height < DRAG_MIN ? null : box
}

function drawMarquee(e: PointerEvent) {
  const box = dragBox(e)
  marquee.hidden = !box
  if (box) {
    marquee.style.transform = `translate(${Math.round(box.left)}px, ${Math.round(box.top)}px)`
    marquee.style.width = `${Math.round(box.width)}px`
    marquee.style.height = `${Math.round(box.height)}px`
  }
}

function placeAt(e: PointerEvent, box: Box | null) {
  const win = site()
  if (!win) return
  const anchor = box ? anchorForBox(win, box) : anchorAt(win, e.clientX, e.clientY)
  post({ type: 'pinPlaced', anchor })
}

// A click places a spot; a drag draws a box.
placer.addEventListener('pointerdown', e => {
  if (e.button !== 0) return
  dragFrom = { x: e.clientX, y: e.clientY }
  placer.setPointerCapture(e.pointerId)
})
placer.addEventListener(
  'pointermove',
  e => {
    trackCursor(e.clientX, e.clientY)
    drawMarquee(e)
  },
  { passive: true }
)
placer.addEventListener('pointerup', e => {
  if (!dragFrom) return
  const box = dragBox(e)
  setPlacing(false)
  placeAt(e, box)
})
placer.addEventListener('pointercancel', () => {
  dragFrom = null
  marquee.hidden = true
})
document.addEventListener('keydown', onKey)

// --- the page's messages ------------------------------------------------------------------------

window.addEventListener('message', e => {
  if (e.origin !== appOrigin || e.source !== window.parent) return
  const parsed = PageMessageSchema.safeParse(e.data)
  if (!parsed.success) return
  const m = parsed.data
  switch (m.type) {
    case 'navigate': {
      acted()
      stopped = false
      const win = site()
      const to = framedPath(m.path, origin)
      if (win) win.location.assign(to)
      else frame.src = to
      break
    }
    case 'reload':
      site()?.location.reload()
      break
    case 'clearSelection':
      clearSelection()
      break
    case 'placing':
      setPlacing(m.on)
      break
    case 'pins':
      pins = m.pins
      // The pin being adjusted went (posted, cancelled, deselected): so does what was in hand.
      if (adjusted && adjustable()?.id !== adjusted.id) {
        clearTimeout(nudgeTimer)
        adjusted = null
        drag = null
      }
      draw()
      if (pendingFocus && focusPin(pendingFocus)) pendingFocus = null
      break
    case 'focusPin':
      pendingFocus = focusPin(m.id) ? null : m.id
      break
    case 'hoverPin':
      hovered = m.id
      for (const [id, el] of pinEls) el.classList.toggle('hovered', id === hovered)
      break
    case 'cursors':
      cursors = m.cursors
      scheduleDraw()
      break
    case 'capture':
      if (preview) void capture(m.versionId)
      break
    case 'focusSuggestion':
      if (preview) break
      pendingBlock = { path: m.path, chain: m.chain }
      focusBlock()
      break
    case 'suggestMode':
      if (preview) break
      suggestMode = m
      void applySuggest()
      break
    case 'suggestionsChanged':
      if (!suggestMode) break
      suggestMode = { ...suggestMode, suggestions: m.suggestions }
      if (suggestState) relay(suggestState)
      break
    case 'peersSuggesting':
      if (preview) break
      peersSuggesting = m.peers
      if (suggestState) drawPeers(suggestState)
      break
  }
})

if (window.parent === window) {
  window.location.replace(start)
} else if (preview) {
  void reloadHome()
  post({ type: 'ready' })
} else {
  frame.src = start
  post({ type: 'ready' })
}
