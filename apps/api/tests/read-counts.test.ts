/**
 * What the lifecycle reads: a counting wrapper around the in-memory Table and Blobs, and a ceiling
 * on the reads of a site publish, a Path publish, a finalize, a delete and a restore. Each ceiling
 * is what the operation needs, so a step that reads again what it already holds (the site's Paths,
 * a version record, bytes it has just written) fails here. Lower one when a change needs fewer.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import type { Principal } from '../src/policy.ts'
import { publishBytes } from '../src/publication.ts'
import type { User } from '../src/store/types.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'
import { SESSION } from './oauth-helpers.ts'

const ALICE = 'alice@example.test'
const BOSS = 'boss@example.test'

const TABLE_READS = ['get', 'getMany', 'query'] as const
const BLOB_READS = ['get', 'getJson', 'head'] as const

/** Count every read of the env's Table and Blobs from now on; `reset` starts again from zero. */
function counting(env: Env) {
  const counts = { table: 0, queries: 0, blobs: 0 }
  const wrap = (port: object, ops: readonly string[], kind: 'table' | 'blobs') => {
    const methods = port as Record<string, (...args: unknown[]) => unknown>
    for (const op of ops) {
      const read = methods[op]?.bind(port)
      if (!read) continue
      methods[op] = (...args: unknown[]) => {
        counts[kind]++
        if (op === 'query') counts.queries++
        return read(...args)
      }
    }
  }
  wrap(env.table, TABLE_READS, 'table')
  wrap(env.blobs, BLOB_READS, 'blobs')
  return {
    counts,
    reset() {
      counts.table = 0
      counts.queries = 0
      counts.blobs = 0
    },
  }
}

const enc = (s: string) => new TextEncoder().encode(s)
const page = (text: string) => ({ path: 'index.html', bytes: enc(`<title>${text}</title>${text}`) })
const pathPage = (folder: string, text: string) => ({
  path: `${folder}/index.html`,
  bytes: enc(text),
})

let env: Env
let alice: User
let principal: Principal
let info: MockInstance

beforeEach(async () => {
  info = vi.spyOn(console, 'info').mockImplementation(() => {})
  env = setup({ adminEmails: [BOSS] })
  alice = (await createUser(env, ALICE)).user
  principal = { email: ALICE, admin: false, via: 'api_key', guest: false }
})
afterEach(() => info.mockRestore())

const publish = (name: string, files: { path: string; bytes: Uint8Array }[], path?: string) =>
  publishBytes(env.deps, alice, name, files, { principal, ...(path ? { path } : {}) })

/** A site with a home page and two live Paths. */
async function withPaths() {
  await publish('docs', [page('v1')])
  await publish('docs', [pathPage('one', 'one')], 'one')
  await publish('docs', [pathPage('two', 'two')], 'two')
}

describe('what the lifecycle reads', () => {
  it('a site publish reads back none of the files it holds', async () => {
    await publish('docs', [page('v1'), { path: 'a.html', bytes: enc('a') }])
    const c = counting(env)
    await publish('docs', [page('v2'), { path: 'a.html', bytes: enc('a') }])
    expect(c.counts.blobs).toBe(0)
    expect(c.counts.table).toBeLessThanOrEqual(12)
  })

  it('a site publish lists its Paths once', async () => {
    await withPaths()
    const c = counting(env)
    expect((await publish('docs', [page('v2')])).status).toBe('live')
    expect(c.counts).toMatchObject({ blobs: 0, queries: 1 })
    expect(c.counts.table).toBeLessThanOrEqual(10)
  })

  it('a Path publish lists the Paths once, after it is saved', async () => {
    await withPaths()
    const c = counting(env)
    await publish('docs', [pathPage('one', 'one again')], 'one')
    expect(c.counts).toMatchObject({ blobs: 0, queries: 1 })
    expect(c.counts.table).toBeLessThanOrEqual(11)
  })

  it("a new Path's publish lists the Paths once for room and once after it is saved", async () => {
    await publish('docs', [page('v1')])
    await publish('docs', [pathPage('one', 'one')], 'one')
    const c = counting(env)
    await publish('docs', [pathPage('two', 'two')], 'two')
    expect(c.counts).toMatchObject({ blobs: 0, queries: 2 })
    expect(c.counts.table).toBeLessThanOrEqual(10)
  })

  it('a finalize reads the files only to check them', async () => {
    const { key } = await createUser(env, ALICE)
    await publish('docs', [page('v1')])
    const files = [file('index.html', '<title>v2</title>v2'), file('a.html', 'a')]
    const staged = await json(
      await api(env, key, 'POST', '/api/sites/docs/deploys', {
        manifest: { files: files.map(f => f.meta) },
      })
    )
    await upload(env, staged.uploads, files)
    const c = counting(env)
    const res = await api(env, key, 'POST', `/api/sites/docs/deploys/${staged.versionId}/finalize`)
    expect(res.status).toBe(200)
    // The manifest, then a HEAD and a scan's read of each file: nothing after.
    expect(c.counts.blobs).toBeLessThanOrEqual(1 + 2 * files.length)
    expect(c.counts.table).toBeLessThanOrEqual(17)
  })

  it('a delete and a restore', async () => {
    await publish('docs', [page('v1')])
    await publish('docs', [page('v2')])
    await publish('docs', [pathPage('one', 'one')], 'one')
    await publish('docs', [pathPage('two', 'two')], 'two')
    const site = await env.store.findSite('docs')
    const { session } = await createUser(env, BOSS)
    const { key } = await createUser(env, ALICE)
    const c = counting(env)
    const del = await env.app.request('/api/sites/docs', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}` },
    })
    expect(del.status).toBe(204)
    expect(c.counts.blobs).toBe(0)
    // The recovery file's records include the comments' reactions and the site's webhooks: one
    // query each of their own. The save that marks the site as being deleted reads the stored
    // site first.
    expect(c.counts.table).toBeLessThanOrEqual(27)
    c.reset()
    const res = await env.app.request(`/api/admin/deleted/${site?.id}/restore`, {
      method: 'POST',
      headers: {
        cookie: `${SESSION}=${session}`,
        origin: APP_ORIGIN,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(res.status).toBe(200)
    // The recovery files: the site's and each Path's.
    expect(c.counts.blobs).toBe(3)
    expect(c.counts.table).toBeLessThanOrEqual(39)
  })
})
