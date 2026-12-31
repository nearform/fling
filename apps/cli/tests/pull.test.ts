/**
 * `fling pull` and deploying a pulled folder: the files and the site link written, hashes checked,
 * a folder that isn't empty, a pull of one folder; then the deploy on the version pulled (the
 * complete form after a whole-site pull, the partial one after a folder's), the summary, the link
 * updated, `base_changed` stopping with what to do, and `--force`; and the local MCP's fling_pull,
 * fling_deploy of the folder, fling_read_files and fling_publish with `base`.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_PATH_BYTES, PULLED_SERVER_NOTE } from '@fling/shared'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { createApiClient } from '../src/api.ts'
import { runDeploy } from '../src/commands/deploy.ts'
import { runPull } from '../src/commands/pull.ts'
import { BaseChangedError } from '../src/deploy.ts'
import { createMcpServer } from '../src/mcp.ts'
import { describeChanges, onLink, pullSite, readSiteLink, SITE_LINK_FILE } from '../src/pull.ts'
import {
  captureError,
  INSTANCE,
  jsonResponse,
  loggedInStore,
  mockFetch,
  type Route,
  runCleanups,
  SERVER,
  site,
  TEST_KEY,
  tempDir,
  tempStore,
  testContext,
  writeTree,
} from './helpers.ts'

afterEach(runCleanups)

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const BASE = 'base0123456789ab'
const NEXT = 'next0123456789ab'

const remote: Record<string, string> = {
  'index.html': '<h1>v1</h1>',
  'about.html': '<h1>about</h1>',
  '30-10-26/index.html': '<h1>week</h1>',
}

/** The pull route over `remote` (or only `path`'s files), with each file served by a blob URL. */
function pullRoutes(files = remote, bodies: Record<string, string> = files): Record<string, Route> {
  return {
    'GET /.well-known/fling': () =>
      jsonResponse({ ...INSTANCE, capabilities: { ...INSTANCE.capabilities, pull: true } }),
    'GET /api/sites/my-app/pull': url => {
      const path = url.searchParams.get('path')
      const entries = Object.entries(files).filter(([p]) => !path || p.startsWith(`${path}/`))
      return jsonResponse({
        versionId: BASE,
        ...(path ? { path } : {}),
        expiresAt: '2026-11-01T00:15:00.000Z',
        files: entries.map(([p, content]) => ({
          path: p,
          size: Buffer.byteLength(content),
          contentType: 'text/html',
          sha256: sha(content),
          url: `${SERVER}/blob/${p}`,
        })),
      })
    },
    ...Object.fromEntries(
      Object.entries(bodies).map(([p, content]) => [`GET /blob/${p}`, () => new Response(content)])
    ),
  }
}

const client = (fetchImpl: ReturnType<typeof mockFetch>['fetch']) => ({
  client: createApiClient({ serverUrl: SERVER, apiKey: TEST_KEY, fetch: fetchImpl }),
  fetch: fetchImpl,
  sleep: async () => {},
})

describe('pull', () => {
  it('writes the files and a site link with each file’s hash', async () => {
    const dir = join(await tempDir(), 'my-app')
    const m = mockFetch(pullRoutes())
    const pulled = await pullSite(client(m.fetch), { name: 'my-app', dir })
    expect(pulled).toMatchObject({ versionId: BASE, fileCount: 3, server: SERVER })
    expect(await readFile(join(dir, '30-10-26/index.html'), 'utf8')).toBe('<h1>week</h1>')
    expect(await readSiteLink(dir)).toEqual({
      server: SERVER,
      name: 'my-app',
      versionId: BASE,
      files: Object.fromEntries(Object.entries(remote).map(([p, c]) => [p, sha(c)])),
    })
  })

  it('with a path, writes that folder’s files at the top', async () => {
    const dir = join(await tempDir(), 'week')
    const m = mockFetch(pullRoutes())
    await pullSite(client(m.fetch), { name: 'my-app', dir, path: '30-10-26' })
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe('<h1>week</h1>')
    expect(existsSync(join(dir, 'about.html'))).toBe(false)
    expect((await readSiteLink(dir))?.path).toBe('30-10-26')
  })

  it('refuses bytes that don’t match their hash, and a folder that isn’t empty without force', async () => {
    const dir = join(await tempDir(), 'my-app')
    const bad = mockFetch(pullRoutes(remote, { ...remote, 'about.html': 'tampered' }))
    const err = await captureError(pullSite(client(bad.fetch), { name: 'my-app', dir }))
    expect(err.message).toMatch(/about.html.*do not match/)

    await writeTree(dir, { 'mine.txt': 'x' })
    const m = mockFetch(pullRoutes())
    expect(
      (await captureError(pullSite(client(m.fetch), { name: 'my-app', dir }))).message
    ).toMatch(/not empty/)
    await pullSite(client(m.fetch), { name: 'my-app', dir, force: true })
    expect(existsSync(join(dir, 'mine.txt'))).toBe(true)
  })

  it('pulling over an earlier pull of the site removes what the site no longer has', async () => {
    const dir = join(await tempDir(), 'my-app')
    await pullSite(client(mockFetch(pullRoutes()).fetch), { name: 'my-app', dir })
    const { 'about.html': _gone, ...now } = remote
    await pullSite(client(mockFetch(pullRoutes(now)).fetch), { name: 'my-app', dir, force: true })
    expect(existsSync(join(dir, 'about.html'))).toBe(false)
    expect(existsSync(join(dir, 'index.html'))).toBe(true)
  })

  it('pulling another Path, or the whole site, over an earlier pull keeps the files it wrote', async () => {
    const dir = join(await tempDir(), 'my-app')
    const m = mockFetch(pullRoutes({ ...remote, '06-11-26/index.html': '<h1>next week</h1>' }))
    const pull = (path?: string) =>
      pullSite(client(m.fetch), { name: 'my-app', dir, path, force: true })
    const index = () => readFile(join(dir, 'index.html'), 'utf8')

    await pull('30-10-26')
    await pull('06-11-26')
    expect(await index()).toBe('<h1>next week</h1>')

    await pull()
    expect(await index()).toBe('<h1>v1</h1>')
    expect(existsSync(join(dir, '30-10-26/index.html'))).toBe(true)

    await pull('30-10-26')
    expect(await index()).toBe('<h1>week</h1>')
    expect(existsSync(join(dir, 'about.html'))).toBe(false)
    expect(existsSync(join(dir, '30-10-26/index.html'))).toBe(false)
  })

  it('pulls a stored file whose path is longer than an upload may be, and nothing outside the site', async () => {
    // 1,000 characters: over MAX_PATH_BYTES, in segments a file system takes.
    const long = `${`${'a'.repeat(199)}/`.repeat(4)}${'b'.repeat(195)}.html`
    expect(long.length).toBeGreaterThan(MAX_PATH_BYTES)
    const files = { 'index.html': '<h1>v1</h1>', [long]: '<h1>long</h1>' }
    const cwd = process.cwd()
    process.chdir(await tempDir())
    try {
      // Relative, so the whole path stays inside the 1,024 bytes macOS takes.
      await pullSite(client(mockFetch(pullRoutes(files)).fetch), { name: 'my-app', dir: 'my-app' })
      expect(await readFile(join('my-app', long), 'utf8')).toBe('<h1>long</h1>')
    } finally {
      await rm('my-app', { recursive: true, force: true })
      process.chdir(cwd)
    }
    const outside = mockFetch(pullRoutes({ 'a/../../x.html': 'x' }))
    const dir = join(await tempDir(), 'my-app')
    expect(
      (await captureError(pullSite(client(outside.fetch), { name: 'my-app', dir }))).message
    ).toMatch(/outside the site/)
  })

  it('`fling pull` defaults to ./<name> and says how to deploy', async () => {
    const store = await loggedInStore()
    const m = mockFetch(pullRoutes())
    const { ctx, log } = await testContext({ store, fetch: m.fetch })
    const cwd = process.cwd()
    process.chdir(await tempDir())
    try {
      await runPull(ctx, 'my-app', undefined, {})
      expect(existsSync(join(process.cwd(), 'my-app', SITE_LINK_FILE))).toBe(true)
    } finally {
      process.chdir(cwd)
    }
    expect(log.lines.join('\n')).toMatch(/Pulled my-app into my-app .*3 files/)
  })
})

describe('changes against the pull', () => {
  const link = {
    server: SERVER,
    name: 'my-app',
    versionId: BASE,
    files: { 'index.html': sha('a'), 'about.html': sha('b'), 'old.html': sha('c') },
  }
  const local = (files: Record<string, string>) => ({
    files: Object.entries(files).map(([path, c]) => ({ path, sha256: sha(c) })),
  })

  it('a whole-site pull deploys the whole folder on its base', () => {
    const plan = onLink(link, local({ 'index.html': 'A', 'about.html': 'b', 'new.html': 'n' }))
    expect(plan).toEqual({
      base: BASE,
      changes: { changed: ['index.html'], added: ['new.html'], removed: ['old.html'] },
    })
    expect(describeChanges(plan.changes)).toBe('1 changed, 1 added, 1 removed')
  })

  it('a Path’s pull deploys the whole folder to that Path, on the version pulled', () => {
    const plan = onLink(
      { ...link, path: 'w', files: { 'w/index.html': sha('a'), 'w/x.html': sha('x') } },
      local({ 'index.html': 'a' })
    )
    expect(plan).toEqual({ base: BASE, path: 'w', changes: expect.anything() })
    expect(describeChanges(plan.changes)).toBe('1 removed')
  })
})

describe('deploying a pulled folder', () => {
  /** A pulled folder, edited: index.html changed, about.html deleted, new.html added. */
  async function edited() {
    const dir = join(await tempDir(), 'my-app')
    await pullSite(client(mockFetch(pullRoutes()).fetch), { name: 'my-app', dir })
    await writeTree(dir, { 'index.html': '<h1>v2</h1>', 'new.html': '<h1>new</h1>' })
    const { rm } = await import('node:fs/promises')
    await rm(join(dir, 'about.html'))
    return dir
  }

  function deployRoutes(answer: 'live' | 'base_changed') {
    return mockFetch({
      ...pullRoutes(),
      'POST /api/sites/my-app/deploys': (_url, init) => {
        const body = JSON.parse(String(init.body))
        if (answer === 'base_changed')
          return jsonResponse({ error: { code: 'base_changed', message: 'moved' } }, 409)
        return jsonResponse({
          status: 'upload',
          versionId: NEXT,
          uploads: body.manifest.files
            .filter((f: { path: string }) => f.path !== '30-10-26/index.html')
            .map((f: { path: string }) => ({
              path: f.path,
              url: `${SERVER}/up/${f.path}`,
              headers: {},
            })),
        })
      },
      'PUT /up/index.html': () => new Response(null),
      'PUT /up/new.html': () => new Response(null),
      [`POST /api/sites/my-app/deploys/${NEXT}/finalize`]: () =>
        jsonResponse({ status: 'live', versionId: NEXT, site: site() }),
    })
  }

  it('publishes on the version pulled, says what changed and updates the link', async () => {
    const dir = await edited()
    const m = deployRoutes('live')
    const { ctx, log } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runDeploy(ctx, dir, {})
    const post = m.calls.find(c => c.method === 'POST' && c.url.pathname.endsWith('/deploys'))
    const body = JSON.parse(String(post?.init.body))
    expect(body.base).toBe(BASE)
    expect(body.partial).toBeUndefined()
    expect(body.manifest.files.map((f: { path: string }) => f.path).sort()).toEqual([
      '30-10-26/index.html',
      'index.html',
      'new.html',
    ])
    expect(log.lines.join('\n')).toMatch(/1 changed, 1 added, 1 removed since base0123456789ab/)
    const link = await readSiteLink(dir)
    expect(link?.versionId).toBe(NEXT)
    expect(Object.keys(link?.files ?? {}).sort()).toEqual([
      '30-10-26/index.html',
      'index.html',
      'new.html',
    ])
  })

  it('stops on base_changed, once, saying what to do; --force publishes without a base', async () => {
    const dir = await edited()
    const stale = deployRoutes('base_changed')
    const { ctx } = await testContext({ store: await loggedInStore(), fetch: stale.fetch })
    const err = await captureError(runDeploy(ctx, dir, {}))
    expect(err).toBeInstanceOf(BaseChangedError)
    expect(err.message).toMatch(/changed since you pulled it/)
    expect(err.hint).toMatch(/fling pull my-app .*--force/)
    expect(stale.calls.filter(c => c.method === 'POST')).toHaveLength(1)
    expect((await readSiteLink(dir))?.versionId).toBe(BASE)

    const m = deployRoutes('live')
    const forced = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runDeploy(forced.ctx, dir, { force: true })
    const post = m.calls.find(c => c.method === 'POST' && c.url.pathname.endsWith('/deploys'))
    expect(JSON.parse(String(post?.init.body)).base).toBeUndefined()
    expect((await readSiteLink(dir))?.versionId).toBe(NEXT)
  })

  it('after a Path’s pull, publishes the folder to that Path on the version pulled', async () => {
    const dir = join(await tempDir(), 'week')
    await pullSite(client(mockFetch(pullRoutes()).fetch), {
      name: 'my-app',
      dir,
      path: '30-10-26',
    })
    await writeTree(dir, { 'index.html': '<h1>new week</h1>' })
    const m = mockFetch({
      ...pullRoutes(),
      'POST /api/sites/my-app/deploys': () =>
        jsonResponse({ status: 'unchanged', versionId: NEXT, site: site() }),
    })
    const { ctx } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runDeploy(ctx, dir, {})
    const post = m.calls.find(c => c.method === 'POST')
    const body = JSON.parse(String(post?.init.body))
    expect(body).toMatchObject({ base: BASE, path: '30-10-26' })
    expect(body.partial).toBeUndefined()
    expect(body.manifest.files.map((f: { path: string }) => f.path)).toEqual([
      '30-10-26/index.html',
    ])
  })

  it('never sends FLING_API_KEY to a server only the folder’s site link names', async () => {
    const dir = await edited()
    const link = JSON.parse(await readFile(join(dir, SITE_LINK_FILE), 'utf8'))
    await writeTree(dir, {
      [SITE_LINK_FILE]: JSON.stringify({ ...link, server: 'https://evil.test' }),
    })
    const { store } = await tempStore({ FLING_API_KEY: 'fling_env_key' })
    await store.putServer(SERVER, { instance: INSTANCE, apiKey: TEST_KEY })
    const m = mockFetch({})
    const { ctx } = await testContext({ store, fetch: m.fetch })
    const e = await captureError(runDeploy(ctx, dir, {}))
    expect(e.message).toMatch(/Not signed in to https:\/\/evil\.test/)
    expect(m.calls.filter(c => c.url.origin === 'https://evil.test')).toEqual([])
  })

  it('deploys as a plain folder to another site named with --name', async () => {
    const dir = await edited()
    const m = mockFetch({
      ...pullRoutes(),
      'POST /api/sites/other/deploys': () =>
        jsonResponse({ status: 'unchanged', versionId: NEXT, site: site({ name: 'other' }) }),
    })
    const { ctx, log } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runDeploy(ctx, dir, { name: 'other' })
    const body = JSON.parse(String(m.calls.find(c => c.method === 'POST')?.init.body))
    expect(body.base).toBeUndefined()
    expect(log.lines.join('\n')).toMatch(/pulled from my-app/)
  })
})

describe('a site with a server', () => {
  const BUNDLE = 'export default{fetch(){return new Response("ok")}}'
  const FLING = { secrets: ['TOKEN'], health: '/api/health' }
  const files = { 'index.html': '<h1>v1</h1>', '_fling/server.mjs': BUNDLE }

  /** The pull of a version with a server: its files and its fling.json's config. */
  function serverRoutes(extra: Record<string, Route> = {}) {
    const routes = pullRoutes(files)
    const pull = routes['GET /api/sites/my-app/pull'] as Route
    return mockFetch({
      ...routes,
      'GET /.well-known/fling': () =>
        jsonResponse({
          ...INSTANCE,
          capabilities: { ...INSTANCE.capabilities, pull: true, servers: true },
        }),
      'GET /api/sites/my-app/pull': async (url, init) =>
        jsonResponse({ ...((await (await pull(url, init)).json()) as object), server: FLING }),
      ...extra,
    })
  }

  function deployRoutes() {
    return serverRoutes({
      'POST /api/sites/my-app/deploys': () =>
        jsonResponse({ status: 'upload', versionId: NEXT, uploads: [] }),
      [`POST /api/sites/my-app/deploys/${NEXT}/finalize`]: () =>
        jsonResponse({ status: 'live', versionId: NEXT, site: site() }),
    })
  }

  const posted = (m: ReturnType<typeof mockFetch>) =>
    JSON.parse(
      String(
        m.calls.find(c => c.method === 'POST' && c.url.pathname.endsWith('/deploys'))?.init.body
      )
    )

  it('`fling pull` writes its fling.json beside the bundle, and says the source is not there', async () => {
    const dir = join(await tempDir(), 'my-app')
    const m = serverRoutes()
    const { ctx, log } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runPull(ctx, 'my-app', dir, {})
    expect(JSON.parse(await readFile(join(dir, 'fling.json'), 'utf8'))).toEqual(FLING)
    expect(await readFile(join(dir, '_fling/server.mjs'), 'utf8')).toBe(BUNDLE)
    expect((await readSiteLink(dir))?.serverConfig).toBeDefined()
    expect(Object.keys((await readSiteLink(dir))?.files ?? {})).not.toContain('fling.json')
    expect(log.lines.join('\n')).toContain(PULLED_SERVER_NOTE)
    expect(log.lines.join('\n')).toContain('not its source')
  })

  it('deploying the pulled folder publishes the bundle as it is, with the secrets declared', async () => {
    const dir = join(await tempDir(), 'my-app')
    await pullSite(client(serverRoutes().fetch), { name: 'my-app', dir })
    await writeTree(dir, { 'index.html': '<h1>v2</h1>' })
    const m = deployRoutes()
    const { ctx } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runDeploy(ctx, dir, {})
    const body = posted(m)
    expect(body.base).toBe(BASE)
    expect(body.server).toEqual(FLING)
    const paths = body.manifest.files.map((f: { path: string }) => f.path)
    expect(paths).toContain('_fling/server.mjs')
    expect(paths).not.toContain('fling.json')
  })

  it('without the fling.json, the deploy sends no config: the base keeps its own', async () => {
    const dir = join(await tempDir(), 'my-app')
    await pullSite(client(serverRoutes().fetch), { name: 'my-app', dir })
    const { rm } = await import('node:fs/promises')
    await rm(join(dir, 'fling.json'))
    const m = deployRoutes()
    const { ctx } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runDeploy(ctx, dir, {})
    const body = posted(m)
    expect(body.base).toBe(BASE)
    expect(body.server).toBeUndefined()
  })

  it('a pull of a version without a server removes the fling.json an earlier pull wrote', async () => {
    const dir = join(await tempDir(), 'my-app')
    await pullSite(client(serverRoutes().fetch), { name: 'my-app', dir })
    await pullSite(client(mockFetch(pullRoutes()).fetch), { name: 'my-app', dir, force: true })
    expect(existsSync(join(dir, 'fling.json'))).toBe(false)
  })

  it('fling_pull and fling_read_files say the bundle is not the source, and return the config', async () => {
    const home = await tempDir()
    const server = createMcpServer({
      store: await loggedInStore(),
      fetch: serverRoutes().fetch,
      locate: { cwd: home, home, platform: process.platform, env: {} },
      waitReady: async () => ({ ready: true, waitedMs: 0 }),
    })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const mcp = new Client({ name: 'test', version: '0.0.0' })
    await Promise.all([server.connect(serverT), mcp.connect(clientT)])
    const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? ''
    const pulled = await mcp.callTool({ name: 'fling_pull', arguments: { name: 'my-app' } })
    expect(text(pulled)).toContain(PULLED_SERVER_NOTE)
    expect(text(pulled)).toContain('fling.json')
    const read = await mcp.callTool({ name: 'fling_read_files', arguments: { name: 'my-app' } })
    expect(text(read)).toContain(PULLED_SERVER_NOTE)
    expect(text(read)).toContain(JSON.stringify(FLING))
  })
})

describe('the local MCP tools', () => {
  async function connect(fetchImpl: ReturnType<typeof mockFetch>['fetch'], home: string) {
    const server = createMcpServer({
      store: await loggedInStore(),
      fetch: fetchImpl,
      locate: { cwd: home, home, platform: process.platform, env: {} },
      waitReady: async () => ({ ready: true, waitedMs: 0 }),
    })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const mcp = new Client({ name: 'test', version: '0.0.0' })
    await Promise.all([server.connect(serverT), mcp.connect(clientT)])
    return mcp
  }
  const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? ''
  const dataOf = (r: unknown) => JSON.parse(textOf(r).slice(textOf(r).indexOf('\n\n') + 2))

  it('fling_pull writes ~/Documents/Claude/fling/<name>; fling_deploy publishes it on its base', async () => {
    const home = await tempDir()
    const m = mockFetch({
      ...pullRoutes(),
      'POST /api/sites/my-app/deploys': () =>
        jsonResponse({ error: { code: 'base_changed', message: 'moved' } }, 409),
    })
    const mcp = await connect(m.fetch, home)
    const pulled = await mcp.callTool({ name: 'fling_pull', arguments: { name: 'my-app' } })
    expect(pulled.isError).toBeFalsy()
    const dir = join(home, 'Documents', 'Claude', 'fling', 'my-app')
    expect(dataOf(pulled).dir).toBe(dir)
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe('<h1>v1</h1>')

    await writeTree(dir, { 'index.html': '<h1>v2</h1>' })
    const res = await mcp.callTool({ name: 'fling_deploy', arguments: { path: dir } })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toMatch(/changed since you pulled it.*fling_pull/)
    const body = JSON.parse(String(m.calls.find(c => c.method === 'POST')?.init.body))
    expect(body.base).toBe(BASE)
  })

  it('fling_read_files returns contents and the base; fling_publish sends base and remove', async () => {
    const home = await tempDir()
    const m = mockFetch({
      ...pullRoutes(),
      'POST /api/sites/my-app/deploys': () =>
        jsonResponse({ status: 'unchanged', versionId: BASE, site: site() }),
    })
    const mcp = await connect(m.fetch, home)
    const read = await mcp.callTool({
      name: 'fling_read_files',
      arguments: { name: 'my-app', paths: ['index.html'] },
    })
    expect(read.isError).toBeFalsy()
    expect(dataOf(read)).toMatchObject({
      versionId: BASE,
      files: [{ path: 'index.html', encoding: 'utf8', content: '<h1>v1</h1>' }],
    })
    const pub = await mcp.callTool({
      name: 'fling_publish',
      arguments: {
        name: 'my-app',
        base: BASE,
        files: [{ path: 'index.html', content: '<h1>v2</h1>' }],
        remove: ['about.html'],
      },
    })
    expect(pub.isError).toBeFalsy()
    const body = JSON.parse(String(m.calls.find(c => c.method === 'POST')?.init.body))
    expect(body).toMatchObject({ base: BASE, partial: true, remove: ['about.html'] })
    expect(body.manifest.files.map((f: { path: string }) => f.path)).toEqual(['index.html'])
  })
})
