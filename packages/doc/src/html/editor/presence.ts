/**
 * Suggesting with others, on the page: where a caret or selection is in a block as character
 * offsets (so it means the same on another person's copy of the page, whatever inline elements
 * split the text), and drawing the others who are suggesting: an outline round their block in
 * their colour with a "Ana is suggesting" tag, their caret or tinted selection, and the advisory
 * lock's prompt when you go to suggest in a block they are in.
 *
 * Offsets count the characters of the block's text nodes in document order, as Range.toString()
 * does: a <br> or an image counts for nothing. A caret is `{at}`; a selection `{start, end}`.
 *
 * Everything is drawn in a shadow root on <html>, outside <body>, like the toolbar: the page's
 * styles can't reach it, it shifts no block's chain, and it never reaches a suggestion. It follows
 * scroll and resizes; `refresh` redraws after the page changes otherwise.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes.
 */

/** A caret `at` characters into a block's text, or a selection from `start` to `end`. */
export type Caret = { at: number } | { start: number; end: number }

/** Someone else suggesting in a block of this page. */
export interface PeerAt {
  id: string
  name: string
  colour: string
  /** the block they are in, on this page */
  el: HTMLElement
  /** their caret or selection in it, when known */
  caret: Caret | null
}

export interface Presence {
  host: HTMLElement
  /** Draws these peers (and only these), now. */
  draw(peers: readonly PeerAt[]): void
  /** Draws the same peers again where their blocks are now. */
  refresh(): void
  /**
   * The advisory lock: asks whether to suggest in `el`, where `name` is suggesting. Resolves true
   * on "Suggest anyway", false on Cancel, Esc, a click elsewhere, or another ask.
   */
  ask(el: HTMLElement, name: string): Promise<boolean>
  remove(): void
}

export const PRESENCE_TAG = 'fling-presence'

/** The offset of a boundary point within `block`'s text; null when it is outside the block. */
function offsetOf(block: Node, node: Node, offset: number): number | null {
  if (node !== block && !block.contains(node)) return null
  const r = (block.ownerDocument as Document).createRange()
  r.setStart(block, 0)
  r.setEnd(node, offset)
  return r.toString().length
}

/** Where the selection is in `block`, or null when it isn't (wholly) inside it. */
export function caretIn(block: HTMLElement, selection: Selection | null): Caret | null {
  if (!selection || selection.rangeCount === 0) return null
  const r = selection.getRangeAt(0)
  const start = offsetOf(block, r.startContainer, r.startOffset)
  const end = offsetOf(block, r.endContainer, r.endOffset)
  if (start === null || end === null) return null
  return start === end ? { at: start } : { start, end }
}

/** The text node and offset in it `n` characters into `block`; at its end when past it. */
function pointAt(block: HTMLElement, n: number): { node: Node; offset: number } {
  const doc = block.ownerDocument
  const walker = doc.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */)
  let left = Math.max(0, n)
  let last: Node | null = null
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const len = (t.textContent ?? '').length
    if (left <= len) return { node: t, offset: left }
    left -= len
    last = t
  }
  if (last) return { node: last, offset: (last.textContent ?? '').length }
  return { node: block, offset: block.childNodes.length }
}

/** The range a caret names in `block` (collapsed for `{at}`); offsets past the end clamp to it. */
export function rangeIn(block: HTMLElement, caret: Caret): Range {
  const r = block.ownerDocument.createRange()
  const [from, to] = 'at' in caret ? [caret.at, caret.at] : [caret.start, caret.end]
  const a = pointAt(block, from)
  r.setStart(a.node, a.offset)
  const b = pointAt(block, Math.max(from, to))
  r.setEnd(b.node, b.offset)
  return r
}

/** A colour the room sent, if it is one CSS can take as it is; else a neutral one. */
export const safeColour = (c: string) => (/^[#\w(). %,/-]{1,32}$/.test(c) ? c : '#6b7280')

const CSS = `
:host { all: initial; position: fixed; inset: 0; z-index: 2147483646; pointer-events: none; }
.peer { position: fixed; border: 2px solid var(--c); border-radius: 4px; box-sizing: border-box; }
.tag { position: absolute; inset-block-end: 100%; inset-inline-start: -2px; margin-block-end: 2px; font: 600 11px/1 system-ui, sans-serif; padding: 4px 7px; border-radius: 5px 5px 5px 0; color: #fff; background: var(--c); white-space: nowrap; }
.caret { position: fixed; inline-size: 2px; background: var(--c); margin-inline-start: -1px; animation: blink 1s steps(2) infinite; }
@keyframes blink { 50% { opacity: 0.25; } }
@media (prefers-reduced-motion: reduce) { .caret { animation: none; } }
.sel { position: fixed; background: color-mix(in srgb, var(--c) 22%, transparent); }
.lock { position: fixed; pointer-events: auto; inline-size: 17rem; max-inline-size: calc(100vw - 16px); box-sizing: border-box; padding: 12px; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; box-shadow: 0 10px 30px #0003; font: 13px/1.45 system-ui, sans-serif; color: #111827; }
.lock p { margin: 0 0 10px; }
.lock .row { display: flex; gap: 6px; justify-content: flex-end; }
.lock button { all: unset; font: 600 12px/1 system-ui, sans-serif; padding: 7px 10px; border-radius: 7px; cursor: pointer; color: #111827; }
.lock button:hover { background: #f3f4f6; }
.lock button:focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
.lock button.go { background: #2563eb; color: #fff; }
.lock button.go:hover { background: #1d4ed8; }
`

/** Adds the presence layer to the page, empty. */
export function createPresence(doc: Document): Presence {
  const win = doc.defaultView as Window
  const host = doc.createElement(PRESENCE_TAG)
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `<style>${CSS}</style><div class="layer"></div>`
  const layer = shadow.querySelector('.layer') as HTMLElement
  doc.documentElement.append(host)

  let peers: readonly PeerAt[] = []
  let frame = 0

  const box = (
    cls: string,
    colour: string,
    r: { left: number; top: number; width: number; height: number }
  ) => {
    const el = doc.createElement('div')
    el.className = cls
    el.style.setProperty('--c', colour)
    el.style.left = `${Math.round(r.left)}px`
    el.style.top = `${Math.round(r.top)}px`
    el.style.width = `${Math.round(r.width)}px`
    el.style.height = `${Math.round(r.height)}px`
    layer.append(el)
    return el
  }

  const paint = () => {
    frame = 0
    layer.replaceChildren()
    for (const p of peers) {
      if (!p.el.isConnected) continue
      const colour = safeColour(p.colour)
      const r = p.el.getBoundingClientRect()
      const outline = box('peer', colour, {
        left: r.left - 4,
        top: r.top - 4,
        width: r.width + 8,
        height: r.height + 8,
      })
      outline.dataset.peer = p.id
      const tag = doc.createElement('span')
      tag.className = 'tag'
      tag.textContent = `${p.name} is suggesting`
      outline.append(tag)
      if (!p.caret) continue
      const range = rangeIn(p.el, p.caret)
      if (range.collapsed) {
        const at = range.getClientRects()[0] ?? range.getBoundingClientRect()
        const line = at.height ? at : { left: r.left, top: r.top, height: 0 }
        const height = line.height || parseFloat(win.getComputedStyle(p.el).lineHeight) || 18
        box('caret', colour, { left: line.left, top: line.top, width: 2, height }).dataset.peer =
          p.id
      } else {
        for (const s of range.getClientRects()) {
          if (s.width === 0) continue
          box('sel', colour, s).dataset.peer = p.id
        }
      }
    }
  }
  const schedule = () => {
    if (!frame) frame = win.requestAnimationFrame(paint)
  }

  let asking: { done: (yes: boolean) => void } | null = null
  const ask = (el: HTMLElement, name: string) =>
    new Promise<boolean>(resolve => {
      asking?.done(false)
      const card = doc.createElement('div')
      card.className = 'lock'
      card.setAttribute('role', 'alertdialog')
      card.setAttribute('aria-label', `${name} is suggesting here`)
      const p = doc.createElement('p')
      const b = doc.createElement('b')
      b.textContent = `${name} is suggesting here.`
      p.append(
        b,
        ` If you both change this block, the latest suggestion wins and ${name} will see that yours replaced theirs.`
      )
      const row = doc.createElement('div')
      row.className = 'row'
      const cancel = doc.createElement('button')
      cancel.type = 'button'
      cancel.dataset.answer = 'cancel'
      cancel.textContent = 'Cancel'
      const go = doc.createElement('button')
      go.type = 'button'
      go.className = 'go'
      go.dataset.answer = 'anyway'
      go.textContent = 'Suggest anyway'
      row.append(cancel, go)
      card.append(p, row)
      shadow.append(card)
      const r = el.getBoundingClientRect()
      const width = card.getBoundingClientRect().width || 272
      const height = card.getBoundingClientRect().height || 120
      const below = r.bottom + 10 + height <= win.innerHeight
      card.style.top = `${Math.max(8, below ? r.bottom + 10 : r.top - height - 10)}px`
      card.style.left = `${Math.max(8, Math.min(r.left + r.width * 0.4, win.innerWidth - width - 8))}px`

      const done = (yes: boolean) => {
        if (asking !== state) return
        asking = null
        card.remove()
        doc.removeEventListener('keydown', onKey, true)
        doc.removeEventListener('mousedown', onOutside, true)
        resolve(yes)
      }
      const state = { done }
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        done(false)
      }
      // a press anywhere but the card is a no
      const onOutside = (e: MouseEvent) => {
        if (e.target !== host) done(false)
      }
      card.addEventListener('mousedown', e => e.stopPropagation())
      cancel.addEventListener('click', () => done(false))
      go.addEventListener('click', () => done(true))
      doc.addEventListener('keydown', onKey, true)
      doc.addEventListener('mousedown', onOutside, true)
      asking = state
      go.focus()
    })

  win.addEventListener('scroll', schedule, true)
  win.addEventListener('resize', schedule)

  return {
    host,
    draw(next) {
      peers = next
      if (frame) win.cancelAnimationFrame(frame)
      paint()
    },
    refresh: schedule,
    ask,
    remove() {
      asking?.done(false)
      if (frame) win.cancelAnimationFrame(frame)
      win.removeEventListener('scroll', schedule, true)
      win.removeEventListener('resize', schedule)
      host.remove()
    },
  }
}
