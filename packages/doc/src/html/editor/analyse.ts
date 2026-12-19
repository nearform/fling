/**
 * Which blocks of the live page take suggestions, and why the others don't.
 *
 * A block takes suggestions only when the file has it as the page shows it: its chain finds it in
 * the published file, with the same text. The file is parsed with DOMParser, so none of its scripts
 * run; whatever the page's script built or changed fails the test and stays read-only, so no
 * suggestion is made that the file can't take.
 *
 * Three roles:
 * - text: an element holding only text and inline elements (a paragraph, heading, cell, a step's
 *   text) that is one of the elements a text block may be (TEXT_BLOCKS). Its suggestion replaces
 *   its contents, or the whole element once it is made a list.
 * - list: a ul or ol whose items hold only text and inline elements, taken as one block so Enter
 *   makes a new item.
 * - table: never clicked itself. Its cells are text blocks until a row or column is added or
 *   removed (tables.ts); from then on the table is the unit and its whole contents are the suggestion.
 *
 * Code, raw text, media, form controls, embedded documents, SVG, MathML and custom elements are
 * neither taken nor looked inside (`mayHoldBlocks`). The core accepts a suggestion only on the
 * blocks found here, in their shapes (`takesSuggestion`), so it turns away nothing the editor offers.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes.
 */
import { INLINE, mayHoldBlocks, TEXT_BLOCKS } from '../clean-rules.ts'
import { type Chain, chainKey, type Kind, range } from '../source.ts'
import { clean, cleanList, cleanTable } from './clean-browser.ts'
import { serialise } from './markers.ts'

export type Role = 'text' | 'list' | 'table'

export interface Block {
  el: HTMLElement
  /** the element's place in the file: where its suggestion lands */
  chain: Chain
  key: string
  role: Role
  kind: Kind
  /** its contents as published, cleaned: a suggestion back to this is no suggestion */
  original: string
  /** the whole element as published, cleaned as a list: a list switched back is no suggestion */
  originalOuter: string
  /** as published, for Revert */
  publishedInner: string
  publishedOuter: string
  /** a cell's table, when the table can take row and column changes */
  table?: Block
  /** a table whose rows or columns changed: suggestions in it are the whole table's */
  escalated?: boolean
  /** a table with merged cells: rows only, no column changes */
  spans?: boolean
}

export const REASONS = {
  built: 'not in the file: built by script',
  changed: 'changed by script after loading',
  mixed: 'mixes text and blocks',
} as const

export type Reason = (typeof REASONS)[keyof typeof REASONS]

export interface Refusal {
  el: HTMLElement
  reason: Reason
  text: string
}

export interface Analysis {
  editable: Map<string, Block>
  tables: Map<string, Block>
  refused: Refusal[]
}

export const CELLS = 'td, th'

const norm = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim()

export function inlineOnly(el: Element): boolean {
  for (const child of el.children) {
    if (!INLINE.has(child.localName) || !inlineOnly(child)) return false
  }
  return true
}

function hasOwnText(el: Element): boolean {
  for (const n of el.childNodes) if (n.nodeType === 3 && norm(n.textContent)) return true
  return false
}

function simpleList(el: Element): boolean {
  if (el.localName !== 'ul' && el.localName !== 'ol') return false
  const items = [...el.children]
  return (
    items.length > 0 &&
    items.every(li => li.localName === 'li' && inlineOnly(li)) &&
    !!norm(el.textContent)
  )
}

function simpleTable(el: Element): { ok: boolean; spans: boolean } {
  if (el.querySelector('table')) return { ok: false, spans: false }
  const cells = [...el.querySelectorAll(CELLS)]
  const ok = cells.length > 0 && cells.every(c => inlineOnly(c))
  return { ok, spans: cells.some(c => c.hasAttribute('colspan') || c.hasAttribute('rowspan')) }
}

/** The element's chain from <body>: its tag and nth-of-type at each level. */
export function liveChain(el: Element): Chain {
  const chain: Chain = []
  for (
    let node: Element | null = el;
    node && node.localName !== 'body';
    node = node.parentElement
  ) {
    let n = 1
    for (let s = node.previousElementSibling; s; s = s.previousElementSibling) {
      if (s.localName === node.localName) n++
    }
    chain.unshift([node.localName, n])
  }
  return chain
}

function walk(root: Element, chain: Chain): Element | null {
  let node: Element | null = root
  for (const [tag, n] of chain) {
    node = node ? ([...node.children].filter(c => c.localName === tag)[n - 1] ?? null) : null
  }
  return node
}

const contentsFor = (role: Role, html: string) =>
  role === 'list' ? cleanList(html) : role === 'table' ? cleanTable(html) : clean(html)

export function makeBlock(el: HTMLElement, role: Role, chain = liveChain(el)): Block {
  const inner = serialise(el, 'inner')
  const outer = serialise(el, 'outer')
  return {
    el,
    chain,
    key: chainKey(chain),
    role,
    kind: 'inner',
    original: contentsFor(role, inner),
    originalOuter: cleanList(outer),
    publishedInner: inner,
    publishedOuter: outer,
  }
}

/** Finds the page's blocks that take suggestions, given the published file it was loaded from. */
export function analyse(doc: Document, source: string): Analysis {
  const editable = new Map<string, Block>()
  const tables = new Map<string, Block>()
  const refused: Refusal[] = []
  const Parser = doc.defaultView?.DOMParser ?? DOMParser
  // DOMParser runs no scripts: this is the page as the file has it
  const file = new Parser().parseFromString(source, 'text/html')

  /** Null when the element is in the file as shown, else why not. */
  const check = (el: Element): Reason | null => {
    const chain = liveChain(el)
    const inFile = range(source, chain, 'inner') ? walk(file.body, chain) : null
    if (!inFile) return REASONS.built
    if (norm(inFile.textContent) !== norm(el.textContent)) return REASONS.changed
    return null
  }
  const refuse = (el: HTMLElement, reason: Reason) =>
    refused.push({ el, reason, text: norm(el.textContent) })

  const visit = (parent: Element) => {
    for (const child of parent.children) {
      const el = child as HTMLElement
      // code, raw text, media, form controls, embedded documents, SVG, MathML, custom elements
      if (!mayHoldBlocks(el.localName)) continue
      if (el.localName === 'table') {
        const shape = simpleTable(el)
        if (shape.ok && !check(el)) {
          const t = makeBlock(el, 'table')
          t.spans = shape.spans
          tables.set(t.key, t)
        }
      }
      if (simpleList(el)) {
        const why = check(el)
        if (why) refuse(el, why)
        else {
          const b = makeBlock(el, 'list')
          editable.set(b.key, b)
        }
        continue
      }
      // an empty cell is still a place to type
      if (!(inlineOnly(el) && (norm(el.textContent) || el.matches(CELLS)))) {
        if (hasOwnText(el)) refuse(el, REASONS.mixed)
        visit(el)
        continue
      }
      // an element that isn't a text block (a <form>) is looked inside: its parts may be
      if (!TEXT_BLOCKS.has(el.localName)) {
        visit(el)
        continue
      }
      const why = check(el)
      if (why) refuse(el, why)
      else {
        const b = makeBlock(el, 'text')
        editable.set(b.key, b)
      }
    }
  }
  if (doc.body) visit(doc.body)
  for (const t of tables.values()) {
    for (const cell of t.el.querySelectorAll<HTMLElement>(CELLS)) {
      const b = editable.get(chainKey(liveChain(cell)))
      if (b) b.table = t
    }
  }
  return { editable, tables, refused }
}

/**
 * What a block suggests now: the block (or, once its table's rows or columns changed, the table)
 * and its cleaned markup, or null when it is back as published.
 */
export function suggestionFor(b: Block): { block: Block; html: string | null } {
  const t = b.table
  if (t?.escalated) {
    const html = cleanTable(serialise(t.el, 'inner'))
    return { block: t, html: html === t.original ? null : html }
  }
  if (b.kind === 'outer') {
    const html = cleanList(serialise(b.el, 'outer'))
    return { block: b, html: html === b.originalOuter ? null : html }
  }
  const html = contentsFor(b.role, serialise(b.el, 'inner'))
  return { block: b, html: html === b.original ? null : html }
}
