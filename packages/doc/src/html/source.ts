/**
 * The file side of a suggested edit on an HTML site: where a block sits in the published file, and
 * how suggestions are taken in. A block is named by its chain from <body> (tag and nth-of-type at
 * each level), which means the same thing in the browser's live DOM and in parse5's tree of the
 * file, because both follow the HTML parsing spec. Taking suggestions in splices each block's range
 * of the file (its contents, or the whole element when a suggestion changes what it is, as making a
 * paragraph a list does) and leaves every other character as the author wrote it: nothing is
 * re-serialised.
 *
 * No DOM: this runs in Node, browsers and Workers. Offsets are string indices (UTF-16 code units),
 * as parse5 reports them.
 */
import { parse } from 'parse5'
import { mayHoldBlocks, takesSuggestion } from './clean-rules.ts'

/** One level of a chain: the element's tag and its 1-based position among siblings of that tag. */
export type Step = [tag: string, n: number]
export type Chain = Step[]

/** What a suggestion replaces: the block's contents, or the whole element. */
export type Kind = 'inner' | 'outer'

export interface Range {
  start: number
  end: number
}

/** A chain as a string, for maps and for prefix tests ("is this cell in that table"). */
export const chainKey = (chain: Chain) => chain.map(([tag, n]) => `${tag}:${n}`).join('>')

/** The parts of a parse5 node this module reads. */
interface P5Node {
  nodeName: string
  tagName?: string
  namespaceURI?: string
  childNodes?: P5Node[]
  sourceCodeLocation?: {
    startOffset: number
    endOffset: number
    startTag?: { endOffset: number }
    endTag?: { startOffset: number }
  } | null
}

// Taking in several suggestions asks for the same file's ranges again and again: keep its last tree.
let cached: { source: string; body: P5Node | null } | undefined

function bodyOf(source: string): P5Node | null {
  if (cached?.source === source) return cached.body
  const doc = parse(source, { sourceCodeLocationInfo: true }) as unknown as P5Node
  const html = doc.childNodes?.find(n => n.tagName === 'html')
  const body = html?.childNodes?.find(n => n.tagName === 'body') ?? null
  cached = { source, body }
  return body
}

const HTML_NS = 'http://www.w3.org/1999/xhtml'

/**
 * The range a suggestion of `kind` replaces, or null when the chain names no element the file
 * spells out. Elements the parser implied (a <tbody> the file never wrote, a <body> with no tag)
 * have no start tag in the file, so there is nothing to splice. Nor is there a block in, or at,
 * an element that holds none (`mayHoldBlocks`: code, raw text, media, forms) or anything outside
 * HTML (an <svg>'s or <math>'s parts): text spliced there would not be text.
 */
export function range(source: string, chain: Chain, kind: Kind): Range | null {
  let node = bodyOf(source)
  if (!node || chain.length === 0) return null
  for (const [tag, n] of chain) {
    if (!mayHoldBlocks(tag)) return null
    const next: P5Node | undefined = (node.childNodes ?? []).filter(c => c.tagName === tag)[n - 1]
    if (!next || next.namespaceURI !== HTML_NS) return null
    node = next
  }
  const loc = node.sourceCodeLocation
  if (!loc?.startTag) return null
  if (kind === 'outer') return { start: loc.startOffset, end: loc.endOffset }
  // an element whose end tag the file leaves out (<li>, <p>, <td>) ends where its last child does
  return { start: loc.startTag.endOffset, end: loc.endTag ? loc.endTag.startOffset : loc.endOffset }
}

/** The block as the file has it (its contents, or the whole element), or null when it isn't there. */
export function blockInFile(source: string, chain: Chain, kind: Kind): string | null {
  const r = range(source, chain, kind)
  return r ? source.slice(r.start, r.end) : null
}

/** SHA-256 of the text's UTF-8 bytes, as lowercase hex. */
export async function hash(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** What the splice needs of a suggestion. Callers pass their own records, which come back as given. */
export interface Splice {
  chain: Chain
  kind: Kind
  /** a table's suggestion, holding its contents (absent: whether the chain ends at a <table>) */
  table?: boolean
  /** hash() of the block as it was in the file when the suggestion was made */
  beforeHash: string
  /** the block's new contents (inner) or the new element (outer), already cleaned */
  after: string
}

export interface Applied<T extends Splice> {
  output: string
  applied: T[]
  /** suggestions whose block is gone or changed since, or that overlap a later suggestion */
  stale: T[]
  /** UTF-8 bytes removed plus bytes inserted */
  bytesChanged: number
}

/** Whether a suggestion no longer fits the file: its block is gone or not what it was made on. */
export async function isStale(
  source: string,
  s: Pick<Splice, 'chain' | 'kind' | 'beforeHash'>
): Promise<boolean> {
  const inFile = blockInFile(source, s.chain, s.kind)
  return inFile === null || (await hash(inFile)) !== s.beforeHash
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length

// an empty block (an empty cell) has an empty range, which still clashes with another at the same place
const overlaps = (a: Range, b: Range) =>
  (a.start < b.end && b.start < a.end) || (a.start === b.start && a.end === b.end)

/**
 * Takes in the suggestions that still fit, splicing from the end of the file backwards so earlier
 * offsets hold. Every character outside the replaced ranges is left as it was.
 *
 * The latest suggestion to a block wins, so when two ranges overlap (a cell's suggestion inside a
 * table's) the one later in `list` is applied and the earlier one is reported stale. One to a
 * block the editor doesn't offer, or in a shape it doesn't take there (`takesSuggestion`), is
 * stale too, however it was stored.
 */
export async function applySuggestions<T extends Splice>(
  source: string,
  list: T[]
): Promise<Applied<T>> {
  const fits: { s: T; start: number; end: number }[] = []
  const stale: T[] = []
  const found = await Promise.all(
    list.map(async s => {
      const table = s.table ?? s.chain.at(-1)?.[0] === 'table'
      const takes = takesSuggestion({ chain: s.chain, kind: s.kind, table })
      const r = takes ? range(source, s.chain, s.kind) : null
      const ok = r !== null && (await hash(source.slice(r.start, r.end))) === s.beforeHash
      return { s, r: ok ? r : null }
    })
  )
  for (let i = found.length - 1; i >= 0; i--) {
    const { s, r } = found[i]
    if (!r || fits.some(f => overlaps(r, f))) stale.unshift(s)
    else fits.push({ s, ...r })
  }
  fits.sort((a, b) => b.start - a.start)
  let output = source
  let bytesChanged = 0
  for (const { s, start, end } of fits) {
    bytesChanged += utf8Length(source.slice(start, end)) + utf8Length(s.after)
    output = output.slice(0, start) + s.after + output.slice(end)
  }
  const order = new Map(list.map((s, i) => [s, i]))
  const applied = fits.map(f => f.s).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
  return { output, applied, stale, bytesChanged }
}
