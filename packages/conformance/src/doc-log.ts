/**
 * DocLog conformance: the docs' logs (@fling/api/doc-log) over a Table adapter, so a doc's entries
 * behave the same on every backend: appended in order with the next `seq`, read after a cursor,
 * appends racing each other all kept, an append only after the entry it was read at (`ifLast`) one
 * of a race, docs kept apart, a doc dropped, compaction to what `keep` returns with later
 * appends read after it, a cursor older than the snapshot told to start again, and entries near
 * the size limit, several of them in one snapshot. Each test uses new random doc names, so a shared
 * table needs no cleanup.
 */
import { randomUUID } from 'node:crypto'
import {
  APPEND_MAX,
  AppendConflict,
  type DocLog,
  type DocLogInput,
  ENTRY_MAX_BYTES,
} from '@fling/api/doc-log'
import { TableDocLog } from '@fling/api/doc-log/table'
import { ApiError } from '@fling/api/errors'
import type { Table } from '@fling/api/table'
import { describe, expect, it } from 'vitest'

const newDoc = () => `test/${randomUUID().replaceAll('-', '').slice(0, 12)}`

const AT = '2026-12-19T10:00:00.000Z'
const entry = (body: unknown, kind = 'note', who = 'ana@example.test'): DocLogInput => ({
  at: AT,
  who,
  kind,
  body,
})

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    if (err instanceof ApiError) return err.code
    throw err
  }
  throw new Error('expected an ApiError')
}

export function docLogConformance(name: string, factory: () => Table | Promise<Table>) {
  const log = async (): Promise<DocLog> => new TableDocLog(await factory())

  describe(`DocLog over ${name}`, () => {
    it('reads an unknown doc as empty', async () => {
      const read = await (await log()).read(newDoc())
      expect(read).toEqual({ entries: [], last: 0, reset: false })
    })

    it('appends in order, each with the next seq, and reads them back as they were', async () => {
      const docs = await log()
      const doc = newDoc()
      const first = await docs.append(doc, [entry({ n: 1, text: 'ünïcødé ✓' })])
      const more = await docs.append(doc, [entry({ n: 2 }, 'b', 'ben@example.test'), entry(null)])
      expect(first.map(e => e.seq)).toEqual([1])
      expect(more.map(e => e.seq)).toEqual([2, 3])
      const read = await docs.read(doc)
      expect(read.last).toBe(3)
      expect(read.reset).toBe(false)
      expect(read.entries).toEqual([...first, ...more])
      expect(read.entries[0]).toEqual({
        seq: 1,
        at: AT,
        who: 'ana@example.test',
        kind: 'note',
        body: { n: 1, text: 'ünïcødé ✓' },
      })
      expect(read.entries[1]).toMatchObject({ kind: 'b', who: 'ben@example.test', body: { n: 2 } })
    })

    it('reads what came after a cursor', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry(1), entry(2), entry(3)])
      const after = await docs.read(doc, { after: 1 })
      expect(after.entries.map(e => e.body)).toEqual([2, 3])
      expect(after.last).toBe(3)
      const none = await docs.read(doc, { after: 3 })
      expect(none).toEqual({ entries: [], last: 3, reset: false })
    })

    it('keeps docs apart, even when one name starts with another', async () => {
      const docs = await log()
      const a = newDoc()
      const b = `${a}/sub`
      await docs.append(a, [entry('a')])
      await docs.append(b, [entry('b1'), entry('b2')])
      expect((await docs.read(a)).entries.map(e => e.body)).toEqual(['a'])
      expect((await docs.read(b)).entries.map(e => e.body)).toEqual(['b1', 'b2'])
    })

    it('keeps every append that races another, each at its own seq', async () => {
      const docs = await log()
      const doc = newDoc()
      const n = 8
      await Promise.all(
        Array.from({ length: n }, (_, i) =>
          docs.append(doc, i % 2 ? [entry(`${i}a`), entry(`${i}b`)] : [entry(`${i}`)])
        )
      )
      const read = await docs.read(doc)
      expect(read.entries.map(e => e.seq)).toEqual(
        Array.from({ length: read.entries.length }, (_, i) => i + 1)
      )
      expect(read.entries.map(e => e.body).sort()).toEqual(
        ['0', '1a', '1b', '2', '3a', '3b', '4', '5a', '5b', '6', '7a', '7b'].sort()
      )
      // An append of several lands as one run.
      const bodies = read.entries.map(e => e.body as string)
      for (const i of [1, 3, 5, 7]) {
        expect(bodies.indexOf(`${i}b`)).toBe(bodies.indexOf(`${i}a`) + 1)
      }
    })

    it('appends ifLast only while that is still the last entry: one of a race lands', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry('a')])
      const [b] = await docs.append(doc, [entry('b')], { ifLast: 1 })
      expect(b?.seq).toBe(2)
      await expect(docs.append(doc, [entry('late')], { ifLast: 1 })).rejects.toBeInstanceOf(
        AppendConflict
      )
      const raced = await Promise.allSettled(
        Array.from({ length: 4 }, (_, i) => docs.append(doc, [entry(`r${i}`)], { ifLast: 2 }))
      )
      expect(raced.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      for (const r of raced) {
        if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AppendConflict)
      }
      expect((await docs.read(doc)).entries.map(e => e.seq)).toEqual([1, 2, 3])
      // a compaction keeps the last seq, so what was read before it can still append
      await docs.compact(doc, e => e.slice(-1))
      const [d] = await docs.append(doc, [entry('d')], { ifLast: 3 })
      expect(d?.seq).toBe(4)
      expect((await docs.read(doc)).entries.map(e => e.seq)).toEqual([3, 4])
    })

    it('refuses too many entries at once, an entry that is too big and a bad doc name', async () => {
      const docs = await log()
      const doc = newDoc()
      const many = Array.from({ length: APPEND_MAX + 1 }, (_, i) => entry(i))
      expect(await code(docs.append(doc, many))).toBe('bad_request')
      expect(await code(docs.append(doc, [entry('x'.repeat(ENTRY_MAX_BYTES))]))).toBe('too_large')
      expect(await code(docs.append('', [entry(1)]))).toBe('bad_request')
      expect(await code(docs.append(doc, [entry(1, '')]))).toBe('bad_request')
      expect((await docs.read(doc)).entries).toEqual([])
    })

    it('compacts to what keep returns, and reads later appends after the snapshot', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry('a'), entry('b'), entry('c'), entry('d')])
      const done = await docs.compact(doc, entries => entries.filter(e => e.body !== 'b'))
      expect(done).toEqual({ through: 4, kept: 3, dropped: 1 })
      const after = await docs.append(doc, [entry('e')])
      expect(after[0]?.seq).toBe(5)
      const read = await docs.read(doc)
      expect(read.entries.map(e => [e.seq, e.body])).toEqual([
        [1, 'a'],
        [3, 'c'],
        [4, 'd'],
        [5, 'e'],
      ])
      expect(read.last).toBe(5)
      expect(read.reset).toBe(false)
      // A cursor at or past the snapshot reads on as before.
      expect((await docs.read(doc, { after: 4 })).entries.map(e => e.body)).toEqual(['e'])
      expect(await docs.compact(doc, e => e)).toEqual({ through: 5, kept: 4, dropped: 0 })
      // Nothing new since: nothing to do, and keep is not asked.
      expect(
        await docs.compact(doc, () => {
          throw new Error('keep is not asked')
        })
      ).toBeNull()
    })

    it('tells a reader whose cursor is older than the snapshot to start again', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry('a'), entry('b'), entry('c')])
      await docs.compact(doc, entries => entries.slice(1))
      await docs.append(doc, [entry('d')])
      const read = await docs.read(doc, { after: 1 })
      expect(read.reset).toBe(true)
      expect(read.entries.map(e => e.body)).toEqual(['b', 'c', 'd'])
      expect(read.last).toBe(4)
    })

    it('keeps entries keep makes, standing for several, and compacts again', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry(1, 'add'), entry(2, 'add'), entry(3, 'add')])
      await docs.compact(doc, entries => {
        const last = entries.at(-1)
        if (!last) return []
        const sum = entries.reduce((n, e) => n + (e.body as number), 0)
        return [{ ...last, kind: 'sum', body: sum }]
      })
      await docs.append(doc, [entry(4, 'add')])
      await docs.compact(doc, entries => {
        const last = entries.at(-1)
        if (!last) return []
        const sum = entries.reduce((n, e) => n + (e.body as number), 0)
        return [{ ...last, kind: 'sum', body: sum }]
      })
      const read = await docs.read(doc)
      expect(read.entries).toEqual([
        { seq: 4, at: AT, who: 'ana@example.test', kind: 'sum', body: 10 },
      ])
      expect((await docs.append(doc, [entry(5)]))[0]?.seq).toBe(5)
    })

    it('compacts to nothing and still gives the next seq after it', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry('a'), entry('b')])
      await docs.compact(doc, () => [])
      expect(await docs.read(doc)).toEqual({ entries: [], last: 2, reset: false })
      expect((await docs.append(doc, [entry('c')]))[0]?.seq).toBe(3)
    })

    it('refuses kept entries out of order or past the log', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry('a'), entry('b')])
      await expect(docs.compact(doc, e => [...e].reverse())).rejects.toThrow(/rising seq/)
      await expect(
        docs.compact(doc, e => [{ ...(e[0] as (typeof e)[number]), seq: 3 }])
      ).rejects.toThrow(/rising seq/)
      expect((await docs.read(doc)).entries.map(e => e.body)).toEqual(['a', 'b'])
    })

    it('lands appends racing a compaction after it', async () => {
      const docs = await log()
      const doc = newDoc()
      await docs.append(doc, [entry('a'), entry('b')])
      const [, ...appended] = await Promise.all([
        docs.compact(doc, e => e),
        docs.append(doc, [entry('c')]),
        docs.append(doc, [entry('d')]),
      ])
      const read = await docs.read(doc)
      expect(read.entries.map(e => e.body).sort()).toEqual(['a', 'b', 'c', 'd'])
      expect(read.entries.map(e => e.seq)).toEqual([1, 2, 3, 4])
      expect(
        appended
          .flat()
          .map(e => e.seq)
          .sort()
      ).toEqual([3, 4])
    })

    it('keeps entries near the size limit, several to a snapshot', async () => {
      const docs = await log()
      const doc = newDoc()
      // Each body's JSON is a byte short of ENTRY_MAX_BYTES, mostly two-byte characters.
      const big = (c: string) => `${c}${'é'.repeat((ENTRY_MAX_BYTES - 4) / 2)}`
      const bodies = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(c => big(c))
      for (const body of bodies) await docs.append(doc, [entry(body)])
      expect((await docs.read(doc)).entries.map(e => e.body)).toEqual(bodies)
      await docs.compact(doc, e => e.filter((_, i) => i !== 1))
      await docs.append(doc, [entry('after')])
      const read = await docs.read(doc)
      expect(read.entries.map(e => e.body)).toEqual([...bodies.filter((_, i) => i !== 1), 'after'])
    })

    it('drops a doc: every entry and snapshot, other docs untouched', async () => {
      const docs = await log()
      const [doc, other] = [newDoc(), newDoc()]
      await docs.append(doc, [entry({ n: 1 }), entry({ n: 2 })])
      await docs.compact(doc, entries => entries.slice(-1))
      await docs.append(doc, [entry({ n: 3 })])
      await docs.append(other, [entry({ n: 1 })])
      await docs.drop(doc)
      expect(await docs.read(doc)).toEqual({ entries: [], last: 0, reset: false })
      expect((await docs.read(other)).entries).toHaveLength(1)
      await docs.drop(newDoc())
      const [again] = await docs.append(doc, [entry({ n: 1 })])
      expect(again?.seq).toBe(1)
    })
  })
}
