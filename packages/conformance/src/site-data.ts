/**
 * Site data conformance: the document store (@fling/api/servers/site-data) over a Table adapter,
 * so site servers' data behaves the same on every backend: sites kept apart, conditions, numbers
 * added in place, expiry, lists by id and by index (the encoding's byte order), the capped scan,
 * batches and their limit, writes racing each other and a backfill, stale index entries, the quota,
 * index backfill and deleting a site's data. Each test uses new random site ids, so a shared table
 * needs no cleanup. Index grace is off and the capped scan small, so the suite runs quickly.
 */
import { randomUUID } from 'node:crypto'
import { ApiError } from '@fling/api/errors'
import {
  type BatchOp,
  encodeValue,
  type ListOptions,
  type SiteData,
  type SiteDataOptions,
  type SiteDocument,
  siteData,
} from '@fling/api/servers/site-data'
import type { Table } from '@fling/api/table'
import { describe, expect, it } from 'vitest'

const MB = 1024 * 1024

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    if (err instanceof ApiError) return err.code
    throw err
  }
  throw new Error('expected an ApiError')
}

/** Every page of a list, following cursors. */
async function all(data: SiteData, collection: string, opts: ListOptions, limit: number) {
  const out: SiteDocument[] = []
  let cursor: string | undefined
  let pages = 0
  do {
    const page = await data.list(collection, { ...opts, limit, cursor })
    out.push(...page.items)
    cursor = page.cursor
    if (++pages > 1000) throw new Error('list never ended')
  } while (cursor)
  return out
}

const ids = (docs: SiteDocument[]) => docs.map(d => d.id)

const newSiteId = () => randomUUID().replaceAll('-', '').slice(0, 12)

/** Declares an index and backfills it until it is ready. */
async function indexed(data: SiteData, collection: string, fields: string[], limit = 100) {
  await data.declareIndex(collection, fields)
  let step = await data.backfillIndex(collection, fields, { limit })
  while (!step.done) {
    step = await data.backfillIndex(collection, fields, { cursor: step.cursor, limit })
  }
}

/** Polls until `check` passes (a list deletes stale entries after it answers). */
async function eventually(check: () => Promise<void>) {
  for (let i = 0; ; i++) {
    try {
      return await check()
    } catch (err) {
      if (i >= 50) throw err
      await new Promise(r => setTimeout(r, 50))
    }
  }
}

export function siteDataConformance(name: string, factory: () => Table | Promise<Table>) {
  describe(`Site data conformance: ${name}`, () => {
    const site = async (opts: Partial<SiteDataOptions> & { table?: Table } = {}) =>
      siteData(opts.table ?? (await factory()), {
        siteId: newSiteId(),
        quotaBytes: 100 * MB,
        indexGraceMs: 0,
        ...opts,
      })
    const twoSites = async () => {
      const table = await factory()
      return [await site({ table }), await site({ table })] as const
    }

    it('keeps two sites apart', async () => {
      const [a, b] = await twoSites()
      await a.collection('todos').put('1', { title: 'mine' })
      await indexed(a, 'todos', ['title'])
      expect(await b.collection('todos').get('1')).toBeNull()
      expect((await b.collection('todos').list()).items).toEqual([])
      expect((await b.list('todos', { where: { title: 'mine' } })).items).toEqual([])
      expect((await b.usage()).collections).toEqual([])
      await b.collection('todos').put('1', { title: 'theirs' })
      expect((await a.collection('todos').get('1'))?.title).toBe('mine')
      await b.deleteAll()
      expect((await a.collection('todos').get('1'))?.title).toBe('mine')
    })

    it('reads a document as written, with its id, revision and time', async () => {
      const data = await site()
      const todos = data.collection('todos')
      expect(await todos.get('x')).toBeNull()
      const doc = { title: 'é 😀', done: false, n: 1.5, tags: ['a'], nested: { k: null } }
      const put = await todos.put('x', doc)
      expect(put).toMatchObject({ id: 'x', ...doc })
      expect(typeof put._rev).toBe('string')
      expect(await todos.get('x')).toEqual(put)
      // Fling's own fields read back are dropped as the document is written again.
      const again = await todos.put('x', { ...put, done: true })
      expect(again._rev).not.toBe(put._rev)
      expect(await todos.get('x')).toEqual(again)
      expect(await code(todos.put('y', { _secret: 1 }))).toBe('reserved_field')
      expect(await code(todos.put('a#b', {}))).toBe('invalid_name')
      expect(await code(data.batch([{ put: ['x'.repeat(129), '1', {}] }]))).toBe('invalid_name')
      expect(await code(todos.put('big', { s: 'x'.repeat(64 * 1024) }))).toBe('too_large')
    })

    it('create fails with conflict when the id exists', async () => {
      const todos = (await site()).collection('todos')
      await todos.create('1', { title: 'first' })
      expect(await code(todos.create('1', { title: 'second' }))).toBe('conflict')
      expect((await todos.get('1'))?.title).toBe('first')
    })

    it('update merges, and with a rev only if nobody wrote in between', async () => {
      const todos = (await site()).collection('todos')
      expect(await code(todos.update('none', { a: 1 }))).toBe('not_found')
      const first = await todos.put('1', { title: 't', done: false, gone: 1 })
      const second = await todos.update('1', { done: true, gone: undefined }, { rev: first._rev })
      expect(second).toMatchObject({ title: 't', done: true })
      expect(second).not.toHaveProperty('gone')
      expect(await code(todos.update('1', { done: false }, { rev: first._rev }))).toBe('conflict')
      expect(await code(todos.put('1', { title: 'u' }, { rev: first._rev }))).toBe('conflict')
      expect(await code(todos.delete('1', { rev: first._rev }))).toBe('conflict')
      expect((await todos.get('1'))?.done).toBe(true)
      expect(await todos.delete('1', { rev: second._rev })).toBe(true)
      expect(await todos.delete('1')).toBe(false)
    })

    it('takes 20 creates at once in one collection', async () => {
      const data = await site()
      await indexed(data, 'posts', ['state'])
      const posts = data.collection('posts')
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => posts.create(`p${i}`, { state: 'live', i }))
      )
      expect(await all(data, 'posts', { where: { state: 'live' } }, 50)).toHaveLength(20)
      const usage = await data.usage()
      expect(usage.collections[0]?.docs).toBe(20)
      const bytes = Array.from(
        { length: 20 },
        (_, i) => JSON.stringify({ state: 'live', i }).length
      ).reduce((a, b) => a + b)
      expect(usage.bytes).toBe(bytes)
    })

    it('adds to numbers in place, even with 20 updates of one document at once', async () => {
      const polls = (await site()).collection('polls')
      await polls.put('p', { yes: 0, label: 'x' })
      await Promise.all(Array.from({ length: 20 }, () => polls.update('p', { yes: { inc: 1 } })))
      await polls.update('p', { no: { inc: 2 } })
      expect(await polls.get('p')).toMatchObject({ yes: 20, no: 2 })
      expect(await code(polls.update('p', { label: { inc: 1 } }))).toBe('not_a_number')
    })

    it('a document past its expiry reads as gone, and its size leaves the usage', async () => {
      const past = new Date(Date.now() - 2 * 3600 * 1000)
      const table = await factory()
      const siteId = newSiteId()
      const data = await site({ table, siteId, now: () => past })
      const sessions = data.collection('sessions')
      await sessions.put('old', { user: 'a' }, { expiresIn: 3600 })
      expect(await sessions.get('old')).toBeNull()
      expect((await sessions.list()).items).toEqual([])
      expect((await data.usage()).bytes).toBeGreaterThan(0)
      // The sweep goes by the time now, as the Table's expiry does.
      expect(await (await site({ table, siteId })).sweepExpired()).toEqual({ done: true })
      expect((await data.usage()).bytes).toBe(0)
      // A new document under the id of an expired one counts once.
      await sessions.put('old', { user: 'a' }, { expiresIn: 3600 })
      await sessions.put('old', { user: 'b' })
      const usage = await data.usage()
      expect(usage.collections[0]?.docs).toBe(1)
      expect(usage.bytes).toBe(JSON.stringify({ user: 'b' }).length)

      const live = (await site()).collection('sessions')
      const doc = await live.put('s', { user: 'a' }, { expiresIn: 3600 })
      expect(doc._expires).toBeDefined()
      expect((await live.get('s'))?._expires).toBe(doc._expires)
    })

    it('lists by id, in order, a page at a time', async () => {
      const data = await site()
      const items = data.collection('items')
      const made: string[] = []
      for (let i = 0; i < 7; i++) {
        const id = data.id()
        made.push(id)
        await items.put(id, { i })
        await new Promise(r => setTimeout(r, 2))
      }
      expect([...made].sort()).toEqual(made)
      expect(ids(await all(data, 'items', {}, 3))).toEqual(made)
      expect(ids(await all(data, 'items', { order: 'desc' }, 2))).toEqual([...made].reverse())
    })

    it('lists by index: equality, range, prefix and descending', async () => {
      const data = await site()
      await indexed(data, 'people', ['age'])
      await indexed(data, 'people', ['name'])
      await indexed(data, 'people', ['member'])
      const people = data.collection('people')
      const ages = [-1.5, 0, 3, 3, 10, 2e9, -200, 7]
      const names = ['amy', 'Bob', 'ann', 'a', 'é', '😀', 'b\u0000', 'ab']
      for (const [i, age] of ages.entries()) {
        await people.put(`p${i}`, { age, name: names[i], member: i % 2 === 0 })
      }
      await people.put('nobody', { other: true })
      const byAge = (docs: SiteDocument[]) => docs.map(d => d.age)

      expect(ids(await all(data, 'people', { where: { age: 3 } }, 1)).sort()).toEqual(['p2', 'p3'])
      expect(byAge(await all(data, 'people', { where: { age: { gte: 0 } } }, 2))).toEqual([
        0, 3, 3, 7, 10, 2e9,
      ])
      expect(byAge(await all(data, 'people', { where: { age: { gt: 0, lte: 10 } } }, 2))).toEqual([
        3, 3, 7, 10,
      ])
      expect(
        byAge(await all(data, 'people', { where: { age: { lt: 3 } }, order: 'desc' }, 2))
      ).toEqual([0, -1.5, -200])
      expect(
        byAge(await all(data, 'people', { where: { age: { gte: 3, lt: 10 } }, order: 'desc' }, 1))
      ).toEqual([7, 3, 3])
      expect(
        (await all(data, 'people', { where: { name: { prefix: 'a' } } }, 2)).map(d => d.name)
      ).toEqual(['a', 'ab', 'amy', 'ann'])
      // Strings in UTF-8 byte order, NUL included.
      expect(
        (await all(data, 'people', { where: { name: { gte: 'B' } } }, 3)).map(d => d.name)
      ).toEqual(['Bob', 'a', 'ab', 'amy', 'ann', 'b\u0000', 'é', '😀'])
      expect(ids(await all(data, 'people', { where: { member: true } }, 10)).sort()).toEqual([
        'p0',
        'p2',
        'p4',
        'p6',
      ])
      // A document whose value changed leaves the index's old value.
      await people.update('p2', { age: 4 })
      expect(ids(await all(data, 'people', { where: { age: 3 } }, 5))).toEqual(['p3'])
      await people.delete('p3')
      expect(await all(data, 'people', { where: { age: 3 } }, 5)).toEqual([])
    })

    it('lists by a compound index: equality on the first field, a range on the second', async () => {
      const data = await site()
      await indexed(data, 'posts', ['owner', 'at'])
      const posts = data.collection('posts')
      for (const [i, [owner, at]] of (
        [
          ['ada', 3],
          ['bob', 1],
          ['ada', 1],
          ['ada', 2],
          ['ad', 5],
        ] as const
      ).entries()) {
        await posts.put(`p${i}`, { owner, at })
      }
      const ats = (docs: SiteDocument[]) => docs.map(d => d.at)
      expect(ats(await all(data, 'posts', { where: { owner: 'ada' } }, 2))).toEqual([1, 2, 3])
      expect(ats(await all(data, 'posts', { where: { owner: 'ada' }, order: 'desc' }, 2))).toEqual([
        3, 2, 1,
      ])
      expect(ats(await all(data, 'posts', { where: { owner: 'ada', at: { gt: 1 } } }, 1))).toEqual([
        2, 3,
      ])
      expect(ats(await all(data, 'posts', { where: { owner: 'ada', at: 2 } }, 5))).toEqual([2])
    })

    it('lists without an index by reading the collection, up to its cap', async () => {
      const data = await site()
      const small = data.collection('small')
      for (let i = 0; i < 5; i++) await small.put(`d${i}`, { even: i % 2 === 0, i })
      expect(ids(await all(data, 'small', { where: { even: true } }, 2))).toEqual([
        'd0',
        'd2',
        'd4',
      ])
      expect(
        ids(await all(data, 'small', { filter: d => (d.i as number) > 2, order: 'desc' }, 1))
      ).toEqual(['d4', 'd3'])

      // Past the cap, a list by a field with no index asks for one.
      const capped = await site({ scanMax: 4 })
      for (let i = 0; i < 5; i++) await capped.collection('big').put(`d${i}`, { i })
      expect(await code(capped.list('big', { where: { i: 3 } }))).toBe('declare_index')
      expect(await code(capped.list('big', { filter: () => true }))).toBe('declare_index')
      await indexed(capped, 'big', ['i'], 2)
      expect(ids((await capped.list('big', { where: { i: { gte: 3 } } })).items)).toEqual([
        'd3',
        'd4',
      ])
    })

    it('a page stops early, with a cursor, once its documents reach the read budget', async () => {
      // Six documents of about 1 KB; a page holds at most about 2.5 KB of them.
      const data = await site({ readMaxBytes: 2500 })
      const notes = data.collection('notes')
      const pad = 'x'.repeat(1000)
      for (let i = 0; i < 6; i++) await notes.put(`d${i}`, { i, tag: 'a', pad })
      await indexed(data, 'notes', ['tag'])
      const byId = await data.list('notes', { limit: 10 })
      expect(ids(byId.items)).toEqual(['d0', 'd1', 'd2'])
      expect(byId.cursor).toBeDefined()
      expect(ids(await all(data, 'notes', {}, 10))).toEqual(['d0', 'd1', 'd2', 'd3', 'd4', 'd5'])
      const byIndex = await data.list('notes', { where: { tag: 'a' }, limit: 10 })
      expect(byIndex.items).toHaveLength(3)
      expect(byIndex.cursor).toBeDefined()
      expect(ids(await all(data, 'notes', { where: { tag: 'a' }, order: 'desc' }, 10))).toEqual([
        'd5',
        'd4',
        'd3',
        'd2',
        'd1',
        'd0',
      ])
      const scanned = await data.list('notes', { where: { i: { gte: 1 } }, limit: 10 })
      expect(ids(scanned.items)).toEqual(['d1', 'd2', 'd3'])
      expect(ids(await all(data, 'notes', { where: { i: { gte: 1 } } }, 10))).toEqual([
        'd1',
        'd2',
        'd3',
        'd4',
        'd5',
      ])
    })

    it('a list with no index fails once the collection is larger than the scan may read', async () => {
      const data = await site({ scanMaxBytes: 4000 })
      const pad = 'x'.repeat(1000)
      for (let i = 0; i < 3; i++) await data.collection('notes').put(`d${i}`, { i, pad })
      expect(ids((await data.list('notes', { where: { i: 1 } })).items)).toEqual(['d1'])
      for (let i = 3; i < 6; i++) await data.collection('notes').put(`d${i}`, { i, pad })
      expect(await code(data.list('notes', { where: { i: 1 } }))).toBe('declare_index')
    })

    it('a batch writes all or nothing, within the limit', async () => {
      const data = await site()
      await indexed(data, 'votes', ['poll'])
      await data.collection('votes').put('p:ada', { poll: 'p', choice: 'a' })
      await data.collection('polls').put('p', { a: 0 })
      // The vote exists: nothing is written.
      expect(
        await code(
          data.batch([
            { update: ['polls', 'p', { a: { inc: 1 } }] },
            { put: ['votes', 'p:ada', { poll: 'p', choice: 'a' }], ifAbsent: true },
          ])
        )
      ).toBe('conflict')
      expect((await data.collection('polls').get('p'))?.a).toBe(0)
      await data.batch([
        { put: ['votes', 'p:bob', { poll: 'p', choice: 'a' }], ifAbsent: true },
        { update: ['polls', 'p', { a: { inc: 1 } }] },
      ])
      expect((await data.collection('polls').get('p'))?.a).toBe(1)
      expect(ids((await data.list('votes', { where: { poll: 'p' } })).items)).toEqual([
        'p:ada',
        'p:bob',
      ])

      // 12 votes are 12 documents and 12 index entries: 24.
      const vote = (i: number): BatchOp => ({ put: ['votes', `q:${i}`, { poll: 'q' }] })
      await data.batch(Array.from({ length: 12 }, (_, i) => vote(i)))
      expect(await code(data.batch(Array.from({ length: 13 }, (_, i) => vote(100 + i))))).toBe(
        'batch_too_large'
      )
      expect(await data.collection('votes').get('q:100')).toBeNull()
      expect(await code(data.batch([vote(1), vote(1)]))).toBe('invalid_batch')
    })

    it('a write over the quota fails with quota_exceeded; reads and deletes still work', async () => {
      const data = await site({ quotaBytes: 1000 })
      const notes = data.collection('notes')
      await notes.put('a', { s: 'x'.repeat(600) })
      expect(await code(notes.put('b', { s: 'x'.repeat(600) }))).toBe('quota_exceeded')
      expect(await notes.get('b')).toBeNull()
      expect((await notes.get('a'))?.s).toHaveLength(600)
      // Shrinking is always allowed, and frees room.
      await notes.put('a', { s: 'x' })
      await notes.put('b', { s: 'x'.repeat(600) })
      expect(await notes.delete('a')).toBe(true)
      expect((await data.usage()).bytes).toBe(JSON.stringify({ s: 'x'.repeat(600) }).length)
    })

    it('backfills a new index on existing documents after its grace, and drops one', async () => {
      const table = await factory()
      const siteId = newSiteId()
      const data = await site({ table, siteId, scanMax: 5 })
      const tasks = data.collection('tasks')
      for (let i = 0; i < 7; i++) await tasks.put(`t${i}`, { state: i < 3 ? 'open' : 'done' })
      expect(await data.declareIndex('tasks', ['state'])).toMatchObject({
        fields: ['state'],
        state: 'building',
      })
      // Too many documents to read them all: the list waits for the index.
      expect(await code(tasks.list({ where: { state: 'open' } }))).toBe('index_building')
      // Within the grace the backfill waits, for writes that read the indexes before.
      const waiting = await site({ table, siteId, indexGraceMs: 60_000 })
      const early = await waiting.backfillIndex('tasks', ['state'])
      expect(early.done).toBe(false)
      expect(Date.parse(early.notBefore as string)).toBeGreaterThan(Date.now())
      // Written while building: kept by the write itself.
      await tasks.put('t7', { state: 'open' })
      await tasks.update('t0', { state: 'done' })
      let step = await data.backfillIndex('tasks', ['state'], { limit: 2 })
      while (!step.done) {
        step = await data.backfillIndex('tasks', ['state'], { cursor: step.cursor, limit: 2 })
      }
      expect(await data.indexes('tasks')).toEqual([{ fields: ['state'], state: 'ready' }])
      expect(ids((await tasks.list({ where: { state: 'open' } })).items)).toEqual([
        't1',
        't2',
        't7',
      ])

      await data.dropIndex('tasks', ['state'])
      expect(await code(data.declareIndex('tasks', ['state']))).toBe('index_dropping')
      expect((await waiting.purgeIndex('tasks', ['state'])).notBefore).toBeDefined()
      let purge = await data.purgeIndex('tasks', ['state'], { limit: 3 })
      while (!purge.done) purge = await data.purgeIndex('tasks', ['state'], { limit: 3 })
      expect(await data.indexes('tasks')).toEqual([])
      expect(await data.declareIndex('tasks', ['state'])).toMatchObject({ state: 'building' })
    })

    it('a write racing a backfill leaves lists by the index right', async () => {
      const table = await factory()
      const siteId = newSiteId()
      // Between the backfill reading the documents and writing their entries, t1 changes.
      let race: (() => Promise<unknown>) | undefined
      const racing = new Proxy(table, {
        get(target, prop) {
          const value = Reflect.get(target, prop)
          if (prop !== 'query') return typeof value === 'function' ? value.bind(target) : value
          return async (pk: string, opts?: object) => {
            const page = await target.query(pk, opts)
            const run = pk.startsWith('sd#') ? race : undefined
            race = undefined
            if (run) await run()
            return page
          }
        },
      })
      const data = await site({ table: racing, siteId })
      const writer = await site({ table, siteId })
      const tasks = data.collection('tasks')
      for (let i = 0; i < 4; i++) await tasks.put(`t${i}`, { state: 'open' })
      await data.declareIndex('tasks', ['state'])
      race = () => writer.collection('tasks').update('t1', { state: 'done' })
      let step = await data.backfillIndex('tasks', ['state'])
      while (!step.done) step = await data.backfillIndex('tasks', ['state'], step)
      expect(race).toBeUndefined()
      expect(ids(await all(data, 'tasks', { where: { state: 'open' } }, 1))).toEqual([
        't0',
        't2',
        't3',
      ])
      expect(ids(await all(data, 'tasks', { where: { state: 'done' } }, 1))).toEqual(['t1'])
    })

    it('skips a stale index entry and deletes it', async () => {
      const table = await factory()
      const siteId = newSiteId()
      const data = await site({ table, siteId })
      await indexed(data, 'tasks', ['state'])
      await data.collection('tasks').put('t1', { state: 'done' })
      // Entries as a backfill racing writes leaves them: for a value t1 no longer has, and for a
      // document that is gone (the store's own keys, which only this suite names).
      const pk = `sx#${siteId}#tasks#state`
      const stale = [`${encodeValue('open')}#t1`, `${encodeValue('open')}#gone`]
      await table.put({ pk, sk: stale[0] as string, id: 't1', rev: 'old' })
      await table.put({ pk, sk: stale[1] as string, id: 'gone', rev: 'old' })
      expect((await data.list('tasks', { where: { state: 'open' } })).items).toEqual([])
      expect(ids((await data.list('tasks', { where: { state: 'done' } })).items)).toEqual(['t1'])
      await eventually(async () => {
        const left = (await table.query(pk)).items.map(i => i.sk)
        expect(left.filter(sk => stale.includes(sk))).toEqual([])
      })
    })

    it("maintains a site's data within a budget, resuming where it stopped", async () => {
      const table = await factory()
      const siteId = newSiteId()
      const queued: string[] = []
      const data = await site({
        table,
        siteId,
        onWork: async (_at, why) => {
          queued.push(why)
        },
      })
      for (let i = 0; i < 12; i++) await data.collection('t').put(`d${i}`, { k: i % 3 })
      await data.collection('s').put('gone', { a: 1 }, { expiresIn: 1 })
      await data.collection('s').put('kept', { a: 2 }, { expiresIn: 3600 })
      await data.declareIndex('t', ['k'])
      expect(queued).toEqual(['expiry', 'expiry', 'index'])
      await new Promise(r => setTimeout(r, 1100))
      let runs = 0
      let outcome = await data.maintain({ limit: 5 })
      while (!outcome.done) {
        expect(++runs).toBeLessThan(20)
        outcome = await data.maintain({ limit: 5 })
      }
      expect(runs).toBeGreaterThan(0)
      expect(await data.indexes('t')).toEqual([{ fields: ['k'], state: 'ready' }])
      expect(ids((await data.list('t', { where: { k: 1 } })).items)).toEqual([
        'd1',
        'd10',
        'd4',
        'd7',
      ])
      const s = (await data.usage()).collections.find(c => c.name === 's')
      expect(s).toMatchObject({ docs: 1, bytes: JSON.stringify({ a: 2 }).length })
      // What is left is the kept document's expiry.
      expect(Date.parse(outcome.next as string)).toBeGreaterThan(Date.now() + 3000 * 1000)

      await data.dropIndex('t', ['k'])
      const purged = []
      do {
        outcome = await data.maintain({ limit: 4 })
        purged.push(...outcome.purged)
      } while (!outcome.done)
      expect(purged).toEqual([{ collection: 't', fields: ['k'] }])
      expect(await data.indexes('t')).toEqual([])
      // Nothing in flight: no progress kept.
      expect(await table.get(`su#${siteId}`, 'work')).toBeNull()
    })

    it("deletes all of a site's data a batch at a time", async () => {
      const data = await site()
      await indexed(data, 'a', ['k'])
      for (let i = 0; i < 30; i++) await data.collection('a').put(`d${i}`, { k: i })
      await data.collection('b').put('x', { s: 1 }, { expiresIn: 60 })
      let step = await data.deleteAll({ limit: 20 })
      let rounds = 1
      while (!step.done) {
        step = await data.deleteAll({ limit: 20 })
        rounds++
      }
      expect(rounds).toBeGreaterThan(1)
      expect((await data.collection('a').list()).items).toEqual([])
      expect((await data.collection('b').list()).items).toEqual([])
      expect(await data.usage()).toMatchObject({ bytes: 0, collections: [] })
      expect(await data.indexes('a')).toEqual([])
    })
  })
}
