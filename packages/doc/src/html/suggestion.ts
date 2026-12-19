/**
 * A suggested edit as a client sends it, and how one reads in the list of suggestions. A suggestion
 * names a published file, the block's chain in it and what it replaces, a hash of the block as the
 * file has it (so a later publish that changes the block makes it stale), and the block's new
 * contents. Who made it and when are the server's to add.
 *
 * No DOM: the summaries come from parse5, so the server, CLI and web read a suggestion alike.
 */
import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5'
import { z } from 'zod'
import { takesSuggestion } from './clean-rules.ts'

/** The most a suggestion's new contents may weigh, in UTF-8 bytes. */
export const MAX_AFTER_BYTES = 64 * 1024

/** The deepest chain a suggestion may name. */
export const MAX_CHAIN_DEPTH = 64

const utf8Length = (text: string) => new TextEncoder().encode(text).length

export const StepSchema = z.tuple([
  z.string().regex(/^[a-z][a-z0-9-]*$/, 'a lowercase tag name'),
  z.number().int().min(1),
])

export const ChainSchema = z.array(StepSchema).min(1).max(MAX_CHAIN_DEPTH)

/** A site file's path as the version's manifest has it: relative, no `..`, an HTML page. */
export const SuggestionFileSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    p => !p.startsWith('/') && !p.split('/').some(s => s === '..' || s === '.' || s === ''),
    'a path in the site'
  )
  .refine(p => /\.html?$/i.test(p), 'an HTML file')

export const SuggestionInputSchema = z
  .object({
    file: SuggestionFileSchema,
    chain: ChainSchema,
    kind: z.enum(['inner', 'outer']),
    /** the suggestion holds a whole table's contents: its rows or columns changed */
    table: z.boolean(),
    beforeHash: z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 hex digest'),
    after: z
      .string()
      .refine(s => utf8Length(s) <= MAX_AFTER_BYTES, `at most ${MAX_AFTER_BYTES} bytes`),
  })
  .refine(s => !(s.table && s.kind === 'outer'), {
    message: 'a table suggestion replaces the table’s contents, not the table',
    path: ['kind'],
  })
  .refine(takesSuggestion, {
    message: 'names no block that takes suggestions in that shape',
    path: ['chain'],
  })

export type SuggestionInput = z.infer<typeof SuggestionInputSchema>

type Node = DefaultTreeAdapterTypes.Node
type ParentNode = DefaultTreeAdapterTypes.ParentNode
type Element = DefaultTreeAdapterTypes.Element

const isElement = (n: Node): n is Element => 'tagName' in n

/** Elements that separate words; inline ones (<b>, <a>) join their text to its neighbours. */
const BREAKS = new Set([
  'br',
  'p',
  'div',
  'ul',
  'ol',
  'li',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
])

function textIn(parent: ParentNode): string {
  let text = ''
  for (const n of parent.childNodes) {
    if (n.nodeName === '#text') text += (n as DefaultTreeAdapterTypes.TextNode).value
    else if (isElement(n)) text += BREAKS.has(n.tagName) ? ` ${textIn(n)} ` : textIn(n)
  }
  return text
}

/**
 * A block's markup as plain text, whitespace collapsed. List items, cells and line breaks separate
 * words, so they don't run together.
 */
export const textOf = (html: string) => textIn(parseFragment(html)).replace(/\s+/g, ' ').trim()

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`

function rowsOf(parent: ParentNode, rows: Element[] = []): Element[] {
  for (const n of parent.childNodes) {
    if (!isElement(n) || n.tagName === 'table') continue
    if (n.tagName === 'tr') rows.push(n)
    else rowsOf(n, rows)
  }
  return rows
}

/** Between a table's cells, and between its rows, in its summary. */
export const TABLE_CELL_SEP = ' · '
export const TABLE_ROW_SEP = ' / '

const cellsOf = (row: Element) =>
  row.childNodes.filter((c): c is Element => isElement(c) && /^t[dh]$/.test(c.tagName))

/**
 * A table's contents in a line, row by row: "Table: 2 rows × 2 columns · Q · Owner / Who? ·
 * Design" (cells joined by TABLE_CELL_SEP, rows by TABLE_ROW_SEP), so the panel can say which rows
 * and cells a suggestion changed.
 */
export function tableSummary(html: string, label = 'Table'): string {
  const table = parseFragment(`<table>${html}</table>`).childNodes.find(
    (n): n is Element => isElement(n) && n.tagName === 'table'
  )
  const rows = table ? rowsOf(table) : []
  const columns = Math.max(0, ...rows.map(r => cellsOf(r).length))
  const text = rows
    .map(r =>
      cellsOf(r)
        .map(c => textIn(c).replace(/\s+/g, ' ').trim())
        .join(TABLE_CELL_SEP)
    )
    .join(TABLE_ROW_SEP)
  return `${label}: ${plural(rows.length, 'row')} × ${plural(columns, 'column')} · ${text}`
}

/** How a block's markup reads in the list of suggestions: a table's shape and text, else its text. */
export const summarise = (html: string, table: boolean) =>
  table ? tableSummary(html) : textOf(html)
