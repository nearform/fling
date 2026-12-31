/**
 * The Node host (src/host.ts) beyond the e2e: routing by host, the web UI's files and headers, the
 * sites host's files and headers, the tick and migrate endpoints behind their caller check, and
 * the live rooms over real WebSockets, alone and spread over two hosts through the Postgres
 * fan-out (on PGlite here, on a Postgres server where FLING_TEST_POSTGRES_URL is set).
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { FsBlobs } from '@fling/api/blobs/fs'
import { type Config, loadBaseConfig } from '@fling/api/config'
import { buildDeps } from '@fling/api/deps'
import { type Admission, signTicket, signWatchTicket, type WatchAdmission } from '@fling/api/live'
import { type LiveFanout, MemoryLiveHub } from '@fling/api/live-memory'
import { TableRouteTable } from '@fling/api/route-table/table'
import { purgeExpiredExtra } from '@fling/api/runtime'
import type { SiteServers } from '@fling/api/servers/types'
import { Records } from '@fling/api/store/records'
import {
  type Heard,
  type LiveHubClient,
  liveHubConformance,
  routeTableConformance,
} from '@fling/conformance'
import { LIVE_MESSAGE_MAX_BYTES, type LiveServerMessage, type SiteDataChange } from '@fling/shared'
import { shareKvsKey, siteKvsKey } from '@fling/shared/route-keys'
import { SITE_COOKIE_NAME, signSiteCookie } from '@fling/shared/site-cookie'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createNodeHost, type NodeHost, sharedSecretTicks, TICK_PATHS } from '../src/host.ts'
import { PostgresFanout, pgliteNotifier, pgNotifier } from '../src/live/postgres-fanout.ts'
import { CachedRouteTable } from '../src/route-table/cached.ts'
import { pgliteDatabase } from '../src/table/database.ts'
import { PostgresTable } from '../src/table/postgres.ts'
import { POSTGRES_URL } from './services.ts'

const APP = 'http://app.example.test'
const SECRET = 's'.repeat(40)
const TICKS = 't'.repeat(40)

const closing: (() => Promise<unknown> | unknown)[] = []
afterAll(async () => {
  for (const close of closing.reverse()) await close()
})

/** The web build a deploy ships: the UI, and the sites' pages. */
function webBuild() {
  const dir = mkdtempSync(join(tmpdir(), 'fling-web-'))
  mkdirSync(join(dir, 'dist', 'assets'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'index.html'), '<!doctype html><title>Fling</title>')
  writeFileSync(join(dir, 'dist', 'assets', 'index-Bk3x9a2Q.js'), 'console.log(1)')
  writeFileSync(join(dir, 'dist', 'logo.svg'), '<svg/>')
  writeFileSync(join(dir, '404.html'), '<p>missing, back to __APP_ORIGIN__</p>')
  writeFileSync(join(dir, 'review.html'), '<p>review</p>')
  writeFileSync(join(dir, 'robots.txt'), 'User-agent: *\nDisallow: /\n')
  return dir
}

async function world(
  opts: { live?: MemoryLiveHub; db?: PGlite; maxBodyBytes?: number; servers?: SiteServers } = {}
) {
  const database = pgliteDatabase(opts.db ?? (await PGlite.create()))
  if (!opts.db) closing.push(() => database.close())
  const schema = `h_${randomBytes(4).toString('hex')}`
  await database.migrate(schema)
  const table = new PostgresTable(database, { schema })
  const fsRoot = mkdtempSync(join(tmpdir(), 'fling-node-host-'))
  const base = loadBaseConfig({
    APP_ORIGIN: APP,
    SITES_DOMAIN: 'sites.example.test',
    SITE_SCHEME: 'http',
    LIVE_URL: 'ws://app.example.test/api/live',
  })
  const config: Config = {
    ...base,
    secrets: { sessionSecret: SECRET, siteHmacKey: 'h'.repeat(40) },
  }
  const live = opts.live ?? new MemoryLiveHub()
  const routes = new CachedRouteTable(new TableRouteTable(table))
  const blobs = new FsBlobs(fsRoot, APP, SECRET)
  const deps = buildDeps(config, {
    store: new Records(table),
    blobs,
    routeTable: routes,
    live,
    ...(opts.servers ? { servers: opts.servers } : {}),
  })
  const web = webBuild()
  const host = createNodeHost({
    deps,
    table,
    uiDir: join(web, 'dist'),
    pages: {
      notFound: join(web, '404.html'),
      reviewShell: join(web, 'review.html'),
      robots: join(web, 'robots.txt'),
    },
    live,
    ticks: {
      authorize: sharedSecretTicks(TICKS),
      extras: { maintain: [purgeExpiredExtra(table)] },
    },
    ...(opts.maxBodyBytes ? { maxBodyBytes: opts.maxBodyBytes } : {}),
  })
  return { host, deps, routes, blobs, live, table }
}

const get = (host: NodeHost, url: string, init: RequestInit = {}) =>
  host.fetch(new Request(url, init))

describe('the Node host', () => {
  it("counts a view its page's beacon reports, and writes it when it closes", async () => {
    const { host, routes, deps } = await world()
    await routes.put(
      siteKvsKey('seen'),
      JSON.stringify({ id: 'S9', v: 'V9', vis: 'public', spa: false })
    )
    const beacon = (origin: string, fetchSite: string) =>
      get(host, 'http://seen.sites.example.test/_fling-seen', {
        method: 'POST',
        headers: { origin, 'sec-fetch-site': fetchSite },
      })
    const counted = await beacon('http://seen.sites.example.test', 'same-origin')
    expect(counted.status).toBe(204)
    expect(counted.headers.get('cache-control')).toBe('no-store')
    expect((await beacon('http://elsewhere.example.test', 'cross-site')).status).toBe(403)
    await host.close()
    expect(deps.views?.waiting.size).toBe(0)
    const { buckets } = await deps.store.getSiteMetrics('S9')
    expect(buckets.some(b => b.views === 1)).toBe(true)
  })

  it('matches hosts by name, whatever port the client names', async () => {
    const { host, routes, blobs } = await world()
    await routes.put(
      siteKvsKey('pub'),
      JSON.stringify({ id: 'S1', v: 'V1', vis: 'public', spa: false })
    )
    await blobs.put('sites/S1/V1/index.html', new TextEncoder().encode('<h1>hi</h1>'))
    const site = await get(host, 'http://pub.sites.example.test/', {
      headers: { host: 'pub.sites.example.test:80' },
    })
    expect(await site.text()).toBe('<h1>hi</h1>')
    const app = await get(host, `${APP}/healthz`, { headers: { host: 'app.example.test:80' } })
    expect(app.status).toBe(200)
  })

  it('refuses a body over its limit, declared or not', async () => {
    const { host, blobs } = await world({ maxBodyBytes: 1024 })
    const bytes = new Uint8Array(4096)
    const put = await blobs.presignPut('sites/S/V/big.bin', {
      contentType: 'application/octet-stream',
      cacheControl: 'no-cache',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    const declared = await host.fetch(
      new Request(put.url, { method: 'PUT', headers: put.headers, body: bytes })
    )
    expect(declared.status).toBe(413)
    const streamed = await host.fetch(
      new Request(put.url, {
        method: 'PUT',
        headers: put.headers,
        body: new ReadableStream({
          start(controller) {
            for (let i = 0; i < 4; i++) controller.enqueue(bytes.slice(i * 1024, (i + 1) * 1024))
            controller.close()
          },
        }),
        duplex: 'half',
      } as RequestInit)
    )
    expect(streamed.status).toBe(413)
    expect(await streamed.json()).toMatchObject({ error: { code: 'too_large' } })

    // A site server reading a body that runs over: 413 as well, never a 500.
    const servers = {
      invoke: async (_site: unknown, _version: unknown, req: Request) => {
        await req.arrayBuffer()
        return new Response('read')
      },
    } as unknown as SiteServers
    const site = await world({ maxBodyBytes: 1024, servers })
    await site.routes.put(
      siteKvsKey('srv'),
      JSON.stringify({ id: 'S2', v: 'V2', vis: 'public', spa: false, f: 1 })
    )
    const chunks = () =>
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < 4; i++) controller.enqueue(bytes.slice(i * 1024, (i + 1) * 1024))
          controller.close()
        },
      })
    const post = (body: ReadableStream | Uint8Array) =>
      site.host.fetch(
        new Request('http://srv.sites.example.test/api/echo', {
          method: 'POST',
          headers: { origin: 'http://srv.sites.example.test' },
          body,
          duplex: 'half',
        } as RequestInit)
      )
    const invoked = await post(chunks())
    expect(invoked.status).toBe(413)
    expect(await invoked.json()).toMatchObject({ error: { code: 'too_large' } })
    expect(await (await post(bytes.slice(0, 512))).text()).toBe('read')
    expect(await blobs.head('sites/S/V/big.bin')).toBeNull()
  })

  it('answers the API and the UI on the app host, and only a probe on other hosts', async () => {
    const { host } = await world()
    const health = await get(host, `${APP}/healthz`)
    expect(health.status).toBe(200)
    const route = await get(host, `${APP}/sites/hello`)
    expect(route.status).toBe(200)
    expect(await route.text()).toContain('<title>Fling</title>')
    expect(route.headers.get('cache-control')).toBe('no-cache')
    expect(route.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(route.headers.get('strict-transport-security')).toBeNull()
    const asset = await get(host, `${APP}/assets/index-Bk3x9a2Q.js`)
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(asset.headers.get('content-type')).toMatch(/javascript/)
    expect((await get(host, `${APP}/assets/gone-Zz9y8x7W.js`)).status).toBe(404)
    expect((await get(host, `${APP}/logo.svg`)).headers.get('cache-control')).toBe(
      'public, max-age=300'
    )
    expect((await get(host, `${APP}/..%2F..%2Fetc/passwd`)).status).not.toBe(500)
    expect((await get(host, 'http://10.0.0.7:8080/healthz')).status).toBe(200)
    expect((await get(host, 'http://elsewhere.example.test/api/me')).status).toBe(404)
    expect((await get(host, 'http://elsewhere.example.test/')).status).toBe(404)
    // On a sites host, /healthz is the site's own path.
    expect((await get(host, 'http://unknown.sites.example.test/healthz')).status).toBe(404)
  })

  it('serves a site file from Blobs with its headers, revalidates, and 404s the rest', async () => {
    const { host, routes, blobs } = await world()
    await routes.put(
      siteKvsKey('pub'),
      JSON.stringify({ id: 'S1', v: 'V1', vis: 'public', spa: false })
    )
    await blobs.put('sites/S1/V1/index.html', new TextEncoder().encode('<h1>hi</h1>'))
    const res = await get(host, 'http://pub.sites.example.test/')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<h1>hi</h1>')
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe(
      'public, max-age=0, must-revalidate, s-maxage=31536000'
    )
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    expect(res.headers.get('x-fling-version')).toBe('V1')
    const etag = res.headers.get('etag') as string
    const again = await get(host, 'http://pub.sites.example.test/', {
      headers: { 'if-none-match': etag },
    })
    expect(again.status).toBe(304)
    const missing = await get(host, 'http://pub.sites.example.test/nope.html')
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe(`<p>missing, back to ${APP}</p>`)
    expect(missing.headers.get('cache-control')).toBe('no-store')
    expect(missing.headers.get('x-robots-tag')).toBe('noindex')
    const robots = await get(host, 'http://pub.sites.example.test/robots.txt')
    expect(await robots.text()).toContain('Disallow: /')
    expect((await get(host, 'http://unknown.sites.example.test/')).status).toBe(404)
  })

  it('sends the files of a site that is not public, or of a share link, as private', async () => {
    const { host, routes, blobs } = await world()
    const members = JSON.stringify({ id: 'S2', v: 'V2', vis: 'private', spa: false })
    await routes.put(siteKvsKey('team'), members)
    await routes.put(shareKvsKey('abcdefghij0123456789'), members)
    await blobs.put('sites/S2/V2/index.html', new TextEncoder().encode('<h1>team</h1>'))
    await blobs.put('sites/S2/V2/app-Bk3x9a2Q.js', new TextEncoder().encode('1'))
    const cookie = signSiteCookie(
      { e: 'member@example.test', x: Math.floor(Date.now() / 1000) + 600 },
      'h'.repeat(40)
    )
    const asMember = { headers: { cookie: `${SITE_COOKIE_NAME}=${cookie}` } }
    const page = await get(host, 'http://team.sites.example.test/', asMember)
    expect(await page.text()).toBe('<h1>team</h1>')
    expect(page.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate')
    const asset = await get(host, 'http://team.sites.example.test/app-Bk3x9a2Q.js', asMember)
    expect(asset.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    const folder = await get(host, 'http://team.sites.example.test/docs', asMember)
    expect(folder.status).toBe(301)
    expect(folder.headers.get('cache-control')).toBe('private, no-store')
    const shared = await get(host, 'http://s--abcdefghij0123456789.sites.example.test/')
    expect(await shared.text()).toBe('<h1>team</h1>')
    expect(shared.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate')
    const signIn = await get(host, 'http://team.sites.example.test/')
    expect(signIn.status).toBe(302)
    expect(signIn.headers.get('cache-control')).toBe('no-store')
  })

  it('runs the ticks and migrations only for a caller with the secret', async () => {
    const { host } = await world()
    const tick = (path: string, auth?: string) =>
      get(host, `${APP}${path}`, {
        method: 'POST',
        ...(auth ? { headers: { authorization: auth } } : {}),
      })
    for (const path of Object.values(TICK_PATHS)) {
      expect((await tick(path)).status).toBe(404)
      expect((await tick(path, `Bearer ${'x'.repeat(40)}`)).status).toBe(404)
    }
    expect(await (await tick(TICK_PATHS.notify, `Bearer ${TICKS}`)).json()).toEqual({
      mail: false,
      webhooks: false,
    })
    expect(await (await tick(TICK_PATHS.maintain, `Bearer ${TICKS}`)).json()).toMatchObject({
      partial: false,
      revocations: 0,
      extras: { purge: { count: 0 } },
    })
    expect(await (await tick(TICK_PATHS.migrate, `Bearer ${TICKS}`)).json()).toMatchObject({
      done: true,
    })
    expect((await get(host, `${APP}${TICK_PATHS.notify}`)).status).toBe(404)
  })
})

describe('CachedRouteTable', () => {
  routeTableConformance('CachedRouteTable over the Table', async () => {
    const database = pgliteDatabase(await PGlite.create())
    closing.push(() => database.close())
    await database.migrate()
    return new CachedRouteTable(new TableRouteTable(new PostgresTable(database)))
  })

  it('sees a new key at once, and another writer’s change within its ttl', async () => {
    const database = pgliteDatabase(await PGlite.create())
    closing.push(() => database.close())
    await database.migrate()
    const source = new TableRouteTable(new PostgresTable(database))
    let now = 0
    const cached = new CachedRouteTable(source, { ttlMs: 5_000, now: () => now })
    expect(await cached.get('site:a')).toBeUndefined()
    await source.put('site:a', '1')
    expect(await cached.get('site:a')).toBe('1')
    await source.put('site:a', '2')
    expect(await cached.get('site:a')).toBe('1')
    now += 5_001
    expect(await cached.get('site:a')).toBe('2')
  })
})

/** A live socket to a listening host, as a browser opens it, with a review or a watch ticket. */
async function socketTo(
  port: number,
  admission: Admission | WatchAdmission
): Promise<LiveHubClient> {
  const expires = new Date(Date.now() + 60_000)
  const ticket =
    'room' in admission
      ? signWatchTicket(SECRET, admission, expires)
      : signTicket(SECRET, admission, expires)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live?ticket=${encodeURIComponent(ticket)}`, {
    headers: { host: 'app.example.test' },
  })
  const got: Heard[] = []
  ws.on('message', data => void got.push(JSON.parse(String(data))))
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => reject(new Error(`refused: ${res.statusCode}`)))
  })
  return {
    got,
    send: async m => ws.send(JSON.stringify(m)),
    close: async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000)
    },
  }
}

/**
 * Hosts listening on free ports; connections alternate between them; publish and ping go to the
 * first, and watchers to the last, so pings cross the fan-out.
 */
async function liveHosts(fanouts: (LiveFanout | undefined)[], db?: PGlite) {
  const hosts = await Promise.all(
    fanouts.map(async fanout => {
      const live = new MemoryLiveHub(fanout ? { fanout } : {})
      const w = await world({ live, ...(db ? { db } : {}) })
      const listening = await w.host.listen(0, '127.0.0.1')
      closing.push(() => listening.close())
      return { live, port: listening.port }
    })
  )
  let n = 0
  return {
    publish: (siteId: string, message: LiveServerMessage) =>
      (hosts[0] as { live: MemoryLiveHub }).live.publish(siteId, message),
    connect: (admission: Admission) =>
      socketTo((hosts[n++ % hosts.length] as { port: number }).port, admission),
    ping: (siteId: string, rooms: readonly string[], change: SiteDataChange) =>
      (hosts[0] as { live: MemoryLiveHub }).live.ping(siteId, rooms, change),
    watch: (watch: WatchAdmission) =>
      socketTo((hosts[hosts.length - 1] as { port: number }).port, watch),
  }
}

liveHubConformance('Node host (WebSockets, one process)', () => liveHosts([undefined]))

let shared: Promise<PGlite> | undefined
liveHubConformance('Node hosts sharing a PGlite (Postgres LISTEN/NOTIFY)', async () => {
  shared ??= PGlite.create().then(db => {
    closing.push(() => db.close())
    return db
  })
  const db = await shared
  const schema = `f_${randomBytes(4).toString('hex')}`
  return liveHosts(
    [0, 1].map(() => new PostgresFanout(pgliteNotifier(db), { schema })),
    db
  )
})

describe.runIf(POSTGRES_URL)('Postgres server', () => {
  liveHubConformance('Node hosts sharing a Postgres server (LISTEN/NOTIFY)', async () => {
    const schema = `f_${randomBytes(4).toString('hex')}`
    const pools = [0, 1].map(() => new pg.Pool({ connectionString: POSTGRES_URL, max: 4 }))
    const fanouts = pools.map(pool => new PostgresFanout(pgNotifier(pool), { schema }))
    closing.push(async () => {
      for (const f of fanouts) await f.close()
      for (const p of pools) await p.end()
    })
    return liveHosts(fanouts)
  })
})

it('refuses a live socket without a good ticket, or on another host', async () => {
  const { host } = await world()
  const listening = await host.listen(0, '127.0.0.1')
  closing.push(() => listening.close())
  const refused = (url: string, hostHeader: string) =>
    new Promise<number>(resolve => {
      const ws = new WebSocket(url, { headers: { host: hostHeader } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.on('open', () => resolve(101))
      ws.on('error', () => {})
    })
  const base = `ws://127.0.0.1:${listening.port}/api/live`
  expect(await refused(`${base}?ticket=nope`, 'app.example.test')).toBe(401)
  const ticket = signTicket(
    SECRET,
    { siteId: 'S', siteName: 'hello', name: 'A', colour: 'red' },
    new Date(Date.now() + 60_000)
  )
  expect(await refused(`${base}?ticket=${ticket}`, 'pub.sites.example.test')).toBe(401)
})

it('closes a live socket that sends a frame larger than a room message', async () => {
  const { host } = await world()
  const listening = await host.listen(0, '127.0.0.1')
  closing.push(() => listening.close())
  const ticket = signTicket(
    SECRET,
    { siteId: 'S', siteName: 'hello', name: 'A', colour: 'red' },
    new Date(Date.now() + 60_000)
  )
  const ws = new WebSocket(`ws://127.0.0.1:${listening.port}/api/live?ticket=${ticket}`, {
    headers: { host: 'app.example.test' },
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)))
  ws.on('error', () => {})
  ws.send('x'.repeat(LIVE_MESSAGE_MAX_BYTES + 1))
  expect(await closed).toBe(1009)
})
