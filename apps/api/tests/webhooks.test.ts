/**
 * Webhooks' emit (webhooks/emit.ts): each action queues the right event for the site's webhooks,
 * with the Path it happened in, the message frozen as it was; a retried request queues it once;
 * nothing is queued while an admin impersonates the actor, nor read at all while the instance has
 * webhooks off.
 */
import { blockInFile, hash } from '@fling/doc/html'
import { type FormsConfigInput, type WebhookEvent, WebhookEventSchema } from '@fling/shared'
import { describe, expect, it, vi } from 'vitest'
import { minuteOf, type SiteRecord, type WebhookRecord } from '../src/store/types.ts'
import { emitWebhook, webhookEventId } from '../src/webhooks/emit.ts'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const BOSS = 'boss@example.test'

type F = ReturnType<typeof file>

const PAGE = '<!doctype html><body><p>Home</p></body>'
const WEEK = '<!doctype html><body><p>Week one</p><p>Week two</p></body>'

const FORMS: FormsConfigInput = {
  title: 'Labels',
  forms: [
    {
      id: 'label',
      title: 'Label this page',
      kind: 'page',
      schema: {
        type: 'object',
        required: ['verdict'],
        properties: { verdict: { enum: ['pass', 'fail'] } },
      },
    },
  ],
}

async function deploy(env: Env, key: string, files: F[], extra: object = {}) {
  const res = await api(env, key, 'POST', '/api/sites/team/deploys', {
    manifest: { files: files.map(f => f.meta) },
    ...extra,
  })
  const body = await json(res)
  expect(body).toMatchObject({ status: 'upload' })
  await upload(env, body.uploads, files)
  const done = await api(env, key, 'POST', `/api/sites/team/deploys/${body.versionId}/finalize`)
  expect(done.status).toBe(200)
  return (await json(done)).versionId as string
}

function webhook(site: SiteRecord, overrides: Partial<WebhookRecord> = {}): WebhookRecord {
  return {
    siteId: site.id,
    id: 'w1',
    url: 'https://hooks.example.test/fling',
    secret: 'sealed',
    events: '*',
    active: true,
    failures: 0,
    createdBy: ALICE,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * Alice owns `team` (members, suggestions from everyone, a page form) with the Path `wk44`, and a
 * webhook `w1` that hears of everything, added after both were published.
 */
async function world(overrides = {}) {
  const env = setup({ webhooks: true, adminEmails: [BOSS], ...overrides })
  const alice = await createUser(env, ALICE)
  const bob = await createUser(env, BOB)
  const v1 = await deploy(env, alice.key, [file('index.html', PAGE)], {
    access: 'members',
    forms: FORMS,
  })
  await api(env, alice.key, 'PATCH', '/api/sites/team', { suggest: { level: 'everyone' } })
  const week = await deploy(env, alice.key, [file('wk44/index.html', WEEK)], { path: 'wk44' })
  const site = (await env.store.findSite('team')) as SiteRecord
  await env.store.putWebhook(webhook(site), null)
  /** The messages queued for `webhookId` in the current minute, oldest first. */
  const queued = async (webhookId = 'w1'): Promise<WebhookEvent[]> =>
    (await env.store.listDueWebhookDeliveries(minuteOf(env.deps.clock.now())))
      .filter(d => d.webhookId === webhookId)
      .map(d => WebhookEventSchema.parse(JSON.parse(d.body)))
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  const ofType = async (type: WebhookEvent['type']) => (await queued()).filter(e => e.type === type)
  return { env, alice, bob, site, v1, week, queued, ofType }
}

const comment = (env: Env, key: string, body: object) =>
  api(env, key, 'POST', '/api/sites/team/comments', body)

/** A suggestion to paragraph `n` of the Path's page, as the review shell sends it. */
async function weekSuggestion(versionId: string, n: number, after: string) {
  const before = blockInFile(WEEK, [['p', n]], 'inner') as string
  return {
    file: 'wk44/index.html',
    chain: [['p', n]],
    kind: 'inner',
    table: false,
    beforeHash: await hash(before),
    after,
    versionId,
  }
}

describe('what each action emits', () => {
  it('a comment: comment.created, with the Path its page is in, or null at the root', async () => {
    const { env, bob, ofType } = await world()
    const root = await json(await comment(env, bob.key, { body: 'Nice', path: '/' }))
    env.advance(1000)
    const onPath = await json(await comment(env, bob.key, { body: 'This week?', path: '/wk44/' }))
    env.advance(1000)
    const reply = await json(
      await comment(env, bob.key, { body: 'Yes', parentId: onPath.id, path: '/' })
    )
    const events = await ofType('comment.created')
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({
      type: 'comment.created',
      site: { name: 'team', url: 'https://team.fling.test/' },
      path: null,
      page: '/',
      actor: { kind: 'user', email: BOB, name: 'Alice' },
      data: {
        commentId: root.id,
        threadId: root.id,
        body: 'Nice',
        url: 'https://team.fling.test/',
      },
    })
    expect(events[0]?.id).toMatch(/^evt_[0-9a-f]{32}$/)
    expect(events[1]).toMatchObject({
      path: 'wk44',
      page: '/wk44/',
      data: { commentId: onPath.id, url: 'https://team.fling.test/wk44/' },
    })
    expect(events[2]).toMatchObject({
      path: 'wk44',
      data: { commentId: reply.id, threadId: onPath.id },
    })
  })

  it('a response: response.created, then response.updated each time it is answered again', async () => {
    const { env, bob, ofType, queued } = await world()
    const answer = (verdict: string) =>
      comment(env, bob.key, { path: '/wk44/', response: { formId: 'label', data: { verdict } } })
    const first = await json(await answer('pass'))
    expect((await queued()).map(e => e.type)).toEqual(['response.created'])
    expect((await ofType('response.created'))[0]).toMatchObject({
      path: 'wk44',
      page: '/wk44/',
      data: { formId: 'label', responseId: first.id, answers: { verdict: 'pass' } },
    })
    env.advance(1000)
    await answer('fail')
    env.advance(1000)
    await answer('pass')
    const updates = await ofType('response.updated')
    expect(updates.map(e => e.data)).toEqual([
      expect.objectContaining({ responseId: first.id, answers: { verdict: 'fail' } }),
      expect.objectContaining({ responseId: first.id, answers: { verdict: 'pass' } }),
    ])
    expect(new Set(updates.map(e => e.id)).size).toBe(2)
  })

  it('resolving a thread: comment.resolved, once; reopening tells no one', async () => {
    const { env, alice, bob, ofType } = await world()
    const thread = await json(await comment(env, bob.key, { body: 'Typo', path: '/wk44/' }))
    const resolve = (resolved: boolean) =>
      api(env, alice.key, 'PATCH', `/api/sites/team/comments/${thread.id}`, { resolved })
    expect((await resolve(true)).status).toBe(200)
    env.advance(1000)
    await resolve(true)
    await resolve(false)
    const events = await ofType('comment.resolved')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      path: 'wk44',
      actor: { kind: 'user', email: ALICE },
      data: { commentId: thread.id, url: 'https://team.fling.test/wk44/' },
    })
  })

  it('suggestions: created, removed by their author, rejected, and taken in by a publish', async () => {
    const { env, alice, bob, week, ofType } = await world()
    const suggest = async (n: number, after: string) => {
      const res = await api(
        env,
        bob.key,
        'POST',
        '/api/sites/team/suggestions',
        await weekSuggestion(week, n, after)
      )
      expect(res.status).toBe(201)
      return (await json(res)).id as string
    }
    const dropped = await suggest(1, 'Week 1')
    expect((await ofType('suggestion.created'))[0]).toMatchObject({
      path: 'wk44',
      page: '/wk44/',
      actor: { kind: 'user', email: BOB },
      data: {
        suggestionId: dropped,
        file: 'wk44/index.html',
        block: 'p:1',
        before: 'Week one',
        after: 'Week 1',
        versionId: week,
      },
    })
    await api(env, bob.key, 'DELETE', `/api/sites/team/suggestions/${dropped}`)
    const rejected = await suggest(1, 'Week I')
    await api(env, alice.key, 'DELETE', `/api/sites/team/suggestions/${rejected}`)
    const taken = await suggest(2, 'Week 2')
    const published = await api(env, alice.key, 'POST', '/api/sites/team/suggestions/publish', {
      ids: [taken],
      base: week,
    })
    expect(published.status).toBe(200)
    const live = (await json(published)).versionId as string

    expect((await ofType('suggestion.removed')).map(e => [e.actor, e.data])).toEqual([
      [expect.objectContaining({ email: BOB }), { suggestionId: dropped, author: BOB }],
    ])
    expect((await ofType('suggestion.rejected')).map(e => [e.actor, e.data])).toEqual([
      [expect.objectContaining({ email: ALICE }), { suggestionId: rejected, author: BOB }],
    ])
    expect(await ofType('suggestion.taken')).toEqual([
      expect.objectContaining({
        path: 'wk44',
        page: '/wk44/',
        actor: expect.objectContaining({ email: ALICE }),
        data: {
          suggestionId: taken,
          author: BOB,
          file: 'wk44/index.html',
          block: 'p:2',
          versionId: live,
        },
      }),
    ])
    expect(await ofType('version.live')).toEqual([
      expect.objectContaining({
        path: 'wk44',
        page: null,
        data: { versionId: live, cause: 'publish', previousVersionId: week },
      }),
    ])
  })

  it('a publish and a rollback: version.live, with its cause, the Path or null', async () => {
    const { env, alice, v1, ofType } = await world()
    const v2 = await deploy(env, alice.key, [file('index.html', '<p>v2</p>')])
    env.advance(1000)
    const back = await api(env, alice.key, 'POST', '/api/sites/team/current', { versionId: v1 })
    expect(back.status).toBe(200)
    env.advance(1000)
    await api(env, alice.key, 'POST', '/api/sites/team/current', { versionId: v2 })
    env.advance(1000)
    // Back to v1 a second time: an event of its own.
    await api(env, alice.key, 'POST', '/api/sites/team/current', { versionId: v1 })
    expect((await ofType('version.live')).map(e => [e.path, e.data])).toEqual([
      [null, { versionId: v2, cause: 'publish', previousVersionId: v1 }],
      [null, { versionId: v1, cause: 'rollback', previousVersionId: v2 }],
      [null, { versionId: v2, cause: 'rollback', previousVersionId: v1 }],
      [null, { versionId: v1, cause: 'rollback', previousVersionId: v2 }],
    ])
  })
})

describe('which webhooks hear of it', () => {
  it('each active webhook that subscribes, one delivery each, the same frozen message', async () => {
    const { env, bob, site, queued } = await world()
    await env.store.putWebhook(webhook(site, { id: 'w2', events: ['comment.created'] }), null)
    await env.store.putWebhook(webhook(site, { id: 'w3', events: ['version.live'] }), null)
    await env.store.putWebhook(webhook(site, { id: 'w4', active: false }), null)
    const made = await json(await comment(env, bob.key, { body: 'Hello', path: '/' }))
    const due = await env.store.listDueWebhookDeliveries(minuteOf(env.deps.clock.now()))
    expect(due.map(d => d.webhookId).sort()).toEqual(['w1', 'w2'])
    expect(due[0]?.body).toBe(due[1]?.body)
    // Frozen: changing the comment afterwards leaves the message as it was.
    await api(env, bob.key, 'PATCH', `/api/sites/team/comments/${made.id}`, {
      body: 'Hello again',
    })
    expect((await queued())[0]?.data).toMatchObject({ body: 'Hello' })
  })

  it('a retried request queues the event once, even in a later minute', async () => {
    const { env, site } = await world()
    const event = {
      type: 'comment.created' as const,
      cause: `${site.id}:c1`,
      actor: BOB,
      place: { page: '/' },
      data: { commentId: 'c1', threadId: 'c1', body: 'Hi', url: 'https://team.fling.test/' },
    }
    await emitWebhook(env.deps, site, event)
    await emitWebhook(env.deps, site, event)
    const minute = minuteOf(env.deps.clock.now())
    env.advance(120_000)
    await emitWebhook(env.deps, site, event)
    expect((await env.store.listDueWebhookDeliveries(minute)).map(d => d.eventId)).toEqual([
      webhookEventId('comment.created', `${site.id}:c1`),
    ])
    expect(await env.store.listDueWebhookDeliveries(minuteOf(env.deps.clock.now()))).toEqual([])
  })

  it('nothing while an admin impersonates the actor', async () => {
    const { env, queued } = await world()
    const boss = await createUser(env, BOSS)
    const start = await env.app.request('/api/admin/impersonate', {
      method: 'POST',
      headers: {
        cookie: `__Host-fling_session=${boss.session}`,
        origin: APP_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: BOB }),
    })
    expect(start.status).toBe(200)
    const session = /__Host-fling_session=([^;]+)/.exec(start.headers.get('set-cookie') ?? '')?.[1]
    const res = await env.app.request('/api/sites/team/comments', {
      method: 'POST',
      headers: {
        cookie: `__Host-fling_session=${session}`,
        origin: APP_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ body: 'As Bob', path: '/' }),
    })
    expect(res.status).toBe(201)
    expect(await queued()).toEqual([])
  })

  it('nothing, and nothing read, while the instance has webhooks off', async () => {
    const { env, bob, site, queued } = await world({ webhooks: false })
    await comment(env, bob.key, { body: 'Hello', path: '/wk44/' })
    expect(await queued()).toEqual([])
    const get = vi.spyOn(env.table, 'get')
    const query = vi.spyOn(env.table, 'query')
    await emitWebhook(env.deps, site, {
      type: 'version.live',
      cause: `${site.id}:v`,
      actor: ALICE,
      place: { page: '/wk44/' },
      data: { versionId: 'v', cause: 'publish', previousVersionId: null },
    })
    expect([get.mock.calls.length, query.mock.calls.length]).toEqual([0, 0])
  })

  it('never fails the action: a store error is logged and swallowed', async () => {
    const { env, bob } = await world()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(env.store, 'queueWebhookDeliveries').mockRejectedValue(new Error('down'))
    const res = await comment(env, bob.key, { body: 'Still here', path: '/' })
    expect(res.status).toBe(201)
    expect(error.mock.calls.some(([line]) => String(line).includes('webhook emit failed'))).toBe(
      true
    )
    error.mockRestore()
  })
})
