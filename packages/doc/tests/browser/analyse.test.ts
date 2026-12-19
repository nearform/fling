import { afterEach, describe, expect, it } from 'vitest'
import { analyse, liveChain, REASONS } from '../../src/html/editor/analyse.ts'
import { serialise, tip, untip } from '../../src/html/editor/markers.ts'
import { blockInFile, chainKey } from '../../src/html/source.ts'
import { FILES, loadFrame, removeFrames } from './harness.ts'

afterEach(removeFrames)

describe('analyse', () => {
  it("refuses what the page's script built or changed, and takes the rest", async () => {
    const f = await loadFrame(FILES.index)
    const a = analyse(f.doc, f.source)
    const reasonOf = (el: Element) => a.refused.find(r => r.el === el)?.reason
    expect(reasonOf(f.$('#built-by-script p'))).toBe(REASONS.built)
    expect(reasonOf(f.$('.hero .eyebrow'))).toBe(REASONS.changed)
    expect(a.editable.size).toBeGreaterThan(200)
    const taken = [...a.editable.values()].map(b => b.el)
    expect(taken).toContain(f.$('#ask > p:nth-of-type(2)'))
    expect(taken).toContain(f.$('#ask .card h3'))
    expect(taken).not.toContain(f.$('.hero .eyebrow'))
  })

  it("names each block by a chain that finds it in the file, with the file's text", async () => {
    const f = await loadFrame(FILES.notes)
    const a = analyse(f.doc, f.source)
    for (const b of a.editable.values()) {
      expect(b.key).toBe(chainKey(liveChain(b.el)))
      const inFile = blockInFile(f.source, b.chain, 'inner')
      expect(inFile, b.key).not.toBeNull()
    }
    expect(liveChain(f.$('tbody tr:nth-child(2) td:nth-child(3)'))).toEqual([
      ['main', 1],
      ['table', 1],
      ['tbody', 1],
      ['tr', 2],
      ['td', 3],
    ])
  })

  it('takes a list as one block, and links a simple table to its cells', async () => {
    const f = await loadFrame(FILES.notes)
    const a = analyse(f.doc, f.source)
    const list = [...a.editable.values()].find(b => b.el === f.$('main ul'))
    expect(list?.role).toBe('list')
    expect([...a.editable.values()].some(b => b.el.localName === 'li')).toBe(false)
    const table = a.tables.get('main:1>table:1')
    expect(table?.spans).toBe(false)
    const cells = [...a.editable.values()].filter(b => b.el.matches('td, th'))
    expect(cells).toHaveLength(12)
    for (const c of cells) expect(c.table).toBe(table)
  })

  it('refuses an element that mixes text and blocks, and looks inside it', async () => {
    const source = '<!doctype html><body><div>loose text<p>inside</p></div></body>'
    const f = await loadFrame(source)
    const a = analyse(f.doc, source)
    expect(a.refused.map(r => r.reason)).toEqual([REASONS.mixed])
    expect([...a.editable.values()].map(b => b.el.textContent)).toEqual(['inside'])
  })

  it('finds cells through a <tbody> the file never wrote, and empty cells as places to type', async () => {
    const source =
      '<!doctype html><body><table><tr><td>a</td><td></td></tr></table><p>text</p></body>'
    const f = await loadFrame(source)
    const a = analyse(f.doc, source)
    expect(a.tables.size).toBe(1)
    expect([...a.editable.keys()]).toEqual([
      'table:1>tbody:1>tr:1>td:1',
      'table:1>tbody:1>tr:1>td:2',
      'p:1',
    ])
  })

  it('marks a table with merged cells as taking rows only', async () => {
    const source =
      '<!doctype html><body><table><tr><td colspan="2">wide</td></tr><tr><td>a</td><td>b</td></tr></table></body>'
    const f = await loadFrame(source)
    expect(analyse(f.doc, source).tables.get('table:1')?.spans).toBe(true)
  })

  it('leaves code, raw text, media, forms, foreign content and custom elements alone', async () => {
    const source =
      '<!doctype html><body><pre>code</pre><button>b</button><my-widget><p>inside</p></my-widget><textarea>t</textarea><xmp>x</xmp><noembed>n</noembed><title>t</title><svg><text>s</text></svg><p>text</p></body>'
    const f = await loadFrame(source)
    const a = analyse(f.doc, source)
    expect([...a.editable.keys()]).toEqual(['p:1'])
    expect(a.refused).toEqual([])
  })

  it('takes only the elements a text block may be, and looks inside the rest', async () => {
    const source =
      '<!doctype html><body><form><b>bold</b> <i>it</i></form><dl><dt>term</dt><dd>says</dd></dl></body>'
    const f = await loadFrame(source)
    expect([...analyse(f.doc, source).editable.keys()]).toEqual([
      'form:1>b:1',
      'form:1>i:1',
      'dl:1>dt:1',
      'dl:1>dd:1',
    ])
  })
})

describe('markers', () => {
  it('serialise leaves out the editor marks and puts back the page title', async () => {
    const f = await loadFrame(
      '<!doctype html><body><p title="own">a <abbr title="x">b</abbr></p><p>c</p></body>'
    )
    const [p1, p2] = [...f.doc.querySelectorAll('p')]
    tip(p1, 'Suggested by Ana')
    tip(p2, 'Suggested by Ben')
    p1.setAttribute('data-fling-editable', '')
    p1.contentEditable = 'true'
    expect(p1.title).toBe('Suggested by Ana')
    expect(serialise(p1, 'outer')).toBe('<p title="own">a <abbr title="x">b</abbr></p>')
    expect(serialise(p2, 'outer')).toBe('<p>c</p>')
    untip(p1)
    untip(p2)
    expect(p1.title).toBe('own')
    expect(p2.hasAttribute('title')).toBe(false)
  })
})
