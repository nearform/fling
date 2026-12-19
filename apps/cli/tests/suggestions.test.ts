/**
 * Suggested edits in the CLI: `fling pull` splices the open ones into the files (and
 * `--no-suggestions` doesn't), the link records their ids and the spliced files' hashes, `fling
 * deploy` of the folder names them and the link forgets them after, and `fling suggestions` shows,
 * sets who can and rejects.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hash } from '@fling/doc/html'
import { afterEach, describe, expect, it } from 'vitest'
import { runDeploy } from '../src/commands/deploy.ts'
import { runPull } from '../src/commands/pull.ts'
import { runSuggestions } from '../src/commands/suggestions.ts'
import { readSiteLink } from '../src/pull.ts'
import {
  INSTANCE,
  jsonResponse,
  loggedInStore,
  mockFetch,
  type Route,
  runCleanups,
  SERVER,
  site,
  tempDir,
  testContext,
} from './helpers.ts'

afterEach(runCleanups)

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const BASE = 'base0123456789ab'
const NEXT = 'next0123456789ab'
const PAGE = '<body>\n<h1>Title</h1>\n<p>Hello world</p>\n</body>'
const files: Record<string, string> = { 'index.html': PAGE, 'about.html': '<p>about</p>' }

async function suggestion(id: string, after: string, before = 'Hello world') {
  return {
    id,
    file: 'index.html',
    path: '/',
    chain: [['p', 1]],
    blockKey: 'p:1',
    kind: 'inner',
    table: false,
    beforeHash: await hash(before),
    after,
    beforeText: before,
    afterText: after,
    by: 'ana@example.test',
    byName: 'Ana',
    at: '2026-12-19T00:00:00.000Z',
    status: 'open',
    canDrop: false,
    canDecide: true,
  }
}

async function routes(extra: Record<string, Route> = {}): Promise<Record<string, Route>> {
  const offered = [await suggestion('s1', 'Hi <b>all</b>'), await suggestion('s2', 'x', 'gone')]
  return {
    'GET /.well-known/fling': () =>
      jsonResponse({
        ...INSTANCE,
        capabilities: { ...INSTANCE.capabilities, pull: true, suggestEdits: true },
      }),
    'GET /api/sites/my-app/pull': url =>
      jsonResponse({
        versionId: BASE,
        expiresAt: '2026-11-01T00:15:00.000Z',
        files: Object.entries(files).map(([p, content]) => ({
          path: p,
          size: Buffer.byteLength(content),
          contentType: 'text/html',
          sha256: sha(content),
          url: `${SERVER}/blob/${p}`,
        })),
        ...(url.searchParams.get('suggestions') === '1'
          ? { suggestions: offered, staleSuggestions: ['s3'] }
          : {}),
      }),
    ...Object.fromEntries(
      Object.entries(files).map(([p, content]) => [`GET /blob/${p}`, () => new Response(content)])
    ),
    ...extra,
  }
}

describe('fling pull with suggested edits', () => {
  it('splices the open ones in, says so, and records them in the link', async () => {
    const dir = join(await tempDir(), 'my-app')
    const m = mockFetch(await routes())
    const { ctx, log } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runPull(ctx, 'my-app', dir, {})
    const spliced = PAGE.replace('Hello world', 'Hi <b>all</b>')
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe(spliced)
    expect(log.lines.join('\n')).toContain('Took in 1 suggestion by Ana (2 stale, left out)')
    const link = await readSiteLink(dir)
    expect(link?.suggestions).toEqual(['s1'])
    expect(link?.files['index.html']).toBe(sha(spliced))
  })

  it('--no-suggestions writes the published files', async () => {
    const dir = join(await tempDir(), 'my-app')
    const m = mockFetch(await routes())
    const { ctx, log } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runPull(ctx, 'my-app', dir, { suggestions: false })
    const pull = m.calls.find(c => c.url.pathname.endsWith('/pull'))
    expect(pull?.url.searchParams.get('suggestions')).toBeNull()
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe(PAGE)
    expect(log.lines.join('\n')).not.toContain('Took in')
    expect((await readSiteLink(dir))?.suggestions).toBeUndefined()
  })

  it('fling deploy of the folder names them, says what was taken in and forgets them', async () => {
    const dir = join(await tempDir(), 'my-app')
    const m = mockFetch(
      await routes({
        'POST /api/sites/my-app/deploys': () =>
          jsonResponse({
            status: 'upload',
            versionId: NEXT,
            uploads: [{ path: 'index.html', url: `${SERVER}/up/index.html`, headers: {} }],
          }),
        'PUT /up/index.html': () => new Response(null),
        [`POST /api/sites/my-app/deploys/${NEXT}/finalize`]: () =>
          jsonResponse({
            status: 'live',
            versionId: NEXT,
            site: site(),
            suggestions: { took: ['s1'], skipped: [] },
          }),
      })
    )
    const { ctx, log } = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runPull(ctx, 'my-app', dir, {})
    await runDeploy(ctx, dir, {})
    const post = m.calls.find(c => c.method === 'POST' && c.url.pathname.endsWith('/deploys'))
    expect(JSON.parse(String(post?.init.body))).toMatchObject({ base: BASE, suggestions: ['s1'] })
    expect(log.lines.join('\n')).toContain('Took in 1 suggestion')
    expect(log.lines.join('\n')).toMatch(/no changes since base0123456789ab/)
    const link = await readSiteLink(dir)
    expect(link?.versionId).toBe(NEXT)
    expect(link?.suggestions).toBeUndefined()
  })
})

describe('fling suggestions', () => {
  const list = async () => ({
    site: { name: 'my-app', url: 'https://my-app.sites.example.test/' },
    versionId: BASE,
    can: { suggest: true, take: true },
    suggestions: [await suggestion('s1', 'Hi')],
  })

  it('shows who can suggest and what waits; sets the level; rejects', async () => {
    const setting = { level: 'people', emails: [{ email: 'b@example.test', known: true }] }
    const m = mockFetch({
      'GET /.well-known/fling': () =>
        jsonResponse({
          ...INSTANCE,
          capabilities: { ...INSTANCE.capabilities, suggestEdits: true },
        }),
      'GET /api/sites/my-app': () => jsonResponse({ ...site(), versions: [], suggest: setting }),
      'GET /api/sites/my-app/suggestions': async () => jsonResponse(await list()),
      'PATCH /api/sites/my-app': () => jsonResponse({ ...site(), suggest: setting }),
      'DELETE /api/sites/my-app/suggestions/s1': () => new Response(null, { status: 204 }),
    })
    const shown = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runSuggestions(shown.ctx, 'my-app', undefined, {})
    const text = shown.out.content()
    expect(text).toContain('The owners, the publishers, 1 person can suggest edits.')
    expect(text).toContain('1 suggestion waiting on my-app:')
    expect(text).toContain('- s1 [open] / by Ana <ana@example.test>: "Hello world" → "Hi"')

    const set = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runSuggestions(set.ctx, 'my-app', 'teams', { email: ['b@example.test'] })
    const patch = m.calls.find(c => c.method === 'PATCH')
    expect(JSON.parse(String(patch?.init.body))).toEqual({
      suggest: { level: 'people', emails: ['b@example.test'], groups: [] },
    })
    await expect(
      runSuggestions(set.ctx, 'my-app', 'everyone', { email: ['b@example.test'] })
    ).rejects.toThrow(/go with "people"/)

    const rejected = await testContext({ store: await loggedInStore(), fetch: m.fetch })
    await runSuggestions(rejected.ctx, 'my-app', undefined, { reject: 's1' })
    expect(m.calls.some(c => c.method === 'DELETE')).toBe(true)
    expect(rejected.log.lines.join('\n')).toContain('Rejected suggestion s1 on my-app')
  })
})
