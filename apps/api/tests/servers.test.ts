/**
 * Site servers in the core: admission, the server mark and the route flag, the start probe, site
 * secrets, the request log and viewer ids, the kill switch, and policy. The platform is a fake
 * SiteServers that records what it was asked; the adapters' own behaviour is in
 * packages/conformance.
 */

import { randomBytes } from 'node:crypto'
import { SITE_SECRETS_MAX, siteKvsKey } from '@fling/shared'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import type { Config } from '../src/config.ts'
import { buildDeps } from '../src/deps.ts'
import { publishBytes } from '../src/publication.ts'
import { logInvoke, viewerIdFor } from '../src/servers/logs.ts'
import { MemoryServerLogs } from '../src/servers/memory-logs.ts'
import { openSecret, parseSiteSecretsKey, sealSecret } from '../src/servers/secrets.ts'
import type {
  ProbeRequest,
  ProbeResult,
  ServerOptions,
  ServerSite,
  ServerVersion,
  SiteServers,
} from '../src/servers/types.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'
import { callTool, connect, SESSION } from './oauth-helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const BOSS = 'boss@example.test'

class FakeServers implements SiteServers {
  calls: string[] = []
  probes: ProbeRequest[] = []
  options = new Map<string, ServerOptions>()
  answer: ProbeResult = { ok: true, status: 200, logs: [] }
  /** what the platform throws on activate, as an SDK would */
  fail?: Error
  async activate(_site: ServerSite, v: ServerVersion, opts: ServerOptions) {
    this.calls.push(`activate ${v.id}`)
    if (this.fail) throw this.fail
    this.options.set(v.id, opts)
    return { target: 'fn-1.servers.example.test' }
  }
  async probe(_site: ServerSite, v: ServerVersion, request: ProbeRequest) {
    this.calls.push(`probe ${v.id}`)
    this.probes.push(request)
    return this.answer
  }
  async reconfigure(_site: ServerSite, v: ServerVersion, opts: ServerOptions) {
    this.calls.push(`reconfigure ${v.id}`)
    this.options.set(v.id, opts)
    return { target: 'fn-1.servers.example.test' }
  }
  async setEnabled(site: ServerSite, enabled: boolean) {
    this.calls.push(`enabled ${site.name} ${enabled}`)
  }
  async retire(site: ServerSite, v?: ServerVersion) {
    this.calls.push(`retire ${site.name}${v ? ` ${v.id}` : ''}`)
  }
  async invoke() {
    return new Response('ok')
  }
}

const FETCH_SERVER =
  'import{createHash as h}from"node:crypto";export default{fetch(r){return new Response(h("sha256").update("x").digest("hex"))}}'

let env: Env
let servers: FakeServers
let info: MockInstance

function start(
  overrides: Partial<Config> = {},
  publish: Config['servers']['publish'] = { kind: 'members' }
) {
  env = setup({ adminEmails: [BOSS], ...overrides })
  env.config.servers = { ...env.config.servers, publish, ...overrides.servers }
  servers = new FakeServers()
  env.deps.servers = servers
  env.deps.serverLogs = new MemoryServerLogs(() => env.deps.clock.now())
}

beforeEach(() => {
  start()
  info = vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => info.mockRestore())

type Files = ReturnType<typeof file>[]
const site = (server = FETCH_SERVER, extra: Files = []): Files => [
  file('index.html', '<h1>hi</h1>'),
  file('_fling/server.mjs', server, 'text/javascript'),
  ...extra,
]

/** Stage, upload and finalize: the finalize response (or the stage's, when it refuses). */
async function deploy(key: string, name: string, files: Files, body: Record<string, unknown> = {}) {
  const staged = await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
    manifest: { files: files.map(f => f.meta) },
    ...body,
  })
  const res = await json(staged.clone())
  if (staged.status !== 200 || res.status !== 'upload') return staged
  await upload(env, res.uploads, files)
  return api(env, key, 'POST', `/api/sites/${name}/deploys/${res.versionId}/finalize`)
}

const route = async (name: string) =>
  JSON.parse((await env.routeTable.get(siteKvsKey(name))) ?? 'null')

describe('the capability', () => {
  it('is off by default, and on with SERVERS', async () => {
    const off = setup()
    const meta = await json(await off.app.request('/.well-known/fling'))
    expect(meta.capabilities.servers).toBe(false)
    expect(meta.capabilities.serversEgress).toBe(false)
    const on = await json(await env.app.request('/.well-known/fling'))
    expect(on.capabilities.servers).toBe(true)
    expect(on.capabilities.serversEgress).toBe(false)
  })

  it('refuses a server where the instance runs none, and the routes are not there', async () => {
    env = setup()
    const alice = await createUser(env, ALICE)
    const res = await deploy(alice.key, 'srv', site())
    expect(res.status).toBe(403)
    expect((await json(res)).error.code).toBe('servers_not_allowed')
    expect((await api(env, alice.key, 'GET', '/api/sites/srv/secrets')).status).toBe(404)
  })
})

describe('who may publish one', () => {
  it('admins only: a member is refused, an admin publishes', async () => {
    start({}, { kind: 'admins' })
    const alice = await createUser(env, ALICE)
    expect((await json(await deploy(alice.key, 'srv', site()))).error.code).toBe(
      'servers_not_allowed'
    )
    const boss = await createUser(env, BOSS)
    expect((await deploy(boss.key, 'boss-srv', site())).status).toBe(200)
  })

  it('members of the groups SERVERS names, which only an admin makes or deletes', async () => {
    start({}, { kind: 'groups', slugs: ['builders'] })
    const alice = await createUser(env, ALICE)
    const bob = await createUser(env, BOB)
    const boss = await createUser(env, BOSS)
    const builders = { name: 'Builders', slug: 'builders', members: [ALICE] }
    const claimed = await api(env, alice.key, 'POST', '/api/groups', builders)
    expect(claimed.status).toBe(403)
    expect((await json(claimed)).error.code).toBe('group_reserved')
    expect(await env.store.findGroup('builders')).toBeNull()
    expect((await json(await deploy(alice.key, 'alice-srv', site()))).error.code).toBe(
      'servers_not_allowed'
    )
    // Other slugs are anyone's, as ever.
    expect(
      (await api(env, alice.key, 'POST', '/api/groups', { ...builders, slug: 'b2' })).status
    ).toBe(201)

    expect((await api(env, boss.key, 'POST', '/api/groups', builders)).status).toBe(201)
    expect((await json(await deploy(bob.key, 'bob-srv', site()))).error.code).toBe(
      'servers_not_allowed'
    )
    const res = await deploy(alice.key, 'alice-srv', site())
    expect(res.status, await res.clone().text()).toBe(200)
  })

  it('a group SERVERS names that a member made keeps working, and only an admin deletes it', async () => {
    start({}, { kind: 'groups', slugs: ['builders'] })
    const alice = await createUser(env, ALICE)
    const boss = await createUser(env, BOSS)
    const now = env.deps.clock.now().toISOString()
    await env.store.createGroup(
      {
        id: 'g-builders',
        slug: 'builders',
        name: 'Builders',
        owner: ALICE,
        size: 1,
        createdAt: now,
        updatedAt: now,
      },
      [ALICE]
    )
    expect((await deploy(alice.key, 'alice-srv', site())).status).toBe(200)
    const kept = await api(env, alice.key, 'DELETE', '/api/groups/builders')
    expect(kept.status).toBe(403)
    expect((await json(kept)).error.code).toBe('group_reserved')
    expect(await env.store.findGroup('builders')).not.toBeNull()
    expect((await api(env, boss.key, 'DELETE', '/api/groups/builders')).status).toBeLessThan(300)
    expect(await env.store.findGroup('builders')).toBeNull()
  })
})

describe('admission', () => {
  it('marks the version, flags the route, starts the server and audits it', async () => {
    const alice = await createUser(env, ALICE)
    const res = await deploy(alice.key, 'srv', site())
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.site.hasServer).toBe(true)
    expect(await route('srv')).toMatchObject({ f: 1, t: 'fn-1.servers.example.test' })
    expect(servers.calls).toEqual([`activate ${body.versionId}`, `probe ${body.versionId}`])
    expect(servers.probes[0]).toMatchObject({ method: 'GET', path: '/api/' })
    const detail = await json(await api(env, alice.key, 'GET', '/api/sites/srv'))
    expect(detail.versions[0].server).toBe(true)
    const audit = await env.store.listAuditEntries(10)
    expect(audit.find(e => e.action === 'site.server_published')).toMatchObject({
      actor: ALICE,
      target: 'srv',
      change: body.versionId,
    })
  })

  it("says in words when the platform can't set up the server, with a reference to its log line", async () => {
    const alice = await createUser(env, ALICE)
    servers.fail = Object.assign(new Error('1 validation error detected: Value at …'), {
      name: 'ValidationException',
    })
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation(line => logged.push(String(line)))
    try {
      const res = await deploy(alice.key, 'srv', site())
      expect(res.status).toBe(500)
      const { error } = await json(res)
      expect(error.code).toBe('server_setup_failed')
      expect(error.message).toContain(`Fling couldn't set up the server for "srv"`)
      expect(error.message).toContain('not in your site')
      expect(error.message).toContain(error.ref)
      expect(error.message).not.toContain('ValidationException')
      expect(logged.some(l => l.includes(error.ref) && l.includes('ValidationException'))).toBe(
        true
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('leaves /api/ an ordinary folder on a site without a server', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'plain', [file('index.html', 'x'), file('api/data.json', '{}')])
    const value = await route('plain')
    expect(value.f).toBeUndefined()
    expect(servers.calls).toEqual([])
  })

  it('refuses a bundle with imports it should have inlined: 400 server_not_bundled', async () => {
    const alice = await createUser(env, ALICE)
    const res = await deploy(
      alice.key,
      'srv',
      site('import{Hono}from"hono";export default new Hono()')
    )
    expect(res.status).toBe(400)
    const body = await json(res)
    expect(body.error.code).toBe('server_not_bundled')
    expect(body.error.imports).toEqual(['hono'])
    expect(await route('srv')).toBeNull()
  })

  it('refuses a server inline before anything is written, too', async () => {
    const alice = await createUser(env, ALICE)
    const user = (await env.store.getUser(ALICE)) as NonNullable<
      Awaited<ReturnType<typeof env.store.getUser>>
    >
    const enc = (s: string) => new TextEncoder().encode(s)
    await expect(
      publishBytes(
        env.deps,
        user,
        'inline',
        [
          { path: 'index.html', bytes: enc('x') },
          { path: '_fling/server.mjs', bytes: enc('import x from "lodash"') },
        ],
        { principal: { email: ALICE, admin: false, via: 'api_key', guest: false } }
      )
    ).rejects.toMatchObject({ code: 'server_not_bundled' })
    expect(await env.store.findSite('inline')).toBeNull()
    void alice
  })

  it('refuses a bundle over 5 MB: 413', async () => {
    const alice = await createUser(env, ALICE)
    const big = {
      ...file('_fling/server.mjs', 'x'),
      meta: { ...file('_fling/server.mjs', 'x').meta, size: 6 * 1024 * 1024 },
    }
    const res = await deploy(alice.key, 'srv', [file('index.html', 'x'), big])
    expect(res.status).toBe(413)
  })

  it('refuses _fling/ in a Path publish: 400 server_on_path', async () => {
    const alice = await createUser(env, ALICE)
    const res = await deploy(
      alice.key,
      'team',
      [file('PAY/index.html', 'x'), file('PAY/_fling/server.mjs', FETCH_SERVER)],
      {
        path: 'PAY',
      }
    )
    expect(res.status).toBe(400)
    expect((await json(res)).error.code).toBe('server_on_path')
  })

  it('keeps api for the server: no server beside an api Path, no api Path beside a server', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'team', [file('api/index.html', 'x')], { path: 'api' })
    const res = await deploy(alice.key, 'team', site())
    expect((await json(res)).error.code).toBe('path_conflict')

    await deploy(alice.key, 'srv', site())
    const path = await deploy(alice.key, 'srv', [file('api/index.html', 'x')], { path: 'api' })
    expect((await json(path)).error.code).toBe('path_conflict')
  })

  it('asks before a server goes live on a public site: 409 public_server, then confirmPublicServer', async () => {
    const alice = await createUser(env, ALICE)
    const refused = await deploy(alice.key, 'srv', site(), { access: 'public' })
    expect(refused.status).toBe(409)
    expect((await json(refused)).error.code).toBe('public_server')
    const ok = await deploy(alice.key, 'srv', site(), {
      access: 'public',
      confirmPublicServer: true,
    })
    expect(ok.status).toBe(200)
    // A public site whose live version has a server already needs no new confirmation.
    const again = await deploy(alice.key, 'srv', site(`${FETCH_SERVER}//2`))
    expect(again.status).toBe(200)
  })

  it('asks before a site with a live server is made public', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', site())
    const refused = await api(env, alice.key, 'PATCH', '/api/sites/srv', { access: 'public' })
    expect((await json(refused)).error.code).toBe('public_server')
    const ok = await api(env, alice.key, 'PATCH', '/api/sites/srv', {
      access: 'public',
      confirmPublicServer: true,
    })
    expect(ok.status).toBe(200)
  })

  it('caps the sites with a server at SERVERS_MAX_SITES', async () => {
    env.config.servers.maxSites = 1
    const alice = await createUser(env, ALICE)
    expect((await deploy(alice.key, 'one', site())).status).toBe(200)
    // The site that has one may publish it again.
    expect((await deploy(alice.key, 'one', site(`${FETCH_SERVER}//2`))).status).toBe(200)
    const res = await deploy(alice.key, 'two', site())
    expect((await json(res)).error.code).toBe('too_many_servers')
    // A version without a server frees the room.
    await deploy(alice.key, 'one', [file('index.html', 'static now')])
    expect((await deploy(alice.key, 'two', site())).status).toBe(200)
  })
})

describe('the start probe', () => {
  it("needs a 2xx from fling.json's health path, else 422 with the server's log", async () => {
    const alice = await createUser(env, ALICE)
    servers.answer = { ok: true, status: 503, logs: ['booting', 'SLACK_WEBHOOK_URL is wrong'] }
    const res = await deploy(alice.key, 'srv', site(), { server: { health: '/api/health' } })
    expect(res.status).toBe(422)
    const body = await json(res)
    expect(body.error.code).toBe('server_failed_to_start')
    expect(body.error.logs).toEqual(['booting', 'SLACK_WEBHOOK_URL is wrong'])
    expect(body.error.message).toContain('SLACK_WEBHOOK_URL is wrong')
    expect(servers.probes[0]?.path).toBe('/api/health')
    expect(await route('srv')).toBeNull()
    // The version stays pending: finalizing again, once the server answers, makes it live.
    servers.answer = { ok: true, status: 200, logs: [] }
    const versionId = body.error.message.match(/version (\w+)/)[1]
    const again = await api(env, alice.key, 'POST', `/api/sites/srv/deploys/${versionId}/finalize`)
    expect(again.status).toBe(200)
  })

  it('takes any answer without a health path, and none at all as a failure', async () => {
    const alice = await createUser(env, ALICE)
    servers.answer = { ok: true, status: 404, logs: [] }
    expect((await deploy(alice.key, 'srv', site())).status).toBe(200)
    servers.answer = { ok: false, error: 'no answer in 10 s', logs: [] }
    const res = await deploy(alice.key, 'srv', site(`${FETCH_SERVER}//2`))
    expect(res.status).toBe(422)
    expect(await route('srv')).toMatchObject({ f: 1 })
  })
})

describe('site secrets', () => {
  it('a first publish waits for its secrets, and setting the last one takes it live', async () => {
    const alice = await createUser(env, ALICE)
    const fling = { server: { secrets: ['SLACK_WEBHOOK_URL', 'TOKEN'] } }
    const missing = await deploy(alice.key, 'srv', site(), fling)
    expect(missing.status).toBe(409)
    const refused = await json(missing)
    expect(refused).toMatchObject({
      error: { code: 'secrets_missing', secrets: ['SLACK_WEBHOOK_URL', 'TOKEN'] },
    })
    const versionId = refused.error.versionId
    expect(refused.error.message).toContain('goes live as soon as')
    expect((await env.store.findSite('srv'))?.server?.awaiting).toEqual({
      versionId,
      secrets: ['SLACK_WEBHOOK_URL', 'TOKEN'],
    })
    expect(
      (await json(await api(env, alice.key, 'GET', '/api/sites/srv'))).awaitingSecrets
    ).toEqual({ versionId, secrets: ['SLACK_WEBHOOK_URL', 'TOKEN'] })
    expect(
      (await json(await api(env, alice.key, 'GET', '/api/sites/srv/secrets'))).waiting
    ).toEqual({
      versionId,
      declared: ['SLACK_WEBHOOK_URL', 'TOKEN'],
      missing: ['SLACK_WEBHOOK_URL', 'TOKEN'],
    })
    // One of two: it still waits, and says for what.
    const first = await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/SLACK_WEBHOOK_URL', {
      value: 'https://hooks.slack.com/services/T/B/X',
    })
    expect(first.status).toBe(200)
    expect(await json(first)).toEqual({
      name: 'SLACK_WEBHOOK_URL',
      setBy: ALICE,
      setAt: env.deps.clock.now().toISOString(),
      missing: ['TOKEN'],
    })
    expect(await route('srv')).toBeNull()
    // The last one: published, as if finalized again.
    const last = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/TOKEN', { value: 't0k3n' })
    )
    expect(last.deployed).toEqual({ versionId, url: expect.stringContaining('srv') })
    expect(last.missing).toBeUndefined()
    expect(await route('srv')).toMatchObject({ v: versionId, f: 1 })
    expect(servers.options.get(versionId)?.secrets).toEqual({
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X',
      TOKEN: 't0k3n',
    })
    expect((await env.store.findSite('srv'))?.server?.awaiting).toBeUndefined()
    expect(
      (await json(await api(env, alice.key, 'GET', '/api/sites/srv'))).awaitingSecrets
    ).toBeUndefined()
    const listed = await api(env, alice.key, 'GET', '/api/sites/srv/secrets')
    const text = await listed.text()
    expect(text).not.toContain('hooks.slack.com')
    expect(JSON.parse(text)).toMatchObject({
      declared: ['SLACK_WEBHOOK_URL', 'TOKEN'],
      missing: [],
    })
    expect(JSON.parse(text).waiting).toBeUndefined()
  })

  it('a newer publish ends the wait: only the latest waits for secrets', async () => {
    const alice = await createUser(env, ALICE)
    const old = await json(await deploy(alice.key, 'srv', site(), { server: { secrets: ['A'] } }))
    const versionId = old.error.versionId
    // Staged, not finalized: a newer publish all the same.
    await api(env, alice.key, 'POST', '/api/sites/srv/deploys', {
      manifest: { files: site(`${FETCH_SERVER}//2`).map(f => f.meta) },
    })
    expect((await env.store.findSite('srv'))?.server?.awaiting).toBeUndefined()
    const set = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/A', { value: 'a' })
    )
    expect(set.deployed).toBeUndefined()
    expect(await route('srv')).toBeNull()
    void versionId
  })

  it('a waiting publish whose server then fails to start says so, and each later change tries it again', async () => {
    const alice = await createUser(env, ALICE)
    const refused = await json(
      await deploy(alice.key, 'srv', site(), { server: { secrets: ['A'] } })
    )
    const versionId = refused.error.versionId
    servers.answer = { ok: false, error: 'exited with code 1', logs: ['A is not a URL'] }
    const set = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/A', { value: 'a' })
    )
    expect(set.deployed).toMatchObject({
      versionId,
      error: 'server_failed_to_start',
      logs: ['A is not a URL'],
    })
    expect(await route('srv')).toBeNull()
    // Still waiting: the fix may be another secret.
    expect((await env.store.findSite('srv'))?.server?.awaiting).toEqual({
      versionId,
      secrets: ['A'],
    })
    // Removing a secret it doesn't declare tries it again too; still failing, still waiting.
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/EXTRA', { value: 'x' })
    const removed = await json(await api(env, alice.key, 'DELETE', '/api/sites/srv/secrets/EXTRA'))
    expect(removed.deployed).toMatchObject({ versionId, error: 'server_failed_to_start' })
    expect((await env.store.findSite('srv'))?.server?.awaiting?.versionId).toBe(versionId)
    // The right value: it goes live, and the wait is over.
    servers.answer = { ok: true, status: 200, logs: [] }
    const fixed = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/A', { value: 'https://a.test' })
    )
    expect(fixed.deployed).toEqual({ versionId, url: expect.stringContaining('srv') })
    expect(await route('srv')).toMatchObject({ v: versionId, f: 1 })
    expect((await env.store.findSite('srv'))?.server?.awaiting).toBeUndefined()
  })

  it('removing a secret the waiting publish declares says it still needs it', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', site(), { server: { secrets: ['A', 'B'] } })
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/A', { value: 'a' })
    const removed = await json(await api(env, alice.key, 'DELETE', '/api/sites/srv/secrets/A'))
    expect(removed).toMatchObject({ name: 'A', missing: ['A', 'B'] })
    expect(removed.deployed).toBeUndefined()
  })

  it('a waiting publish refused for another reason waits no more', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', site(), { server: { secrets: ['A'] } })
    env.config.servers = { ...env.config.servers, publish: { kind: 'admins' } }
    const set = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/A', { value: 'a' })
    )
    expect(set.deployed).toMatchObject({ error: 'servers_not_allowed' })
    expect((await env.store.findSite('srv'))?.server?.awaiting).toBeUndefined()
  })

  it('a change probes the live server again, and reports a failure without undoing it', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', [file('index.html', 'static')])
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'one' })
    const live = await json(
      await deploy(alice.key, 'srv', site(), { server: { secrets: ['KEY'] } })
    )
    const ok = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'two' })
    )
    expect(ok.live).toEqual({ versionId: live.versionId, ok: true })
    servers.answer = { ok: false, error: 'exited with code 1', logs: ['KEY rejected'] }
    const bad = await json(
      await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'bad' })
    )
    expect(bad.live).toMatchObject({
      versionId: live.versionId,
      ok: false,
      error: 'server_failed_to_start',
      logs: ['KEY rejected'],
    })
    expect(bad.live.message).toContain('still the one serving')
    expect(servers.options.get(live.versionId)?.secrets).toEqual({ KEY: 'bad' })
    expect(await route('srv')).toMatchObject({ v: live.versionId, f: 1 })
    const removed = await api(env, alice.key, 'DELETE', '/api/sites/srv/secrets/KEY')
    expect(removed.status).toBe(200)
    expect(await json(removed)).toMatchObject({ name: 'KEY', live: { versionId: live.versionId } })
  })

  it('only those the version declares reach it, and a change reconfigures the live one', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', [file('index.html', 'static')])
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/OTHER', { value: 'o' })
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'one' })
    const live = await json(
      await deploy(alice.key, 'srv', site(), { server: { secrets: ['KEY'] } })
    )
    expect(servers.options.get(live.versionId)?.secrets).toEqual({ KEY: 'one' })
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'two' })
    expect(servers.calls).toContain(`reconfigure ${live.versionId}`)
    expect(servers.options.get(live.versionId)?.secrets).toEqual({ KEY: 'two' })
  })

  it('a rollback to a version whose secrets are not set is 409 secrets_missing', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', [file('index.html', 'static')])
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'k' })
    const first = await json(
      await deploy(alice.key, 'srv', site(), { server: { secrets: ['KEY'] } })
    )
    await deploy(alice.key, 'srv', [file('index.html', 'static')])
    expect((await route('srv')).f).toBeUndefined()
    await api(env, alice.key, 'DELETE', '/api/sites/srv/secrets/KEY')
    const res = await api(env, alice.key, 'POST', '/api/sites/srv/current', {
      versionId: first.versionId,
    })
    expect(res.status, await res.clone().text()).toBe(409)
    expect((await json(res)).error.code).toBe('secrets_missing')
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/KEY', { value: 'k2' })
    const ok = await api(env, alice.key, 'POST', '/api/sites/srv/current', {
      versionId: first.versionId,
    })
    expect(ok.status).toBe(200)
    expect((await json(ok)).hasServer).toBe(true)
    expect(await route('srv')).toMatchObject({ f: 1 })
  })

  it('checks names, sizes (never empty) and the count', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', site())
    const bad = await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/lower', { value: 'x' })
    expect((await json(bad)).error.code).toBe('invalid_secret_name')
    for (const reserved of ['PORT', 'FILES', 'HOST', 'AWS_REGION', 'FLING_X', 'LAMBDA_TASK_ROOT']) {
      const res = await api(env, alice.key, 'PUT', `/api/sites/srv/secrets/${reserved}`, {
        value: 'x',
      })
      expect(res.status).toBe(400)
      expect((await json(res)).error.code).toBe('invalid_secret_name')
    }
    const declared = await deploy(alice.key, 'srv', site(`${FETCH_SERVER}//3`), {
      server: { secrets: ['PORT'] },
    })
    expect(declared.status).toBe(400)
    expect((await json(declared)).error.code).toBe('invalid_secret_name')
    const big = await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/BIG', {
      value: 'x'.repeat(8 * 1024 + 1),
    })
    expect(big.status).toBe(413)
    const empty = await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/EMPTY', { value: '' })
    expect(empty.status).toBe(400)
    expect((await json(empty)).error.code).toBe('invalid_secret_value')
    for (let i = 0; i < SITE_SECRETS_MAX; i++) {
      const res = await api(env, alice.key, 'PUT', `/api/sites/srv/secrets/S${i}`, { value: 'v' })
      expect(res.status).toBe(200)
    }
    const over = await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/ONE_MORE', { value: 'v' })
    expect((await json(over)).error.code).toBe('too_many_secrets')
    // Replacing one is not a new one.
    expect(
      (await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/S0', { value: 'w' })).status
    ).toBe(200)
    expect((await api(env, alice.key, 'DELETE', '/api/sites/srv/secrets/NOPE')).status).toBe(404)
  })

  it("are the owners' and publishers', not a member's nor a Path publisher's", async () => {
    const alice = await createUser(env, ALICE)
    const bob = await createUser(env, BOB)
    const carol = await createUser(env, 'carol@example.test')
    await deploy(alice.key, 'srv', site())
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { access: 'members' })
    expect((await api(env, bob.key, 'GET', '/api/sites/srv/secrets')).status).toBe(404)
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { publishers: { emails: [BOB] } })
    expect((await api(env, bob.key, 'GET', '/api/sites/srv/secrets')).status).toBe(200)
    // Carol publishes a Path of her own on the site: she holds no role on the site itself.
    await api(env, alice.key, 'PATCH', '/api/sites/srv', {
      publishers: { emails: [BOB, 'carol@example.test'] },
    })
    await deploy(carol.key, 'srv', [file('PAY/index.html', 'x')], { path: 'PAY' })
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { publishers: { emails: [BOB] } })
    expect((await api(env, carol.key, 'GET', '/api/sites/srv/secrets')).status).toBe(404)
  })

  it('are sealed for one site and name', () => {
    const sealed = sealSecret(env.deps, 'S1', 'KEY', 'value')
    expect(sealed).not.toContain('value')
    expect(openSecret(env.deps, 'S1', 'KEY', sealed)).toBe('value')
    expect(openSecret(env.deps, 'S2', 'KEY', sealed)).toBeNull()
    expect(openSecret(env.deps, 'S1', 'OTHER', sealed)).toBeNull()
    expect(sealed).toMatch(/^[\w-]{8}\./)
    const withSecrets = (secrets: Partial<Config['secrets']>) => ({
      config: { ...env.config, secrets: { ...env.config.secrets, ...secrets } },
    })
    // Its own key: the session secret and the site cookie key don't touch it.
    const rotated = withSecrets({ sessionSecret: 'z'.repeat(40), siteHmacKey: 'y'.repeat(40) })
    expect(openSecret(rotated, 'S1', 'KEY', sealed)).toBe('value')
    expect(
      openSecret(withSecrets({ siteSecretsKey: 'c3'.repeat(32) }), 'S1', 'KEY', sealed)
    ).toBeNull()
    // The same key as base64 is the same key.
    const b64 = Buffer.from('a1'.repeat(32), 'hex').toString('base64')
    expect(openSecret(withSecrets({ siteSecretsKey: b64 }), 'S1', 'KEY', sealed)).toBe('value')
  })

  it('SITE_SECRETS_KEY is 32 bytes, and required with servers on', () => {
    expect(() => parseSiteSecretsKey('short')).toThrow(/SITE_SECRETS_KEY/)
    expect(() => parseSiteSecretsKey('a1'.repeat(31))).toThrow(/SITE_SECRETS_KEY/)
    expect(parseSiteSecretsKey(randomBytes(32).toString('base64url'))).toHaveLength(32)
    const config = { ...env.config, secrets: { ...env.config.secrets, siteSecretsKey: undefined } }
    expect(() => buildDeps(config, { servers })).toThrow(/SITE_SECRETS_KEY is required/)
  })
})

describe('pull and publishing on a base', () => {
  const FLING = { secrets: ['TOKEN'], health: '/api/health' }

  /** Alice's live `srv` with a server declaring TOKEN and a health path: its version id. */
  async function live(alice: { key: string }) {
    const waiting = await json(await deploy(alice.key, 'srv', site(), { server: FLING }))
    expect(waiting.error.code).toBe('secrets_missing')
    await api(env, alice.key, 'PUT', '/api/sites/srv/secrets/TOKEN', { value: 't0k3n' })
    const current = (await env.store.findSite('srv'))?.currentVersionId
    expect(current).toBe(waiting.error.versionId)
    return current as string
  }

  const markOf = async (versionId: string) => {
    const s = await env.store.findSite('srv')
    return s ? (await env.store.getVersion(s, versionId))?.server : undefined
  }

  it("the pull carries the version's server config, never as one of its files", async () => {
    const alice = await createUser(env, ALICE)
    await live(alice)
    const pulled = await json(await api(env, alice.key, 'GET', '/api/sites/srv/pull'))
    expect(pulled.server).toEqual(FLING)
    expect(pulled.files.map((f: { path: string }) => f.path)).toEqual([
      '_fling/server.mjs',
      'index.html',
    ])
    await deploy(alice.key, 'plain', [file('index.html', '<h1>plain</h1>')])
    const plain = await json(await api(env, alice.key, 'GET', '/api/sites/plain/pull'))
    expect(plain.server).toBeUndefined()
  })

  it('a viewer pulls and reads the files a visitor sees: no bundle, no server config', async () => {
    const alice = await createUser(env, ALICE)
    const bob = await createUser(env, BOB)
    await live(alice)
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { access: 'members' })
    const pulled = await json(await api(env, bob.key, 'GET', '/api/sites/srv/pull'))
    expect(pulled.server).toBeUndefined()
    expect(pulled.files.map((f: { path: string }) => f.path)).toEqual(['index.html'])
    const { accessToken } = await connect(env, BOB)
    const read = await callTool(env, accessToken, 'fling_read_files', { name: 'srv' })
    expect(read.structuredContent.server).toBeUndefined()
    expect(read.structuredContent.files.map((f: { path: string }) => f.path)).toEqual([
      'index.html',
    ])
    const asked = await callTool(env, accessToken, 'fling_read_files', {
      name: 'srv',
      paths: ['_fling/server.mjs'],
    })
    expect(asked.structuredContent.files).toEqual([])
    expect(asked.structuredContent.missing).toEqual(['_fling/server.mjs'])
    // A publisher builds it, so pulls it.
    await api(env, alice.key, 'PATCH', '/api/sites/srv', { publishers: { emails: [BOB] } })
    const publisher = await json(await api(env, bob.key, 'GET', '/api/sites/srv/pull'))
    expect(publisher.server).toEqual(FLING)
    expect(publisher.files.map((f: { path: string }) => f.path)).toContain('_fling/server.mjs')
  })

  it("a publish on a base that keeps the base's bundle and sends no config keeps the base's", async () => {
    const alice = await createUser(env, ALICE)
    const base = await live(alice)
    // Partial: the bundle is carried, not sent.
    const partial = await json(
      await deploy(alice.key, 'srv', [file('index.html', '<h1>v2</h1>')], {
        base,
        partial: true,
      })
    )
    expect(partial.versionId).toBeDefined()
    expect(await markOf(partial.versionId)).toEqual(FLING)
    expect(servers.options.get(partial.versionId)?.secrets).toEqual({ TOKEN: 't0k3n' })
    expect(servers.probes.at(-1)).toMatchObject({ path: '/api/health' })
    // Whole: the same bundle sent again.
    const whole = await json(
      await deploy(alice.key, 'srv', site(FETCH_SERVER, [file('more.html', 'x')]), {
        base: partial.versionId,
      })
    )
    expect(await markOf(whole.versionId)).toEqual(FLING)
  })

  it('a config sent wins, and another bundle without one declares nothing', async () => {
    const alice = await createUser(env, ALICE)
    const base = await live(alice)
    const sent = await json(
      await deploy(alice.key, 'srv', [file('index.html', '<h1>v2</h1>')], {
        base,
        partial: true,
        server: { secrets: [] },
      })
    )
    expect(await markOf(sent.versionId)).toEqual({ secrets: [] })
    const other = await json(
      await deploy(alice.key, 'srv', site(`${FETCH_SERVER}//2`), { base: sent.versionId })
    )
    expect(await markOf(other.versionId)).toEqual({ secrets: [] })
    // Without a base, nothing is inherited either.
    const fresh = await json(await deploy(alice.key, 'srv', site(`${FETCH_SERVER}//3`)))
    expect(await markOf(fresh.versionId)).toEqual({ secrets: [] })
  })
})

describe('logs and viewer ids', () => {
  it("read the request log by the site's owners, by viewer id", async () => {
    const alice = await createUser(env, ALICE)
    const bob = await createUser(env, BOB)
    const { versionId } = await json(await deploy(alice.key, 'srv', site()))
    const record = await env.store.findSite('srv')
    const id = viewerIdFor(env.deps, record?.id as string, BOB)
    await logInvoke(env.deps.serverLogs ?? undefined, env.deps.clock.now(), {
      siteId: record?.id as string,
      versionId,
      method: 'POST',
      path: '/api/request',
      status: 200,
      ms: 41,
      viewer: { id, email: BOB, guest: false },
    })
    const res = await json(await api(env, alice.key, 'GET', '/api/sites/srv/logs?since=1h'))
    expect(res.lines).toEqual([
      expect.objectContaining({ kind: 'request', path: '/api/request', viewer: id, versionId }),
    ])
    expect(JSON.stringify(res)).not.toContain(BOB)
    expect((await api(env, bob.key, 'GET', '/api/sites/srv/logs')).status).toBe(404)
  })

  it('an admin resolves a viewer id, on the record', async () => {
    const alice = await createUser(env, ALICE)
    await createUser(env, BOB)
    const boss = await createUser(env, BOSS)
    await deploy(alice.key, 'srv', site())
    const record = await env.store.findSite('srv')
    const id = viewerIdFor(env.deps, record?.id as string, BOB)
    const res = await api(env, boss.key, 'POST', '/api/admin/sites/srv/viewers/resolve', { id })
    expect(await json(res)).toEqual({ id, email: BOB })
    const audit = await env.store.listAuditEntries(10)
    expect(audit.find(e => e.action === 'viewer.resolved')).toMatchObject({
      actor: BOSS,
      target: 'srv',
      change: id,
    })
    const refused = await api(env, alice.key, 'POST', '/api/admin/sites/srv/viewers/resolve', {
      id,
    })
    expect(refused.status).toBe(404)
  })
})

describe('the kill switch', () => {
  const browser = (session: string, method: string, path: string, body: unknown) =>
    env.app.request(path, {
      method,
      headers: {
        cookie: `${SESSION}=${session}`,
        origin: APP_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })

  it("stops a site's server from an admin's browser session: the route says x", async () => {
    const alice = await createUser(env, ALICE)
    const boss = await createUser(env, BOSS)
    await deploy(alice.key, 'srv', site())
    expect(
      (await api(env, boss.key, 'PUT', '/api/admin/sites/srv/server', { stopped: true })).status
    ).toBe(404)
    expect(
      (await api(env, alice.key, 'PUT', '/api/admin/sites/srv/server', { stopped: true })).status
    ).toBe(404)
    const res = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      stopped: true,
      limits: { timeoutSeconds: 120 },
    })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ stopped: true, limits: { timeoutSeconds: 120 } })
    expect(await route('srv')).toMatchObject({ f: 1, x: 1 })
    expect(servers.calls).toContain('enabled srv false')
    const audit = await env.store.listAuditEntries(10)
    expect(audit.find(e => e.action === 'site.change')).toMatchObject({ change: 'site.server' })
    await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', { stopped: false })
    expect((await route('srv')).x).toBeUndefined()
  })

  it("raises one site's data quota from an admin's browser session, and puts it back", async () => {
    const alice = await createUser(env, ALICE)
    const boss = await createUser(env, BOSS)
    await deploy(alice.key, 'srv', site())
    const instance = env.config.servers.dataBytes
    const raised = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      dataBytes: instance * 2,
    })
    expect(await json(raised)).toMatchObject({ dataBytes: instance * 2 })
    expect((await env.store.findSite('srv'))?.server?.dataBytes).toBe(instance * 2)
    const back = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      dataBytes: null,
    })
    expect(await json(back)).toMatchObject({ dataBytes: instance })
    expect((await env.store.findSite('srv'))?.server?.dataBytes).toBeUndefined()
  })

  it("raises one site's files quotas from an admin's browser session, and puts them back", async () => {
    const alice = await createUser(env, ALICE)
    const boss = await createUser(env, BOSS)
    await deploy(alice.key, 'srv', site())
    const { filesBytes, fileBytes } = env.config.servers
    const raised = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      filesBytes: filesBytes * 2,
      fileBytes: fileBytes * 2,
    })
    expect(await json(raised)).toMatchObject({
      filesBytes: filesBytes * 2,
      fileBytes: fileBytes * 2,
    })
    expect((await env.store.findSite('srv'))?.server).toMatchObject({
      filesBytes: filesBytes * 2,
      fileBytes: fileBytes * 2,
    })
    const back = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      filesBytes: null,
      fileBytes: null,
    })
    expect(await json(back)).toMatchObject({ filesBytes, fileBytes })
    expect((await env.store.findSite('srv'))?.server?.filesBytes).toBeUndefined()
    expect((await env.store.findSite('srv'))?.server?.fileBytes).toBeUndefined()
  })

  it('refuses a time per request past what the platform serves, and runs a longer one as its most', async () => {
    const alice = await createUser(env, ALICE)
    const boss = await createUser(env, BOSS)
    Object.assign(servers, { maxTimeoutSeconds: 120 })
    await deploy(alice.key, 'srv', site())
    const over = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      limits: { timeoutSeconds: 121 },
    })
    expect(over.status).toBe(400)
    expect((await json(over)).error.code).toBe('limit_too_high')
    expect((await env.store.findSite('srv'))?.server?.limits).toBeUndefined()
    const ok = await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      limits: { timeoutSeconds: 120 },
    })
    expect(await json(ok)).toMatchObject({ limits: { timeoutSeconds: 120 } })
    // The instance's own SERVER_TIMEOUT_SECONDS past it runs as the most.
    env.config.servers.limits = { ...env.config.servers.limits, timeoutSeconds: 600 }
    await deploy(alice.key, 'other', site(`${FETCH_SERVER}//2`))
    const other = [...servers.options.entries()].at(-1)?.[1]
    expect(other?.limits.timeoutSeconds).toBe(120)
  })

  it("shows the site's server on its page and its review: stopped, the limits and the raised ones", async () => {
    const alice = await createUser(env, ALICE)
    const boss = await createUser(env, BOSS)
    await deploy(alice.key, 'srv', site())
    const before = await json(await api(env, alice.key, 'GET', '/api/sites/srv'))
    expect(before.server).toEqual({
      stopped: false,
      limits: env.config.servers.limits,
      raised: {},
    })
    await browser(boss.session, 'PUT', '/api/admin/sites/srv/server', {
      stopped: true,
      limits: { rps: 500 },
    })
    const after = await json(await api(env, alice.key, 'GET', '/api/sites/srv'))
    expect(after.server).toMatchObject({
      stopped: true,
      limits: { rps: 500 },
      raised: { rps: 500 },
    })
    const comments = await json(await api(env, alice.key, 'GET', '/api/sites/srv/comments'))
    expect(comments.site.hasServer).toBe(true)
    await deploy(alice.key, 'plain', [file('index.html', '<h1>hi</h1>')])
    const plain = await json(await api(env, alice.key, 'GET', '/api/sites/plain'))
    expect(plain.server).toBeUndefined()
    const plainComments = await json(await api(env, alice.key, 'GET', '/api/sites/plain/comments'))
    expect(plainComments.site.hasServer).toBeUndefined()
  })

  it('archiving takes the server dark, deleting retires it', async () => {
    const alice = await createUser(env, ALICE)
    await deploy(alice.key, 'srv', site())
    await api(env, alice.key, 'POST', '/api/sites/srv/archive')
    expect(servers.calls).toContain('enabled srv false')
    await api(env, alice.key, 'POST', '/api/sites/srv/unarchive')
    expect(servers.calls).toContain('enabled srv true')
    await api(env, alice.key, 'DELETE', '/api/sites/srv')
    expect(servers.calls).toContain('retire srv')
    expect((await env.store.serverSites('')).count).toBe(0)
  })
})
