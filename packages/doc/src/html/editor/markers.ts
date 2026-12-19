/**
 * The editor's own marks on the page: which blocks take suggestions, which are refused and why,
 * which carry a suggestion and whose, and the tooltips that say so. None of them may reach a
 * suggestion, so `serialise` reads a block without them, putting back any title the page had.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes.
 */

/** A block that takes suggestions. */
export const EDITABLE = 'data-fling-editable'
/** A block that can't, with the reason as its value. */
export const REFUSED = 'data-fling-refused'
/** A block (or table) with a suggestion laid over it, with who made it as its value. */
export const SUGGESTED = 'data-fling-suggested'
/** The page's own title of an element the editor gave a tooltip: "=title", or "" when it had none. */
const OWN_TITLE = 'data-fling-title'

const PREFIX = 'data-fling-'

/** Shows `text` as the element's tooltip, keeping the page's own title to put back. */
export function tip(el: Element, text: string) {
  if (!el.hasAttribute(OWN_TITLE)) {
    const own = el.getAttribute('title')
    el.setAttribute(OWN_TITLE, own === null ? '' : `=${own}`)
  }
  el.setAttribute('title', text)
}

/** Puts back the element's own title, or none. */
export function untip(el: Element) {
  const own = el.getAttribute(OWN_TITLE)
  if (own === null) return
  if (own.startsWith('=')) el.setAttribute('title', own.slice(1))
  else el.removeAttribute('title')
  el.removeAttribute(OWN_TITLE)
}

/** Takes the editor's marks off one element: its data-fling-* attributes, contenteditable and tooltip. */
export function unmarkElement(el: Element) {
  untip(el)
  el.removeAttribute('contenteditable')
  for (const name of el.getAttributeNames()) if (name.startsWith(PREFIX)) el.removeAttribute(name)
}

/** The element's markup without the editor's marks: its contents, or the whole element. */
export function serialise(el: Element, kind: 'inner' | 'outer'): string {
  const copy = el.cloneNode(true) as Element
  unmarkElement(copy)
  for (const child of copy.querySelectorAll('*')) unmarkElement(child)
  return kind === 'outer' ? copy.outerHTML : copy.innerHTML
}
