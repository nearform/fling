import { TABLE_CELL_SEP as DOC_CELL, TABLE_ROW_SEP as DOC_ROW, tableSummary } from '@fling/doc/html'
import { describe, expect, it } from 'vitest'
import { suggestionCard } from '../src/lib/suggestions'
import {
  parseTableSummary,
  TABLE_CELL_SEP,
  TABLE_ROW_SEP,
  tableChangeLines,
  tableChanges,
} from '../src/lib/table-diff'

const table = (rows: string[][]) =>
  rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')

const MILESTONES = [
  ['Milestone', 'Owner', 'Due'],
  ['Suggestions, release 1', 'Platform', 'January'],
  ['Presence and locks', 'Platform', 'February'],
]

describe("a table suggestion's changes, row by row", () => {
  it('reads the summaries @fling/doc writes, with its separators', () => {
    expect([TABLE_CELL_SEP, TABLE_ROW_SEP]).toEqual([DOC_CELL, DOC_ROW])
    expect(parseTableSummary(tableSummary(table(MILESTONES)))).toEqual({
      rows: 3,
      columns: 3,
      cells: MILESTONES,
      text: expect.any(String),
    })
    expect(parseTableSummary('Table: 0 rows × 0 columns · ')).toMatchObject({ cells: [] })
    expect(parseTableSummary('Some paragraph')).toBeNull()
  })

  it("doesn't split a summary whose cells hold a separator, nor the older run-on text", () => {
    const tricky = tableSummary(table([['a · b', 'c']]))
    expect(parseTableSummary(tricky)?.cells).toBeNull()
    expect(parseTableSummary('Table: 3 rows × 3 columns · Milestone Owner Due')?.cells).toBeNull()
  })

  it('names a row added, with its cells', () => {
    const after = [...MILESTONES, ['Docs as a format', 'Product', 'March']]
    expect(tableChanges(MILESTONES, after)).toEqual([
      { type: 'rowsAdded', rows: [['Docs as a format', 'Product', 'March']] },
    ])
    expect(tableChangeLines(tableChanges(MILESTONES, after)).lines).toEqual([
      { label: '1 row added', mark: 'ins', text: 'Docs as a format · Product · March' },
    ])
  })

  it('names rows removed, wherever they were', () => {
    const after = [MILESTONES[0], MILESTONES[2]] as string[][]
    expect(tableChangeLines(tableChanges(MILESTONES, after)).lines).toEqual([
      { label: '1 row removed', mark: 'del', text: 'Suggestions, release 1 · Platform · January' },
    ])
  })

  it('names a changed cell by what it was and is', () => {
    const after = MILESTONES.map(r => r.map(c => (c === 'February' ? 'March' : c)))
    expect(tableChanges(MILESTONES, after)).toEqual([
      { type: 'cell', before: 'February', after: 'March' },
    ])
    expect(tableChangeLines(tableChanges(MILESTONES, after)).lines).toEqual([
      { label: null, mark: 'ins', text: 'February', after: 'March' },
    ])
  })

  it('names a column added by its header, and leaves its cells out of the changed ones', () => {
    const after = MILESTONES.map((r, i) => [...r, i === 0 ? 'Notes' : ''])
    expect(tableChanges(MILESTONES, after)).toEqual([{ type: 'columnsAdded', names: ['Notes'] }])
    const middle = MILESTONES.map((r, i) => [r[0], i === 0 ? 'Status' : 'Open', ...r.slice(1)])
    expect(tableChanges(MILESTONES, middle as string[][])).toEqual([
      { type: 'columnsAdded', names: ['Status'] },
    ])
    expect(tableChangeLines(tableChanges(middle as string[][], MILESTONES)).lines).toEqual([
      { label: 'Column removed', mark: 'del', text: 'Status' },
    ])
  })

  it('says a row added and a cell changed together, and counts what it leaves out', () => {
    const after = [
      ...MILESTONES.map(r => r.map(c => (c === 'January' ? 'December' : c))),
      ['Docs', 'Product', 'March'],
    ]
    expect(tableChanges(MILESTONES, after)).toEqual([
      { type: 'rowsAdded', rows: [['Docs', 'Product', 'March']] },
      { type: 'cell', before: 'January', after: 'December' },
    ])
    const many = MILESTONES.map(r => r.map(c => `${c}!`))
    expect(tableChangeLines(tableChanges(MILESTONES, many), 4)).toMatchObject({ more: 5 })
  })

  it("the card shows rows, not a word diff, and keeps the table's shape line", () => {
    const after = [...MILESTONES, ['Docs as a format', 'Product', 'March']]
    const card = suggestionCard({
      kind: 'inner',
      table: true,
      after: table(after),
      beforeText: tableSummary(table(MILESTONES)),
      afterText: tableSummary(table(after)),
    })
    expect(card.table?.lines).toEqual([
      { label: '1 row added', mark: 'ins', text: 'Docs as a format · Product · March' },
    ])
    expect(card.kindLine).toBe('3 rows × 3 columns → 4 rows × 3 columns')
    const runOn = suggestionCard({
      kind: 'inner',
      table: true,
      after: '',
      beforeText: 'Table: 3 rows × 3 columns · Milestone Owner Due',
      afterText: 'Table: 4 rows × 3 columns · Milestone Owner Due Docs Product March',
    })
    expect(runOn.table).toBeNull()
    expect(runOn.shape).toEqual(['1 row added'])
  })
})
