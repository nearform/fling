/**
 * Lays suggestions over the page, each marked with who made it, so the page reads as it would with
 * them taken in. A table suggestion escalates its table (tables.ts), and a suggestion that replaces
 * the whole element swaps the element. Suggestions whose block isn't on the page are left out.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes.
 */
import { type Chain, chainKey, type Kind } from '../source.ts'
import type { Analysis } from './analyse.ts'
import { EDITABLE, SUGGESTED, tip, untip } from './markers.ts'
import { escalate } from './tables.ts'

/** What the page needs of a suggestion to lay it over the page. */
export interface Laid {
  chain: Chain
  kind: Kind
  table: boolean
  after: string
  /** who made it, for the mark */
  by: string
}

export interface OverlayOptions {
  /**
   * The key of a block to leave alone, as the one someone is typing in. A table holding it, or a
   * cell of a table it names, is left alone too.
   */
  leave?: string | null
}

/** The page's styles for the editor's marks. Added to the page's <head>, which shifts no chain. */
export const FRAME_CSS = `
[${SUGGESTED}] { background: color-mix(in srgb, #f59e0b 20%, transparent); border-radius: 2px; box-shadow: 0 0 0 2px color-mix(in srgb, #f59e0b 20%, transparent); }
:is(td, th)[${SUGGESTED}] { box-shadow: none; border-radius: 0; }
table[${SUGGESTED}] { background: none; box-shadow: none; outline: 2px solid color-mix(in srgb, #f59e0b 55%, transparent); outline-offset: 1px; }
.fling-suggesting [${EDITABLE}] { cursor: text; }
.fling-suggesting [${EDITABLE}]:hover { outline: 1.5px dashed #3b82f6; outline-offset: 1px; }
.fling-suggesting [data-fling-refused] { outline: 1px dashed #9ca3af; outline-offset: 1px; cursor: not-allowed; }
.fling-suggesting [contenteditable="true"] { outline: 2px solid #3b82f6 !important; outline-offset: 1px; cursor: text; }
.fling-suggesting :is(td, th):is([${EDITABLE}]:hover, [contenteditable="true"]) { outline-offset: -2px; }
`

const STYLE_ID = 'fling-suggest-style'

/** Adds the editor's styles to the page once. */
export function ensureFrameStyle(doc: Document) {
  if (doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = FRAME_CSS
  ;(doc.head ?? doc.documentElement).append(style)
}

/** Marks an element as carrying a suggestion by `by`. */
export function markSuggested(el: Element, by: string) {
  el.setAttribute(SUGGESTED, by)
  tip(el, `Suggested by ${by}`)
}

/** Takes the mark off. */
export function unmarkSuggested(el: Element) {
  el.removeAttribute(SUGGESTED)
  untip(el)
}

const related = (a: string, b: string) => a === b || a.startsWith(`${b}>`) || b.startsWith(`${a}>`)

function fromHTML(doc: Document, html: string): HTMLElement | null {
  const tpl = doc.createElement('template')
  tpl.innerHTML = html
  return tpl.content.firstElementChild as HTMLElement | null
}

/** Lays `suggestions` over the page, marked with who made each. */
export function overlay(analysis: Analysis, suggestions: Laid[], options: OverlayOptions = {}) {
  for (const s of suggestions) {
    const key = chainKey(s.chain)
    if (options.leave && related(key, options.leave)) continue
    const t = s.table ? analysis.tables.get(key) : undefined
    if (t) {
      t.el.innerHTML = s.after
      escalate(analysis, t)
      markSuggested(t.el, s.by)
      continue
    }
    const b = s.table ? undefined : analysis.editable.get(key)
    if (!b) continue
    if (s.kind === 'outer') {
      const n = fromHTML(b.el.ownerDocument, s.after)
      if (!n) continue
      if (b.el.hasAttribute(EDITABLE)) n.setAttribute(EDITABLE, '')
      b.el.replaceWith(n)
      b.el = n
      b.kind = 'outer'
    } else b.el.innerHTML = s.after
    markSuggested(b.el, s.by)
  }
  const doc = [...analysis.editable.values(), ...analysis.tables.values()][0]?.el.ownerDocument
  if (!doc) return
  ensureFrameStyle(doc)
  // cells of a table escalated while suggesting take suggestions like the cells they replace
  if (doc.documentElement.classList.contains('fling-suggesting')) {
    for (const b of analysis.editable.values()) b.el.setAttribute(EDITABLE, '')
  }
}
