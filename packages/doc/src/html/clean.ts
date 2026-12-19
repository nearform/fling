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
import {
  ALLOWED_ATTR,
  ATTR_BREAKOUT,
  DROP_WITH_CONTENTS,
  isSafeUrl,
  type Shape,
  shapeOf,
  tagsFor,
  takesSuggestion,
  URL_ATTR,
} from './clean-rules.ts'
import type { Chain, Kind } from './source.ts'

export * from './clean-rules.ts'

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
 * Cleans a suggestion for the file, or null when it can't take the place it names: a block the
 * editor doesn't offer, or one it doesn't take in that shape (`takesSuggestion`), and a suggestion
 * that replaces the whole element must be one list and nothing else.
 */
export function cleanSuggestion(s: {
  chain: Chain
  kind: Kind
  table: boolean
  after: string
}): string | null {
  if (!takesSuggestion(s)) return null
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
