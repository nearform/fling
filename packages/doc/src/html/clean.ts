/**
 * What a suggestion may put into a published file: text and inline formatting, links to safe
 * places, the classes and a few attributes the page already uses, and, for lists and tables only,
 * their own parts. Never scripts, event handlers, styles, media, forms or new blocks.
 *
 * The rules are data, shared with the browser's cleaner (editor/clean-browser.ts, DOMPurify), so
 * both clean a suggestion the same way: the browser before it is sent, and the core again before
 * anything reaches a file. `cleanCore` needs no DOM, so it runs in Node, browsers and Workers.
 *
 * DOMPurify works on the tree the browser's HTML parser builds; sanitize-html reads markup with a
 * lenient parser of its own. So `cleanCore` first parses with parse5 (the same parsing spec as the
 * browser, and as a whole document, as DOMPurify does), drops what DOMPurify drops with its contents, lets sanitize-html apply the allowlist to
 * that well-formed markup, and serialises the result through parse5 again, which also gives the
 * browser's spelling of the output.
 */
import { type DefaultTreeAdapterTypes, parse, parseFragment, serialize } from 'parse5'
import sanitizeHtml from 'sanitize-html'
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

type Node = DefaultTreeAdapterTypes.Node
type ParentNode = DefaultTreeAdapterTypes.ParentNode
type Element = DefaultTreeAdapterTypes.Element

const isElement = (n: Node): n is Element => 'tagName' in n

/** Removes comments, and the elements that go with their contents unless `allowed` keeps them. */
function prune(parent: ParentNode, allowed: Set<string>) {
  parent.childNodes = parent.childNodes.filter(n => {
    if (n.nodeName === '#comment') return false
    if (!isElement(n)) return true
    if (DROP_WITH_CONTENTS.has(n.tagName) && !allowed.has(n.tagName)) return false
    prune(n, allowed)
    return true
  })
}

/**
 * The <body> of `html` parsed as a whole document, as DOMPurify's DOMParser does: with scripting
 * off, and with anything that may lead a document's <head> (a leading <noscript>, <style> or
 * <meta>) put there, out of the result.
 */
function bodyOf(html: string): ParentNode {
  const doc = parse(html, { scriptingEnabled: false })
  const root = doc.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'html')
  return (
    root?.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'body') ??
    parseFragment('')
  )
}

function firstTable(parent: ParentNode): Element | null {
  for (const n of parent.childNodes) {
    if (!isElement(n)) continue
    if (n.tagName === 'table') return n
    const inner = firstTable(n)
    if (inner) return inner
  }
  return null
}

/** sanitize-html's options, with the one its types leave out: attributes kept when empty (href=""). */
type SanitizeOptions = sanitizeHtml.IOptions & { allowedEmptyAttributes: string[] }

function keepAttributes(attribs: sanitizeHtml.Attributes): sanitizeHtml.Attributes {
  const kept: sanitizeHtml.Attributes = {}
  for (const [name, value] of Object.entries(attribs)) {
    if (!(ALLOWED_ATTR as readonly string[]).includes(name)) continue
    if (ATTR_BREAKOUT.test(value)) continue
    if ((URL_ATTR as readonly string[]).includes(name) && value && !isSafeUrl(value)) continue
    kept[name] = value
  }
  return kept
}

/**
 * Cleans a suggestion with no DOM, the way the browser's cleaner does. A table's contents are
 * cleaned inside a <table>, as rows and cells anywhere else aren't parsed as such.
 */
export function cleanCore(html: string, shape: Shape): string {
  const tags = tagsFor(shape)
  const tree = bodyOf(shape === 'table' ? `<table>${html}</table>` : html)
  prune(tree, new Set(tags))
  const options: SanitizeOptions = {
    allowedTags: tags,
    allowedAttributes: { '*': [...ALLOWED_ATTR] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesAppliedToAttributes: [...URL_ATTR],
    allowProtocolRelative: true,
    allowedEmptyAttributes: [...ALLOWED_ATTR],
    disallowedTagsMode: 'discard',
    nonTextTags: [],
    parseStyleAttributes: false,
    transformTags: { '*': (tagName, attribs) => ({ tagName, attribs: keepAttributes(attribs) }) },
  }
  const filtered = sanitizeHtml(serialize(tree), options)
  const out = bodyOf(filtered)
  // a document drops the whitespace that leads it; DOMPurify puts it back, and so does this
  if (shape !== 'table') return (html.match(/^[\r\n\t ]+/)?.[0] ?? '') + serialize(out)
  const table = firstTable(out)
  return table ? serialize(table) : ''
}

/**
 * Cleans a suggestion for the file, or null when it can't take the place it names: a suggestion
 * that replaces the whole element must be one list and nothing else.
 */
export function cleanSuggestion(s: {
  chain: Chain
  kind: Kind
  table: boolean
  after: string
}): string | null {
  const html = cleanCore(s.after, shapeOf(s))
  if (s.kind === 'inner') return html
  const nodes = parseFragment(html).childNodes
  const elements = nodes.filter(isElement)
  const strays = nodes.some(
    n => n.nodeName === '#text' && (n as DefaultTreeAdapterTypes.TextNode).value.trim()
  )
  const one =
    elements.length === 1 && (elements[0].tagName === 'ul' || elements[0].tagName === 'ol')
  return one && !strays ? html : null
}
