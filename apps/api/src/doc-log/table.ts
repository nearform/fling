/**
 * The DocLog over the Table port: the one adapter every platform uses (types.ts).
 *
 * Items, all in one partition per doc, `DOCLOG#<doc>`:
 *
 * | Item | sk | Fields |
 * |---|---|---|
 * | entry | `E#<seq, 12 digits>` | `at`, `who`, `kind`, `b` (the body as JSON text) |
 * | the head of a compaction | `E#<seq>` | `c: 1` (it stands in for the entry it replaced) |
 * | snapshot part | `S#<gen>#<part, 4 digits>` | `e` (its entries as JSON text) |
 * | the snapshot in force | `H` | `through`, `gen`, `parts` |
 *
 * Bodies and snapshot parts are JSON text, so every backend keeps them exactly as written.
 *
 * Appending reads the last entry's `seq` and writes the next ones `ifAbsent`, all in one
 * `transact`; an append that lost a race reads again and writes after the winner. An entry is
 * written at a `seq` only once every lower one exists, so a reader that read up to some `seq`
 * never finds one below it later: cursors are safe. An append `ifLast` tries once, at the `seq`
 * after it: it loses when the last entry is another, when its first `seq` is taken, and when a
 * compaction already covers that `seq` (it deleted the entry there; what landed is deleted again).
 *
 * Compacting writes a new snapshot (its parts under a new `gen`, each at most PART_MAX_BYTES), then
 * puts it in force by writing `H`, conditional on the `gen` it read (`ifAbsent` for the first), so
 * of two compactions racing one wins and the other deletes its parts. Only then does it delete what
 * the snapshot covers: the entries below `through` in batches of TRANSACT_MAX, and the parts of the
 * snapshot before. The entry at `through` is kept, shrunk to a stand-in, so the last `seq` is never
 * lost and appends always land after the snapshot.
 *
 * Dropping a doc deletes every item of its partition, TRANSACT_MAX at a time.
 *
 * A read reads `H`, then the snapshot (when reading from the start) and the entries after it, then
 * `H` again: a compaction that put another snapshot in force meanwhile may have deleted what the
 * read was paging through, so the read starts again. Nothing is deleted before `H` changes, so a
 * read that sees the same `H` twice saw everything.
 */
import { ApiError, badRequest } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'
import {
  ConditionFailed,
  encodeCursor,
  fieldEquals,
  ifAbsent,
  ifExists,
  storableKey,
  type Table,
  type TableItem,
  TRANSACT_MAX,
  type TransactOp,
} from '../table/types.ts'
import {
  APPEND_MAX,
  AppendConflict,
  DOC_MAX_BYTES,
  type DocLog,
  type DocLogCompaction,
  type DocLogEntry,
  type DocLogInput,
  type DocLogKeep,
  type DocLogRead,
  ENTRY_MAX_BYTES,
  KIND_MAX_LENGTH,
  WHO_MAX_LENGTH,
} from './types.ts'

/** The most bytes of entries one snapshot part holds (within every backend's item limit). */
export const PART_MAX_BYTES = 192 * 1024

/** How often an append that lost a race reads again before it answers 429 `busy`. */
const APPEND_ATTEMPTS = 30
/** How often a read that raced a compaction starts again. */
const READ_ATTEMPTS = 10

const HEAD = 'H'
const ENTRY = 'E#'
const SEQ_DIGITS = 12

const pkOf = (doc: string) => `DOCLOG#${doc}`
const entrySk = (seq: number) => `${ENTRY}${String(seq).padStart(SEQ_DIGITS, '0')}`
const partPrefix = (gen: string) => `S#${gen}#`
const partSk = (gen: string, part: number) => `${partPrefix(gen)}${String(part).padStart(4, '0')}`
const seqOf = (sk: string) => Number(sk.slice(ENTRY.length))

const utf8 = new TextEncoder()
const bytes = (s: string) => utf8.encode(s).length

/** The snapshot in force: what it covers, its parts' `gen` and how many there are. */
interface Head {
  through: number
  gen: string
  parts: number
}

const headOf = (item: TableItem | null): Head | null =>
  item && typeof item.gen === 'string'
    ? { through: Number(item.through), gen: item.gen, parts: Number(item.parts) }
    : null

function checkDoc(doc: string) {
  if (!doc || !storableKey(doc) || bytes(doc) > DOC_MAX_BYTES) {
    throw badRequest(`A doc's name is 1 to ${DOC_MAX_BYTES} bytes`)
  }
}

/** The entry's body as JSON text, checked. */
function bodyText(entry: DocLogInput): string {
  if (typeof entry.kind !== 'string' || !entry.kind || entry.kind.length > KIND_MAX_LENGTH) {
    throw badRequest(`An entry's kind is 1 to ${KIND_MAX_LENGTH} characters`)
  }
  if (typeof entry.who !== 'string' || entry.who.length > WHO_MAX_LENGTH) {
    throw badRequest(`An entry's who is at most ${WHO_MAX_LENGTH} characters`)
  }
  if (typeof entry.at !== 'string' || Number.isNaN(Date.parse(entry.at))) {
    throw badRequest("An entry's at is an ISO 8601 time")
  }
  const text = JSON.stringify(entry.body ?? null)
  if (bytes(text) > ENTRY_MAX_BYTES) {
    throw new ApiError(413, 'too_large', `An entry's body is at most ${ENTRY_MAX_BYTES} bytes`)
  }
  return text
}

const entryItem = (doc: string, seq: number, entry: DocLogInput, body: string): TableItem => ({
  pk: pkOf(doc),
  sk: entrySk(seq),
  at: entry.at,
  who: entry.who,
  kind: entry.kind,
  b: body,
})

const entryOf = (item: TableItem): DocLogEntry => ({
  seq: seqOf(item.sk),
  at: String(item.at),
  who: String(item.who),
  kind: String(item.kind),
  body: JSON.parse(String(item.b)),
})

export class TableDocLog implements DocLog {
  constructor(private table: Table) {}

  async append(
    doc: string,
    entries: readonly DocLogInput[],
    opts: { ifLast?: number } = {}
  ): Promise<DocLogEntry[]> {
    checkDoc(doc)
    if (entries.length === 0) return []
    if (entries.length > APPEND_MAX) {
      throw badRequest(`An append takes at most ${APPEND_MAX} entries`)
    }
    const bodies = entries.map(bodyText)
    const { ifLast } = opts
    for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt++) {
      const last = await this.lastSeq(doc)
      if (ifLast !== undefined && last !== ifLast) throw new AppendConflict(doc)
      const next = last + 1
      const items = entries.map((e, i) => entryItem(doc, next + i, e, bodies[i] as string))
      try {
        if (items.length === 1) await this.table.put(items[0] as TableItem, ifAbsent)
        else await this.table.transact(items.map(put => ({ put, cond: ifAbsent })))
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
        if (ifLast !== undefined) throw new AppendConflict(doc)
        continue
      }
      if (ifLast !== undefined) {
        const head = headOf(await this.table.get(pkOf(doc), HEAD))
        if (head && head.through >= next) {
          await this.deleteItems(items)
          throw new AppendConflict(doc)
        }
      }
      return entries.map((e, i) => ({
        seq: next + i,
        at: e.at,
        who: e.who,
        kind: e.kind,
        body: JSON.parse(bodies[i] as string),
      }))
    }
    throw new ApiError(429, 'busy', 'Too many changes at once: try again in a moment')
  }

  async read(doc: string, opts: { after?: number } = {}): Promise<DocLogRead> {
    checkDoc(doc)
    const { read } = await this.readAll(doc, opts.after)
    return read
  }

  async compact(doc: string, keep: DocLogKeep): Promise<DocLogCompaction | null> {
    checkDoc(doc)
    const { read, head } = await this.readAll(doc)
    const through = read.last
    if (through === 0 || through === head?.through) return null
    const kept = await keep(read.entries)
    let prev = 0
    for (const entry of kept) {
      if (!Number.isInteger(entry.seq) || entry.seq <= prev || entry.seq > through) {
        throw new Error('compact: kept entries are in rising seq order, none after the last read')
      }
      prev = entry.seq
    }
    const gen = newId()
    const parts = this.parts(kept)
    for (const [i, part] of parts.entries()) {
      await this.table.put({ pk: pkOf(doc), sk: partSk(gen, i), e: part }, ifAbsent)
    }
    try {
      await this.table.put(
        { pk: pkOf(doc), sk: HEAD, through, gen, parts: parts.length },
        head ? fieldEquals('gen', head.gen) : ifAbsent
      )
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
      await this.deletePrefix(doc, partPrefix(gen))
      return null
    }
    // In force: what it covers can go. The entry at `through` stays, as a stand-in.
    try {
      await this.table.put({ pk: pkOf(doc), sk: entrySk(through), c: 1 }, ifExists)
    } catch (err) {
      // A later compaction already deleted it.
      if (!(err instanceof ConditionFailed)) throw err
    }
    await this.deleteEntriesBelow(doc, through)
    if (head) await this.deletePrefix(doc, partPrefix(head.gen))
    return { through, kept: kept.length, dropped: read.entries.length - kept.length }
  }

  async drop(doc: string): Promise<void> {
    checkDoc(doc)
    await this.deletePrefix(doc, '')
  }

  /** The highest `seq` given so far (0: none). */
  private async lastSeq(doc: string): Promise<number> {
    const page = await this.table.query(pkOf(doc), { skPrefix: ENTRY, reverse: true, limit: 1 })
    const item = page.items[0]
    return item ? seqOf(item.sk) : 0
  }

  /** The kept entries as JSON text, in parts of at most PART_MAX_BYTES. */
  private parts(kept: readonly DocLogEntry[]): string[] {
    const parts: string[] = []
    let current: string[] = []
    let size = 2
    for (const entry of kept) {
      const text = JSON.stringify({
        seq: entry.seq,
        at: entry.at,
        who: entry.who,
        kind: entry.kind,
        body: entry.body ?? null,
      })
      const n = bytes(text) + 1
      if (current.length > 0 && size + n > PART_MAX_BYTES) {
        parts.push(`[${current.join(',')}]`)
        current = []
        size = 2
      }
      current.push(text)
      size += n
    }
    if (current.length > 0) parts.push(`[${current.join(',')}]`)
    return parts
  }

  /** The log after `after` (absent: all of it), consistent with one snapshot, and that snapshot. */
  private async readAll(
    doc: string,
    after?: number
  ): Promise<{ read: DocLogRead; head: Head | null }> {
    const pk = pkOf(doc)
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const head = headOf(await this.table.get(pk, HEAD))
      const through = head?.through ?? 0
      const reset = after !== undefined && after < through
      const fromStart = after === undefined || reset
      const entries: DocLogEntry[] = []
      if (head && fromStart) {
        const parts = await this.queryAll(pk, partPrefix(head.gen))
        if (parts.length !== head.parts) continue
        for (const part of parts) entries.push(...(JSON.parse(String(part.e)) as DocLogEntry[]))
      }
      const start = fromStart ? through : (after as number)
      const log = await this.queryAll(pk, ENTRY, entrySk(start))
      for (const item of log) if (item.c === undefined) entries.push(entryOf(item))
      const again = headOf(await this.table.get(pk, HEAD))
      if (again?.gen !== head?.gen) continue
      const lastItem = log.at(-1)
      const last = Math.max(start, lastItem ? seqOf(lastItem.sk) : 0)
      return { read: { entries, last, reset }, head }
    }
    throw new ApiError(429, 'busy', 'Too many changes at once: try again in a moment')
  }

  /** Every item of the doc's partition under `prefix`, after `afterSk` when given. */
  private async queryAll(pk: string, prefix: string, afterSk?: string): Promise<TableItem[]> {
    const out: TableItem[] = []
    let cursor = afterSk === undefined ? undefined : encodeCursor(afterSk)
    do {
      const page = await this.table.query(pk, { skPrefix: prefix, cursor, limit: 500 })
      out.push(...page.items)
      cursor = page.cursor
    } while (cursor)
    return out
  }

  /** Delete the entries (and stand-ins) below `through`, TRANSACT_MAX at a time. */
  private async deleteEntriesBelow(doc: string, through: number) {
    const pk = pkOf(doc)
    let cursor: string | undefined
    do {
      const page = await this.table.query(pk, { skPrefix: ENTRY, cursor, limit: TRANSACT_MAX })
      const below = page.items.filter(item => seqOf(item.sk) < through)
      await this.deleteItems(below)
      if (below.length < page.items.length) return
      cursor = page.cursor
    } while (cursor)
  }

  private async deletePrefix(doc: string, prefix: string) {
    const pk = pkOf(doc)
    let cursor: string | undefined
    do {
      const page = await this.table.query(pk, { skPrefix: prefix, cursor, limit: TRANSACT_MAX })
      await this.deleteItems(page.items)
      cursor = page.cursor
    } while (cursor)
  }

  private async deleteItems(items: readonly TableItem[]) {
    for (let i = 0; i < items.length; i += TRANSACT_MAX) {
      const ops: TransactOp[] = items
        .slice(i, i + TRANSACT_MAX)
        .map(item => ({ delete: { pk: item.pk, sk: item.sk } }))
      if (ops.length > 0) await this.table.transact(ops)
    }
  }
}
