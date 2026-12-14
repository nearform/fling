/**
 * The owner API for a site's data and files (servers/data-api.ts): who reads and changes it
 * (`data.read`, `data.write`), paging, the export and an import of it, and clearing everything.
 * The store's own behaviour is in the conformance suites and site-data-route.test.ts.
 */
import { SITE_DATA_PAGE_MAX } from '@fling/shared'
import {
  importDocumentOf,
  readSiteDataArchive,
  writeSiteDataArchive,
} from '@fling/shared/site-data-archive'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ProbeResult,
  ServerOptions,
  ServerSite,
  ServerVersion,
  SiteServers,
} from '../src/servers/types.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'
import { SESSION } from './oauth-helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const BOSS = 'boss@example.test'
const KEY = 'k'.repeat(48)

class FakeServers implements SiteServers {
  async activate(_s: ServerSite, _v: ServerVersion, _o: ServerOptions) {
    return { target: 'fn.servers.example.test' }
  }
  async probe(): Promise<ProbeResult> {
    return { ok: true, status: 200, logs: [] }
  }
  async reconfigure() {
    return { target: 'fn.servers.example.test' }
  }
  async setEnabled() {}
  async retire() {}
  async invoke() {
    return new Response('ok')
  }
}

let env: Env

function start(dataOn = true) {
  env = setup({ adminEmails: [BOSS] })
  env.config.servers = { ...env.config.servers, publish: { kind: 'members' } }
  env.config.secrets = { ...env.config.secrets, siteDataKey: KEY }
  env.deps.servers = new FakeServers()
  if (dataOn) env.deps.serverData = { table: env.table, origin: APP_ORIGIN }
}

beforeEach(() => {
  start()
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const serverFiles = () => [
  file('index.html', '<h1>hi</h1>'),
  file(
    '_fling/server.mjs',
    'export default{fetch(){return new Response("ok")}}',
    'text/javascript'
  ),
]

async function deploy(key: string, name: string, indexes?: Record<string, string[]>) {
  const files = serverFiles()
  const staged = await json(
    await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
      manifest: { files: files.map(f => f.meta) },
      ...(indexes ? { server: { secrets: [], indexes } } : {}),
    })
  )
  await upload(env, staged.uploads, files)
  return json(
    await api(env, key, 'POST', `/api/sites/${name}/deploys/${staged.versionId}/finalize`)
  )
}

const browser = (session: string, method: string, path: string, body?: unknown) =>
  env.app.request(path, {
    method,
    headers: {
      cookie: `${SESSION}=${session}`,
      origin: APP_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const put = (key: string, site: string, collection: string, id: string, doc: unknown) =>
  api(
    env,
    key,
    'PUT',
    `/api/sites/${site}/data/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
    doc
  )

async function people() {
  const alice = await createUser(env, ALICE)
  const bob = await createUser(env, BOB)
  const boss = await createUser(env, BOSS)
  await deploy(alice.key, 'srv')
  const patched = await api(env, alice.key, 'PATCH', '/api/sites/srv', {
    publishers: { emails: [BOB] },
  })
  expect(patched.status).toBe(200)
  return { alice, bob, boss }
}

describe('who reads and changes a site’s data', () => {
  it('owners read and write; the summary counts what was written', async () => {
    const { alice } = await people()
    expect((await put(alice.key, 'srv', 'todos', 'a', { title: 'one', done: false })).status).toBe(
      200
    )
    const summary = await json(await api(env, alice.key, 'GET', '/api/sites/srv/data'))
    expect(summary).toMatchObject({
      name: 'srv',
      data: { collections: [{ name: 'todos', documents: 1 }] },
      files: { files: 0, bytes: 0 },
      realtime: false,
    })
    expect(summary.data.quotaBytes).toBe(env.config.servers.dataBytes)
    const doc = await json(
      await api(env, alice.key, 'GET', '/api/sites/srv/data/collections/todos/a')
    )
    expect(doc).toMatchObject({ id: 'a', title: 'one', done: false })
    expect(
      await json(await api(env, alice.key, 'DELETE', '/api/sites/srv/data/collections/todos/a'))
    ).toEqual({ deleted: true })
    expect(
      (await api(env, alice.key, 'GET', '/api/sites/srv/data/collections/todos/a')).status
    ).toBe(404)
  })

  it('a publisher who is not an owner neither reads nor writes: a 404, like a missing site', async () => {
    const { alice, bob } = await people()
    await put(alice.key, 'srv', 'todos', 'a', { title: 'one' })
    expect((await api(env, bob.key, 'GET', '/api/sites/srv/data')).status).toBe(404)
    expect((await api(env, bob.key, 'GET', '/api/sites/srv/data/export')).status).toBe(404)
    expect((await put(bob.key, 'srv', 'todos', 'b', { title: 'two' })).status).toBe(404)
  })

  it('an admin reads with any credential, on the record; changes only from the browser session', async () => {
    const { alice, boss } = await people()
    await put(alice.key, 'srv', 'todos', 'a', { title: 'one' })
    const read = await api(env, boss.key, 'GET', '/api/sites/srv/data/collections/todos')
    expect(read.status).toBe(200)
    expect((await put(boss.key, 'srv', 'todos', 'b', { title: 'two' })).status).toBe(404)
    const written = await browser(boss.session, 'PUT', '/api/sites/srv/data/collections/todos/b', {
      title: 'two',
    })
    expect(written.status).toBe(200)
    const audit = await env.store.listAuditEntries(20)
    expect(audit.find(e => e.change === 'data.read')).toMatchObject({ actor: BOSS, target: 'srv' })
    expect(audit.find(e => e.change === 'data.write')).toMatchObject({ actor: BOSS, target: 'srv' })
    // The owner's own reads are no admin's: nothing more on the record.
    const before = (await env.store.listAuditEntries(50)).length
    await api(env, alice.key, 'GET', '/api/sites/srv/data')
    expect((await env.store.listAuditEntries(50)).length).toBe(before)
  })

  it('the site detail says who may read and change the data, as policy decides', async () => {
    const { alice, bob, boss } = await people()
    const detail = async (res: Response) => (await json(res)).siteData
    expect(await detail(await api(env, alice.key, 'GET', '/api/sites/srv'))).toEqual({
      write: true,
    })
    expect(await detail(await api(env, bob.key, 'GET', '/api/sites/srv'))).toBeUndefined()
    expect(await detail(await api(env, boss.key, 'GET', '/api/sites/srv'))).toEqual({
      write: false,
    })
    expect(await detail(await browser(boss.session, 'GET', '/api/sites/srv'))).toEqual({
      write: true,
    })
    expect((await api(env, alice.key, 'POST', '/api/sites/srv/archive')).status).toBe(200)
    expect(await detail(await api(env, alice.key, 'GET', '/api/sites/srv'))).toEqual({
      write: false,
    })
  })

  it('answers 404 where site data is off', async () => {
    start(false)
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv')
    expect((await api(env, alice.key, 'GET', '/api/sites/srv/data')).status).toBe(404)
    expect(
      (await json(await api(env, alice.key, 'GET', '/api/sites/srv'))).siteData
    ).toBeUndefined()
  })

  it("an archived site's data is read-only", async () => {
    const { alice } = await people()
    await put(alice.key, 'srv', 'todos', 'a', { title: 'one' })
    expect((await api(env, alice.key, 'POST', '/api/sites/srv/archive')).status).toBe(200)
    expect((await api(env, alice.key, 'GET', '/api/sites/srv/data')).status).toBe(200)
    const refused = await put(alice.key, 'srv', 'todos', 'b', { title: 'two' })
    expect(refused.status).toBe(409)
    expect((await json(refused)).error.code).toBe('site_archived')
  })
})

describe('paging', () => {
  it('pages a collection by id, and by a where on a declared index', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', { todos: ['state'] })
    for (let i = 0; i < 7; i++) {
      await put(alice.key, 'srv', 'todos', `t${i}`, { state: i % 2 ? 'done' : 'open' })
    }
    const ids: string[] = []
    let cursor: string | null = null
    do {
      const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      const page = await json(
        await api(env, alice.key, 'GET', `/api/sites/srv/data/collections/todos?limit=3${q}`)
      )
      expect(page.items.length).toBeLessThanOrEqual(3)
      ids.push(...page.items.map((d: { id: string }) => d.id))
      cursor = page.cursor
    } while (cursor)
    expect(ids).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6'])

    const open = await json(
      await api(env, alice.key, 'GET', '/api/sites/srv/data/collections/todos?where=state=open')
    )
    expect(open.items.map((d: { id: string }) => d.id)).toEqual(['t0', 't2', 't4', 't6'])
    const tooMany = await api(
      env,
      alice.key,
      'GET',
      `/api/sites/srv/data/collections/todos?limit=${SITE_DATA_PAGE_MAX + 1}`
    )
    expect(tooMany.status).toBe(400)
  })

  it('pages files by prefix, gives download links and deletes one', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv')
    for (const key of ['a/1.txt', 'a/2.txt', 'b/1.txt']) {
      const link = await json(
        await api(env, alice.key, 'POST', '/api/sites/srv/data/files/upload', {
          key,
          size: 2,
          type: 'text/plain',
        })
      )
      const res = await env.app.request(link.url, {
        method: 'PUT',
        headers: link.headers,
        body: 'hi',
      })
      expect(res.status).toBe(200)
    }
    const a = await json(await api(env, alice.key, 'GET', '/api/sites/srv/data/files?prefix=a/'))
    expect(a.items.map((f: { key: string }) => f.key)).toEqual(['a/1.txt', 'a/2.txt'])
    const link = await json(
      await api(env, alice.key, 'GET', '/api/sites/srv/data/files/link?key=a/1.txt')
    )
    expect(await (await env.app.request(link.url)).text()).toBe('hi')
    expect(
      (await api(env, alice.key, 'DELETE', '/api/sites/srv/data/files?key=a/1.txt')).status
    ).toBe(204)
    expect(
      (await api(env, alice.key, 'GET', '/api/sites/srv/data/files/link?key=a/1.txt')).status
    ).toBe(404)
  })
})

describe('export, import and clear', () => {
  async function seed(key: string) {
    await put(key, 'srv', 'todos', 'a', { title: 'one' })
    await put(key, 'srv', 'todos', 'b', { title: 'two' })
    await put(key, 'srv', 'notes/x', 'n', { text: 'a note' })
    const link = await json(
      await api(env, key, 'POST', '/api/sites/srv/data/files/upload', {
        key: 'photos/p.png',
        size: 3,
        type: 'image/png',
      })
    )
    await env.app.request(link.url, { method: 'PUT', headers: link.headers, body: 'png' })
  }

  it('exports a zip that imports into another site as it was', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv')
    await deploy(alice.key, 'copy')
    await seed(alice.key)
    const res = await api(env, alice.key, 'GET', '/api/sites/srv/data/export')
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toContain('srv-data-')
    const archive = readSiteDataArchive(new Uint8Array(await res.arrayBuffer()))
    expect(archive.manifest).toMatchObject({ site: 'srv', files: [{ key: 'photos/p.png' }] })
    expect(archive.collections.map(c => [c.name, c.documents.length])).toEqual([
      ['notes/x', 1],
      ['todos', 2],
    ])

    const documents = archive.collections.flatMap(c =>
      c.documents.map(d => importDocumentOf(c.name, d)).filter(d => d !== null)
    )
    const imported = await json(
      await api(env, alice.key, 'POST', '/api/sites/copy/data/import', { documents })
    )
    expect(imported).toEqual({ imported: 3 })
    for (const f of archive.files) {
      const link = await json(
        await api(env, alice.key, 'POST', '/api/sites/copy/data/files/upload', {
          key: f.key,
          size: f.bytes.byteLength,
          type: f.type,
        })
      )
      await env.app.request(link.url, {
        method: 'PUT',
        headers: link.headers,
        body: f.bytes as Uint8Array<ArrayBuffer>,
      })
    }
    const again = readSiteDataArchive(
      new Uint8Array(
        await (await api(env, alice.key, 'GET', '/api/sites/copy/data/export')).arrayBuffer()
      )
    )
    const strip = (a: typeof archive) =>
      a.collections.map(c => ({
        name: c.name,
        docs: c.documents.map(({ _rev, _updated, ...d }) => d),
      }))
    expect(strip(again)).toEqual(strip(archive))
    expect(again.files.map(f => [f.key, f.type, new TextDecoder().decode(f.bytes)])).toEqual([
      ['photos/p.png', 'image/png', 'png'],
    ])
  })

  it('leaves out an expired document on import', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    const doc = { id: 'x', _rev: 'r', _updated: now.toISOString() }
    expect(importDocumentOf('c', { ...doc, _expires: '2025-12-31T00:00:00Z' }, now)).toBeNull()
    expect(importDocumentOf('c', { ...doc, _expires: '2026-01-01T01:00:00Z' }, now)).toEqual({
      collection: 'c',
      id: 'x',
      doc: {},
      expiresIn: 3600,
    })
  })

  it('writes an archive that reads back, even empty', async () => {
    const stream = writeSiteDataArchive({
      site: 's',
      collections: [],
      documents: async function* () {},
      files: async function* () {},
    })
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
    expect(readSiteDataArchive(bytes)).toMatchObject({ collections: [], files: [] })
  })

  it('clears everything once confirmed with the name, keeping the live version’s indexes', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', { todos: ['title'] })
    await seed(alice.key)
    const unconfirmed = await api(env, alice.key, 'DELETE', '/api/sites/srv/data')
    expect(unconfirmed.status).toBe(400)
    expect((await json(unconfirmed)).error.code).toBe('confirm_required')
    const cleared = await json(
      await api(env, alice.key, 'DELETE', '/api/sites/srv/data?confirm=srv')
    )
    expect(cleared).toEqual({ done: true })
    const summary = await json(await api(env, alice.key, 'GET', '/api/sites/srv/data'))
    expect(summary.files).toMatchObject({ files: 0, bytes: 0 })
    expect(summary.data.bytes).toBe(0)
    expect(summary.data.collections).toEqual([
      expect.objectContaining({
        name: 'todos',
        documents: 0,
        indexes: [expect.objectContaining({ fields: ['title'] })],
      }),
    ])
    const files = await json(await api(env, alice.key, 'GET', '/api/sites/srv/data/files'))
    expect(files.items).toEqual([])
  })
})
