/**
 * The rules for what a suggestion may hold, as data: the elements, attributes and URLs allowed, the
 * blocks a suggestion may land on, and the shape each kind of suggestion has. Shared by the core's cleaner (clean.ts, sanitize-html) and
 * the browser's (editor/clean-browser.ts, DOMPurify), and free of both, so the editor's bundle
 * carries neither the core's cleaner nor its dependencies.
 */
import type { Chain, Kind } from './source.ts'

/** The elements a block may hold: phrasing content without media or forms. */
export const INLINE: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'br',
  'cite',
  'code',
  'data',
  'dfn',
  'em',
  'i',
  'kbd',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
  'wbr',
])

/** The only elements a list suggestion adds. */
export const LISTS = ['ul', 'ol', 'li'] as const

/** A table's parts, which a table suggestion may add or remove (rows and columns). */
export const TABLE = [
  'caption',
  'colgroup',
  'col',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
] as const

/** The attributes a suggestion keeps. No data-*, aria-*, style, on* or id. */
export const ALLOWED_ATTR = [
  'href',
  'class',
  'title',
  'datetime',
  'lang',
  'dir',
  'value',
  'colspan',
  'rowspan',
  'scope',
  'span',
] as const

/** The attributes read as URLs. Every other allowed attribute is kept as written. */
export const URL_ATTR = ['href'] as const

/** The allowed attributes that are not URLs: DOMPurify must not test them as URLs. */
export const PLAIN_ATTR = ALLOWED_ATTR.filter(a => !(URL_ATTR as readonly string[]).includes(a))

/** Links go to http, https, mailto, a fragment, or a path on the site. */
export const SAFE_URL = /^(?:https?:|mailto:|#|\/|\.{1,2}\/|[^:/?#]+(?:[/?#]|$))/i

/** The characters DOMPurify removes from a URL before testing it, so `java\tscript:` is caught. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
export const URL_WHITESPACE = /[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g

/** An attribute value that could close a raw-text element around it; DOMPurify drops these. */
export const ATTR_BREAKOUT =
  /((--!?|])>)|<\/(style|script|title|xmp|textarea|noscript|iframe|noembed|noframes)/i

/** Elements that go with everything in them when they aren't allowed (DOMPurify's FORBID_CONTENTS). */
export const DROP_WITH_CONTENTS: ReadonlySet<string> = new Set([
  'annotation-xml',
  'audio',
  'colgroup',
  'desc',
  'foreignobject',
  'head',
  'iframe',
  'math',
  'mi',
  'mn',
  'mo',
  'ms',
  'mtext',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
  'script',
  'selectedcontent',
  'style',
  'svg',
  'template',
  'thead',
  'title',
  'video',
  'xmp',
])

/**
 * Elements that are never a block nor hold one: code, raw text, media, form controls, embedded
 * documents and foreign content (SVG, MathML). Text in most of these is code or is never parsed as
 * HTML, so a suggestion's plain text there would be something other than text.
 */
export const NOT_BLOCKS: ReadonlySet<string> = new Set([
  'audio',
  'button',
  'canvas',
  'datalist',
  'embed',
  'frame',
  'frameset',
  'head',
  'iframe',
  'img',
  'input',
  'listing',
  'math',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'optgroup',
  'option',
  'picture',
  'plaintext',
  'pre',
  'script',
  'select',
  'style',
  'svg',
  'template',
  'textarea',
  'title',
  'video',
  'xmp',
])

/** Whether an element may lie on a block's chain: not in NOT_BLOCKS, and not a custom element. */
export const mayHoldBlocks = (tag: string) => !NOT_BLOCKS.has(tag) && !tag.includes('-')

/**
 * The elements a text block may be: those that hold a paragraph's worth of text and inline
 * formatting, as pages use them. Anything else holding only text is looked inside, never taken.
 */
export const TEXT_BLOCKS: ReadonlySet<string> = new Set([
  ...[...INLINE].filter(t => t !== 'br' && t !== 'wbr'),
  'address',
  'article',
  'aside',
  'big',
  'blockquote',
  'caption',
  'center',
  'dd',
  'del',
  'details',
  'div',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'font',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'ins',
  'label',
  'legend',
  'li',
  'main',
  'nav',
  'p',
  'search',
  'section',
  'strike',
  'summary',
  'td',
  'th',
  'tt',
])

/** The blocks that may become a list (a suggestion that replaces the whole element). */
export const LIST_FROM: ReadonlySet<string> = new Set(['p', 'div'])

/**
 * Whether a suggestion lands on a block the editor offers, in a shape that block takes: every
 * element on its chain may hold blocks; a table's suggestion is to a table's contents; one that
 * replaces the whole element is to a list, or to a paragraph or div outside a cell; and contents
 * are a list's or a text block's. Checked wherever a suggestion is accepted, cleaned or taken in,
 * so nothing reaches an element whose text is not text (a <script>, a <style>, an <svg>'s parts).
 */
export function takesSuggestion(s: { chain: Chain; kind: Kind; table: boolean }): boolean {
  const tags = s.chain.map(([tag]) => tag)
  const last = tags.at(-1)
  if (last === undefined || !tags.every(mayHoldBlocks)) return false
  const list = last === 'ul' || last === 'ol'
  if (s.table) return last === 'table' && s.kind === 'inner'
  if (s.kind === 'outer') {
    return list || (LIST_FROM.has(last) && !tags.some(t => t === 'td' || t === 'th'))
  }
  return list || TEXT_BLOCKS.has(last)
}

export const isSafeUrl = (url: string) => SAFE_URL.test(url.replace(URL_WHITESPACE, ''))

/**
 * What a suggestion holds: a text block's contents, a list's items (or a whole list made from a
 * block), or a table's contents once its rows or columns changed.
 */
export type Shape = 'text' | 'list' | 'table'

/** The elements a suggestion of `shape` may hold. */
export function tagsFor(shape: Shape): string[] {
  if (shape === 'list') return [...INLINE, ...LISTS]
  if (shape === 'table') return [...INLINE, 'table', ...TABLE]
  return [...INLINE]
}

/**
 * The shape a suggestion must have, from what the server knows of it: a table suggestion holds a
 * table's contents; one that replaces the whole element is a list made from a block or a list
 * switched between bullets and numbers; one to a list's contents holds items; anything else is text.
 */
export function shapeOf(s: { chain: Chain; kind: Kind; table: boolean }): Shape {
  if (s.table) return 'table'
  const tag = s.chain[s.chain.length - 1]?.[0]
  if (s.kind === 'outer' || tag === 'ul' || tag === 'ol') return 'list'
  return 'text'
}
