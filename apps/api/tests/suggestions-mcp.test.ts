/**
 * Suggested edits on the remote MCP server: the `suggestions_off` hint on a publish,
 * fling_set_suggestions, fling_suggestions_list, fling_suggestion_reject, and taking them in
 * inline (fling_read_files splices them, fling_publish on that base names them).
 */
import { hash } from '@fling/doc/html'
import { beforeEach, describe, expect, it } from 'vitest'
import { api, createUser, type Env, json, setup } from './helpers.ts'
import { callTool, connect } from './oauth-helpers.ts'

const BOB = 'bob@example.test'
const PAGE = '<!doctype html><html><body><h1>Title</h1><p>Hello world</p></body></html>'

let env: Env
let bearer: string

beforeEach(async () => {
  env = setup()
  bearer = (await connect(env)).accessToken
})

const tool = async (name: string, args: object) => {
  const r = await callTool(env, bearer, name, args)
  expect(r.isError, r.content[0]?.text).toBeFalsy()
  return r
}

/** Bob suggests a new paragraph on the version being served. */
async function bobSuggests(key: string, after: string, before = 'Hello world') {
  const versionId = (await env.store.findSite('team'))?.currentVersionId
  const res = await api(env, key, 'POST', '/api/sites/team/suggestions', {
    file: 'index.html',
    chain: [['p', 1]],
    kind: 'inner',
    beforeHash: await hash(before),
    after,
    versionId,
  })
  expect(res.status).toBe(201)
  return json(res)
}

describe('suggested edits over MCP', () => {
  it('hints, sets who can, lists, rejects, and takes them in inline', async () => {
    const published = await tool('fling_publish', {
      name: 'team',
      files: [{ path: 'index.html', content: PAGE }],
      access: 'members',
    })
    expect(published.structuredContent.hints).toEqual([
      expect.objectContaining({ code: 'suggestions_off' }),
    ])
    const bob = await createUser(env, BOB)
    const set = await tool('fling_set_suggestions', {
      name: 'team',
      level: 'people',
      emails: [BOB],
    })
    expect(set.content[0]?.text).toContain('1 person can suggest edits')

    const first = await bobSuggests(bob.key, 'Hello <b>there</b>')
    const listed = await tool('fling_suggestions_list', { name: 'team' })
    expect(listed.content[0]?.text).toContain(`- ${first.id} [open] / by`)
    const read = await tool('fling_read_files', { name: 'team' })
    expect(read.structuredContent.suggestions.took.map((s: { id: string }) => s.id)).toEqual([
      first.id,
    ])
    const spliced = read.structuredContent.files.find(
      (f: { path: string }) => f.path === 'index.html'
    )
    expect(spliced.content).toBe(PAGE.replace('Hello world', 'Hello <b>there</b>'))
    const plain = await tool('fling_read_files', { name: 'team', suggestions: false })
    expect(plain.structuredContent.suggestions).toBeUndefined()

    const took = await tool('fling_publish', {
      name: 'team',
      base: read.structuredContent.versionId,
      files: [{ path: 'index.html', content: spliced.content }],
      suggestions: [first.id],
    })
    expect(took.structuredContent.suggestions).toEqual({ took: [first.id], skipped: [] })

    const second = await bobSuggests(bob.key, 'Bye', 'Hello <b>there</b>')
    const rejected = await tool('fling_suggestion_reject', { name: 'team', id: second.id })
    expect(rejected.structuredContent).toMatchObject({ status: 'rejected' })
    const after = await tool('fling_suggestions_list', { name: 'team' })
    expect(after.structuredContent.suggestions).toEqual([
      expect.objectContaining({ id: second.id, status: 'rejected' }),
    ])
  })
})
