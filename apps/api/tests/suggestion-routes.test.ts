/**
 * Suggested edits through the API: making one (checked against the version served, cleaned again,
 * refused to whoever the setting leaves out and while the instance has them off), who sees the
 * list, dropping and rejecting, Publish accepted (only the blocks change, and the version is
 * credited), taking in on a deploy after a pull, stale suggestions, and the publish hint.
 */
import { blockInFile, hash } from '@fling/doc/html'
import { siteObjectKey, targetForFile } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import { api, createUser, type Env, file, json, setup, upload } from './helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const CAROL = 'carol@example.test'

const PAGE =
  '<!doctype html>\n<html><head><title>T</title></head>\n<body>\n  <h1>Title</h1>\n  <p>Hello   world</p>\n  <table>\n    <tr><td>a</td></tr>\n  </table>\n</body></html>\n'
const NOTES = '<!doctype html><body><p>Notes</p></body>'

type Files = { meta: ReturnType<typeof file>['meta']; content: string }[]

/** Publish `files` to `name` as `key`, with any deploy fields; the finalize's answer. */
async function deploy(env: Env, key: string, name: string, files: Files, extra: object = {}) {
  const res = await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
    manifest: { files: files.map(f => f.meta) },
    ...extra,
  })
  const body = await json(res)
  if (body.status !== 'upload') return body
  await upload(env, body.uploads, files)
  return json(await api(env, key, 'POST', `/api/sites/${name}/deploys/${body.versionId}/finalize`))
}

/** Alice owns `team` (members-level, live): index.html and notes/index.html. */
async function world(overrides = {}) {
  const env = setup(overrides)
  const alice = await createUser(env, ALICE)
  const bob = await createUser(env, BOB)
  const carol = await createUser(env, CAROL)
  const first = await deploy(
    env,
    alice.key,
    'team',
    [file('index.html', PAGE), file('notes/index.html', NOTES)],
    { access: 'members' }
  )
  const setSuggest = (level: string, emails: string[] = []) =>
    api(env, alice.key, 'PATCH', '/api/sites/team', {
      suggest: { level, ...(emails.length ? { emails } : {}) },
    })
  const current = async () => (await env.store.findSite('team'))?.currentVersionId as string
  const list = async (key: string) =>
    json(await api(env, key, 'GET', '/api/sites/team/suggestions'))
  return { env, alice, bob, carol, first, setSuggest, current, list }
}

/** A suggestion to the paragraph of index.html, as the review shell sends it. */
async function paragraph(versionId: string, after: string, source = PAGE) {
  const before = blockInFile(source, [['p', 1]], 'inner') as string
  return {
    file: 'index.html',
    chain: [['p', 1]],
    kind: 'inner',
    table: false,
    beforeHash: await hash(before),
    after,
    versionId,
  }
}

const suggest = (env: Env, key: string, body: object) =>
  api(env, key, 'POST', '/api/sites/team/suggestions', body)

describe('making a suggestion', () => {
  it('is checked against the version served, cleaned again and summarised', async () => {
    const { env, bob, setSuggest, current } = await world()
    await setSuggest('people', [BOB])
    const v = await current()
    const old = await suggest(env, bob.key, await paragraph('v0', 'x'))
    expect([old.status, (await json(old)).error.code]).toEqual([409, 'stale'])
    const changed = await suggest(env, bob.key, {
      ...(await paragraph(v, 'x')),
      beforeHash: await hash('not the block'),
    })
    expect((await json(changed)).error.code).toBe('stale')
    const res = await suggest(
      env,
      bob.key,
      await paragraph(v, 'Hello <b onclick="x()">there</b><script>alert(1)</script>')
    )
    expect(res.status).toBe(201)
    const made = await json(res)
    expect(made).toMatchObject({
      file: 'index.html',
      path: '/',
      chain: [['p', 1]],
      blockKey: 'p:1',
      after: 'Hello <b>there</b>',
      beforeText: 'Hello world',
      afterText: 'Hello there',
      by: BOB,
      status: 'open',
      canDrop: true,
      canDecide: false,
    })
    const outer = await suggest(env, bob.key, {
      ...(await paragraph(v, '<p>not a list</p>')),
      kind: 'outer',
      beforeHash: await hash(blockInFile(PAGE, [['p', 1]], 'outer') as string),
    })
    expect((await json(outer)).error.code).toBe('invalid_suggestion')
  })

  it('is refused like a missing site to whoever the setting leaves out, and with the feature off', async () => {
    const { env, alice, bob, carol, setSuggest, current } = await world()
    const v = await current()
    expect((await suggest(env, bob.key, await paragraph(v, 'x'))).status).toBe(404)
    expect((await suggest(env, alice.key, await paragraph(v, 'x'))).status).toBe(404)
    await setSuggest('people', [BOB])
    expect((await suggest(env, carol.key, await paragraph(v, 'x'))).status).toBe(404)
    expect((await suggest(env, alice.key, await paragraph(v, 'x'))).status).toBe(201)
    for (const off of [{ suggestions: false }, { comments: false }]) {
      const w = await world(off)
      const res = await api(w.env, w.alice.key, 'GET', '/api/sites/team/suggestions')
      expect(res.status).toBe(404)
    }
  })
})

describe('the list', () => {
  it('is empty for people who can neither suggest nor take them in, and says why', async () => {
    const { env, bob, carol, setSuggest, current, list } = await world()
    expect(await list(bob.key)).toMatchObject({
      can: { suggest: false, take: false },
      blocked: 'off',
      suggestions: [],
    })
    await setSuggest('people', [BOB])
    await suggest(env, bob.key, await paragraph(await current(), 'x'))
    expect(await list(carol.key)).toMatchObject({ blocked: 'not_chosen', suggestions: [] })
    const bobs = await list(bob.key)
    expect(bobs.can).toEqual({ suggest: true, take: false })
    expect(bobs.suggestions).toHaveLength(1)
  })

  it('shows a replaced suggestion only to its author, and the owner can decide', async () => {
    const { env, alice, bob, carol, setSuggest, current, list } = await world()
    await setSuggest('everyone')
    const v = await current()
    const first = await json(await suggest(env, bob.key, await paragraph(v, 'by Bob')))
    await suggest(env, carol.key, await paragraph(v, 'by Carol'))
    const bobs = await list(bob.key)
    expect(bobs.suggestions.map((s: { status: string }) => s.status).sort()).toEqual([
      'open',
      'replaced',
    ])
    expect(bobs.suggestions.find((s: { id: string }) => s.id === first.id)?.replacedBy?.by).toBe(
      CAROL
    )
    const owners = await list(alice.key)
    expect(owners.can.take).toBe(true)
    expect(owners.suggestions).toEqual([
      expect.objectContaining({ by: CAROL, status: 'open', canDecide: true, canDrop: false }),
    ])
  })
})

describe('dropping and rejecting', () => {
  it('lets the author drop theirs, the owner reject, and nobody else either', async () => {
    const { env, alice, bob, carol, setSuggest, current, list } = await world()
    await setSuggest('everyone')
    const v = await current()
    const mine = await json(await suggest(env, bob.key, await paragraph(v, 'one')))
    const del = (key: string, id: string) =>
      api(env, key, 'DELETE', `/api/sites/team/suggestions/${id}`)
    expect((await del(carol.key, mine.id)).status).toBe(404)
    expect((await del(bob.key, mine.id)).status).toBe(204)
    expect((await list(alice.key)).suggestions).toEqual([])
    const again = await json(await suggest(env, bob.key, await paragraph(v, 'two')))
    expect((await del(alice.key, again.id)).status).toBe(204)
    expect((await list(alice.key)).suggestions).toEqual([
      expect.objectContaining({ id: again.id, status: 'rejected', decidedBy: ALICE }),
    ])
    expect((await del(bob.key, again.id)).status).toBe(404)
  })
})

describe('taking suggestions in', () => {
  it('Publish accepted splices only the blocks and credits the version', async () => {
    const { env, alice, bob, setSuggest, current } = await world()
    await setSuggest('people', [BOB])
    const v = await current()
    const s = await json(await suggest(env, bob.key, await paragraph(v, 'Hi <i>all</i>')))
    const rejected = await json(
      await suggest(env, bob.key, {
        file: 'notes/index.html',
        chain: [['p', 1]],
        kind: 'inner',
        table: false,
        beforeHash: await hash('Notes'),
        after: 'More notes',
        versionId: v,
      })
    )
    await api(env, alice.key, 'DELETE', `/api/sites/team/suggestions/${rejected.id}`)
    const bobPublishes = await api(env, bob.key, 'POST', '/api/sites/team/suggestions/publish', {
      ids: [s.id],
      base: v,
    })
    expect(bobPublishes.status).toBe(404)
    const old = await api(env, alice.key, 'POST', '/api/sites/team/suggestions/publish', {
      ids: [s.id],
      base: 'nope',
    })
    expect((await json(old)).error.code).toBe('base_changed')
    const res = await api(env, alice.key, 'POST', '/api/sites/team/suggestions/publish', {
      ids: [s.id],
      base: v,
    })
    expect(res.status).toBe(200)
    const published = await json(res)
    expect(published).toMatchObject({ took: [s.id], stale: [] })
    const site = await env.store.findSite('team')
    expect(site?.currentVersionId).toBe(published.versionId)
    const bytes = await env.blobs.get(
      siteObjectKey(site?.id as string, published.versionId, 'index.html')
    )
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe(
      PAGE.replace('Hello   world', 'Hi <i>all</i>')
    )
    const detail = await json(await api(env, alice.key, 'GET', '/api/sites/team'))
    const version = detail.versions.find((x: { id: string }) => x.id === published.versionId)
    expect(version.suggestions).toEqual({ took: 1, rejected: 1, by: [BOB] })
    const credit = await json(
      await api(
        env,
        alice.key,
        'GET',
        `/api/sites/team/versions/${published.versionId}/suggestions`
      )
    )
    expect(credit.took).toEqual([
      expect.objectContaining({ id: s.id, by: BOB, decidedBy: ALICE, afterText: 'Hi all' }),
    ])
    expect(credit.rejected).toEqual([expect.objectContaining({ id: rejected.id })])
    const after = await json(await api(env, alice.key, 'GET', '/api/sites/team/suggestions'))
    expect(after.suggestions).toEqual([])
  })

  it('a deploy on the pulled version takes in what the pull spliced; changed blocks go stale', async () => {
    const { env, alice, bob, setSuggest, current, list } = await world()
    await setSuggest('people', [BOB])
    const v = await current()
    const s = await json(await suggest(env, bob.key, await paragraph(v, 'Spliced')))
    const notes = await json(
      await suggest(env, bob.key, {
        file: 'notes/index.html',
        chain: [['p', 1]],
        kind: 'inner',
        table: false,
        beforeHash: await hash('Notes'),
        after: 'Edited notes',
        versionId: v,
      })
    )
    const pulled = await json(
      await api(env, alice.key, 'GET', '/api/sites/team/pull?suggestions=1')
    )
    expect(pulled.suggestions.map((x: { id: string }) => x.id).sort()).toEqual(
      [s.id, notes.id].sort()
    )
    expect(pulled.staleSuggestions).toEqual([])
    const bobsPull = await json(
      await api(env, bob.key, 'GET', '/api/sites/team/pull?suggestions=1')
    )
    expect(bobsPull.suggestions).toBeUndefined()
    // The author changes the notes page themselves and takes in only the paragraph.
    const spliced = file('index.html', PAGE.replace('Hello   world', 'Spliced'))
    const changed = file('notes/index.html', '<!doctype html><body><p>Rewritten</p></body>')
    const done = await deploy(env, alice.key, 'team', [spliced, changed], {
      base: v,
      partial: true,
      suggestions: [s.id, 'gone'],
    })
    expect(done.status).toBe('live')
    expect(done.suggestions).toEqual({ took: [s.id], skipped: ['gone'] })
    const left = await list(alice.key)
    expect(left.suggestions).toEqual([
      expect.objectContaining({ id: notes.id, status: 'stale', canDecide: true }),
    ])
    const again = await json(await api(env, alice.key, 'GET', '/api/sites/team/pull?suggestions=1'))
    expect(again).toMatchObject({ suggestions: [], staleSuggestions: [notes.id] })
  })

  it('keeps a Path’s suggestions to the Path, apart from the site’s', async () => {
    const { env, alice, bob, setSuggest, list } = await world()
    await setSuggest('people', [BOB])
    await deploy(env, alice.key, 'team', [file('docs/index.html', '<body><p>Doc</p></body>')], {
      path: 'docs',
    })
    const path = await env.store.getPath((await env.store.findSite('team'))?.id as string, 'docs')
    const made = await json(
      await suggest(env, bob.key, {
        file: 'docs/index.html',
        chain: [['p', 1]],
        kind: 'inner',
        table: false,
        beforeHash: await hash('Doc'),
        after: 'Docs',
        versionId: path?.currentVersionId,
      })
    )
    expect(made).toMatchObject({ pathFolder: 'docs', path: '/docs/' })
    const pathList = await json(
      await api(env, alice.key, 'GET', '/api/sites/team/suggestions?path=docs')
    )
    expect(pathList.suggestions.map((x: { id: string }) => x.id)).toEqual([made.id])
    const whole = await list(alice.key)
    expect(whole.suggestions.map((x: { id: string }) => x.id)).toEqual([made.id])
    // the review page suggests and publishes on each target's own version, not the site's
    const site = await env.store.findSite('team')
    expect(whole.targets).toContainEqual({ versionId: site?.currentVersionId })
    expect(whole.targets).toContainEqual({
      pathFolder: 'docs',
      versionId: path?.currentVersionId,
    })
    expect(targetForFile(whole, 'docs/index.html')?.versionId).toBe(path?.currentVersionId)
    expect(targetForFile(whole, 'index.html')?.versionId).toBe(site?.currentVersionId)
    const res = await json(
      await api(env, alice.key, 'POST', '/api/sites/team/suggestions/publish', {
        ids: [made.id],
        base: path?.currentVersionId,
      })
    )
    expect(res).toMatchObject({ took: [made.id] })
    expect(res.url).toMatch(/\/docs\/$/)
    const now = await env.store.getPath(path?.siteId as string, 'docs')
    expect(now?.currentVersionId).toBe(res.versionId)
  })
})

describe('the suggestions_off hint', () => {
  it('comes with an html publish nobody can suggest edits to, for whoever could change that', async () => {
    const { env, alice, first, setSuggest } = await world()
    expect(first.hints).toEqual([
      expect.objectContaining({ code: 'suggestions_off', url: expect.stringContaining('team') }),
    ])
    expect(first.hints[0].message).toMatch(/^If you want people to suggest edits/)
    await setSuggest('everyone')
    const next = await deploy(env, alice.key, 'team', [file('index.html', '<p>v2</p>')])
    expect(next.hints).toBeUndefined()
    const css = await deploy(env, alice.key, 'plain', [file('style.css', 'p{}', 'text/css')])
    expect(css.hints).toBeUndefined()
  })

  it('is left out for a client from before it, which reads only the first hint codes', async () => {
    const { env, alice } = await world()
    const page = file('index.html', '<p>older client</p>')
    const old = { 'x-fling-hints': '' }
    const staged = await json(
      await api(
        env,
        alice.key,
        'POST',
        '/api/sites/elder/deploys',
        { manifest: { files: [page.meta] } },
        old
      )
    )
    await upload(env, staged.uploads, [page])
    const done = await json(
      await api(
        env,
        alice.key,
        'POST',
        `/api/sites/elder/deploys/${staged.versionId}/finalize`,
        undefined,
        old
      )
    )
    expect(done.status).toBe('live')
    expect(done.hints).toBeUndefined()
  })
})
