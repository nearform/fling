import { CommentAnchorSchema } from '@fling/shared'
import { VIEW_BEACON } from '@fling/shared/view-beacon'
import { describe, expect, it } from 'vitest'
import {
  adjustBox,
  anchorFor,
  buildSelector,
  countsView,
  framedPath,
  holdsBox,
  leavesSite,
  locateQuote,
  nudge,
  offscreenPins,
  PIN_BOX_MIN,
  PIN_NUDGE,
  refreshTarget,
  resolveAnchor,
  type SelectorNode,
  undoTarget,
} from '../src/lib/review-shell'

/** A tiny element tree: enough of the DOM for buildSelector. */
function el(
  tagName: string,
  attrs: Record<string, string> = {},
  children: SelectorNode[] = []
): SelectorNode {
  const node: SelectorNode = {
    tagName: tagName.toUpperCase(),
    id: attrs.id ?? '',
    getAttribute: name => attrs[name] ?? null,
    parentElement: null,
    previousElementSibling: null,
  }
  let prev: SelectorNode | null = null
  for (const child of children) {
    child.parentElement = node
    child.previousElementSibling = prev
    prev = child
  }
  return node
}

const always = () => true

describe('buildSelector', () => {
  it('stops at the nearest unique id, with an nth-of-type chain below it', () => {
    const target = el('span')
    el('html', {}, [
      el('body', {}, [el('main', { id: 'content' }, [el('p'), el('p', {}, [el('em'), target])])]),
    ])
    expect(buildSelector(target, always)).toBe('#content > p:nth-of-type(2) > span:nth-of-type(1)')
  })

  it('skips an id that is not unique, and quotes one that is not a plain identifier', () => {
    const dup = el('b')
    el('html', {}, [el('body', {}, [el('div', { id: 'x' }, [dup])])])
    expect(buildSelector(dup, s => s !== '#x')).toBe('body > div:nth-of-type(1) > b:nth-of-type(1)')

    const odd = el('i', { id: '1 "a"' })
    el('html', {}, [el('body', {}, [odd])])
    expect(buildSelector(odd, always)).toBe('[id="1 \\"a\\""]')
  })

  it('uses a unique data-testid when there is no id', () => {
    const btn = el('button')
    el('html', {}, [el('body', {}, [el('section', { 'data-testid': 'hero' }, [btn])])])
    expect(buildSelector(btn, always)).toBe('section[data-testid="hero"] > button:nth-of-type(1)')
  })

  it('gives up on a selector longer than an anchor holds', () => {
    const leaf = el('div')
    let root = leaf
    for (let i = 0; i < 40; i++) root = el('div', {}, [root])
    el('html', {}, [el('body', {}, [root])])
    expect(buildSelector(leaf, always)).toBeUndefined()
  })
})

describe('anchors', () => {
  const view = { width: 1000, height: 500, scrollX: 0, scrollY: 1200 }

  it('records the element, the point inside it, the document point, scroll, viewport and hash', () => {
    const anchor = anchorFor({ clientX: 250, clientY: 100 }, view, '#/settings', {
      selector: '#card',
      box: { left: 200, top: 50, width: 200, height: 100 },
    })
    expect(anchor).toEqual({
      x: 25,
      y: 20,
      docX: 250,
      docY: 1300,
      scrollX: 0,
      scrollY: 1200,
      vw: 1000,
      vh: 500,
      hash: '#/settings',
      selector: '#card',
      ex: 25,
      ey: 50,
    })
    expect(CommentAnchorSchema.parse(anchor)).toEqual(anchor)
  })

  it('resolves through the element first, wherever it now is', () => {
    const anchor = anchorFor({ clientX: 250, clientY: 100 }, view, '', {
      selector: '#card',
      box: { left: 200, top: 50, width: 200, height: 100 },
    })
    // a narrower screen, scrolled elsewhere: the card moved and grew
    const now = { width: 400, height: 800, scrollX: 0, scrollY: 0 }
    expect(
      resolveAnchor(anchor, now, () => ({ left: 10, top: 600, width: 380, height: 200 }))
    ).toEqual({ x: 105, y: 700, inDocument: true })
  })

  it('falls back to the document point when the element is gone or has no box', () => {
    const anchor = anchorFor({ clientX: 250, clientY: 100 }, view, '', {
      selector: '#gone',
      box: { left: 0, top: 0, width: 1, height: 1 },
    })
    const now = { width: 1000, height: 500, scrollX: 0, scrollY: 1000 }
    expect(resolveAnchor(anchor, now, () => null)).toEqual({ x: 250, y: 300, inDocument: true })
    expect(resolveAnchor(anchor, now, () => ({ left: 0, top: 0, width: 0, height: 0 }))).toEqual({
      x: 250,
      y: 300,
      inDocument: true,
    })
  })

  it('records an area as its top-left spot and its size, in the element and the document', () => {
    const anchor = anchorFor(
      { clientX: 250, clientY: 100, width: 100, height: 25 },
      view,
      '',
      { selector: '#card', box: { left: 200, top: 50, width: 200, height: 100 } },
      '  The   heading\n is too big '
    )
    expect(anchor).toMatchObject({
      ex: 25,
      ey: 50,
      ew: 50,
      eh: 25,
      docX: 250,
      docY: 1300,
      docW: 100,
      docH: 25,
      quote: 'The heading is too big',
    })
    expect(CommentAnchorSchema.parse(anchor)).toEqual(anchor)
    expect(
      anchorFor({ clientX: 1, clientY: 1 }, view, '', null, 'x'.repeat(900)).quote
    ).toHaveLength(500)
  })

  it('resolves an area through the element, scaling with it, then the document', () => {
    const anchor = anchorFor({ clientX: 250, clientY: 100, width: 100, height: 25 }, view, '', {
      selector: '#card',
      box: { left: 200, top: 50, width: 200, height: 100 },
    })
    const now = { width: 400, height: 800, scrollX: 0, scrollY: 0 }
    expect(
      resolveAnchor(anchor, now, () => ({ left: 0, top: 600, width: 400, height: 200 }))
    ).toEqual({
      x: 100,
      y: 700,
      inDocument: true,
      rects: [{ left: 100, top: 700, width: 200, height: 50 }],
    })
    expect(resolveAnchor(anchor, { ...now, scrollY: 1000 }, () => null)).toEqual({
      x: 250,
      y: 300,
      inDocument: true,
      rects: [{ left: 250, top: 300, width: 100, height: 25 }],
    })
  })

  it('resolves quoted text to its lines first, and to the area when the text has changed', () => {
    const anchor = anchorFor(
      { clientX: 250, clientY: 100, width: 100, height: 25 },
      view,
      '',
      { selector: '#card', box: { left: 200, top: 50, width: 200, height: 100 } },
      'is too big'
    )
    const card = () => ({ left: 200, top: 50, width: 200, height: 100 })
    const lines = [
      { left: 210, top: 60, width: 80, height: 16 },
      { left: 200, top: 76, width: 30, height: 16 },
    ]
    expect(resolveAnchor(anchor, view, card, () => lines)).toEqual({
      x: 210,
      y: 60,
      inDocument: true,
      rects: lines,
    })
    expect(resolveAnchor(anchor, view, card, () => null).rects).toEqual([
      { left: 250, top: 100, width: 100, height: 25 },
    ])
  })

  it('places an x/y-only anchor in the viewport', () => {
    expect(resolveAnchor({ x: 50, y: 10 }, view, () => null)).toEqual({
      x: 500,
      y: 50,
      inDocument: false,
    })
  })
})

describe('locateQuote', () => {
  it('finds a quote across text nodes, ignoring how whitespace differs', () => {
    // <p>The <em>quick</em></p><p>brown fox</p>: the selection reads "quick\n\nbrown"
    const texts = ['The ', 'quick', 'brown fox']
    expect(locateQuote(texts, 'quick\n\nbrown')).toEqual({ start: [1, 0], end: [2, 5] })
    expect(locateQuote(texts, 'fox')).toEqual({ start: [2, 6], end: [2, 9] })
  })

  it('is null for text that is not there, or only whitespace', () => {
    expect(locateQuote(['The quick'], 'slow')).toBeNull()
    expect(locateQuote(['The quick'], ' \n ')).toBeNull()
  })
})

describe('framedPath', () => {
  const origin = 'https://deck.sites.example.test'

  it('keeps a path on this origin, with its query and hash', () => {
    expect(framedPath('/docs/?a=1#/b', origin)).toBe('/docs/?a=1#/b')
    expect(framedPath('/', origin)).toBe('/')
  })

  it('never leaves the origin or frames the shell itself', () => {
    for (const raw of [
      null,
      '',
      'docs/',
      '//evil.example/x',
      '/\\evil.example',
      'https://evil.example/',
      'javascript:alert(1)',
      '/_fling/review.html?path=/',
    ]) {
      expect(framedPath(raw, origin)).toBe('/')
    }
  })
})

describe('leavesSite', () => {
  const origin = 'https://deck.sites.example.test'
  it('is true only for http(s) on another origin', () => {
    expect(leavesSite('https://fling.example.test/', origin)).toBe(true)
    expect(leavesSite('http://deck.sites.example.test/', origin)).toBe(true)
    expect(leavesSite('/next.html', origin)).toBe(false)
    expect(leavesSite(`${origin}/a`, origin)).toBe(false)
    expect(leavesSite('mailto:a@example.test', origin)).toBe(false)
  })
})

describe('countsView', () => {
  const beacon = [{ textContent: VIEW_BEACON.replace(/^<script>|<\/script>$/g, '') }]
  it('counts a framed page that carries the beacon in review mode', () => {
    expect(countsView(false, beacon)).toBe(true)
  })

  it('never counts in preview mode', () => {
    expect(countsView(true, beacon)).toBe(false)
  })

  it('counts nothing for a page without the beacon (uncounted version, 404 page, a file)', () => {
    expect(countsView(false, [])).toBe(false)
    expect(countsView(false, [{ textContent: 'console.log(1)' }])).toBe(false)
  })
})

describe('offscreenPins', () => {
  it('counts the pins above and below the viewport, and finds the nearest each way', () => {
    const off = offscreenPins(
      [
        { id: 'far-up', y: -900, inDocument: true },
        { id: 'up', y: -20, inDocument: true },
        { id: 'here', y: 300, inDocument: true },
        { id: 'down', y: 820, inDocument: true },
        { id: 'far-down', y: 2000, inDocument: true },
        { id: 'viewport', y: -50, inDocument: false },
      ],
      800
    )
    expect(off).toEqual({
      above: { count: 2, nearest: 'up' },
      below: { count: 2, nearest: 'down' },
    })
    expect(offscreenPins([], 800)).toEqual({
      above: { count: 0, nearest: null },
      below: { count: 0, nearest: null },
    })
  })
})

describe('adjusting a pin', () => {
  const doc = { left: 0, top: -500, width: 1000, height: 2000 }
  const box = { left: 100, top: 100, width: 200, height: 100 }

  it('moves a box whole, kept inside the document', () => {
    expect(adjustBox(box, 'move', 30, -20, doc)).toEqual({ ...box, left: 130, top: 80 })
    expect(adjustBox(box, 'move', -500, -900, doc)).toEqual({ ...box, left: 0, top: -500 })
    expect(adjustBox(box, 'move', 5000, 5000, doc)).toEqual({ ...box, left: 800, top: 1400 })
  })

  it('moves a spot, a box of no size, up to the document’s edges', () => {
    const spot = { left: 10, top: 10, width: 0, height: 0 }
    expect(adjustBox(spot, 'move', 2000, 0, doc)).toEqual({ ...spot, left: 1000 })
  })

  it('resizes from a corner, the opposite one fixed', () => {
    expect(adjustBox(box, 'se', 50, 20, doc)).toEqual({ ...box, width: 250, height: 120 })
    expect(adjustBox(box, 'nw', -50, -20, doc)).toEqual({
      left: 50,
      top: 80,
      width: 250,
      height: 120,
    })
    expect(adjustBox(box, 'ne', 10, 10, doc)).toEqual({
      left: 100,
      top: 110,
      width: 210,
      height: 90,
    })
    expect(adjustBox(box, 'sw', 10, 10, doc)).toEqual({
      left: 110,
      top: 100,
      width: 190,
      height: 110,
    })
  })

  it('never shrinks below the smallest box, nor grows past the document', () => {
    const small = adjustBox(box, 'se', -1000, -1000, doc)
    expect(small).toEqual({ ...box, width: PIN_BOX_MIN, height: PIN_BOX_MIN })
    const flipped = adjustBox(box, 'nw', 1000, 1000, doc)
    expect(flipped).toEqual({
      left: 300 - PIN_BOX_MIN,
      top: 200 - PIN_BOX_MIN,
      width: PIN_BOX_MIN,
      height: PIN_BOX_MIN,
    })
    expect(adjustBox(box, 'se', 5000, 5000, doc)).toEqual({ ...box, width: 900, height: 1400 })
    expect(adjustBox(box, 'nw', -5000, -5000, doc)).toEqual({
      left: 0,
      top: -500,
      width: 300,
      height: 700,
    })
  })

  it('arrow keys move by a step (Shift: 1 px), Alt resizes from the bottom-right', () => {
    const key = (k: string, mods: { shiftKey?: boolean; altKey?: boolean } = {}) =>
      nudge({ key: k, shiftKey: false, altKey: false, ...mods })
    expect(key('ArrowRight')).toEqual({ grip: 'move', dx: PIN_NUDGE, dy: 0 })
    expect(key('ArrowUp', { shiftKey: true })).toEqual({ grip: 'move', dx: 0, dy: -1 })
    expect(key('ArrowDown', { altKey: true })).toEqual({ grip: 'se', dx: 0, dy: PIN_NUDGE })
    expect(key('Enter')).toBeNull()
  })

  it('anchors a moved box on the element that holds it', () => {
    const section = { left: 0, top: 0, width: 500, height: 400 }
    const moved = adjustBox(box, 'move', 250, 0, doc)
    expect(holdsBox(section, box)).toBe(true)
    expect(holdsBox(section, moved)).toBe(false)
    const view = { width: 1000, height: 800, scrollX: 0, scrollY: 0 }
    const anchor = anchorFor(
      { clientX: box.left, clientY: box.top, width: box.width, height: box.height },
      view,
      '',
      { selector: 'section', box: section }
    )
    expect(anchor).toMatchObject({ docX: 100, docY: 100, docW: 200, docH: 100, ew: 40, eh: 25 })
  })
})

describe('undoTarget', () => {
  it('goes back to the last page twice, then home, then stops', () => {
    expect([1, 2, 3, 4].map(n => undoTarget(n, '/deck.html'))).toEqual([
      '/deck.html',
      '/deck.html',
      '/',
      null,
    ])
  })

  it('stops after the third when the last page is the home page (a redirecting index.html)', () => {
    expect([1, 2, 3].map(n => undoTarget(n, '/'))).toEqual(['/', '/', null])
  })
})

describe('refreshTarget', () => {
  const base = 'https://a.sites.example/deck/'

  it('reads the URL a meta refresh sends the page to, made absolute', () => {
    expect(refreshTarget('0; url=https://b.sites.example/kickoff.html', base)).toBe(
      'https://b.sites.example/kickoff.html'
    )
    expect(refreshTarget("5;URL='next.html'", base)).toBe('https://a.sites.example/deck/next.html')
    expect(refreshTarget('0,url=/x', base)).toBe('https://a.sites.example/x')
  })

  it('is null for a refresh that only reloads, or none', () => {
    expect(refreshTarget('30', base)).toBeNull()
    expect(refreshTarget(null, base)).toBeNull()
  })
})
