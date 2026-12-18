/**
 * The review shell's geometry and rules, with no DOM of its own: which path it may frame, which of
 * its frame's loads count a view, how a spot or an
 * area on a page becomes an anchor (a selector for the element, the spot and size inside that
 * element, the document point and size, the scroll and viewport, selected text), how an anchor
 * becomes a point and area on screen again, and how dragging or arrow keys move and resize a pin. The shell (review-shell-main.ts) feeds it the frame's
 * live elements; tests feed it plain objects.
 */
import { ANCHOR_QUOTE_MAX, ANCHOR_SELECTOR_MAX, type CommentAnchor } from '@fling/shared/comments'
import { REVIEW_SHELL } from '@fling/shared/route-keys'
import { carriesViewBeacon } from '@fling/shared/view-beacon'

/** The parts of an element a selector is built from. */
export interface SelectorNode {
  tagName: string
  id: string
  getAttribute(name: string): string | null
  parentElement: SelectorNode | null
  previousElementSibling: SelectorNode | null
}

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

export interface Viewport {
  /** the frame's viewport, CSS px */
  width: number
  height: number
  scrollX: number
  scrollY: number
}

const SIMPLE_IDENT = /^-?[A-Za-z_][\w-]*$/

const quoted = (value: string) => `"${value.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\a ')}"`

function nthOfType(node: SelectorNode): string {
  const tag = node.tagName.toLowerCase()
  let n = 1
  for (let s = node.previousElementSibling; s; s = s.previousElementSibling) {
    if (s.tagName === node.tagName) n++
  }
  return `${tag}:nth-of-type(${n})`
}

/**
 * A CSS selector for `node` that survives other reviewers' screens: the nearest ancestor (or the
 * node) with an id, else one with a `data-testid`, when it names one element in the document
 * (`unique`); below it, an `nth-of-type` chain. Undefined when it would be longer than an anchor
 * may hold.
 */
export function buildSelector(
  node: SelectorNode,
  unique: (selector: string) => boolean
): string | undefined {
  const parts: string[] = []
  for (let cur: SelectorNode | null = node; cur; cur = cur.parentElement) {
    const tag = cur.tagName.toLowerCase()
    if (tag === 'html') break
    if (tag === 'body') {
      parts.unshift('body')
      break
    }
    if (cur.id) {
      const byId = SIMPLE_IDENT.test(cur.id) ? `#${cur.id}` : `[id=${quoted(cur.id)}]`
      if (unique(byId)) {
        parts.unshift(byId)
        break
      }
    }
    const testId = cur.getAttribute('data-testid')
    if (testId) {
      const byTestId = `${tag}[data-testid=${quoted(testId)}]`
      if (unique(byTestId)) {
        parts.unshift(byTestId)
        break
      }
    }
    parts.unshift(nthOfType(cur))
  }
  const selector = parts.join(' > ')
  return selector && selector.length <= ANCHOR_SELECTOR_MAX ? selector : undefined
}

const round1 = (n: number) => Math.round(n * 10) / 10
const pct = (offset: number, size: number) =>
  size > 0 ? round1(Math.min(100, Math.max(0, (offset / size) * 100))) : 0

/**
 * The anchor for a spot at (`clientX`, `clientY`) in the frame's viewport, or an area with that
 * top-left corner (`width`, `height`), on `element` (its box in the same coordinates, found by
 * `selector`) when there is one. `quote` is the text selected there.
 */
export function anchorFor(
  point: { clientX: number; clientY: number; width?: number; height?: number },
  view: Viewport,
  hash: string,
  element?: { selector: string; box: Box } | null,
  quote?: string
): CommentAnchor {
  const anchor: CommentAnchor = {
    x: pct(point.clientX, view.width),
    y: pct(point.clientY, view.height),
    docX: Math.round(point.clientX + view.scrollX),
    docY: Math.round(point.clientY + view.scrollY),
    scrollX: Math.round(view.scrollX),
    scrollY: Math.round(view.scrollY),
    vw: Math.round(view.width),
    vh: Math.round(view.height),
  }
  if (hash) anchor.hash = hash.slice(0, 1024)
  const area = point.width !== undefined && point.height !== undefined
  if (area) {
    anchor.docW = Math.round(Math.max(0, point.width ?? 0))
    anchor.docH = Math.round(Math.max(0, point.height ?? 0))
  }
  if (element) {
    anchor.selector = element.selector
    anchor.ex = pct(point.clientX - element.box.left, element.box.width)
    anchor.ey = pct(point.clientY - element.box.top, element.box.height)
    if (area) {
      anchor.ew = pct(point.width ?? 0, element.box.width)
      anchor.eh = pct(point.height ?? 0, element.box.height)
    }
  }
  const text = quote?.replace(/\s+/g, ' ').trim().slice(0, ANCHOR_QUOTE_MAX).trim()
  if (text) anchor.quote = text
  return anchor
}

/** Whether `outer` holds all of `inner` (both in the same coordinates). */
export const holdsBox = (outer: Box, inner: Box) =>
  outer.left <= inner.left &&
  outer.top <= inner.top &&
  outer.left + outer.width >= inner.left + inner.width &&
  outer.top + outer.height >= inner.top + inner.height

/** The smallest a box pin is resized to, each way, in CSS px. */
export const PIN_BOX_MIN = 12
/** How far an arrow key moves or resizes an adjustable pin, in CSS px; with Shift, 1 px. */
export const PIN_NUDGE = 8

/** What a drag on an adjustable pin holds: the whole pin (a box or a spot), or one of its corners. */
export type Grip = 'move' | 'nw' | 'ne' | 'sw' | 'se'

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, Math.max(lo, hi)))

/**
 * A pin's box after its `grip` is dragged by (`dx`, `dy`): moved whole, or resized from that
 * corner with the opposite one fixed and at least `min` px each way; always inside `bounds` (the
 * document, in the same coordinates). A spot is a box of no size, and only moves.
 */
export function adjustBox(
  start: Box,
  grip: Grip,
  dx: number,
  dy: number,
  bounds: Box,
  min = PIN_BOX_MIN
): Box {
  const [right, bottom] = [bounds.left + bounds.width, bounds.top + bounds.height]
  if (grip === 'move') {
    return {
      left: clamp(start.left + dx, bounds.left, right - start.width),
      top: clamp(start.top + dy, bounds.top, bottom - start.height),
      width: start.width,
      height: start.height,
    }
  }
  let [l, t, r, b] = [start.left, start.top, start.left + start.width, start.top + start.height]
  if (grip === 'nw' || grip === 'sw') l = clamp(l + dx, bounds.left, r - min)
  else r = clamp(r + dx, l + min, right)
  if (grip === 'nw' || grip === 'ne') t = clamp(t + dy, bounds.top, b - min)
  else b = clamp(b + dy, t + min, bottom)
  return { left: l, top: t, width: r - l, height: b - t }
}

/**
 * What an arrow key does to an adjustable pin: moves it `PIN_NUDGE` px (Shift: 1 px), or with Alt
 * resizes it from its bottom-right corner. Null for any other key.
 */
export function nudge(e: {
  key: string
  shiftKey: boolean
  altKey: boolean
}): { grip: Grip; dx: number; dy: number } | null {
  const step = e.shiftKey ? 1 : PIN_NUDGE
  const way: Record<string, [number, number]> = {
    ArrowLeft: [-step, 0],
    ArrowRight: [step, 0],
    ArrowUp: [0, -step],
    ArrowDown: [0, step],
  }
  const d = way[e.key]
  return d ? { grip: e.altKey ? 'se' : 'move', dx: d[0], dy: d[1] } : null
}

/** Where an anchor is on screen: its spot, and its area when it has one. */
export interface Resolved {
  x: number
  y: number
  /** a point in the document (it scrolls with the page), not only in the viewport */
  inDocument: boolean
  /** the area's boxes: one for a drawn box, one per line of quoted text */
  rects?: Box[]
}

/**
 * Where an anchor is now, in the frame's viewport (CSS px), with its area when it has one. Tries,
 * in order: its quote inside the element its selector finds (`findQuote`, the boxes of the text's
 * lines), the element (`find`, a box in viewport coordinates; an element with no box counts as
 * missing), the document point, the viewport percentages (a point only in the viewport).
 */
export function resolveAnchor(
  anchor: CommentAnchor,
  view: Viewport,
  find: (selector: string) => Box | null,
  findQuote?: (selector: string, quote: string) => Box[] | null
): Resolved {
  if (anchor.selector && anchor.quote && findQuote) {
    const rects = findQuote(anchor.selector, anchor.quote)
    const first = rects?.[0]
    if (rects && first) return { x: first.left, y: first.top, inDocument: true, rects }
  }
  if (anchor.selector) {
    const box = find(anchor.selector)
    if (box && (box.width > 0 || box.height > 0)) {
      const x = box.left + ((anchor.ex ?? 50) / 100) * box.width
      const y = box.top + ((anchor.ey ?? 50) / 100) * box.height
      if (anchor.ew === undefined || anchor.eh === undefined) return { x, y, inDocument: true }
      const width = (anchor.ew / 100) * box.width
      const height = (anchor.eh / 100) * box.height
      return { x, y, inDocument: true, rects: [{ left: x, top: y, width, height }] }
    }
  }
  if (anchor.docX !== undefined && anchor.docY !== undefined) {
    const x = anchor.docX - view.scrollX
    const y = anchor.docY - view.scrollY
    if (anchor.docW === undefined || anchor.docH === undefined) return { x, y, inDocument: true }
    return {
      x,
      y,
      inDocument: true,
      rects: [{ left: x, top: y, width: anchor.docW, height: anchor.docH }],
    }
  }
  return {
    x: (anchor.x / 100) * view.width,
    y: (anchor.y / 100) * view.height,
    inDocument: false,
  }
}

/** A position in a list of text nodes: the node's index and the offset in its text. */
export type TextPoint = [node: number, offset: number]

/**
 * Where `quote` is in a run of text nodes (an element's, in document order), from the start of its
 * first character to the end of its last. Whitespace is ignored on both sides: a selection's text
 * and the nodes' text space blocks and line breaks differently. Null when it isn't there.
 */
export function locateQuote(
  texts: readonly string[],
  quote: string
): { start: TextPoint; end: TextPoint } | null {
  const wanted = quote.replace(/\s+/g, '')
  if (!wanted) return null
  let flat = ''
  const at: TextPoint[] = []
  texts.forEach((text, node) => {
    for (let offset = 0; offset < text.length; offset++) {
      const ch = text.charAt(offset)
      if (/\s/.test(ch)) continue
      flat += ch
      at.push([node, offset])
    }
  })
  const i = flat.indexOf(wanted)
  if (i < 0) return null
  const start = at[i]
  const last = at[i + wanted.length - 1]
  if (!start || !last) return null
  return { start, end: [last[0], last[1] + 1] }
}

/**
 * The site-relative URL the shell may frame, from its `?path=`: a path on this origin (query and
 * hash kept), never the shell itself; anything else is the home page.
 */
export function framedPath(raw: string | null, origin: string): string {
  if (!raw?.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/'
  try {
    const url = new URL(raw, origin)
    if (url.origin !== origin || url.pathname === REVIEW_SHELL) return '/'
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return '/'
  }
}

/** Whether a link or form target leaves the site: an http(s) URL on another origin. */
export function leavesSite(href: string, origin: string): boolean {
  try {
    const url = new URL(href, origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin
  } catch {
    return false
  }
}

/**
 * Whether a load of a page in the frame counts a view: in review mode, a page that carries the view
 * beacon, whose own beacon does not post in a frame of its own site (@fling/shared/view-beacon), so
 * the shell posts for it; never in preview mode, the site page's preview tile.
 */
export const countsView = (
  preview: boolean,
  scripts: ArrayLike<{ textContent: string | null }>
): boolean => !preview && carriesViewBeacon(scripts)

/** The pins above and below the frame's viewport: how many, and the nearest one each way. */
export interface Offscreen {
  above: { count: number; nearest: string | null }
  below: { count: number; nearest: string | null }
}

/**
 * Which pins are out of view above or below a viewport `height` px tall, from where each resolves
 * now (`y`, viewport px). Only points in the document count: one placed by viewport percentages
 * is always in view.
 */
export function offscreenPins(
  points: readonly { id: string; y: number; inDocument: boolean }[],
  height: number
): Offscreen {
  const out: Offscreen = {
    above: { count: 0, nearest: null },
    below: { count: 0, nearest: null },
  }
  let up = Number.NEGATIVE_INFINITY
  let down = Number.POSITIVE_INFINITY
  for (const p of points) {
    if (!p.inDocument) continue
    if (p.y < 0) {
      out.above.count++
      if (p.y > up) [up, out.above.nearest] = [p.y, p.id]
    } else if (p.y > height) {
      out.below.count++
      if (p.y < down) [down, out.below.nearest] = [p.y, p.id]
    }
  }
  return out
}

/**
 * Where the frame goes after a load the shell cannot keep (another origin, or the shell itself),
 * the `undone`th since the reviewer last did anything: back to the last page of the site, then
 * the home page; null once that has failed too, so a page that sends the frame away as it loads
 * (a meta refresh, a script setting `location`) is not loaded again and again.
 */
export function undoTarget(undone: number, lastGood: string): string | null {
  if (undone <= 2) return lastGood
  if (undone === 3 && lastGood !== '/') return '/'
  return null
}

/** Where a `<meta http-equiv="refresh">`'s `content` sends the page (absolute); null for a reload. */
export function refreshTarget(content: string | null, base: string): string | null {
  const m = content?.match(/^\s*[\d.]*\s*(?:[;,]\s*(?:url\s*=\s*)?|url\s*=\s*)(['"]?)(.+?)\1\s*$/i)
  const raw = m?.[2]
  if (!raw) return null
  try {
    return new URL(raw, base).href
  } catch {
    return null
  }
}
