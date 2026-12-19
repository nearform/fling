import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type Caret,
  caretIn,
  createPresence,
  PRESENCE_TAG,
  rangeIn,
} from '../../src/html/editor/presence.ts'
import { FILES, loadFrame, removeFrames, suggesting } from './harness.ts'

afterEach(removeFrames)

const PAGE = `<!doctype html><html><head><style>body { font: 16px/1.5 sans-serif; margin: 40px; }</style></head>
<body><main>
<p id="p">We will <b>launch</b> on <a href="/x">every <i>Fling</i> instance</a> soon.</p>
<p id="other">Another block.</p>
<p id="empty"></p>
</main></body></html>`

const TEXT = 'We will launch on every Fling instance soon.'

function select(doc: Document, r: Range) {
  const sel = doc.getSelection() as Selection
  sel.removeAllRanges()
  sel.addRange(r)
  return sel
}

describe('carets as character offsets in a block', () => {
  it('round-trips every caret and selection across inline elements', async () => {
    const f = await loadFrame(PAGE)
    const p = f.$('#p')
    expect(p.textContent).toBe(TEXT)
    for (let at = 0; at <= TEXT.length; at++) {
      const sel = select(f.doc, rangeIn(p, { at }))
      expect(caretIn(p, sel)).toEqual({ at })
    }
    for (const [start, end] of [
      [0, TEXT.length],
      [8, 14],
      [3, 26],
      [18, 29],
    ] as const) {
      const r = rangeIn(p, { start, end })
      expect(r.toString()).toBe(TEXT.slice(start, end))
      expect(caretIn(p, select(f.doc, r))).toEqual({ start, end })
    }
  })

  it('reads a selection the browser made inside inline elements', async () => {
    const f = await loadFrame(PAGE)
    const p = f.$('#p')
    const fling = f.$('#p i').firstChild as Text
    const r = f.doc.createRange()
    r.setStart(f.$('#p b').firstChild as Text, 2)
    r.setEnd(fling, 3)
    expect(caretIn(p, select(f.doc, r))).toEqual({ start: 10, end: 27 })
    // a boundary between elements, as an element offset
    const between = f.doc.createRange()
    between.setStart(p, 2)
    between.collapse(true)
    expect(caretIn(p, select(f.doc, between))).toEqual({ at: 14 })
  })

  it('is null for a selection outside the block, or none', async () => {
    const f = await loadFrame(PAGE)
    const p = f.$('#p')
    const r = f.doc.createRange()
    r.selectNodeContents(f.$('#other'))
    expect(caretIn(p, select(f.doc, r))).toBeNull()
    const across = f.doc.createRange()
    across.setStart(p.firstChild as Text, 1)
    across.setEnd(f.$('#other').firstChild as Text, 2)
    expect(caretIn(p, select(f.doc, across))).toBeNull()
    f.doc.getSelection()?.removeAllRanges()
    expect(caretIn(p, f.doc.getSelection())).toBeNull()
  })

  it('clamps offsets past the end, and places a caret in an empty block', async () => {
    const f = await loadFrame(PAGE)
    expect(caretIn(f.$('#p'), select(f.doc, rangeIn(f.$('#p'), { at: 999 })))).toEqual({
      at: TEXT.length,
    })
    const empty = rangeIn(f.$('#empty'), { at: 3 })
    expect(empty.collapsed).toBe(true)
    expect(empty.startContainer).toBe(f.$('#empty'))
  })
})

describe('drawing others who are suggesting', () => {
  const shadow = (doc: Document) =>
    doc.querySelector(PRESENCE_TAG)?.shadowRoot as ShadowRoot | undefined

  it('outlines their block with their name, in their colour, outside the body', async () => {
    const f = await loadFrame(PAGE)
    const presence = createPresence(f.doc)
    const p = f.$('#p')
    presence.draw([{ id: 'ana', name: 'Ana', colour: 'hsl(200 75% 45%)', el: p, caret: null }])
    expect(presence.host.parentNode).toBe(f.doc.documentElement)
    expect(f.doc.body.contains(presence.host)).toBe(false)
    const outline = shadow(f.doc)?.querySelector<HTMLElement>('.peer[data-peer="ana"]')
    expect(outline?.textContent).toBe('Ana is suggesting')
    expect(outline?.style.getPropertyValue('--c')).toBe('hsl(200 75% 45%)')
    const box = outline?.getBoundingClientRect() as DOMRect
    const r = p.getBoundingClientRect()
    expect(box.left).toBeLessThan(r.left)
    expect(box.right).toBeGreaterThan(r.right)
    expect(box.top).toBeLessThan(r.top)
    expect(p.outerHTML).not.toMatch(/fling|style=/)
  })

  it('draws their caret where it is, and their selection tinted', async () => {
    const f = await loadFrame(PAGE)
    const presence = createPresence(f.doc)
    const p = f.$('#p')
    const at: Caret = { at: 8 }
    presence.draw([{ id: 'ana', name: 'Ana', colour: 'red', el: p, caret: at }])
    const caret = shadow(f.doc)?.querySelector<HTMLElement>('.caret') as HTMLElement
    const want = rangeIn(p, at).getClientRects()[0] as DOMRect
    expect(Math.abs(caret.getBoundingClientRect().left - want.left)).toBeLessThanOrEqual(1.5)
    expect(caret.getBoundingClientRect().height).toBeGreaterThan(8)
    expect(shadow(f.doc)?.querySelectorAll('.sel')).toHaveLength(0)

    presence.draw([{ id: 'ana', name: 'Ana', colour: 'red', el: p, caret: { start: 8, end: 29 } }])
    const sels = [...(shadow(f.doc)?.querySelectorAll<HTMLElement>('.sel') ?? [])]
    expect(sels.length).toBeGreaterThan(0)
    const word = rangeIn(p, { start: 8, end: 14 }).getBoundingClientRect()
    expect(
      Math.abs((sels[0] as HTMLElement).getBoundingClientRect().left - word.left)
    ).toBeLessThan(1.5)
    expect(shadow(f.doc)?.querySelector('.caret')).toBeNull()
  })

  it('clears what it drew, takes no unsafe colour, and goes when removed', async () => {
    const f = await loadFrame(PAGE)
    const presence = createPresence(f.doc)
    presence.draw([
      { id: 'a', name: 'Ana', colour: 'red;background:url(x)', el: f.$('#p'), caret: { at: 1 } },
      { id: 'b', name: 'Ben', colour: '#0891b2', el: f.$('#other'), caret: null },
    ])
    expect(shadow(f.doc)?.querySelectorAll('.peer')).toHaveLength(2)
    const ana = shadow(f.doc)?.querySelector<HTMLElement>('.peer[data-peer="a"]')
    expect(ana?.style.getPropertyValue('--c')).toBe('#6b7280')
    presence.draw([{ id: 'b', name: 'Ben', colour: '#0891b2', el: f.$('#other'), caret: null }])
    expect(shadow(f.doc)?.querySelectorAll('.peer')).toHaveLength(1)
    expect(shadow(f.doc)?.querySelectorAll('.caret')).toHaveLength(0)
    presence.draw([])
    expect(shadow(f.doc)?.querySelectorAll('.peer, .caret, .sel')).toHaveLength(0)
    presence.remove()
    expect(f.doc.querySelector(PRESENCE_TAG)).toBeNull()
  })

  it('leaves out a block that is no longer on the page', async () => {
    const f = await loadFrame(PAGE)
    const presence = createPresence(f.doc)
    const gone = f.$('#other')
    gone.remove()
    presence.draw([{ id: 'b', name: 'Ben', colour: 'red', el: gone, caret: { at: 1 } }])
    expect(shadow(f.doc)?.querySelectorAll('.peer')).toHaveLength(0)
  })
})

describe('the advisory lock', () => {
  const button = (doc: Document, answer: string) =>
    doc
      .querySelector(PRESENCE_TAG)
      ?.shadowRoot?.querySelector<HTMLButtonElement>(
        `[data-answer="${answer}"]`
      ) as HTMLButtonElement

  it('asks, and answers Suggest anyway, Cancel or Esc', async () => {
    const f = await loadFrame(PAGE)
    const presence = createPresence(f.doc)
    const yes = presence.ask(f.$('#p'), 'Ben')
    const card = f.doc.querySelector(PRESENCE_TAG)?.shadowRoot?.querySelector('.lock')
    expect(card?.textContent).toContain('Ben is suggesting here.')
    expect(card?.textContent).toContain('the latest suggestion wins')
    button(f.doc, 'anyway').click()
    expect(await yes).toBe(true)
    expect(f.doc.querySelector(PRESENCE_TAG)?.shadowRoot?.querySelector('.lock')).toBeNull()

    const no = presence.ask(f.$('#p'), 'Ben')
    button(f.doc, 'cancel').click()
    expect(await no).toBe(false)

    const esc = presence.ask(f.$('#p'), 'Ben')
    f.doc.dispatchEvent(new (f.win as typeof window).KeyboardEvent('keydown', { key: 'Escape' }))
    expect(await esc).toBe(false)
  })

  it('a second ask, a press elsewhere or removal answers no', async () => {
    const f = await loadFrame(PAGE)
    const presence = createPresence(f.doc)
    const first = presence.ask(f.$('#p'), 'Ben')
    const second = presence.ask(f.$('#other'), 'Ana')
    expect(await first).toBe(false)
    f.$('#other').dispatchEvent(
      new (f.win as typeof window).MouseEvent('mousedown', { bubbles: true })
    )
    expect(await second).toBe(false)
    const third = presence.ask(f.$('#p'), 'Ben')
    presence.remove()
    expect(await third).toBe(false)
  })

  it('holds a block back until answered, as confirmEnter', async () => {
    let ask: (el: HTMLElement) => Promise<boolean> = async () => true
    const onActivate = vi.fn()
    const s = await suggesting(FILES.notes, {
      onActivate,
      confirmEnter: b => ask(b.el),
    })
    const presence = createPresence(s.doc)
    ask = el => presence.ask(el, 'Ben')
    const h1 = s.$('h1')
    s.click(h1)
    await vi.waitFor(() => expect(button(s.doc, 'cancel')).toBeTruthy())
    // a click on the prompt is not a click elsewhere in the page
    s.click(presence.host)
    button(s.doc, 'cancel').click()
    await vi.waitFor(() => expect(button(s.doc, 'cancel')).toBeFalsy())
    expect(h1.hasAttribute('contenteditable')).toBe(false)
    expect(onActivate).not.toHaveBeenCalled()

    s.click(h1)
    await vi.waitFor(() => expect(button(s.doc, 'anyway')).toBeTruthy())
    s.click(presence.host)
    button(s.doc, 'anyway').click()
    await vi.waitFor(() => expect(h1.contentEditable).toBe('true'))
    expect(onActivate).toHaveBeenLastCalledWith(expect.objectContaining({ el: h1 }))
    s.stop()
  })
})
