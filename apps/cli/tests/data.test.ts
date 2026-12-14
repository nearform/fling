/**
 * `fling data` (commands/data.ts) against a Fling's owner API, and `fling dev`'s site data
 * (dev-data.ts): a server run locally keeps its data in `.fling/`, with indexes from fling.json
 * built at once and upload links on the dev server; export and import move it to and from a file.
 */
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { SERVER_HELPER_MODULE, type SiteDataSummary } from '@fling/shared'
import { readSiteDataArchive } from '@fling/shared/site-data-archive'
import { afterEach, describe, expect, it } from 'vitest'
import { runData } from '../src/commands/data.ts'
import { describeDev } from '../src/commands/dev.ts'
import { startDevServer } from '../src/dev-server.ts'
import { buildManifest } from '../src/manifest.ts'
import {
  captureError,
  INSTANCE,
  jsonResponse,
  loggedInStore,
  mockFetch,
  runCleanups,
  tempDir,
  testContext,
  writeTree,
} from './helpers.ts'

afterEach(async () => {
  await runCleanups()
  process.exitCode = undefined
})

const DATA_INSTANCE = { ...INSTANCE, capabilities: { ...INSTANCE.capabilities, siteData: true } }

const SUMMARY: SiteDataSummary = {
  name: 'photo-board',
  data: {
    bytes: 62 * 1024,
    quotaBytes: 100 * 1024 * 1024,
    collections: [
      {
        name: 'posts',
        documents: 41,
        bytes: 62 * 1024,
        indexes: [{ fields: ['state'], state: 'ready' }],
      },
    ],
  },
  files: {
    files: 12,
    bytes: 8.1 * 1024 * 1024,
    quotaBytes: 1024 ** 3,
    fileBytes: 25 * 1024 * 1024,
  },
  realtime: true,
}

async function context(routes: Parameters<typeof mockFetch>[0], json = false) {
  const store = await loggedInStore()
  const m = mockFetch({ 'GET /.well-known/fling': () => jsonResponse(DATA_INSTANCE), ...routes })
  const { ctx, out, log } = await testContext({ store, fetch: m.fetch, json })
  ctx.config = { ...ctx.config, instance: DATA_INSTANCE }
  return { ctx, out, log, calls: m.calls }
}

describe('fling data on a site', () => {
  it('sums the data up as the design shows it', async () => {
    const { ctx, out } = await context({
      'GET /api/sites/photo-board/data': () => jsonResponse(SUMMARY),
    })
    await runData(ctx, ['photo-board'], {})
    const text = out.content()
    expect(text).toMatch(/^posts\s+41 documents\s+62 KB\s+index: state$/m)
    expect(text).toMatch(/^files\s+12 files\s+8\.1 MB\s+of 1 GB$/m)
  })

  it('lists by --where, sending each condition as the API reads it', async () => {
    const { ctx, out, calls } = await context({
      'GET /api/sites/photo-board/data/collections/posts': () =>
        jsonResponse({
          items: [{ id: 'p1', _rev: 'r', _updated: 'u', state: 'live' }],
          cursor: 'next',
        }),
    })
    await runData(ctx, ['photo-board', 'ls', 'posts'], {
      where: ['state=live', 'n=3', 'code=007x'],
      limit: 5,
    })
    const url = calls.find(c => c.url.pathname.endsWith('/posts'))?.url as URL
    expect(url.searchParams.getAll('where')).toEqual(['state=live', 'n=3', 'code=007x'])
    expect(url.searchParams.get('limit')).toBe('5')
    expect(out.content()).toContain('p1  {"state":"live"}')
    expect(out.content()).toContain('more: --cursor next')
  })

  it('puts a document from the argument, and clears only with --yes', async () => {
    let clears = 0
    const { ctx, calls } = await context({
      'PUT /api/sites/s/data/collections/todos/a': (_u, init) =>
        jsonResponse({ id: 'a', _rev: 'r', _updated: 'u', ...JSON.parse(String(init.body)) }),
      'DELETE /api/sites/s/data': () => jsonResponse({ done: ++clears > 1 }),
    })
    await runData(ctx, ['s', 'put', 'todos', 'a', '{"title":"milk"}'], {})
    expect(JSON.parse(String(calls.find(c => c.method === 'PUT')?.init.body))).toEqual({
      title: 'milk',
    })
    const refused = await captureError(runData(ctx, ['s', 'clear'], {}))
    expect(refused.message).toMatch(/--yes/)
    await runData(ctx, ['s', 'clear'], { yes: true })
    const deletes = calls.filter(c => c.method === 'DELETE')
    expect(deletes).toHaveLength(2)
    expect(deletes[0]?.url.searchParams.get('confirm')).toBe('s')
  })

  it('says who may read a site’s data on a 404', async () => {
    const { ctx } = await context({})
    const error = await captureError(runData(ctx, ['nope'], {}))
    expect(error.message).toMatch(/whose data you can read/)
  })

  it('exports through the pages and download links, and imports through upload links', async () => {
    const out = join(await tempDir(), 'board.zip')
    const uploads: string[] = []
    const imported: unknown[] = []
    const { ctx } = await context({
      'GET /api/sites/s/data': () => jsonResponse(SUMMARY),
      'GET /api/sites/s/data/collections/posts': url =>
        jsonResponse(
          url.searchParams.get('cursor')
            ? { items: [{ id: 'b', _rev: 'r', _updated: 'u', n: 2 }], cursor: null }
            : { items: [{ id: 'a', _rev: 'r', _updated: 'u', n: 1 }], cursor: 'c1' }
        ),
      'GET /api/sites/s/data/files': () =>
        jsonResponse({ items: [{ key: 'p/1.png', size: 3, updated: 'u' }], cursor: null }),
      'GET /api/sites/s/data/files/link': () =>
        jsonResponse({ key: 'p/1.png', url: 'http://store.test/p1', expires: 'x' }),
      'GET /p1': () => new Response('png', { headers: { 'content-type': 'image/png' } }),
      'POST /api/sites/s/data/import': (_u, init) => {
        imported.push(...JSON.parse(String(init.body)).documents)
        return jsonResponse({ imported: 2 })
      },
      'POST /api/sites/s/data/files/upload': (_u, init) => {
        uploads.push(JSON.parse(String(init.body)).key)
        return jsonResponse({
          url: 'http://store.test/up',
          method: 'PUT',
          headers: {},
          expires: 'x',
        })
      },
      'PUT /up': () => new Response(null, { status: 200 }),
    })
    await runData(ctx, ['s', 'export'], { out })
    const archive = readSiteDataArchive(new Uint8Array(await readFile(out)))
    expect(archive.collections).toEqual([
      {
        name: 'posts',
        documents: [
          { id: 'a', _rev: 'r', _updated: 'u', n: 1 },
          { id: 'b', _rev: 'r', _updated: 'u', n: 2 },
        ],
      },
    ])
    expect(archive.files.map(f => [f.key, f.type])).toEqual([['p/1.png', 'image/png']])

    await runData(ctx, ['s', 'import', out], {})
    expect(imported).toEqual([
      { collection: 'posts', id: 'a', doc: { n: 1 } },
      { collection: 'posts', id: 'b', doc: { n: 2 } },
    ])
    expect(uploads).toEqual(['p/1.png'])
  })
})

describe('fling dev with site data', () => {
  const server = [
    `import { db, files } from '${SERVER_HELPER_MODULE}'`,
    'const todos = db.collection("todos")',
    'export default { async fetch(r) {',
    '  const url = new URL(r.url)',
    '  if (url.pathname === "/api/add") return Response.json(await todos.put(url.searchParams.get("id"), { state: url.searchParams.get("state") }))',
    '  if (url.pathname === "/api/open") return Response.json((await todos.list({ where: { state: "open" } })).items.map(d => d.id))',
    '  if (url.pathname === "/api/indexes") return Response.json(await db.usage())',
    '  if (url.pathname === "/api/upload") return Response.json(await files.uploadUrl("notes/a.txt", { size: 2, type: "text/plain" }))',
    '  if (url.pathname === "/api/download") return Response.json(await files.downloadUrl("notes/a.txt"))',
    '  return new Response("ok")',
    '} }',
  ].join('\n')

  async function devFolder() {
    const dir = join(await tempDir(), 'todo')
    await writeTree(dir, {
      'index.html': '<h1>todo</h1>',
      'server.js': server,
      'fling.json': JSON.stringify({ indexes: { todos: ['state'] } }),
    })
    return dir
  }

  it("keeps a server's data in .fling/, builds its indexes at once, and serves its links", async () => {
    const dir = await devFolder()
    const dev = await startDevServer({ dir, port: 0, watch: false })
    try {
      const url = dev.status().url
      for (const [id, state] of [
        ['a', 'open'],
        ['b', 'done'],
        ['c', 'open'],
      ]) {
        expect((await fetch(`${url}/api/add?id=${id}&state=${state}`)).status).toBe(200)
      }
      expect(await fetch(`${url}/api/open`).then(r => r.json())).toEqual(['a', 'c'])
      const usage: any = await fetch(`${url}/api/indexes`).then(r => r.json())
      expect(usage.collections[0].indexes).toEqual([
        expect.objectContaining({ fields: ['state'], state: 'ready' }),
      ])

      const link: any = await fetch(`${url}/api/upload`).then(r => r.json())
      expect(link.url.startsWith(`${url}/_fling/`)).toBe(true)
      const put = await fetch(link.url, { method: 'PUT', headers: link.headers, body: 'hi' })
      expect(put.status).toBe(200)
      const download: any = await fetch(`${url}/api/download`).then(r => r.json())
      expect(await fetch(download.url).then(r => r.text())).toBe('hi')

      // Kept in the folder, never published.
      expect((await stat(join(dir, '.fling', 'data', 'table.json'))).isFile()).toBe(true)
      expect((await fetch(`${url}/.fling/data/table.json`)).status).toBe(404)
      const manifest = await buildManifest(dir)
      expect(manifest.files.map(f => f.path).filter(p => p.startsWith('.fling'))).toEqual([])
    } finally {
      await dev.close()
    }

    // Started again: the data is there, and the start says so.
    const again = await startDevServer({ dir, port: 0, watch: false })
    try {
      expect(describeDev(again.status()).join('\n')).toMatch(
        /data: \.fling\/data \(1 collection, 3 documents\) · files: \.fling\/files \(1 file, 2 bytes\) · realtime: off/
      )
    } finally {
      await again.close()
    }
    // --reset-data empties it.
    const reset = await startDevServer({ dir, port: 0, watch: false, resetData: true })
    try {
      expect(await fetch(`${reset.status().url}/api/open`).then(r => r.json())).toEqual([])
    } finally {
      await reset.close()
    }
  })

  it('moves data out of one dev folder and into another with --from-dev and --to-dev', async () => {
    const dir = await devFolder()
    const dev = await startDevServer({ dir, port: 0, watch: false })
    try {
      await fetch(`${dev.status().url}/api/add?id=a&state=open`)
      // An import waits for fling dev to stop: it reads its data when it starts.
      const { ctx } = await testContext({ store: await loggedInStore() })
      const refused = await captureError(runData(ctx, ['import', 'x.zip'], { toDev: dir }))
      expect(refused.message).toMatch(/fling dev is running/)
    } finally {
      await dev.close()
    }
    const out = join(await tempDir(), 'todo.zip')
    const { ctx } = await testContext({ store: await loggedInStore() })
    await runData(ctx, ['export'], { fromDev: dir, out })
    const other = await devFolder()
    await runData(ctx, ['import', out], { toDev: other })
    const copy = await startDevServer({ dir: other, port: 0, watch: false })
    try {
      expect(await fetch(`${copy.status().url}/api/open`).then(r => r.json())).toEqual(['a'])
    } finally {
      await copy.close()
    }
  })
})
