/**
 * Rows and columns. A table's cells take suggestions one by one until a row or column is added or
 * removed; then the table is escalated: it becomes the unit, and its suggestion holds its cells'
 * suggestions too. A new row or column copies its neighbouring cells' tag, class and scope with no
 * text, so the page's styling holds. A table with merged cells takes row changes only, as columns
 * don't line up across its rows.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes.
 */
import { type Analysis, type Block, CELLS, inlineOnly, makeBlock } from './analyse.ts'
import { unmarkElement } from './markers.ts'

export type TableOp = 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight' | 'delRow' | 'delCol'

export const TABLE_OPS: readonly TableOp[] = [
  'rowAbove',
  'rowBelow',
  'colLeft',
  'colRight',
  'delRow',
  'delCol',
]

export const isColumnOp = (op: TableOp) => op === 'colLeft' || op === 'colRight' || op === 'delCol'

/** The table's cells in order (a simple table holds no other table). */
export const cellsOf = (table: Element) => [...table.querySelectorAll<HTMLElement>(CELLS)]

const rowsOf = (table: Element) => [...table.querySelectorAll<HTMLElement>('tr')]

/** A cell like `cell` (tag, class, scope, spans) with no text and none of the editor's marks. */
export function blankCell(cell: Element): HTMLElement {
  const c = cell.cloneNode(false) as HTMLElement
  unmarkElement(c)
  return c
}

/**
 * Adds or removes a row or column at `cell`, and returns the cell to carry on in, or null when the
 * change would leave the table without a body row or a column.
 */
export function changeTable(
  table: HTMLElement,
  cell: HTMLElement,
  op: TableOp
): HTMLElement | null {
  const row = cell.parentElement as HTMLElement
  const col = [...row.children].indexOf(cell)
  const inHead = row.parentElement?.localName === 'thead'
  const bodyRows = rowsOf(table).filter(r => r.parentElement?.localName !== 'thead')
  if (op === 'rowAbove' || op === 'rowBelow') {
    // a row added below the header goes at the top of the body, like the rows it sits among
    const model = inHead && op === 'rowBelow' ? (bodyRows[0] ?? row) : row
    const n = model.cloneNode(false) as HTMLElement
    unmarkElement(n)
    for (const c of model.children) n.append(blankCell(c))
    if (inHead && op === 'rowBelow' && bodyRows[0]) bodyRows[0].before(n)
    else if (op === 'rowAbove') row.before(n)
    else row.after(n)
    // a new row is filled from its start, as Tab moves through it
    return (n.children[0] as HTMLElement | undefined) ?? null
  }
  if (op === 'colLeft' || op === 'colRight') {
    let focus: HTMLElement | null = null
    for (const r of rowsOf(table)) {
      const ref = r.children[Math.min(col, r.children.length - 1)]
      if (!ref) continue
      const c = blankCell(ref)
      if (op === 'colLeft') ref.before(c)
      else ref.after(c)
      if (r === row) focus = c
    }
    return focus
  }
  if (op === 'delRow') {
    if (!inHead && bodyRows.length <= 1) return null
    const next = (row.nextElementSibling ?? row.previousElementSibling)?.children
    row.remove()
    return (next?.[Math.min(col, next.length - 1)] as HTMLElement) ?? cellsOf(table)[0] ?? null
  }
  if (row.children.length <= 1) return null
  for (const r of rowsOf(table)) r.children[col]?.remove()
  return (row.children[Math.min(col, row.children.length - 1)] as HTMLElement) ?? null
}

/** The table's cells become blocks of the table: their suggestions are the table's from now on. */
export function escalate(analysis: Analysis, t: Block) {
  t.escalated = true
  const prefix = `${t.key}>`
  for (const key of [...analysis.editable.keys()])
    if (key.startsWith(prefix)) analysis.editable.delete(key)
  cellsOf(t.el).forEach((cell, i) => {
    const b = makeBlock(cell, 'text')
    b.key = `${prefix}cell${i}`
    b.table = t
    analysis.editable.set(b.key, b)
  })
}

/** The table back as published: its cells are blocks of their own again. */
export function settle(analysis: Analysis, t: Block) {
  t.escalated = false
  const prefix = `${t.key}>`
  for (const key of [...analysis.editable.keys()])
    if (key.startsWith(prefix)) analysis.editable.delete(key)
  for (const cell of cellsOf(t.el)) {
    if (!inlineOnly(cell)) continue
    const b = makeBlock(cell, 'text')
    b.table = t
    analysis.editable.set(b.key, b)
  }
}
