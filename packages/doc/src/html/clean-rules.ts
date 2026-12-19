/**
 * The rules for what a suggestion may hold, as data: the elements, attributes and URLs allowed, and
 * the shape each kind of suggestion has. Shared by the core's cleaner (clean.ts, sanitize-html) and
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
