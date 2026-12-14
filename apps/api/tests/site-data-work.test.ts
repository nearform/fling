/**
 * Site data's and site files' part of the instance's work (servers/data-work.ts): `fling.json`'s
 * indexes followed as versions go live (a publish, a rollback) and shown in the deploy result, the
 * maintenance tick's jobs found through the queue (backfills, purges, expiry sweeps, upload
 * settling), and a purged site's data and files deleted. The store's own steps are in the
 * conformance suites.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { MAINTAIN_EVERY_MS, maintain } from '../src/maintenance.ts'
import { DATA_WORK_ITEMS } from '../src/servers/data-work.ts'
import { INDEX_GRACE_MS, type SiteData, siteDataOf } from '../src/servers/site-data/index.ts'
import {
  SETTLE_GRACE_SECONDS,
  siteFilesOf,
  siteFilesPrefix,
  UPLOAD_LINK_SECONDS,
} from '../src/servers/site-files.ts'
import type {
  ProbeResult,
  ServerOptions,
  ServerSite,
  ServerVersion,
  SiteServers,
} from '../src/servers/types.ts'
import type { SiteRecord } from '../src/store/types.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'
import { SESSION } from './oauth-helpers.ts'

const ALICE = 'alice@example.test'
const BOSS = 'boss@example.test'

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
let alice: Awaited<ReturnType<typeof createUser>>
let boss: Awaited<ReturnType<typeof createUser>>
let info: MockInstance

async function start(overrides: Parameters<typeof setup>[0] = {}) {
  env = setup({ adminEmails: [BOSS], ...overrides })
  env.config.servers = { ...env.config.servers, publish: { kind: 'members' } }
  env.deps.servers = new FakeServers()
  env.deps.serverData = { table: env.table }
  alice = await createUser(env, ALICE)
  boss = await createUser(env, BOSS)
}

beforeEach(async () => {
  info = vi.spyOn(console, 'info').mockImplementation(() => {})
  await start()
})
afterEach(() => info.mockRestore())

const serverFiles = (text: string) => [
  file('index.html', `<h1>${text}</h1>`),
  file(
    '_fling/server.mjs',
    `export default{fetch(){return new Response(${JSON.stringify(text)})}}`,
    'text/javascript'
  ),
]

/** Publishes a version with a server whose `fling.json` declares `indexes`: the finalize result. */
async function deploy(name: string, text: string, indexes?: Record<string, unknown>) {
  const files = serverFiles(text)
  const staged = await json(
    await api(env, alice.key, 'POST', `/api/sites/${name}/deploys`, {
      manifest: { files: files.map(f => f.meta) },
      server: { secrets: [], ...(indexes ? { indexes } : {}) },
    })
  )
  expect(staged.status).toBe('upload')
  await upload(env, staged.uploads, files)
  const res = await api(
    env,
    alice.key,
    'POST',
    `/api/sites/${name}/deploys/${staged.versionId}/finalize`
  )
  expect(res.status).toBe(200)
  return json(res)
}

const siteOf = async (name: string) => (await env.store.findSite(name)) as SiteRecord
const dataOf = async (name: string): Promise<SiteData> =>
  siteDataOf(env.deps, env.table, await siteOf(name))

/** The site's indexes, as `name: state`. */
async function indexes(name: string) {
  const out: Record<string, string> = {}
  for (const c of (await (await dataOf(name)).usage()).collections) {
    for (const i of c.indexes) out[`${c.name}:${i.fields.join(',')}`] = i.state
  }
  return out
}

/** Moves the clock past an index's grace and runs maintenance, as the scheduler would. */
async function tick(ms = INDEX_GRACE_MS + 1000) {
  env.advance(ms)
  return maintain(env.deps)
}

function asBoss(method: string, path: string, body?: unknown) {
  return env.app.request(path, {
    method,
    headers: {
      cookie: `${SESSION}=${boss.session}`,
      origin: APP_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe("fling.json's indexes", () => {
  it('are declared as the version goes live, built by the tick, and shown in the result', async () => {
    const first = await deploy('board', 'v1', { posts: ['owner', ['state', 'createdAt']] })
    expect(first.indexes).toEqual({
      added: [
        { collection: 'posts', fields: ['owner'] },
        { collection: 'posts', fields: ['state', 'createdAt'] },
      ],
      dropped: [],
    })
    expect(await indexes('board')).toEqual({
      'posts:owner': 'building',
      'posts:state,createdAt': 'building',
    })
    // The version records them, as the deploy's fling.json said.
    const site = await siteOf('board')
    const version = await env.store.getVersion(site, site.currentVersionId as string)
    expect(version?.server?.indexes).toEqual({ posts: [['owner'], ['state', 'createdAt']] })
    // The declaring queued the site for when the grace ends: nothing before.
    const data = await dataOf('board')
    await data.collection('posts').put('p1', { owner: 'a', state: 'live', createdAt: 1 })
    await maintain(env.deps)
    expect(await indexes('board')).toMatchObject({ 'posts:owner': 'building' })
    await tick()
    expect(await indexes('board')).toEqual({
      'posts:owner': 'ready',
      'posts:state,createdAt': 'ready',
    })
    const listed = await data.collection('posts').list({ where: { owner: 'a' } })
    expect(listed.items.map(d => d.id)).toEqual(['p1'])
    // The same indexes again change nothing, and the result says nothing of them.
    expect(
      (await deploy('board', 'v2', { posts: [['owner'], ['state', 'createdAt']] })).indexes
    ).toBeUndefined()
  })

  it('follow a rollback: the old version’s come back once the dropped ones are purged', async () => {
    await deploy('board', 'v1', { notes: ['tag'] })
    const v1 = (await siteOf('board')).currentVersionId as string
    const data = await dataOf('board')
    for (let i = 0; i < 5; i++)
      await data.collection('notes').put(`n${i}`, { tag: 't', owner: 'o' })
    await tick()
    expect(await indexes('board')).toEqual({ 'notes:tag': 'ready' })

    const second = await deploy('board', 'v2', { notes: ['owner'] })
    expect(second.indexes).toEqual({
      added: [{ collection: 'notes', fields: ['owner'] }],
      dropped: [{ collection: 'notes', fields: ['tag'] }],
    })
    expect(await indexes('board')).toEqual({ 'notes:tag': 'dropping', 'notes:owner': 'building' })

    // Rolled back within the grace: tag is still being dropped, so it waits for the tick.
    const back = await api(env, alice.key, 'POST', '/api/sites/board/current', { versionId: v1 })
    expect(back.status).toBe(200)
    expect(await indexes('board')).toEqual({ 'notes:tag': 'dropping', 'notes:owner': 'dropping' })

    // The tick purges both, then declares tag again, as the live version (v1) says.
    await tick()
    expect(await indexes('board')).toEqual({ 'notes:tag': 'building' })
    await tick()
    expect(await indexes('board')).toEqual({ 'notes:tag': 'ready' })
    const listed = await data.collection('notes').list({ where: { tag: 't' } })
    expect(listed.items).toHaveLength(5)
    const entries = await env.table.query(`sx#${(await siteOf('board')).id}#notes#owner`)
    expect(entries.items).toEqual([])
  })

  it('are left as they are by a version without a server, or with none declared dropped', async () => {
    await deploy('board', 'v1', { notes: ['tag'] })
    const plain = [file('index.html', '<h1>static</h1>')]
    const staged = await json(
      await api(env, alice.key, 'POST', '/api/sites/board/deploys', {
        manifest: { files: plain.map(f => f.meta) },
      })
    )
    await upload(env, staged.uploads, plain)
    const done = await json(
      await api(env, alice.key, 'POST', `/api/sites/board/deploys/${staged.versionId}/finalize`)
    )
    expect(done.indexes).toBeUndefined()
    expect(await indexes('board')).toEqual({ 'notes:tag': 'building' })
    expect((await deploy('board', 'v3')).indexes).toEqual({
      added: [],
      dropped: [{ collection: 'notes', fields: ['tag'] }],
    })
  })

  it('are refused when fling.json declares one Fling can’t keep', async () => {
    for (const bad of [
      { posts: [['a', 'b', 'c', 'd']] },
      { posts: ['_id'] },
      { 'a#b': ['x'] },
      { posts: [['a', 'a']] },
      { posts: 'owner' },
    ]) {
      const files = serverFiles('bad')
      const res = await api(env, alice.key, 'POST', '/api/sites/board/deploys', {
        manifest: { files: files.map(f => f.meta) },
        server: { indexes: bad },
      })
      expect(res.status, JSON.stringify(bad)).toBe(400)
    }
  })

  it('follow fling.json on a deploy of the same files, which is unchanged', async () => {
    await deploy('board', 'v1')
    const files = serverFiles('v1')
    const res = await json(
      await api(env, alice.key, 'POST', '/api/sites/board/deploys', {
        manifest: { files: files.map(f => f.meta) },
        server: { secrets: [], indexes: { notes: ['tag'] } },
      })
    )
    expect(res.status).toBe('unchanged')
    expect(res.indexes).toEqual({ added: [{ collection: 'notes', fields: ['tag'] }], dropped: [] })
    expect(await indexes('board')).toEqual({ 'notes:tag': 'building' })
    // A deploy that sends no fling.json changes nothing.
    const plain = await json(
      await api(env, alice.key, 'POST', '/api/sites/board/deploys', {
        manifest: { files: files.map(f => f.meta) },
      })
    )
    expect(plain.indexes).toBeUndefined()
    expect(await indexes('board')).toEqual({ 'notes:tag': 'building' })
  })

  it('are not touched where the instance has no site data', async () => {
    env.deps.serverData = undefined
    const done = await deploy('board', 'v1', { notes: ['tag'] })
    expect(done.indexes).toBeUndefined()
  })
})

describe('the maintenance tick', () => {
  it('sweeps expired documents off the usage, queued for the slot they expire in', async () => {
    await deploy('board', 'v1')
    const site = await siteOf('board')
    const data = await dataOf('board')
    await data.collection('sessions').put('s1', { user: 'a' }, { expiresIn: 60 })
    await data.collection('sessions').put('s2', { user: 'b' }, { expiresIn: 7200 })
    expect((await data.usage()).collections[0]?.docs).toBe(2)
    const slot = Math.ceil((env.deps.clock.now().getTime() + 60_000) / MAINTAIN_EVERY_MS)
    const queued = await env.store.dueMaintenance(
      new Date(slot * MAINTAIN_EVERY_MS).toISOString(),
      100
    )
    expect(queued.some(q => q.siteId === site.id)).toBe(true)
    await tick(MAINTAIN_EVERY_MS)
    expect((await data.usage()).collections[0]).toMatchObject({
      docs: 1,
      bytes: JSON.stringify({ user: 'b' }).length,
    })
    // The rest is queued for when s2 expires.
    const later = await env.store.dueMaintenance(
      new Date(env.deps.clock.now().getTime() + 7200_000).toISOString(),
      100
    )
    expect(later.some(q => q.siteId === site.id && !q.purge)).toBe(true)
    await tick(7200_000)
    expect((await data.usage()).collections[0]).toMatchObject({ docs: 0, bytes: 0 })
  })

  it('settles an upload link once it is due', async () => {
    await deploy('board', 'v1')
    const site = await siteOf('board')
    const files = siteFilesOf(env.deps, env.table, env.blobs, site)
    await files.uploadUrl('a.bin', { size: 50, type: 'application/octet-stream' })
    expect((await files.usage()).bytes).toBe(50)
    await tick((UPLOAD_LINK_SECONDS + SETTLE_GRACE_SECONDS) * 1000 + MAINTAIN_EVERY_MS)
    // Never uploaded: the reservation is given back.
    expect((await files.usage()).bytes).toBe(0)
  })

  it('backfills a large collection over several runs, each within its budget', async () => {
    await deploy('board', 'v1')
    const data = await dataOf('board')
    const count = DATA_WORK_ITEMS + 300
    for (let i = 0; i < count; i += 25) {
      await data.batch(
        Array.from({ length: Math.min(25, count - i) }, (_, j) => ({
          put: ['big', `d${String(i + j).padStart(5, '0')}`, { k: (i + j) % 7 }] as [
            string,
            string,
            Record<string, unknown>,
          ],
        }))
      )
    }
    await deploy('board', 'v2', { big: ['k'] })
    await tick()
    expect(await indexes('board')).toEqual({ 'big:k': 'building' })
    // Queued again for now, so the next run finishes it.
    await maintain(env.deps)
    expect(await indexes('board')).toEqual({ 'big:k': 'ready' })
    const sevens = await data.collection('big').list({ where: { k: 0 }, limit: 1000 })
    expect(sevens.items).toHaveLength(Math.ceil(count / 7))
  })
})

describe('deleting a site', () => {
  async function withData() {
    await deploy('board', 'v1', { notes: ['tag'] })
    const site = await siteOf('board')
    const data = await dataOf('board')
    await data.collection('notes').put('n1', { tag: 't' })
    const files = siteFilesOf(env.deps, env.table, env.blobs, site)
    await files.put('f.txt', new TextEncoder().encode('hello'), { type: 'text/plain' })
    return { site, data, files }
  }

  const usageItems = (siteId: string) => env.table.query(`su#${siteId}`)

  it('keeps the data and files through a soft delete and a restore', async () => {
    const { site, data, files } = await withData()
    expect((await api(env, alice.key, 'DELETE', '/api/sites/board')).status).toBe(204)
    await tick()
    expect(await data.get('notes', 'n1')).not.toBeNull()
    expect(await files.head('f.txt')).toMatchObject({ size: 5 })
    expect((await restore(site.id)).status).toBe(200)
    expect((await siteOf('board')).id).toBe(site.id)
    expect(await data.get('notes', 'n1')).toMatchObject({ tag: 't' })
    expect(await files.head('f.txt')).toMatchObject({ size: 5 })
  })

  it('keeps them while archived', async () => {
    const { data } = await withData()
    const res = await api(env, alice.key, 'POST', '/api/sites/board/archive')
    expect(res.status).toBe(200)
    await tick()
    expect(await data.get('notes', 'n1')).not.toBeNull()
  })

  it('deletes them in batches once the site is purged', async () => {
    const { site, data, files } = await withData()
    for (let i = 0; i < 60; i += 20) {
      await data.batch(
        Array.from({ length: 20 }, (_, j) => ({
          put: ['bulk', `b${i + j}`, { tag: 'x' }] as [string, string, Record<string, unknown>],
        }))
      )
    }
    expect((await api(env, alice.key, 'DELETE', '/api/sites/board')).status).toBe(204)
    expect((await asBoss('DELETE', `/api/admin/deleted/${site.id}`)).status).toBe(204)
    const queued = await env.store.dueMaintenance(env.deps.clock.now().toISOString(), 100)
    expect(queued).toContainEqual(expect.objectContaining({ siteId: site.id, purge: true }))
    const result = await maintain(env.deps)
    expect(result.purgedData).toBe(1)
    expect(await data.get('notes', 'n1')).toBeNull()
    expect((await data.collection('bulk').list()).items).toEqual([])
    expect((await usageItems(site.id)).items).toEqual([])
    expect((await env.table.query(`sx#${site.id}#notes#tag`)).items).toEqual([])
    expect((await env.blobs.list(siteFilesPrefix(site.id))).items).toEqual([])
    expect(await files.head('f.txt')).toBeNull()
    // Nothing left to do, so nothing queued.
    expect(await env.store.dueMaintenance('2999-01-01T00:00:00.000Z', 100)).not.toContainEqual(
      expect.objectContaining({ purge: true })
    )
  })

  it('deletes them with a hard delete', async () => {
    await start({ siteDelete: 'hard' })
    const { site, data } = await withData()
    expect((await api(env, alice.key, 'DELETE', '/api/sites/board')).status).toBe(204)
    await maintain(env.deps)
    expect(await data.get('notes', 'n1')).toBeNull()
    expect((await usageItems(site.id)).items).toEqual([])
  })

  const restore = (siteId: string) => asBoss('POST', `/api/admin/deleted/${siteId}/restore`, {})
})
