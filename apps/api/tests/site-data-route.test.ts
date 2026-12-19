/**
 * The site-data handler (servers/data-route.ts) and the helpers' client of it
 * (servers/node/data-client.mjs): the token, which site a call reaches, the refusals before any
 * work, the cap on calls, the log line, and every operation through the client as a server makes
 * it. The store's own behaviour is in site-data.test.ts, site-files.test.ts and the conformance
 * suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DATA_CALLS_PER_INVOKE,
  DATA_TOKEN_ENV,
  DATA_URL_ENV,
  handleSiteData,
  SITE_DATA_PATH,
  siteDataToken,
} from '../src/servers/data-route.ts'
import { MemoryServerLogs } from '../src/servers/memory-logs.ts'
import { dataClient, FlingDataError } from '../src/servers/node/data-client.mjs'
import type {
  ProbeResult,
  ServerOptions,
  ServerSite,
  ServerVersion,
  SiteServers,
} from '../src/servers/types.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const KEY = 'k'.repeat(48)

class FakeServers implements SiteServers {
  options = new Map<string, ServerOptions>()
  async activate(_s: ServerSite, v: ServerVersion, opts: ServerOptions) {
    this.options.set(v.id, opts)
    return { target: 'fn.servers.example.test' }
  }
  async probe(): Promise<ProbeResult> {
    return { ok: true, status: 200, logs: [] }
  }
  async reconfigure(_s: ServerSite, v: ServerVersion, opts: ServerOptions) {
    this.options.set(v.id, opts)
    return { target: 'fn.servers.example.test' }
  }
  async setEnabled() {}
  async retire() {}
  async invoke() {
    return new Response('ok')
  }
}

let env: Env
let servers: FakeServers
let logs: MemoryServerLogs

function start(way: 'http' | 'binding' | 'none' = 'http') {
  env = setup()
  env.config.servers = { ...env.config.servers, publish: { kind: 'members' } }
  env.config.secrets = { ...env.config.secrets, siteDataKey: KEY }
  servers = new FakeServers()
  logs = new MemoryServerLogs(() => env.deps.clock.now())
  env.deps.servers = servers
  env.deps.serverLogs = logs
  if (way !== 'none') {
    env.deps.serverData = {
      table: env.table,
      ...(way === 'http' ? { origin: APP_ORIGIN } : {}),
    }
  }
}

beforeEach(() => {
  start()
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const serverFiles = (extra = '') => [
  file('index.html', `<h1>hi${extra}</h1>`),
  file(
    '_fling/server.mjs',
    'export default{fetch(){return new Response("ok")}}',
    'text/javascript'
  ),
]

async function deploy(key: string, name: string, files = serverFiles()) {
  const staged = await json(
    await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
      manifest: { files: files.map(f => f.meta) },
    })
  )
  await upload(env, staged.uploads, files)
  const done = await json(
    await api(env, key, 'POST', `/api/sites/${name}/deploys/${staged.versionId}/finalize`)
  )
  return done
}

/** A server's client over the app, as helper.mjs makes it from its environment. */
function clientFor(environment: Record<string, string>) {
  return dataClient(() => {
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
}

async function serverSite(name = 'srv') {
  const alice = await createUser(env, ALICE)
  await deploy(alice.key, name)
  const site = await env.store.findSite(name)
  if (!site?.currentVersionId) throw new Error(`${name} has no live version`)
  const options = servers.options.get(site.currentVersionId) as ServerOptions
  return { alice, site, options, ...clientFor(options.env ?? {}) }
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p
    return 'resolved'
  } catch (err) {
    return err instanceof FlingDataError ? err.code : String(err)
  }
}

describe('the capabilities', () => {
  it('siteData and siteFiles are on with a way in, siteRealtime is off', async () => {
    const meta = await json(await env.app.request('/.well-known/fling'))
    expect(meta.capabilities.siteData).toBe(true)
    expect(meta.capabilities.siteFiles).toBe(true)
    expect(meta.capabilities.siteRealtime).toBe(false)
  })

  it('are off without a way in, and over HTTP without SITE_DATA_KEY', async () => {
    start('none')
    expect((await json(await env.app.request('/.well-known/fling'))).capabilities.siteData).toBe(
      false
    )
    start('http')
    env.config.secrets = { ...env.config.secrets, siteDataKey: undefined }
    const meta = await json(await env.app.request('/.well-known/fling'))
    expect(meta.capabilities.siteData).toBe(false)
    expect(meta.capabilities.siteFiles).toBe(false)
    start('binding')
    expect((await json(await env.app.request('/.well-known/fling'))).capabilities.siteData).toBe(
      true
    )
  })
})

describe("a server's environment", () => {
  it('names the route and its site token over HTTP, and nothing with a binding', async () => {
    const { site, options } = await serverSite()
    expect(options.env).toEqual({
      [DATA_URL_ENV]: `${APP_ORIGIN}${SITE_DATA_PATH}`,
      [DATA_TOKEN_ENV]: siteDataToken(KEY, site.id, site.server?.dataGen),
    })
    start('binding')
    const other = await serverSite()
    expect(other.options.env).toEqual({})
  })
})

describe('the client, through the route', () => {
  it('reads and writes documents, with the core’s answers and error codes', async () => {
    const { db } = await serverSite()
    const todos = db.collection('todos')
    const id = await db.id()
    const put = await todos.put(id, { title: 'one', done: false })
    expect(put).toMatchObject({ id, title: 'one', done: false })
    expect(await todos.get(id)).toMatchObject({ id, title: 'one', _rev: put._rev })
    expect(await codeOf(todos.create(id, { title: 'again' }))).toBe('conflict')
    const updated = await todos.update(id, { done: true }, { rev: put._rev })
    expect(updated.done).toBe(true)
    expect(await codeOf(todos.update(id, { done: false }, { rev: put._rev }))).toBe('conflict')
    await todos.create('b', { title: 'two', done: true })
    expect((await todos.list()).items.map(d => d.id)).toEqual([id, 'b'].sort())
    expect((await todos.list({ where: { done: true } })).items).toHaveLength(2)
    await db.batch([{ delete: ['todos', 'b'] }, { put: ['notes', 'n', { text: 'x' }] }])
    expect(await db.get('todos', 'b')).toBeNull()
    expect(await todos.delete(id)).toBe(true)
    expect(await todos.delete(id)).toBe(false)
    const usage = await db.usage()
    expect(usage.collections.map(c => c.name).sort()).toEqual(['notes', 'todos'])
    expect(await codeOf(todos.put('a#b', {}))).toBe('invalid_name')
    expect(() => todos.list({ filter: () => true } as never)).toThrow(/filter/)
  })

  it('writes, reads, lists and deletes files, and makes links that work', async () => {
    const { files } = await serverSite()
    expect(await files.put('notes/a.txt', 'hello', { type: 'text/plain' })).toEqual({
      size: 5,
      type: 'text/plain',
    })
    const got = await files.get('notes/a.txt')
    expect(new TextDecoder().decode(got?.body)).toBe('hello')
    expect(got).toMatchObject({ size: 5, type: 'text/plain' })
    expect(await files.get('notes/none.txt')).toBeNull()
    expect(await files.head('notes/a.txt')).toMatchObject({ size: 5, type: 'text/plain' })
    expect((await files.list({ prefix: 'notes/' })).items.map(i => i.key)).toEqual(['notes/a.txt'])

    const body = new TextEncoder().encode('uploaded!')
    const link = await files.uploadUrl('up/b.txt', { size: body.byteLength, type: 'text/plain' })
    const put = await env.app.request(link.url, { method: 'PUT', headers: link.headers, body })
    expect(put.status).toBe(200)
    const down = await files.downloadUrl('up/b.txt')
    expect(down).not.toBeNull()
    const fetched = await env.app.request(down?.url as string)
    expect(await fetched.text()).toBe('uploaded!')
    expect(await files.downloadUrl('up/none.txt')).toBeNull()

    await files.delete('notes/a.txt')
    expect(await files.head('notes/a.txt')).toBeNull()
    expect(await files.head('up/b.txt')).toMatchObject({ size: body.byteLength })
    expect((await files.usage()).files).toBe(1)
    expect(await codeOf(files.put('../x', 'x'))).toBe('invalid_key')
  })

  it('throws site_data_unavailable where the platform gave the server no way in', async () => {
    const { db } = clientFor({})
    expect(await codeOf(db.collection('x').get('a'))).toBe('site_data_unavailable')
  })
})

describe('the token', () => {
  const call = (token: string | null, op = 'get', body: unknown = { collection: 'c', id: 'a' }) =>
    env.app.request(`${SITE_DATA_PATH}/${op}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    })

  it('is required, and must be signed for the site it names', async () => {
    const { site } = await serverSite()
    expect((await call(null)).status).toBe(401)
    expect((await call('nonsense')).status).toBe(401)
    const gen = site.server?.dataGen
    expect((await call(siteDataToken('x'.repeat(48), site.id, gen))).status).toBe(401)
    expect((await call(siteDataToken(KEY, site.id, gen))).status).toBe(200)
  })

  it("can't be turned into another site's: each site reaches only its own data", async () => {
    const a = await serverSite('site-a')
    const b = await serverSite('site-b')
    await a.db.collection('secret').put('doc', { owner: 'a' })
    expect(await b.db.collection('secret').get('doc')).toBeNull()
    const tokenA = siteDataToken(KEY, a.site.id, a.site.server?.dataGen)
    const forged = await call(tokenA.replace(a.site.id, b.site.id), 'get', {
      collection: 'secret',
      id: 'doc',
    })
    expect(forged.status).toBe(401)
    expect(await b.files.list()).toEqual({ items: [] })
  })

  it('is refused where servers reach their data through a binding', async () => {
    start('binding')
    const { site } = await serverSite()
    expect((await call(siteDataToken(KEY, site.id, site.server?.dataGen))).status).toBe(404)
  })

  const tokenOf = (o: ServerOptions | undefined) => o?.env?.[DATA_TOKEN_ENV] as string
  const liveOptions = async (name = 'srv') => {
    const site = await env.store.findSite(name)
    return servers.options.get(site?.currentVersionId ?? '')
  }

  it('is new each time a server version goes live, and the one before stops working', async () => {
    const { alice, options } = await serverSite()
    const first = tokenOf(options)
    expect((await call(first)).status).toBe(200)
    await deploy(alice.key, 'srv', serverFiles(' again'))
    const second = tokenOf(await liveOptions())
    expect(second).not.toBe(first)
    expect((await call(first)).status).toBe(401)
    expect((await call(second)).status).toBe(200)
    const site = await env.store.findSite('srv')
    const older = (await env.store.listVersions(site as NonNullable<typeof site>)).find(
      v => v.id !== site?.currentVersionId
    )
    const back = await api(env, alice.key, 'POST', '/api/sites/srv/current', {
      versionId: older?.id,
    })
    expect(back.status, await back.clone().text()).toBe(200)
    const third = tokenOf(await liveOptions())
    expect([first, second]).not.toContain(third)
    expect((await call(second)).status).toBe(401)
    expect((await call(third)).status).toBe(200)
  })

  it("is renewed when the site's owners or publishers change, and the live server is given it", async () => {
    const { alice, options } = await serverSite()
    await createUser(env, BOB)
    const before = tokenOf(options)
    const added = await api(env, alice.key, 'PATCH', '/api/sites/srv', {
      publishers: { emails: [BOB] },
    })
    expect(added.status).toBe(200)
    const withBob = tokenOf(await liveOptions())
    expect(withBob).not.toBe(before)
    expect((await call(before)).status).toBe(401)
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { publishers: { emails: [] } })
    const after = tokenOf(await liveOptions())
    expect((await call(withBob)).status).toBe(401)
    expect((await call(after)).status).toBe(200)
    // A change that leaves the roles as they were keeps the token.
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { spa: true })
    expect(tokenOf(await liveOptions())).toBe(after)
  })

  it('is renewed when someone leaves a group that holds a role on the site', async () => {
    const { alice } = await serverSite()
    await createUser(env, BOB)
    await api(env, alice.key, 'POST', '/api/groups', {
      name: 'Team',
      slug: 'team',
      members: [ALICE, BOB],
    })
    const set = await api(env, alice.key, 'PATCH', '/api/sites/srv', {
      publishers: { emails: [], groups: ['team'] },
    })
    expect(set.status).toBe(200)
    const withBob = tokenOf(await liveOptions())
    expect((await call(withBob)).status).toBe(200)
    await api(env, alice.key, 'POST', '/api/groups/team/members', { add: [] })
    expect(tokenOf(await liveOptions())).toBe(withBob)
    await api(env, alice.key, 'POST', '/api/groups/team/members', { remove: [BOB] })
    const after = tokenOf(await liveOptions())
    expect((await call(withBob)).status).toBe(401)
    expect((await call(after)).status).toBe(200)
  })

  it('of a site whose server went live before tokens had a generation still works', async () => {
    const { site } = await serverSite()
    const record = (await env.store.getSiteById(site.id)) as NonNullable<typeof site>
    const { dataGen: _gen, ...server } = record.server ?? {}
    await env.store.putSite({ ...record, server })
    const unversioned = siteDataToken(KEY, site.id)
    expect(unversioned.split('.')).toHaveLength(2)
    expect((await call(unversioned)).status).toBe(200)
    expect((await call(siteDataToken(KEY, site.id, 1))).status).toBe(401)
  })
})

describe('the operations', () => {
  it("are the route's own: a name every object inherits is an unknown operation", async () => {
    const { site } = await serverSite()
    for (const op of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      const res = await env.app.request(`${SITE_DATA_PATH}/${op}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${siteDataToken(KEY, site.id)}`,
        },
        body: '{}',
      })
      const body = await res.text()
      expect(res.status, op).toBe(404)
      expect(JSON.parse(body).error.code, op).toBe('unknown_operation')
      expect(body, op).not.toContain(KEY)
    }
  })
})

describe('refusals before any work', () => {
  it('archived, stopped, a live version without a server, a deleted site', async () => {
    const { db, site, alice } = await serverSite()
    const ok = () => codeOf(db.collection('c').put('a', { n: 1 }))
    expect(await ok()).toBe('resolved')

    const record = await env.store.getSiteById(site.id)
    if (!record) throw new Error('no site')
    await env.store.putSite({ ...record, archived: true })
    expect(await ok()).toBe('site_archived')
    const archived = (await env.store.getSiteById(site.id)) as NonNullable<typeof record>
    await env.store.putSite({ ...archived, archived: false })

    const live = (await env.store.getSiteById(site.id)) as NonNullable<typeof record>
    await env.store.putSite({ ...live, server: { ...live.server, stopped: true } })
    expect(await ok()).toBe('server_stopped')
    const stopped = (await env.store.getSiteById(site.id)) as NonNullable<typeof record>
    const { stopped: _s, ...server } = stopped.server ?? {}
    await env.store.putSite({ ...stopped, server })
    expect(await ok()).toBe('resolved')

    await deploy(alice.key, 'srv', [file('index.html', '<h1>no server</h1>')])
    expect(await ok()).toBe('no_server')

    expect((await api(env, alice.key, 'DELETE', '/api/sites/srv')).status).toBeLessThan(300)
    expect(await ok()).toBe('not_found')
  })
})

describe('the cap on calls', () => {
  it(`allows ${DATA_CALLS_PER_INVOKE} calls per request a second, then 429 too_many_calls`, async () => {
    env.config.servers = {
      ...env.config.servers,
      limits: { ...env.config.servers.limits, rps: 1 },
    }
    const { site } = await serverSite()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-01T00:00:00.100Z'))
    try {
      const call = () =>
        handleSiteData(
          env.deps,
          site.id,
          new Request('https://data.invalid/get', {
            method: 'POST',
            body: JSON.stringify({ collection: 'c', id: 'a' }),
          })
        )
      for (let i = 0; i < DATA_CALLS_PER_INVOKE; i++) expect((await call()).status).toBe(200)
      const over = await call()
      expect(over.status).toBe(429)
      expect((await over.json()).error.code).toBe('too_many_calls')
      vi.setSystemTime(new Date('2026-06-01T00:00:01.100Z'))
      expect((await call()).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the log', () => {
  it('has a line per call, naming the collection and operation, never the document', async () => {
    const { db, files, site } = await serverSite()
    await db.collection('todos').put('a', { title: 'private words' })
    await files.put('f.txt', 'private bytes')
    const lines = await logs.read(site.id, new Date(0), 100)
    const data = lines.filter(l => l.method === 'DATA')
    expect(data.map(l => [l.path, l.status])).toEqual([
      ['todos put', 200],
      ['files put', 200],
    ])
    expect(JSON.stringify(lines)).not.toContain('private')
  })
})

describe('the binding way (Cloudflare’s SiteData entrypoint)', () => {
  it('answers for the site it is bound to, with no token', async () => {
    start('binding')
    const { site } = await serverSite()
    const send = (op: string, body: unknown) =>
      handleSiteData(
        env.deps,
        site.id,
        new Request(`https://data.invalid/${op}`, { method: 'POST', body: JSON.stringify(body) })
      )
    expect((await send('put', { collection: 'c', id: 'a', doc: { n: 1 } })).status).toBe(200)
    expect((await (await send('get', { collection: 'c', id: 'a' })).json()).result.n).toBe(1)
    expect((await send('declareIndex', { collection: 'c' })).status).toBe(404)
  })
})
