/**
 * Suggested edits: who can suggest (PATCH { suggest }, its checks and how the site reports it),
 * the `suggestEdits` capability, the fold of a target's suggestions log (the latest to a block
 * wins, tables and their cells, replaced, dropped, rejected and taken, and compaction keeping
 * the fold), and each version's credit.
 */
import { hash } from '@fling/doc/html'
import { describe, expect, it } from 'vitest'
import type { DocLogEntry } from '../src/doc-log/types.ts'
import { can } from '../src/policy.ts'
import { siteActor } from '../src/sites.ts'
import {
  appendSuggestions,
  compactSuggestions,
  creditOf,
  foldSuggestions,
  keepSuggestions,
  readSuggestions,
  readVersionSuggestions,
  type SuggestedBody,
  type SuggestionEntry,
  staleSuggestions,
  suggestionsDoc,
  writeVersionSuggestions,
} from '../src/suggestions.ts'
import { api, createUser, file, json, setup, upload } from './helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const CAROL = 'carol@example.test'

/** Alice owns `team` (members-level, live); Bob and Carol are members. */
async function world(overrides = {}) {
  const env = setup(overrides)
  const alice = await createUser(env, ALICE)
  const bob = await createUser(env, BOB)
  const carol = await createUser(env, CAROL)
  const files = [file('index.html', '<p>hi</p>')]
  const res = await api(env, alice.key, 'POST', '/api/sites/team/deploys', {
    manifest: { files: files.map(f => f.meta) },
    access: 'members',
  })
  const body = await json(res)
  await upload(env, body.uploads, files)
  await api(env, alice.key, 'POST', `/api/sites/team/deploys/${body.versionId}/finalize`)
  const patch = (key: string, payload: object) => api(env, key, 'PATCH', '/api/sites/team', payload)
  return { env, alice, bob, carol, patch }
}

describe('PATCH /api/sites/:name { suggest }', () => {
  it('starts at nobody, and sets and reports people and groups by slug', async () => {
    const { env, alice, patch } = await world()
    const detail = await json(await api(env, alice.key, 'GET', '/api/sites/team'))
    expect(detail.suggest).toEqual({ level: 'off', emails: [], groups: [] })
    await api(env, alice.key, 'POST', '/api/groups', {
      slug: 'design',
      name: 'Design',
      members: [CAROL],
    })
    const res = await patch(alice.key, {
      suggest: { level: 'people', emails: [' Bob@Example.test '], groups: ['design'] },
    })
    expect(res.status).toBe(200)
    const site = await json(res)
    expect(site.suggest).toEqual({
      level: 'people',
      emails: [{ email: BOB, known: true }],
      groups: [{ slug: 'design', name: 'Design', size: 1 }],
    })
    expect((await json(await api(env, alice.key, 'GET', '/api/sites/team'))).suggest).toEqual(
      site.suggest
    )
  })

  it('lets those it names suggest, by address or through a group (their groups loaded)', async () => {
    const { env, alice, patch } = await world()
    await api(env, alice.key, 'POST', '/api/groups', {
      slug: 'design',
      name: 'Design',
      members: [CAROL],
    })
    await patch(alice.key, { suggest: { level: 'people', groups: ['design'] } })
    const site = await env.store.findSite('team')
    if (!site) throw new Error('no site')
    const as = async (email: string) => {
      const user = await env.store.getUser(email)
      if (!user) throw new Error(`no user ${email}`)
      return can(await siteActor(env.deps, user, site), 'site.suggest', site)
    }
    expect(await as(CAROL)).toBe(true)
    expect(await as(BOB)).toBe(false)
    expect(await as(ALICE)).toBe(true)
  })

  it('refuses names with off or everyone, non-members and unknown groups', async () => {
    const { alice, patch } = await world()
    const named = await patch(alice.key, { suggest: { level: 'everyone', emails: [BOB] } })
    expect(named.status).toBe(400)
    const outside = await patch(alice.key, {
      suggest: { level: 'people', emails: ['someone@outside.test'] },
    })
    expect((await json(outside)).error.code).toBe('email_not_allowed')
    const unknown = await patch(alice.key, { suggest: { level: 'people', groups: ['nope'] } })
    expect((await json(unknown)).error.code).toBe('unknown_group')
    expect((await patch(alice.key, { suggest: { level: 'everyone' } })).status).toBe(200)
  })

  it('is the owners’ to set: a publisher or a member gets the 404 a stranger gets', async () => {
    const { alice, bob, carol, patch } = await world()
    await patch(alice.key, { publishers: { emails: [BOB] } })
    expect((await patch(bob.key, { suggest: { level: 'everyone' } })).status).toBe(404)
    expect((await patch(carol.key, { suggest: { level: 'everyone' } })).status).toBe(404)
  })

  it('is refused, and not reported, where the instance has suggested edits off', async () => {
    for (const off of [{ suggestions: false }, { comments: false }]) {
      const { env, alice, patch } = await world(off)
      const res = await patch(alice.key, { suggest: { level: 'everyone' } })
      expect((await json(res)).error.code).toBe('suggestions_off')
      expect((await json(await api(env, alice.key, 'GET', '/api/sites/team'))).suggest).toBe(
        undefined
      )
      const meta = await json(await env.app.request('/.well-known/fling'))
      expect(meta.capabilities.suggestEdits).toBe(false)
    }
    const { env } = await world()
    const meta = await json(await env.app.request('/.well-known/fling'))
    expect(meta.capabilities.suggestEdits).toBe(true)
  })
})

// --- the fold ---

let seq = 0
const at = (n: number) => `2026-12-19T10:00:${String(n).padStart(2, '0')}.000Z`
const log = (who: string, e: SuggestionEntry): DocLogEntry => {
  seq++
  return { seq, at: at(seq % 60), who, kind: e.kind, body: e.body }
}
const suggested = (
  id: string,
  blockKey: string,
  extra: Partial<SuggestedBody> = {}
): SuggestionEntry => ({
  kind: 'suggested',
  body: {
    id,
    file: 'index.html',
    chain: [['p', 1]],
    blockKey,
    kind: 'inner',
    table: false,
    beforeHash: 'h0',
    after: `<b>${id}</b>`,
    beforeText: 'before',
    afterText: id,
    ...extra,
  },
})
const ids = (list: { id: string }[]) => list.map(s => s.id)

describe('foldSuggestions', () => {
  it('keeps the latest suggestion to a block; someone else’s earlier one is replaced', () => {
    seq = 0
    const fold = foldSuggestions([
      log(BOB, suggested('s1', 'p0')),
      log(CAROL, suggested('s2', 'p0')),
      log(BOB, suggested('s3', 'p1')),
      log(BOB, suggested('s4', 'p0', { file: 'other.html' })),
    ])
    expect(ids(fold.open)).toEqual(['s2', 's3', 's4'])
    expect(fold.replaced).toMatchObject([
      { id: 's1', by: BOB, status: 'replaced', replacedBy: { id: 's2', by: CAROL } },
    ])
  })

  it('replaces one’s own earlier suggestion quietly', () => {
    seq = 0
    const fold = foldSuggestions([log(BOB, suggested('s1', 'p0')), log(BOB, suggested('s2', 'p0'))])
    expect(ids(fold.open)).toEqual(['s2'])
    expect(fold.replaced).toEqual([])
  })

  it('makes a table the unit for its cells, and a cell after it replaces the table’s', () => {
    seq = 0
    const fold = foldSuggestions([
      log(BOB, suggested('cell', 't0>tr:1>td:2')),
      log(CAROL, suggested('table', 't0', { table: true, kind: 'outer' })),
      log(BOB, suggested('sibling', 't01')),
    ])
    expect(ids(fold.open)).toEqual(['table', 'sibling'])
    expect(ids(fold.replaced)).toEqual(['cell'])
    const after = foldSuggestions([
      ...[
        log(BOB, suggested('cell', 't0>tr:1>td:2')),
        log(CAROL, suggested('table', 't0', { table: true, kind: 'outer' })),
      ],
      log(BOB, suggested('cell2', 't0>tr:0>td:0')),
    ])
    expect(ids(after.open)).toEqual(['cell2'])
    expect(ids(after.replaced)).toEqual(['cell', 'table'])
  })

  it('drops only the author’s own; rejected are kept until the next version; taken leave', () => {
    seq = 0
    const fold = foldSuggestions([
      log(BOB, suggested('s1', 'p0')),
      log(CAROL, suggested('s2', 'p1')),
      log(BOB, suggested('s3', 'p2')),
      log(CAROL, { kind: 'dropped', body: { id: 's1' } }),
      log(CAROL, { kind: 'dropped', body: { id: 's2' } }),
      log(ALICE, { kind: 'rejected', body: { id: 's3', by: ALICE } }),
      log(BOB, { kind: 'dropped', body: { id: 's3' } }),
    ])
    expect(ids(fold.open)).toEqual(['s1'])
    expect(fold.rejected).toMatchObject([{ id: 's3', decidedBy: ALICE, status: 'rejected' }])
    const taken = foldSuggestions([
      ...[
        log(BOB, suggested('s1', 'p0')),
        log(BOB, suggested('s3', 'p2')),
        log(ALICE, { kind: 'rejected', body: { id: 's3', by: ALICE } }),
      ],
      log(ALICE, { kind: 'taken', body: { ids: ['s1'], versionId: 'v2', by: ALICE } }),
    ])
    expect(taken).toEqual({ open: [], replaced: [], rejected: [] })
  })

  it('keeps a replaced one for its author until they drop it, whatever happens to its replacer', () => {
    seq = 0
    const entries = [
      log(BOB, suggested('s1', 'p0')),
      log(CAROL, suggested('s2', 'p0')),
      log(ALICE, { kind: 'taken', body: { ids: ['s2'], versionId: 'v2', by: ALICE } }),
    ]
    expect(ids(foldSuggestions(entries).replaced)).toEqual(['s1'])
    const dropped = [...entries, log(BOB, { kind: 'dropped', body: { id: 's1' } })]
    expect(foldSuggestions(dropped).replaced).toEqual([])
  })

  it('ignores entries it can’t read and suggestions made twice', () => {
    seq = 0
    const fold = foldSuggestions([
      log(BOB, suggested('s1', 'p0')),
      { seq: 99, at: at(1), who: BOB, kind: 'suggested', body: { id: 'bad' } },
      { seq: 100, at: at(1), who: BOB, kind: 'unknown', body: null },
      log(CAROL, suggested('s1', 'p1')),
    ])
    expect(fold.open).toMatchObject([{ id: 's1', by: BOB, blockKey: 'p0' }])
  })

  it('compaction keeps exactly what the fold needs', () => {
    // A seeded run of random entries: the fold of what keepSuggestions keeps is the fold of all.
    let state = 7
    const rand = (n: number) => {
      state = (state * 1103515245 + 12345) % 2 ** 31
      return state % n
    }
    const people = [ALICE, BOB, CAROL]
    for (let run = 0; run < 50; run++) {
      seq = 0
      const entries: DocLogEntry[] = []
      const made: string[] = []
      for (let i = 0; i < 40; i++) {
        const who = people[rand(3)] as string
        const pick = () => made[rand(made.length)] ?? 'none'
        const r = rand(10)
        if (r < 5 || made.length === 0) {
          const id = `s${i}`
          made.push(id)
          const table = rand(4) === 0
          const key = table ? `t${rand(2)}` : rand(2) ? `t${rand(2)}>td:${rand(2)}` : `p${rand(3)}`
          entries.push(log(who, suggested(id, key, { table })))
        } else if (r < 7) entries.push(log(who, { kind: 'dropped', body: { id: pick() } }))
        else if (r < 9) entries.push(log(who, { kind: 'rejected', body: { id: pick(), by: who } }))
        else {
          entries.push(
            log(who, {
              kind: 'taken',
              body: { ids: [pick(), pick()], versionId: `v${i}`, by: who },
            })
          )
        }
      }
      const kept = keepSuggestions(entries)
      expect(foldSuggestions(kept)).toEqual(foldSuggestions(entries))
      expect(foldSuggestions(keepSuggestions(kept))).toEqual(foldSuggestions(entries))
    }
  })
})

describe('suggestions in the DocLog', () => {
  it('appends, reads and compacts a target’s suggestions, the site’s and a Path’s apart', async () => {
    const env = setup()
    const doc = suggestionsDoc('site1')
    const pathDoc = suggestionsDoc('path1')
    expect(pathDoc).toBe('suggest/path1')
    const now = at(0)
    await appendSuggestions(env.deps.docLog, doc, BOB, now, [suggested('s1', 'p0')])
    await appendSuggestions(env.deps.docLog, doc, CAROL, now, [suggested('s2', 'p0')])
    await appendSuggestions(env.deps.docLog, pathDoc, BOB, now, [suggested('s3', 'p0')])
    await appendSuggestions(env.deps.docLog, doc, BOB, now, [
      { kind: 'dropped', body: { id: 's1' } },
    ])
    const before = await readSuggestions(env.deps.docLog, doc)
    expect(ids(before.open)).toEqual(['s2'])
    expect(before.replaced).toEqual([])
    expect(await compactSuggestions(env.deps.docLog, doc)).toMatchObject({ kept: 1, dropped: 2 })
    expect(await readSuggestions(env.deps.docLog, doc)).toEqual(before)
    expect(ids((await readSuggestions(env.deps.docLog, pathDoc)).open)).toEqual(['s3'])
  })

  it('marks a suggestion stale when its block is gone or has changed', async () => {
    seq = 0
    const source = '<body><p>one</p><p>two, changed</p></body>'
    const { open } = foldSuggestions([
      log(BOB, suggested('same', 'p0', { beforeHash: await hash('one') })),
      log(BOB, suggested('changed', 'p1', { chain: [['p', 2]], beforeHash: await hash('two') })),
      log(BOB, suggested('gone', 'p2', { chain: [['p', 3]], beforeHash: await hash('three') })),
      log(BOB, suggested('no-file', 'p0', { file: 'gone.html' })),
    ])
    const stale = await staleSuggestions(open, async file =>
      file === 'index.html' ? source : null
    )
    expect([...stale].sort()).toEqual(['changed', 'gone', 'no-file'])
  })
})

describe('a version’s credit', () => {
  it('is kept beside the version, and only when there is something to credit', async () => {
    const env = setup()
    seq = 0
    const { open } = foldSuggestions([log(BOB, suggested('s1', 'p0'))])
    const s = open[0]
    if (!s) throw new Error('no suggestion')
    expect(await readVersionSuggestions(env.blobs, 'site1', 'v1')).toBeNull()
    await writeVersionSuggestions(env.blobs, 'site1', 'v1', { took: [], rejected: [] })
    expect(await readVersionSuggestions(env.blobs, 'site1', 'v1')).toBeNull()
    const credit = { took: [creditOf(s, ALICE, at(5))], rejected: [] }
    await writeVersionSuggestions(env.blobs, 'site1', 'v2', credit)
    expect(await readVersionSuggestions(env.blobs, 'site1', 'v2')).toEqual(credit)
    expect(credit.took[0]).toEqual({
      id: 's1',
      file: 'index.html',
      by: BOB,
      at: s.at,
      beforeText: 'before',
      afterText: 's1',
      decidedBy: ALICE,
      decidedAt: at(5),
    })
  })
})
