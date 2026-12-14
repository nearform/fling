/**
 * Site data's realtime (servers/site-data/realtime.ts, live.ts): watch tickets (signed apart from
 * review tickets, short-lived), the rooms a write reaches, the store telling what each committed
 * write changed (and nothing for a failed one), coalescing per document, `watch` through the data
 * route (`watch_index`, `realtime_off`), pings after writes through the route, and the
 * `siteRealtime` capability. The hubs' own behaviour is the live hub conformance suite's.
 */
import type { SiteDataChange } from '@fling/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  admitLive,
  admitTicket,
  admitWatch,
  isWatch,
  type LiveHub,
  PingCoalescer,
  signTicket,
  signWatchTicket,
  type WatchAdmission,
} from '../src/live.ts'
import { DATA_TOKEN_ENV, DATA_URL_ENV, siteRealtimeOn } from '../src/servers/data-route.ts'
import { MemoryServerLogs } from '../src/servers/memory-logs.ts'
import { dataClient, FlingDataError } from '../src/servers/node/data-client.mjs'
import {
  collectionRoom,
  type DataChange,
  SiteData,
  valueRoom,
} from '../src/servers/site-data/index.ts'
import type { ProbeResult, ServerOptions, SiteServers } from '../src/servers/types.ts'
import { MemoryTable } from '../src/table/memory.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'

const SECRET = 's'.repeat(40)
const NOW = new Date('2026-01-01T00:00:00Z')
const later = (s: number) => new Date(NOW.getTime() + s * 1000)
const watch: WatchAdmission = { siteId: 'S1', room: 'sd:S1:notes', max: 3 }

describe('watch tickets', () => {
  const ticket = signWatchTicket(SECRET, watch, later(60))

  it('admit the room they were signed for, until they expire', () => {
    expect(admitWatch(SECRET, ticket, NOW)).toEqual(watch)
    expect(admitWatch(SECRET, ticket, later(60))).toBeNull()
    expect(admitWatch('t'.repeat(40), ticket, NOW)).toBeNull()
    const [body, mac] = ticket.split('.') as [string, string]
    const forged = Buffer.from(JSON.stringify({ s: 'S1', r: 'sd:S1:other', m: 3, x: 2e9 }))
    expect(admitWatch(SECRET, `${forged.toString('base64url')}.${mac}`, NOW)).toBeNull()
    expect(admitWatch(SECRET, `${body}.${mac}x`, NOW)).toBeNull()
  })

  it('never pass for a review ticket, nor a review ticket for one', () => {
    const review = signTicket(
      SECRET,
      { siteId: 'S1', siteName: 'hello', name: 'A', colour: 'red' },
      later(60)
    )
    expect(admitTicket(SECRET, ticket, NOW)).toBeNull()
    expect(admitWatch(SECRET, review, NOW)).toBeNull()
    const either = [admitLive(SECRET, ticket, NOW), admitLive(SECRET, review, NOW)]
    expect(either.map(a => a !== null && isWatch(a))).toEqual([true, false])
  })

  it("name only one of the site's own rooms", () => {
    expect(() => signWatchTicket(SECRET, { ...watch, room: 'sd:S2:notes' }, later(60))).toThrow()
  })
})

describe('rooms', () => {
  it('keep a collection, a field and a value apart, whatever they hold', () => {
    const rooms = [
      collectionRoom('S1', 'a'),
      collectionRoom('S1', 'a:b=x'),
      valueRoom('S1', 'a', 'b', 'x'),
      valueRoom('S1', 'a', 'b', 'x:y'),
      valueRoom('S1', 'a', 'b', 1),
      valueRoom('S1', 'a', 'b', '1'),
      valueRoom('S1', 'a', 'b', null),
      valueRoom('S1', 'a', 'b', false),
      valueRoom('S2', 'a', 'b', 'x'),
    ]
    expect(new Set(rooms).size).toBe(rooms.length)
    expect(rooms.every(r => r.startsWith('sd:S'))).toBe(true)
  })
})

describe('what a write changed', () => {
  async function data(changes: DataChange[], now = () => NOW) {
    const table = new MemoryTable(() => now().getTime())
    const d = new SiteData(table, {
      siteId: 'S1',
      quotaBytes: 1e6,
      now,
      indexGraceMs: 0,
      onChange: c => void changes.push(...c),
    })
    await d.declareIndex('posts', ['state', 'at'])
    await d.declareIndex('posts', ['owner'])
    return d
  }

  it("names each document's op and its first indexed fields' values, before and after", async () => {
    const changes: DataChange[] = []
    const d = await data(changes)
    const posts = d.collection('posts')
    await posts.create('p1', { state: 'draft', owner: 'ann', at: 1 })
    await posts.update('p1', { state: 'live' })
    await posts.put('p1', { state: 'live', owner: 'bob', nested: { x: 1 } })
    await posts.delete('p1')
    await d.batch([{ put: ['other', 'o1', { a: 1 }] }, { put: ['posts', 'p2', { state: [] }] }])
    expect(changes).toEqual([
      {
        collection: 'posts',
        id: 'p1',
        op: 'put',
        indexed: [
          { field: 'state', value: 'draft' },
          { field: 'owner', value: 'ann' },
        ],
      },
      {
        collection: 'posts',
        id: 'p1',
        op: 'update',
        indexed: [
          { field: 'state', value: 'draft' },
          { field: 'state', value: 'live' },
          { field: 'owner', value: 'ann' },
        ],
      },
      {
        collection: 'posts',
        id: 'p1',
        op: 'put',
        indexed: [
          { field: 'state', value: 'live' },
          { field: 'owner', value: 'ann' },
          { field: 'owner', value: 'bob' },
        ],
      },
      {
        collection: 'posts',
        id: 'p1',
        op: 'delete',
        indexed: [
          { field: 'state', value: 'live' },
          { field: 'owner', value: 'bob' },
        ],
      },
      { collection: 'other', id: 'o1', op: 'put', indexed: [] },
      { collection: 'posts', id: 'p2', op: 'put', indexed: [] },
    ])
  })

  it('says nothing for a write that failed or changed nothing', async () => {
    const changes: DataChange[] = []
    const d = await data(changes)
    const posts = d.collection('posts')
    await posts.create('p1', { state: 'draft' })
    changes.length = 0
    await expect(posts.create('p1', { state: 'x' })).rejects.toMatchObject({ code: 'conflict' })
    await expect(posts.update('nope', { state: 'x' })).rejects.toMatchObject({ status: 404 })
    expect(await posts.delete('nope')).toBe(false)
    expect(changes).toEqual([])
  })

  it('a listener that throws never fails the write', async () => {
    const table = new MemoryTable()
    const d = new SiteData(table, {
      siteId: 'S1',
      quotaBytes: 1e6,
      onChange: () => {
        throw new Error('boom')
      },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(d.collection('a').put('x', { n: 1 })).resolves.toMatchObject({ id: 'x' })
  })

  it('an expired document, once swept, is a delete', async () => {
    const changes: DataChange[] = []
    let now = NOW
    const d = await data(changes, () => now)
    await d.collection('posts').put('p1', { state: 'live' }, { expiresIn: 60 })
    changes.length = 0
    now = later(61)
    await d.sweepExpired()
    expect(changes).toEqual([{ collection: 'posts', id: 'p1', op: 'delete', indexed: [] }])
  })
})

describe('PingCoalescer', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const change = (id: string, op: SiteDataChange['op']): SiteDataChange => ({
    type: 'change',
    collection: 'c',
    id,
    op,
  })

  it("sends a document's first ping at once, and its later ones as one when the window closes", async () => {
    const sent: [string[], SiteDataChange][] = []
    const c = new PingCoalescer(async (_s, rooms, ch) => void sent.push([rooms, ch]), 250)
    await c.offer('S', ['r1'], change('a', 'put'))
    await c.offer('S', ['r1', 'r2'], change('a', 'update'))
    await c.offer('S', ['r3'], change('a', 'delete'))
    await c.offer('S', ['r1'], change('b', 'put'))
    expect(sent).toEqual([
      [['r1'], change('a', 'put')],
      [['r1'], change('b', 'put')],
    ])
    await vi.advanceTimersByTimeAsync(250)
    expect(sent.slice(2)).toEqual([[['r1', 'r2', 'r3'], change('a', 'delete')]])
    await vi.advanceTimersByTimeAsync(250)
    await c.offer('S', ['r1'], change('a', 'put'))
    expect(sent).toHaveLength(4)
  })

  it('a send that fails is logged, never thrown', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = new PingCoalescer(async () => {
      throw new Error('gone')
    })
    await expect(c.offer('S', ['r'], change('a', 'put'))).resolves.toBeUndefined()
  })
})

// --- through the data route ---

const KEY = 'k'.repeat(48)
const LIVE_URL = 'wss://live.fling.test/live'

class FakeServers implements SiteServers {
  options = new Map<string, ServerOptions>()
  async activate(_s: unknown, v: { id: string }, opts: ServerOptions) {
    this.options.set(v.id, opts)
    return { target: 'fn.servers.example.test' }
  }
  async probe(): Promise<ProbeResult> {
    return { ok: true, status: 200, logs: [] }
  }
  async reconfigure(_s: unknown, v: { id: string }, opts: ServerOptions) {
    this.options.set(v.id, opts)
    return { target: 'fn.servers.example.test' }
  }
  async setEnabled() {}
  async retire() {}
  async invoke() {
    return new Response('ok')
  }
}

type Pinged = { siteId: string; rooms: readonly string[]; change: SiteDataChange }

function world(opts: { live?: boolean } = {}) {
  const env: Env = setup(opts.live === false ? {} : { live: true, liveUrl: LIVE_URL })
  env.config.servers = { ...env.config.servers, publish: { kind: 'members' }, watchers: 7 }
  env.config.secrets = { ...env.config.secrets, siteDataKey: KEY }
  const servers = new FakeServers()
  env.deps.servers = servers
  env.deps.serverLogs = new MemoryServerLogs(() => env.deps.clock.now())
  env.deps.serverData = { table: env.table, origin: APP_ORIGIN }
  const pinged: Pinged[] = []
  const hub: LiveHub = {
    publish: async () => {},
    ping: async (siteId, rooms, change) => void pinged.push({ siteId, rooms, change }),
  }
  if (opts.live !== false) env.deps.live = hub
  return { env, servers, pinged }
}

async function serverSite(w: ReturnType<typeof world>) {
  const { env, servers } = w
  const alice = await createUser(env, 'alice@example.test')
  const files = [
    file('index.html', '<h1>hi</h1>'),
    file(
      '_fling/server.mjs',
      'export default{fetch(){return new Response("ok")}}',
      'text/javascript'
    ),
  ]
  const staged = await json(
    await api(env, alice.key, 'POST', '/api/sites/srv/deploys', {
      manifest: { files: files.map(f => f.meta) },
    })
  )
  await upload(env, staged.uploads, files)
  await api(env, alice.key, 'POST', `/api/sites/srv/deploys/${staged.versionId}/finalize`)
  const site = await env.store.findSite('srv')
  if (!site?.currentVersionId) throw new Error('srv has no live version')
  const environment = (servers.options.get(site.currentVersionId) as ServerOptions).env ?? {}
  const client = dataClient(() => {
    const url = environment[DATA_URL_ENV]
    const token = environment[DATA_TOKEN_ENV]
    if (!url || !token) return null
    return async (op, init) =>
      env.app.request(`${url}/${encodeURIComponent(op)}${init.query ?? ''}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': init.contentType },
        body: init.body as BodyInit,
      })
  })
  const data = new SiteData(env.table, { siteId: site.id, quotaBytes: 1e6, indexGraceMs: 0 })
  return { site, ...client, data }
}

const settle = () => new Promise(r => setTimeout(r, 0))

describe('watch and pings through the data route', () => {
  beforeEach(() => void vi.spyOn(console, 'info').mockImplementation(() => {}))
  afterEach(() => vi.restoreAllMocks())

  it("answers a watch on a collection: the live socket URL with a ticket for the collection's room", async () => {
    const w = world()
    const { site, db } = await serverSite(w)
    const watched = await db.collection('notes').watch()
    const url = new URL(watched.url)
    expect(`${url.origin}${url.pathname}`).toBe(LIVE_URL)
    const now = w.env.deps.clock.now()
    expect(
      admitWatch(w.env.config.secrets.sessionSecret, url.searchParams.get('ticket'), now)
    ).toEqual({ siteId: site.id, room: collectionRoom(site.id, 'notes'), max: 7 })
    expect(Date.parse(watched.expires) - now.getTime()).toBe(60_000)
  })

  it('answers a watch on one value of a field a ready index starts with, and nothing else', async () => {
    const w = world()
    const { site, db, data } = await serverSite(w)
    const notes = db.collection('notes')
    const refused = async (where: Record<string, unknown>) => {
      const err = await notes.watch({ where: where as never }).catch(e => e)
      expect(err).toBeInstanceOf(FlingDataError)
      return [err.status, err.code]
    }
    expect(await refused({ tag: 'a' })).toEqual([400, 'watch_index'])
    await data.declareIndex('notes', ['tag', 'at'])
    expect(await refused({ tag: 'a' })).toEqual([400, 'watch_index'])
    await data.backfillIndex('notes', ['tag', 'at'])
    expect(await refused({ at: 1 })).toEqual([400, 'watch_index'])
    expect(await refused({ tag: { gt: 'a' } })).toEqual([400, 'watch_index'])
    expect(await refused({ tag: 'a', at: 1 })).toEqual([400, 'watch_index'])
    expect(await refused({ tag: ['a'] })).toEqual([400, 'watch_index'])
    for (const where of [{ tag: 'a' }, { tag: { eq: 'a' } }]) {
      const ticket = new URL((await notes.watch({ where })).url).searchParams.get('ticket')
      expect(
        admitWatch(w.env.config.secrets.sessionSecret, ticket, w.env.deps.clock.now())?.room
      ).toBe(valueRoom(site.id, 'notes', 'tag', 'a'))
    }
  })

  it('refuses a watch with realtime_off where the instance has no live rooms', async () => {
    const w = world({ live: false })
    const { db } = await serverSite(w)
    const err = await db
      .collection('notes')
      .watch()
      .catch(e => e)
    expect([err.status, err.code]).toEqual([403, 'realtime_off'])
  })

  it("pings the collection's room and each indexed value's after a write, never the document", async () => {
    const w = world()
    const { site, db, data } = await serverSite(w)
    await data.declareIndex('notes', ['tag'])
    const notes = db.collection('notes')
    await notes.put('n1', { tag: 'a', text: 'secret' })
    await notes.update('n1', { tag: 'b' })
    await db.batch([{ delete: ['notes', 'n1'] }])
    await settle()
    expect(w.pinged).toEqual([
      {
        siteId: site.id,
        rooms: [collectionRoom(site.id, 'notes'), valueRoom(site.id, 'notes', 'tag', 'a')],
        change: { type: 'change', collection: 'notes', id: 'n1', op: 'put' },
      },
      {
        siteId: site.id,
        rooms: [
          collectionRoom(site.id, 'notes'),
          valueRoom(site.id, 'notes', 'tag', 'a'),
          valueRoom(site.id, 'notes', 'tag', 'b'),
        ],
        change: { type: 'change', collection: 'notes', id: 'n1', op: 'update' },
      },
      {
        siteId: site.id,
        rooms: [collectionRoom(site.id, 'notes'), valueRoom(site.id, 'notes', 'tag', 'b')],
        change: { type: 'change', collection: 'notes', id: 'n1', op: 'delete' },
      },
    ])
    expect(JSON.stringify(w.pinged)).not.toContain('secret')
  })

  it('a hub that fails or hangs neither fails nor holds up the write', async () => {
    const w = world()
    const { db } = await serverSite(w)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    w.env.deps.live = {
      publish: async () => {},
      ping: async () => {
        throw new Error('room unreachable')
      },
    }
    await expect(db.collection('notes').put('n1', { a: 1 })).resolves.toMatchObject({ id: 'n1' })
    w.env.deps.live = { publish: async () => {}, ping: () => new Promise(() => {}) }
    await expect(db.collection('notes').put('n2', { a: 1 })).resolves.toMatchObject({ id: 'n2' })
  })

  it('waits for its pings only where the way says (`later`), then answers', async () => {
    const w = world()
    const { db } = await serverSite(w)
    const kept: Promise<unknown>[] = []
    w.env.deps.serverData = {
      ...(w.env.deps.serverData as NonNullable<Env['deps']['serverData']>),
      later: work => void kept.push(work),
    }
    await db.collection('notes').put('n1', { a: 1 })
    expect(kept).toHaveLength(1)
    await db.collection('notes').get('n1')
    expect(kept).toHaveLength(1)
  })
})

describe('the siteRealtime capability', () => {
  const capability = async (env: Env) =>
    (await json(await env.app.request('/.well-known/fling'))).capabilities.siteRealtime

  it('is on with site data and live rooms with a hub, and off without either', async () => {
    const on = world()
    expect(siteRealtimeOn(on.env.deps)).toBe(true)
    expect(await capability(on.env)).toBe(true)
    expect(await capability(world({ live: false }).env)).toBe(false)
    const noData = world()
    noData.env.deps.serverData = undefined
    expect(await capability(noData.env)).toBe(false)
    const noComments = world()
    noComments.env.config.live = false
    expect(await capability(noComments.env)).toBe(false)
  })
})
