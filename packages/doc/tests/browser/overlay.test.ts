import { afterEach, describe, expect, it } from 'vitest'
import { analyse } from '../../src/html/editor/analyse.ts'
import { EDITABLE, SUGGESTED } from '../../src/html/editor/markers.ts'
import { type Laid, overlay } from '../../src/html/editor/overlay.ts'
import { applySuggestions, blockInFile, type Chain, hash } from '../../src/html/source.ts'
import { EDITOR_MARKS, FILES, loadFrame, removeFrames, suggesting } from './harness.ts'

afterEach(removeFrames)

const TABLE: Chain = [
  ['main', 1],
  ['table', 1],
]
const FEB: Chain = [...TABLE, ['tbody', 1], ['tr', 2], ['td', 3]]
const PARA: Chain = [
  ['main', 1],
  ['p', 2],
]
const TABLE_AFTER =
  '<thead><tr><th>Question</th><th>Owner</th></tr></thead><tbody><tr><td>Who signs off?</td><td>Product</td></tr></tbody>'

describe('overlay', () => {
  it('lays suggestions over the page, marked with who made each', async () => {
    const f = await loadFrame(FILES.notes)
    const a = analyse(f.doc, f.source)
    overlay(a, [
      {
        chain: [
          ['main', 1],
          ['h1', 1],
        ],
        kind: 'inner',
        table: false,
        after: 'Edited title',
        by: 'Ana',
      },
      {
        chain: PARA,
        kind: 'outer',
        table: false,
        after: '<ol><li>Now a list</li></ol>',
        by: 'Ben',
      },
      {
        chain: [
          ['main', 1],
          ['aside', 1],
        ],
        kind: 'inner',
        table: false,
        after: 'nowhere',
        by: 'Ana',
      },
    ])
    expect(f.$('h1').textContent).toBe('Edited title')
    expect(f.$('h1').getAttribute(SUGGESTED)).toBe('Ana')
    expect(f.$('h1').title).toBe('Suggested by Ana')
    const ol = f.$('main > ol')
    expect(ol.getAttribute(SUGGESTED)).toBe('Ben')
    expect(a.editable.get('main:1>p:2')?.el).toBe(ol)
    expect(a.editable.get('main:1>p:2')?.kind).toBe('outer')
    expect(f.doc.querySelectorAll(`[${SUGGESTED}]`)).toHaveLength(2)
  })

  it('leaves alone the block someone is typing in, and the table around it', async () => {
    const f = await loadFrame(FILES.notes)
    const a = analyse(f.doc, f.source)
    const laid: Laid[] = [
      { chain: FEB, kind: 'inner', table: false, after: 'March', by: 'Ana' },
      { chain: TABLE, kind: 'inner', table: true, after: TABLE_AFTER, by: 'Ana' },
      {
        chain: [
          ['main', 1],
          ['h1', 1],
        ],
        kind: 'inner',
        table: false,
        after: 'Edited',
        by: 'Ana',
      },
    ]
    overlay(a, laid, { leave: 'main:1>table:1>tbody:1>tr:2>td:3' })
    expect(f.$('tbody tr:nth-child(2) td:nth-child(3)').textContent).toBe('February')
    expect(f.doc.querySelectorAll('tbody tr')).toHaveLength(3)
    expect(f.$('h1').textContent).toBe('Edited')
  })

  it('round-trips a table suggestion: laid over, escalated, changed again, reverted', async () => {
    // someone's suggestion to the table, as the server holds it
    const first = await suggesting(FILES.notes)
    first.click(first.$('tbody tr:nth-child(2) td:nth-child(3)'))
    first.selectAll(first.$('tbody tr:nth-child(2) td:nth-child(3)'))
    await first.type('March')
    first.press('rowBelow')
    await first.type('Who signs off?')
    first.press('done')
    const held = first.pending.get('main:1>table:1')
    if (!held) throw new Error('no table suggestion')
    removeFrames()

    // the next person opens the page with it laid over
    const f = await loadFrame(FILES.notes)
    const a = analyse(f.doc, f.source)
    const published = f.$('table').innerHTML
    overlay(a, [{ chain: held.chain, kind: held.kind, table: true, after: held.html, by: 'Ana' }])
    const t = a.tables.get('main:1>table:1')
    expect(t?.escalated).toBe(true)
    expect(f.$('table').getAttribute(SUGGESTED)).toBe('Ana')
    expect(f.doc.querySelectorAll('tbody tr')).toHaveLength(4)
    expect([...a.editable.keys()].filter(k => k.startsWith('main:1>table:1>'))).toHaveLength(15)

    const { startSuggesting } = await import('../../src/html/editor/session.ts')
    const commits: (string | null)[] = []
    const stop = startSuggesting(f.doc, a, {
      onCommit: (b, html) => commits.push(b.role === 'table' ? html : `cell:${html}`),
    })
    const cell = f.$('tbody tr:nth-child(3) td')
    cell.dispatchEvent(new (f.win as typeof window).MouseEvent('click', { bubbles: true }))
    const r = f.doc.createRange()
    r.selectNodeContents(cell)
    f.doc.getSelection()?.removeAllRanges()
    f.doc.getSelection()?.addRange(r)
    f.doc.execCommand('insertText', false, 'Who signs off the rules?')
    f.doc
      .querySelector('fling-toolbar')
      ?.shadowRoot?.querySelector<HTMLElement>('[data-cmd="done"]')
      ?.click()
    const changed = commits.at(-1) ?? ''
    expect(changed).toMatch(/<td>Who signs off the rules\?<\/td>/)
    expect(changed).toMatch(/<td>March<\/td>/)
    expect(changed).not.toMatch(EDITOR_MARKS)

    cell.dispatchEvent(new (f.win as typeof window).MouseEvent('click', { bubbles: true }))
    f.doc
      .querySelector('fling-toolbar')
      ?.shadowRoot?.querySelector<HTMLElement>('[data-cmd="revert"]')
      ?.click()
    expect(commits.at(-1)).toBeNull()
    expect(t?.escalated).toBe(false)
    expect(f.$('table').hasAttribute(SUGGESTED)).toBe(false)
    expect(f.$('table').innerHTML.replaceAll(` ${EDITABLE}=""`, '')).toBe(published)
    expect(a.editable.has('main:1>table:1>tbody:1>tr:2>td:3')).toBe(true)
    stop()
  })

  it('shows the page as the file will read once the suggestions are taken in', async () => {
    const f = await loadFrame(FILES.notes)
    const a = analyse(f.doc, f.source)
    const laid: Laid[] = [
      { chain: FEB, kind: 'inner', table: false, after: 'March', by: 'Ana' },
      { chain: PARA, kind: 'outer', table: false, after: '<ul><li>A list</li></ul>', by: 'Ana' },
    ]
    overlay(a, laid)
    const splices = await Promise.all(
      laid.map(async s => ({
        ...s,
        beforeHash: await hash(blockInFile(f.source, s.chain, s.kind) ?? ''),
      }))
    )
    const { output } = await applySuggestions(f.source, splices)
    const taken = await loadFrame(output)
    expect(taken.$('main').textContent?.replace(/\s+/g, ' ')).toBe(
      f.$('main').textContent?.replace(/\s+/g, ' ')
    )
  })
})
