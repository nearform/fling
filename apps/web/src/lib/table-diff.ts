/**
 * What a table suggestion changed, row by row, for its card in the Suggestions panel: the rows
 * added and removed, the columns added and removed (by their header), and the cells changed
 * ("February → March"). A word diff over the whole table's text reads as noise.
 *
 * It reads the summaries the API keeps of the table before and after (`beforeText`, `afterText`),
 * which @fling/doc's `tableSummary` writes as "Table: 3 rows × 2 columns · a · b / c · d": cells
 * joined by TABLE_CELL_SEP, rows by TABLE_ROW_SEP. A summary that doesn't split into the rows and
 * columns it declares (a cell whose own text holds a separator) gives null, and the card falls
 * back to its word diff.
 */

/** As @fling/doc's `TABLE_CELL_SEP` and `TABLE_ROW_SEP` (tests/table-diff.test.ts checks). */
export const TABLE_CELL_SEP = ' · '
export const TABLE_ROW_SEP = ' / '

const SUMMARY = /^Table: (\d+) rows? × (\d+) columns? · ?([\s\S]*)$/

/** A table as its summary has it. */
export interface TableShape {
  rows: number
  columns: number
  /** its cells, row by row; null when the text doesn't split into the shape declared */
  cells: string[][] | null
  /** its text, as in the summary */
  text: string
}

/** A table suggestion's summary read back; null when it isn't one. */
export function parseTableSummary(summary: string): TableShape | null {
  const m = SUMMARY.exec(summary)
  if (!m) return null
  const rows = Number(m[1])
  const columns = Number(m[2])
  const text = m[3] ?? ''
  const split = rows === 0 ? [] : text.split(TABLE_ROW_SEP).map(r => r.split(TABLE_CELL_SEP))
  const fits =
    rows === 0 ||
    (split.length === rows &&
      split.every(r => r.length <= columns) &&
      split.some(r => r.length === columns))
  return { rows, columns, cells: fits ? split : null, text }
}

export type TableChange =
  | { type: 'rowsAdded'; rows: string[][] }
  | { type: 'rowsRemoved'; rows: string[][] }
  | { type: 'columnsAdded'; names: string[] }
  | { type: 'columnsRemoved'; names: string[] }
  | { type: 'cell'; before: string; after: string }

/** The longest common subsequence of `a` and `b` by `same`, as pairs of indexes, in order. */
function lcs<T>(
  a: readonly T[],
  b: readonly T[],
  same: (x: T, y: T) => boolean
): [number, number][] {
  const n = a.length
  const m = b.length
  // len[i * (m + 1) + j]: the longest from a[i…] and b[j…]
  const len = new Uint32Array((n + 1) * (m + 1))
  const at = (i: number, j: number) => len[i * (m + 1) + j] ?? 0
  const eq = (i: number, j: number) => same(a[i] as T, b[j] as T)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * (m + 1) + j] = eq(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const out: [number, number][] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (eq(i, j)) {
      out.push([i, j])
      i++
      j++
    } else if (at(i + 1, j) >= at(i, j + 1)) i++
    else j++
  }
  return out
}

/**
 * Which columns of `before` are which of `after`, matched by their header (the first row's cells)
 * in order: pairs of column indexes, and the columns only one side has.
 */
function matchColumns(before: string[][], after: string[][]) {
  const head = (t: string[][]) => t[0] ?? []
  const width = (t: string[][]) => Math.max(0, ...t.map(r => r.length))
  const b = Array.from({ length: width(before) }, (_, i) => head(before)[i] ?? '')
  const a = Array.from({ length: width(after) }, (_, i) => head(after)[i] ?? '')
  const pairs =
    b.length === a.length
      ? b.map((_, i) => [i, i] as [number, number])
      : lcs(b, a, (x, y) => x === y)
  const kept = new Set(pairs.map(p => p[0]))
  const made = new Set(pairs.map(p => p[1]))
  return {
    pairs,
    removed: b.flatMap((name, i) => (kept.has(i) ? [] : [name])),
    added: a.flatMap((name, i) => (made.has(i) ? [] : [name])),
  }
}

/**
 * What changed from `before` to `after`, rows matched by their cells (in the columns both have),
 * columns by their headers. Between two matched rows, rows on both sides pair up in order as
 * changed rows (their cells changed); the rest were added or removed.
 */
export function tableChanges(before: string[][], after: string[][]): TableChange[] {
  const cols = matchColumns(before, after)
  const out: TableChange[] = []
  if (cols.added.length) out.push({ type: 'columnsAdded', names: cols.added })
  if (cols.removed.length) out.push({ type: 'columnsRemoved', names: cols.removed })
  const shared = (row: string[], side: 0 | 1) => cols.pairs.map(p => row[p[side]] ?? '')
  const bKeys = before.map(r => shared(r, 0).join('\u0000'))
  const aKeys = after.map(r => shared(r, 1).join('\u0000'))
  const matched = lcs(bKeys, aKeys, (x, y) => x === y)
  const added: string[][] = []
  const removed: string[][] = []
  const cells: TableChange[] = []
  let i = 0
  let j = 0
  for (const [mi, mj] of [...matched, [before.length, after.length] as [number, number]]) {
    const gone = before.slice(i, mi)
    const come = after.slice(j, mj)
    const pairs = Math.min(gone.length, come.length)
    for (let k = 0; k < pairs; k++) {
      const b = shared(gone[k] as string[], 0)
      const a = shared(come[k] as string[], 1)
      for (let c = 0; c < b.length; c++) {
        if (b[c] !== a[c]) cells.push({ type: 'cell', before: b[c] ?? '', after: a[c] ?? '' })
      }
    }
    removed.push(...gone.slice(pairs))
    added.push(...come.slice(pairs))
    i = mi + 1
    j = mj + 1
  }
  if (added.length) out.push({ type: 'rowsAdded', rows: added })
  if (removed.length) out.push({ type: 'rowsRemoved', rows: removed })
  return [...out, ...cells]
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`
const rowText = (rows: readonly string[][]) =>
  rows.map(r => r.filter(Boolean).join(TABLE_CELL_SEP)).join('; ')

/** One change as the card says it: what happened (marked as added or removed), then what. */
export interface TableChangeLine {
  /** "1 row added", "Column removed"; null for a changed cell */
  label: string | null
  mark: 'ins' | 'del'
  /** the row's cells, the column's name; for a changed cell, the text before */
  text: string
  /** a changed cell's text after */
  after?: string
}

/** The lines a table suggestion's card shows, at most `max` (then "and N more changes"). */
export function tableChangeLines(
  changes: readonly TableChange[],
  max = 4
): {
  lines: TableChangeLine[]
  more: number
} {
  const lines = changes.map((c): TableChangeLine => {
    switch (c.type) {
      case 'rowsAdded':
        return {
          label: `${plural(c.rows.length, 'row')} added`,
          mark: 'ins',
          text: rowText(c.rows),
        }
      case 'rowsRemoved':
        return {
          label: `${plural(c.rows.length, 'row')} removed`,
          mark: 'del',
          text: rowText(c.rows),
        }
      case 'columnsAdded':
        return {
          label: c.names.length === 1 ? 'Column added' : `${c.names.length} columns added`,
          mark: 'ins',
          text: c.names.filter(Boolean).join(TABLE_CELL_SEP),
        }
      case 'columnsRemoved':
        return {
          label: c.names.length === 1 ? 'Column removed' : `${c.names.length} columns removed`,
          mark: 'del',
          text: c.names.filter(Boolean).join(TABLE_CELL_SEP),
        }
      default:
        return { label: null, mark: 'ins', text: c.before, after: c.after }
    }
  })
  return { lines: lines.slice(0, max), more: Math.max(0, lines.length - max) }
}
