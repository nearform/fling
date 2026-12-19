import { afterEach, describe, expect, it, vi } from 'vitest'
import { listFrom, takesLists } from '../../src/html/editor/lists.ts'
import { blankCell, changeTable } from '../../src/html/editor/tables.ts'
import { createToolbar } from '../../src/html/editor/toolbar.ts'
import { loadFrame, removeFrames } from './harness.ts'

afterEach(removeFrames)

const TABLE =
  '<!doctype html><body><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></tbody></table></body>'

const shape = (doc: Document) =>
  [...doc.querySelectorAll('tr')].map(r => [...r.children].map(c => c.textContent))

describe('lists', () => {
  it('make a paragraph the one item of a new list, leaving the paragraph as it is', async () => {
    const f = await loadFrame(
      '<!doctype html><body><p class="lead">A <b>b</b></p><ul class="x"><li>1</li></ul><table><tr><td><div>d</div></td></tr></table></body>'
    )
    const p = f.$('p')
    expect(listFrom(p, 'ol').outerHTML).toBe('<ol><li>A <b>b</b></li></ol>')
    expect(p.outerHTML).toBe('<p class="lead">A <b>b</b></p>')
    expect(listFrom(f.$('ul'), 'ol').outerHTML).toBe('<ol class="x"><li>1</li></ol>')
    expect(takesLists(p)).toBe(true)
    expect(takesLists(f.$('ul'))).toBe(true)
    expect(takesLists(f.$('td div'))).toBe(false)
    expect(takesLists(f.$('b'))).toBe(false)
  })
})

describe('tables', () => {
  it('add a row above or below, from its start; one below the header opens the body', async () => {
    const f = await loadFrame(TABLE)
    const t = f.$('table')
    expect(changeTable(t, f.$('tbody tr td:nth-child(2)'), 'rowBelow')?.textContent).toBe('')
    expect(shape(f.doc)).toEqual([
      ['A', 'B'],
      ['1', '2'],
      ['', ''],
      ['3', '4'],
    ])
    const below = changeTable(t, f.$('thead th'), 'rowBelow')
    expect(below?.localName).toBe('td')
    expect(shape(f.doc)).toEqual([
      ['A', 'B'],
      ['', ''],
      ['1', '2'],
      ['', ''],
      ['3', '4'],
    ])
    changeTable(t, f.$('thead th'), 'rowAbove')
    expect(f.doc.querySelectorAll('thead tr')).toHaveLength(2)
  })

  it('add a column left or right of the cell, in every row', async () => {
    const f = await loadFrame(TABLE)
    const t = f.$('table')
    const right = changeTable(t, f.$('tbody td'), 'colRight')
    expect(right?.parentElement).toBe(f.$('tbody tr'))
    expect(shape(f.doc)).toEqual([
      ['A', '', 'B'],
      ['1', '', '2'],
      ['3', '', '4'],
    ])
    changeTable(t, f.$('thead th'), 'colLeft')
    expect(shape(f.doc)).toEqual([
      ['', 'A', '', 'B'],
      ['', '1', '', '2'],
      ['', '3', '', '4'],
    ])
    expect(f.$('thead th').localName).toBe('th')
  })

  it('delete a row or column, and say where to carry on', async () => {
    const f = await loadFrame(TABLE)
    const t = f.$('table')
    expect(changeTable(t, f.$('tbody td:nth-child(2)'), 'delRow')?.textContent).toBe('4')
    expect(changeTable(t, f.$('tbody td'), 'delRow')).toBeNull()
    expect(changeTable(t, f.$('tbody td'), 'delCol')?.textContent).toBe('4')
    expect(shape(f.doc)).toEqual([['B'], ['4']])
    expect(changeTable(t, f.$('tbody td'), 'delCol')).toBeNull()
  })

  it("blank a cell: its tag, class, scope and spans, none of its text or the editor's marks", async () => {
    const f = await loadFrame(
      '<!doctype html><body><table><tr><th scope="row" class="k" rowspan="2" title="own">x</th></tr></table></body>'
    )
    const th = f.$('th')
    th.setAttribute('data-fling-editable', '')
    th.contentEditable = 'true'
    expect(blankCell(th).outerHTML).toBe('<th scope="row" class="k" rowspan="2" title="own"></th>')
  })
})

describe('toolbar', () => {
  it('shows the groups that apply, and hears its buttons', async () => {
    const f = await loadFrame('<!doctype html><body><p>x</p></body>')
    const onCommand = vi.fn()
    const bar = createToolbar(f.doc, onCommand)
    expect(bar.host.parentElement).toBe(f.doc.documentElement)
    const state = {
      lists: false,
      table: true,
      columns: false,
      bullets: false,
      numbers: false,
      bold: true,
      italic: false,
      link: false,
    }
    bar.show(f.$('p').getBoundingClientRect(), state)
    expect(bar.host.style.display).toBe('block')
    expect((bar.button('bullets').parentElement as HTMLElement).hidden).toBe(true)
    expect((bar.button('rowBelow').parentElement as HTMLElement).hidden).toBe(false)
    expect(bar.button('colLeft').disabled).toBe(true)
    expect(bar.button('bold').getAttribute('aria-pressed')).toBe('true')
    bar.button('italic').click()
    bar.button('colLeft').click()
    expect(onCommand.mock.calls).toEqual([['italic']])
    const down = new (f.win as typeof window).MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      composed: true,
    })
    bar.button('bold').dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
    const labels = [...(bar.host.shadowRoot?.querySelectorAll('button') ?? [])].map(
      b => b.dataset.cmd
    )
    expect(labels).toEqual(
      expect.arrayContaining([
        'bold',
        'italic',
        'link',
        'unlink',
        'bullets',
        'numbers',
        'undo',
        'revert',
        'done',
      ])
    )
    bar.hide()
    expect(bar.host.style.display).toBe('none')
    bar.remove()
    expect(f.doc.querySelector('fling-toolbar')).toBeNull()
  })
})
