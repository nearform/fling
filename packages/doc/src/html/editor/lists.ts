/**
 * Lists: a paragraph made a bulleted or numbered list, and a list switched between the two. Either
 * replaces the whole element, so its suggestion is `outer`. The only elements this adds are ul, ol
 * and li.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes.
 */
import { CELLS } from './analyse.ts'

export type ListTag = 'ul' | 'ol'

export const isList = (el: Element) => el.localName === 'ul' || el.localName === 'ol'

/** The blocks that may become a list. */
const LIST_FROM = new Set(['p', 'div'])

/** Whether bullets and numbers apply to the block: a list, or a paragraph outside a table. */
export const takesLists = (el: Element) =>
  isList(el) || (LIST_FROM.has(el.localName) && !el.closest(CELLS))

/**
 * The block as a list of `tag`: a list keeps its items and class; anything else becomes the one
 * item of a new list. The block itself is left as it is, for the caller to replace.
 */
export function listFrom(el: Element, tag: ListTag): HTMLElement {
  const doc = el.ownerDocument
  const n = doc.createElement(tag)
  const children = [...el.childNodes].map(c => c.cloneNode(true))
  if (isList(el)) {
    const cls = el.getAttribute('class')
    if (cls) n.setAttribute('class', cls)
    n.append(...children)
  } else {
    const li = doc.createElement('li')
    li.append(...children)
    n.append(li)
  }
  return n
}
