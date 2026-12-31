/**
 * Webhooks' emit (webhooks/emit.ts): each action queues the right event for the site's webhooks,
 * with the Path it happened in, the message frozen as it was; a retried request queues it once;
 * nothing is queued while an admin impersonates the actor, nor read at all while the instance has
 * webhooks off.
 *
 * Their delivery (webhooks/drain.ts, sign.ts, url.ts): signed to the Standard Webhooks spec (its
 * reference vector, and verified here as a receiver would), retried with backoff, given up, the
 * webhook turned off after a streak of give-ups, each delivery sent once under its lease, and the
 * URLs a webhook may not call.
 *
 * Their API (webhooks/index.ts): who may do what, the secret only from a browser session, the
 * per-site limit, the capability, and a site's delete, restore and hard delete.
 */
import { createHmac } from 'node:crypto'
import { blockInFile, hash } from '@fling/doc/html'
import {
  type FormsConfigInput,
  WEBHOOKS_PER_SITE_MAX,
  type WebhookEvent,
  WebhookEventSchema,
} from '@fling/shared'
import { describe, expect, it, vi } from 'vitest'
import { deletedKey } from '../src/blobs/types.ts'
import { loadBaseConfig } from '../src/config.ts'
import { buildDeps } from '../src/deps.ts'
import {
  minuteOf,
  type SiteRecord,
  type WebhookDeliveryRecord,
  type WebhookRecord,
} from '../src/store/types.ts'
import {
  drainWebhooks,
  WEBHOOK_DISABLE_AFTER,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_MINUTES,
} from '../src/webhooks/drain.ts'
import { emitWebhook, messagePage, queueWebhookTest, webhookEventId } from '../src/webhooks/emit.ts'
import {
  newWebhookSecret,
  openWebhookSecret,
  sealWebhookSecret,
  signWebhook,
} from '../src/webhooks/sign.ts'
import { isPrivateAddress, webhookUrlProblem } from '../src/webhooks/url.ts'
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
      page: '',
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
      page: 'wk44',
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
      page: 'wk44',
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
      data: { commentId: thread.id, body: 'Typo', url: 'https://team.fling.test/wk44/' },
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
      page: 'wk44',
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
        page: 'wk44',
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

describe('a message names its page', () => {
  it('as a path on the site, without its leading or trailing slash', () => {
    expect(['/PAY-412/', '/PAY-412/intro.html', '/', '/notes.html'].map(messagePage)).toEqual([
      'PAY-412',
      'PAY-412/intro.html',
      '',
      'notes.html',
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

// --- delivery --------------------------------------------------------------------------------

interface Received {
  url: string
  headers: Record<string, string>
  body: string
  redirect: RequestRedirect | undefined
}

/**
 * Alice's `team` with webhook `w1` (a real sealed secret) and a receiver standing in for fetch:
 * `answer` says what it answers each request (default 200).
 */
async function receiving(overrides = {}) {
  const env = setup({ webhooks: true, ...overrides })
  const alice = await createUser(env, ALICE)
  await deploy(env, alice.key, [file('index.html', PAGE)])
  const site = (await env.store.findSite('team')) as SiteRecord
  const secret = newWebhookSecret()
  await env.store.putWebhook(
    webhook(site, { secret: sealWebhookSecret(env.deps, site.id, 'w1', secret) }),
    null
  )
  const received: Received[] = []
  const receiver = {
    answer: (_n: number): Response | Promise<Response> => new Response('ok'),
  }
  env.deps.webhookFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    received.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: String(init?.body),
      redirect: init?.redirect,
    })
    return receiver.answer(received.length)
  }) as typeof fetch
  /** Queue one event (`cause` makes its id) for every webhook, due now. */
  const queue = async (cause = 'e1', webhookIds = ['w1']) => {
    const id = webhookEventId('version.live', cause)
    const body = JSON.stringify({ id, type: 'version.live', cause })
    await env.store.queueWebhookDeliveries(
      site.id,
      id,
      webhookIds.map(webhookId => ({
        siteId: site.id,
        webhookId,
        eventId: id,
        type: 'version.live' as const,
        body,
        createdAt: env.deps.clock.now().toISOString(),
      })),
      minuteOf(env.deps.clock.now())
    )
    return { id, body }
  }
  /** Drain as a tick would, until the walk has caught up with the clock. */
  const drain = async () => {
    const total = { sent: 0, retrying: 0, givenUp: 0, dropped: 0, disabled: 0 }
    for (let i = 0; i < 10; i++) {
      const r = await drainWebhooks(env.deps)
      for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += r[k]
      if (r.complete) break
    }
    return total
  }
  /** Move the clock on and drain. */
  const later = async (minutes: number) => {
    env.advance(minutes * 60_000)
    return drain()
  }
  const logs = () => env.store.listWebhookLogs(site.id, 'w1', 50)
  return { env, site, secret, received, receiver, queue, drain, later, logs }
}

describe('signing', () => {
  it('matches the Standard Webhooks reference vector', async () => {
    // The spec's published test secret, joined at run time so secret scanners don't flag a
    // value that guards nothing.
    const specSecret = ['whsec', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'].join('_')
    expect(
      await signWebhook(
        specSecret,
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}'
      )
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  it('makes secrets of 32 random bytes, whsec_ and base64', () => {
    const a = newWebhookSecret()
    expect(a).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/)
    expect(Buffer.from(a.slice(6), 'base64')).toHaveLength(32)
    expect(newWebhookSecret()).not.toBe(a)
  })
})

describe('delivery', () => {
  it('POSTs the frozen message, signed, and a receiver verifies it with the secret', async () => {
    const { env, secret, received, queue, later, logs, site } = await receiving()
    const { id, body } = await queue()
    expect(await later(2)).toMatchObject({ sent: 1, retrying: 0 })
    expect(received).toHaveLength(1)
    const [got] = received as [Received]
    expect(got.url).toBe('https://hooks.example.test/fling')
    expect(got.body).toBe(body)
    expect(got.redirect).toBe('manual')
    expect(got.headers['content-type']).toBe('application/json')
    expect(got.headers['webhook-id']).toBe(id)
    const ts = got.headers['webhook-timestamp'] as string
    expect(Number(ts)).toBe(Math.floor(env.deps.clock.now().getTime() / 1000))
    // As a receiver verifies it: HMAC-SHA256 under the secret's bytes, of id.timestamp.body.
    const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
    const expected = createHmac('sha256', key).update(`${id}.${ts}.${got.body}`).digest('base64')
    expect(got.headers['webhook-signature']).toBe(`v1,${expected}`)
    // Done: gone from the outbox, logged, and the webhook's last delivery recorded.
    expect(await later(1)).toMatchObject({ sent: 0 })
    expect(received).toHaveLength(1)
    expect(await logs()).toEqual([
      expect.objectContaining({ eventId: id, attempt: 1, ok: true, status: 200 }),
    ])
    expect(await env.store.getWebhook(site.id, 'w1')).toMatchObject({
      failures: 0,
      lastDelivery: { ok: true, status: 200 },
    })
  })

  it('retries after 1, 5, 15, 60, 180 and 360 minutes, then gives up', async () => {
    const { env, site, received, receiver, queue, later, logs } = await receiving()
    receiver.answer = n =>
      n === 1
        ? new Response(null, { status: 302, headers: { location: '/x' } })
        : new Response(null, { status: 503 })
    await queue()
    expect(await later(2)).toMatchObject({ retrying: 1 })
    for (const [i, wait] of WEBHOOK_RETRY_MINUTES.entries()) {
      // Not before its time.
      await later(wait - 1)
      expect(received).toHaveLength(i + 1)
      const last = i === WEBHOOK_RETRY_MINUTES.length - 1
      // The walk stays a little behind the clock (outbox.ts LAG_MS).
      expect(await later(3)).toMatchObject(last ? { givenUp: 1 } : { retrying: 1 })
      expect(received).toHaveLength(i + 2)
    }
    expect(received).toHaveLength(WEBHOOK_MAX_ATTEMPTS)
    await later(24 * 60)
    expect(received).toHaveLength(WEBHOOK_MAX_ATTEMPTS)
    const attempts = (await logs()).reverse()
    expect(attempts.map(a => a.attempt)).toEqual(
      Array.from({ length: WEBHOOK_MAX_ATTEMPTS }, (_, i) => i + 1)
    )
    expect(attempts[0]).toMatchObject({ ok: false, status: 302, error: 'redirect' })
    expect(attempts[1]).toMatchObject({ ok: false, status: 503 })
    expect(await env.store.getWebhook(site.id, 'w1')).toMatchObject({
      active: true,
      failures: 1,
      lastDelivery: { ok: false, status: 503 },
    })
  })

  it('a network failure is retried like any other', async () => {
    const { received, receiver, queue, later, logs } = await receiving()
    receiver.answer = n => {
      if (n === 1) throw new TypeError('fetch failed')
      return new Response('ok')
    }
    await queue()
    expect(await later(2)).toMatchObject({ retrying: 1 })
    expect(await later(3)).toMatchObject({ sent: 1 })
    expect(received).toHaveLength(2)
    expect((await logs()).map(l => [l.attempt, l.ok, l.error])).toEqual([
      [2, true, undefined],
      [1, false, 'network'],
    ])
  })

  it(`turns the webhook off after ${WEBHOOK_DISABLE_AFTER} give-ups in a row`, async () => {
    const { env, site, received, receiver, queue, later } = await receiving()
    receiver.answer = () => new Response(null, { status: 500 })
    await env.store.recordWebhookDelivery(
      site.id,
      'w1',
      { at: env.deps.clock.now().toISOString(), ok: false, status: 500 },
      'keep'
    )
    // One give-up short of the streak.
    for (let i = 0; i < WEBHOOK_DISABLE_AFTER - 1; i++) {
      await env.store.recordWebhookDelivery(
        site.id,
        'w1',
        { at: env.deps.clock.now().toISOString(), ok: false, status: 500 },
        'add'
      )
    }
    // A delivery on its last attempt.
    await queue()
    const [due] = await env.store.listDueWebhookDeliveries(minuteOf(env.deps.clock.now()))
    const now = env.deps.clock.now()
    const leased = await env.store.leaseWebhookDelivery(
      due as WebhookDeliveryRecord,
      now.toISOString(),
      new Date(now.getTime() + 60_000).toISOString()
    )
    await env.store.rescheduleWebhookDelivery(
      leased as WebhookDeliveryRecord,
      minuteOf(new Date(now.getTime() + 60_000)),
      WEBHOOK_MAX_ATTEMPTS - 1
    )
    expect(await later(3)).toMatchObject({ givenUp: 1, disabled: 1 })
    expect(await env.store.getWebhook(site.id, 'w1')).toMatchObject({
      active: false,
      disabledReason: 'failing',
      disabledAt: env.deps.clock.now().toISOString(),
      failures: WEBHOOK_DISABLE_AFTER,
    })
    // Off, its deliveries are dropped unsent; a test still goes, so an owner can try it.
    await queue('e2')
    expect(await later(2)).toMatchObject({ dropped: 1, sent: 0 })
    expect(received).toHaveLength(1)
    await queueWebhookTest(env.deps, site, { id: 'w1' }, ALICE)
    // A test is tried once, and its failure adds nothing to the streak.
    expect(await later(2)).toMatchObject({ givenUp: 1, retrying: 0 })
    expect(received).toHaveLength(2)
    expect(JSON.parse(received[1]?.body ?? '{}').type).toBe('webhook.test')
    expect((await env.store.getWebhook(site.id, 'w1'))?.failures).toBe(WEBHOOK_DISABLE_AFTER)
    await later(30)
    expect(received).toHaveLength(2)
  })

  it('a success resets the streak', async () => {
    const { env, site, queue, later } = await receiving()
    await env.store.recordWebhookDelivery(
      site.id,
      'w1',
      { at: env.deps.clock.now().toISOString(), ok: false },
      'add'
    )
    await queue()
    await later(2)
    expect((await env.store.getWebhook(site.id, 'w1'))?.failures).toBe(0)
  })

  it('drops deliveries to a webhook that is gone', async () => {
    const { env, site, received, queue, later } = await receiving()
    await queue()
    await env.store.deleteWebhook(site.id, 'w1')
    expect(await later(2)).toMatchObject({ dropped: 1 })
    expect(received).toEqual([])
    expect(await env.store.listDueWebhookDeliveries(minuteOf(env.deps.clock.now()))).toEqual([])
  })

  it('refuses at send time a URL the instance no longer allows', async () => {
    const { env, site, received, queue, later, logs } = await receiving()
    const w = (await env.store.getWebhook(site.id, 'w1')) as WebhookRecord
    await env.store.putWebhook(
      { ...w, url: 'https://team.fling.test/hook', updatedAt: 'x' },
      w.updatedAt
    )
    await queue()
    expect(await later(2)).toMatchObject({ retrying: 1 })
    expect(received).toEqual([])
    expect((await logs())[0]).toMatchObject({ ok: false, error: 'url_refused' })
  })
})

describe('leases', () => {
  it('overlapping drains send each delivery once', async () => {
    const { env, received, receiver, queue } = await receiving()
    receiver.answer = () => new Promise(r => setTimeout(() => r(new Response('ok')), 20))
    await queue('e1')
    await queue('e2')
    env.advance(120_000)
    const results = await Promise.all([
      drainWebhooks(env.deps),
      drainWebhooks(env.deps),
      drainWebhooks(env.deps),
    ])
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(2)
    expect(received.map(r => r.headers['webhook-id']).sort()).toEqual(
      [webhookEventId('version.live', 'e1'), webhookEventId('version.live', 'e2')].sort()
    )
  })

  it('a delivery another drain holds waits, and holds the cursor, until its lease runs out', async () => {
    const { env, received, queue, drain, later } = await receiving()
    await queue()
    const [due] = await env.store.listDueWebhookDeliveries(minuteOf(env.deps.clock.now()))
    const now = env.deps.clock.now()
    await env.store.leaseWebhookDelivery(
      due as WebhookDeliveryRecord,
      now.toISOString(),
      new Date(now.getTime() + 5 * 60_000).toISOString()
    )
    env.advance(120_000)
    const held = await drainWebhooks(env.deps)
    expect(held).toMatchObject({ sent: 0, complete: false })
    expect(held.cursor === null || held.cursor < (due as WebhookDeliveryRecord).due).toBe(true)
    expect(received).toEqual([])
    await drain()
    expect(received).toEqual([])
    expect(await later(4)).toMatchObject({ sent: 1 })
    expect(received).toHaveLength(1)
  })

  it('a drain whose lease was taken over changes nothing it no longer holds', async () => {
    const { env, site, received, receiver, queue } = await receiving()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await queue()
    env.advance(120_000)
    // While the receiver takes its time, the lease runs out and another drain takes it over.
    receiver.answer = async () => {
      const [due] = await env.store.listDueWebhookDeliveries(
        minuteOf(new Date(env.deps.clock.now().getTime() - 120_000))
      )
      env.advance(6 * 60_000)
      const now = env.deps.clock.now()
      await env.store.leaseWebhookDelivery(
        due as WebhookDeliveryRecord,
        now.toISOString(),
        new Date(now.getTime() + 5 * 60_000).toISOString()
      )
      return new Response('ok')
    }
    await drainWebhooks(env.deps)
    expect(received).toHaveLength(1)
    expect(warn.mock.calls.some(([l]) => String(l).includes('webhook delivery lease lost'))).toBe(
      true
    )
    // The one holding it now still has it.
    const left = await env.store.listDueWebhookDeliveries(
      minuteOf(new Date(env.deps.clock.now().getTime() - 6 * 60_000 - 120_000))
    )
    expect(left).toEqual([expect.objectContaining({ state: 'leased', siteId: site.id })])
    warn.mockRestore()
  })
})

describe('where a webhook may point', () => {
  const config = {
    appOrigin: 'https://fling.test',
    sitesDomain: 'sites.fling.test',
    webhooksAllowPrivate: false,
  }
  it.each([
    ['https://hooks.example.test/fling', null],
    ['https://93.184.216.34/hook', null],
    ['https://[2606:4700::1111]/hook', null],
    ['http://hooks.example.test/fling', 'https://'],
    ['ftp://hooks.example.test/', 'https://'],
    ['not a url', 'not a URL'],
    ['https://user:pass@hooks.example.test/', 'user name or password'],
    ['https://127.0.0.1/', 'private'],
    ['https://0x7f.1/', 'private'],
    ['https://2130706433/', 'private'],
    ['https://10.1.2.3/', 'private'],
    ['https://172.20.0.1/', 'private'],
    ['https://192.168.1.1/', 'private'],
    ['https://100.64.0.1/', 'private'],
    ['https://169.254.169.254/latest/meta-data', 'private'],
    ['https://0.0.0.0/', 'private'],
    ['https://[::1]/', 'private'],
    ['https://[::]/', 'private'],
    ['https://[fc00::1]/', 'private'],
    ['https://[fd00:ec2::254]/', 'private'],
    ['https://[fe80::1]/', 'private'],
    ['https://[::ffff:127.0.0.1]/', 'private'],
    ['https://[::ffff:a9fe:a9fe]/', 'private'],
    ['https://[64:ff9b::10.0.0.1]/', 'private'],
    ['https://localhost/', 'private'],
    ['https://api.localhost/', 'private'],
    ['https://fling.test/api', 'this Fling'],
    ['https://FLING.TEST./api', 'this Fling'],
    ['https://sites.fling.test/', 'this Fling'],
    ['https://team.sites.fling.test/hook', 'this Fling'],
    [`https://hooks.example.test/${'a'.repeat(2048)}`, 'at most'],
  ])('%s', (url, problem) => {
    const said = webhookUrlProblem(config, url)
    if (problem === null) expect(said).toBeNull()
    else expect(said).toContain(problem)
  })

  it('with WEBHOOKS_ALLOW_PRIVATE: http and local receivers, never this Fling', () => {
    const open = { ...config, webhooksAllowPrivate: true }
    expect(webhookUrlProblem(open, 'http://127.0.0.1:9999/hook')).toBeNull()
    expect(webhookUrlProblem(open, 'http://localhost:9999/hook')).toBeNull()
    expect(webhookUrlProblem(open, 'http://team.sites.fling.test/')).toContain('this Fling')
    expect(webhookUrlProblem(open, 'ftp://127.0.0.1/')).toContain('https://')
  })

  it('ignores WEBHOOKS_ALLOW_PRIVATE in production', () => {
    const env = { WEBHOOKS: 'on', WEBHOOKS_ALLOW_PRIVATE: 'on' }
    expect(loadBaseConfig(env).webhooksAllowPrivate).toBe(true)
    expect(
      loadBaseConfig({
        ...env,
        APP_ENV: 'production',
        ALLOWED_EMAIL_DOMAINS: 'example.test',
        STORE_DRIVER: 'memory',
        STORAGE_DRIVER: 'fs',
        KVS_DRIVER: 'memory',
      }).webhooksAllowPrivate
    ).toBe(false)
  })

  it('reads addresses, not names', () => {
    expect(isPrivateAddress('hooks.example.test')).toBe(false)
    expect(isPrivateAddress('8.8.8.8')).toBe(false)
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false)
    expect(isPrivateAddress('fe80::1%eth0')).toBe(true)
    expect(isPrivateAddress('1:2:3:4:5:6:7:8:9')).toBe(false)
  })
})

// --- the API ---------------------------------------------------------------------------------

const SESSION = '__Host-fling_session'
const HOOK = 'https://hooks.example.test/fling'

/** A request from a browser session (the cookie, and the app's origin for a change). */
function browser(env: Env, session: string, method: string, path: string, body?: unknown) {
  return env.app.request(path, {
    method,
    headers: {
      cookie: `${SESSION}=${session}`,
      origin: APP_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** Alice owns `team`; Bob is a member; Boss is an admin. */
async function owners(overrides = {}) {
  const env = setup({ webhooks: true, adminEmails: [BOSS], ...overrides })
  const alice = await createUser(env, ALICE)
  const bob = await createUser(env, BOB)
  const boss = await createUser(env, BOSS)
  await deploy(env, alice.key, [file('index.html', PAGE)])
  const site = (await env.store.findSite('team')) as SiteRecord
  const add = async (url = HOOK, events: unknown = undefined) =>
    api(env, alice.key, 'POST', '/api/sites/team/webhooks', {
      url,
      ...(events === undefined ? {} : { events }),
    })
  return { env, alice, bob, boss, site, add }
}

describe('the webhooks API', () => {
  it('adds a webhook: 201, its settings page for the secret, never the secret', async () => {
    const { env, alice, site, add } = await owners()
    const res = await add(HOOK, ['response.created'])
    expect(res.status).toBe(201)
    const made = await json(res)
    expect(made).toEqual({
      id: expect.any(String),
      url: HOOK,
      events: ['response.created'],
      active: true,
      disabledAt: null,
      createdBy: ALICE,
      createdAt: env.deps.clock.now().toISOString(),
      lastDelivery: null,
      secretUrl: `${APP_ORIGIN}/sites/team/settings#webhook-${made.id}`,
    })
    const stored = (await env.store.getWebhook(site.id, made.id)) as WebhookRecord
    expect(openWebhookSecret(env.deps, site.id, made.id, stored.secret)).toMatch(/^whsec_/)
    const listed = await json(await api(env, alice.key, 'GET', '/api/sites/team/webhooks'))
    expect(listed.webhooks).toEqual([expect.objectContaining({ id: made.id, url: HOOK })])
    expect(JSON.stringify(listed)).not.toContain('whsec_')
    expect(JSON.stringify(listed)).not.toContain(stored.secret)
  })

  it('refuses a URL it may not call: 400 invalid_webhook_url', async () => {
    const { env, alice, add } = await owners()
    for (const url of [
      'http://hooks.example.test/',
      'https://10.0.0.1/',
      'https://team.fling.test/',
    ]) {
      const res = await add(url)
      expect([res.status, (await json(res)).error.code]).toEqual([400, 'invalid_webhook_url'])
    }
    const made = await json(await add())
    const patch = await api(env, alice.key, 'PATCH', `/api/sites/team/webhooks/${made.id}`, {
      url: 'https://169.254.169.254/',
    })
    expect([patch.status, (await json(patch)).error.code]).toEqual([400, 'invalid_webhook_url'])
  })

  it(`allows ${WEBHOOKS_PER_SITE_MAX} webhooks a site: 409 too_many_webhooks after`, async () => {
    const { env, alice, add } = await owners()
    for (let i = 0; i < WEBHOOKS_PER_SITE_MAX; i++)
      expect((await add(`${HOOK}/${i}`)).status).toBe(201)
    const over = await add()
    expect([over.status, (await json(over)).error.code]).toEqual([409, 'too_many_webhooks'])
    const { webhooks } = await json(await api(env, alice.key, 'GET', '/api/sites/team/webhooks'))
    await api(env, alice.key, 'DELETE', `/api/sites/team/webhooks/${webhooks[0].id}`)
    expect((await add()).status).toBe(201)
  })

  it('changes and removes one; turning it back on clears why it went off', async () => {
    const { env, alice, site, add } = await owners()
    const made = await json(await add())
    const w = (await env.store.getWebhook(site.id, made.id)) as WebhookRecord
    await env.store.putWebhook(
      {
        ...w,
        active: false,
        disabledReason: 'failing',
        disabledAt: '2026-01-01T00:00:00.500Z',
        failures: 20,
        updatedAt: '2026-01-01T00:00:00.500Z',
      },
      w.updatedAt
    )
    const on = await api(env, alice.key, 'PATCH', `/api/sites/team/webhooks/${made.id}`, {
      active: true,
      events: ['version.live'],
    })
    expect(on.status).toBe(200)
    const body = await json(on)
    expect(body).toMatchObject({ active: true, events: ['version.live'] })
    expect(body.disabledReason).toBeUndefined()
    expect(body.disabledAt).toBeNull()
    expect((await env.store.getWebhook(site.id, made.id))?.failures).toBe(0)
    const empty = await api(env, alice.key, 'PATCH', `/api/sites/team/webhooks/${made.id}`, {})
    expect(empty.status).toBe(400)
    const del = await api(env, alice.key, 'DELETE', `/api/sites/team/webhooks/${made.id}`)
    expect(del.status).toBe(204)
    for (const [method, path] of [
      ['DELETE', ''],
      ['PATCH', ''],
      ['POST', '/test'],
      ['GET', '/deliveries'],
    ] as const) {
      const res = await api(
        env,
        alice.key,
        method,
        `/api/sites/team/webhooks/${made.id}${path}`,
        method === 'PATCH' ? { active: false } : undefined
      )
      expect([method, path, res.status]).toEqual([method, path, 404])
    }
  })

  it('tests one: 202, a webhook.test message delivered and listed among its deliveries', async () => {
    const { env, alice, add } = await owners()
    const made = await json(await add())
    const sent: string[] = []
    env.deps.webhookFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body))
      return new Response(null, { status: 204 })
    }) as typeof fetch
    const res = await api(env, alice.key, 'POST', `/api/sites/team/webhooks/${made.id}/test`)
    expect(res.status).toBe(202)
    const { eventId } = await json(res)
    env.advance(120_000)
    await drainWebhooks(env.deps)
    expect(sent.map(b => WebhookEventSchema.parse(JSON.parse(b)))).toEqual([
      expect.objectContaining({
        id: eventId,
        type: 'webhook.test',
        path: null,
        page: null,
        actor: { kind: 'user', email: ALICE, name: 'Alice' },
        data: { webhookId: made.id },
      }),
    ])
    const listed = await json(
      await api(env, alice.key, 'GET', `/api/sites/team/webhooks/${made.id}/deliveries`)
    )
    expect(listed.deliveries).toEqual([
      expect.objectContaining({ eventId, type: 'webhook.test', ok: true, status: 204, attempt: 1 }),
    ])
  })

  it('answers 404 with the instance’s webhooks off', async () => {
    const { env, alice } = await owners({ webhooks: false })
    for (const [method, path] of [
      ['GET', ''],
      ['POST', ''],
      ['GET', '/w1/secret'],
      ['POST', '/w1/test'],
    ] as const) {
      const res = await api(
        env,
        alice.key,
        method,
        `/api/sites/team/webhooks${path}`,
        method === 'POST' && path === '' ? { url: HOOK } : undefined
      )
      expect([method, path, res.status]).toEqual([method, path, 404])
    }
  })
})

describe('who may', () => {
  const routes = (id: string) =>
    [
      ['GET', '/api/sites/team/webhooks', undefined],
      ['POST', '/api/sites/team/webhooks', { url: HOOK }],
      ['PATCH', `/api/sites/team/webhooks/${id}`, { active: false }],
      ['POST', `/api/sites/team/webhooks/${id}/test`, undefined],
      ['GET', `/api/sites/team/webhooks/${id}/deliveries`, undefined],
      ['DELETE', `/api/sites/team/webhooks/${id}`, undefined],
    ] as const

  it('a member or an admin’s token: 404 on every route, as for a missing site', async () => {
    const { env, bob, boss, add } = await owners()
    const made = await json(await add())
    for (const key of [bob.key, boss.key]) {
      for (const [method, path, body] of routes(made.id)) {
        const res = await api(env, key, method, path, body)
        expect([method, path, res.status]).toEqual([method, path, 404])
      }
    }
  })

  it('an admin’s browser session manages them, audited, but never reads a secret', async () => {
    const { env, boss, add } = await owners()
    const made = await json(await add())
    for (const [method, path, body] of routes(made.id)) {
      const res = await browser(env, boss.session, method, path, body)
      expect([method, path, res.status < 300]).toEqual([method, path, true])
    }
    const audited = (await env.store.listAuditEntries(50)).filter(
      e => e.action === 'site.change' && e.change === 'site.webhooks'
    )
    expect(audited.length).toBeGreaterThan(0)
    const other = await json(await add())
    const reveal = await browser(
      env,
      boss.session,
      'GET',
      `/api/sites/team/webhooks/${other.id}/secret`
    )
    expect(reveal.status).toBe(404)
    // Rotating is a change an admin may make; the new secret is shown to them once.
    const rotate = await browser(
      env,
      boss.session,
      'POST',
      `/api/sites/team/webhooks/${other.id}/rotate`
    )
    expect(rotate.status).toBe(200)
  })

  it('the secret: revealed and rotated from an owner’s browser session only', async () => {
    const { env, alice, bob, site, add } = await owners()
    const made = await json(await add())
    const secret = `/api/sites/team/webhooks/${made.id}/secret`
    const rotate = `/api/sites/team/webhooks/${made.id}/rotate`
    // An API key (the CLI's `fling login` key is one) is refused, before anything about the site.
    for (const [method, path] of [
      ['GET', secret],
      ['POST', rotate],
    ] as const) {
      for (const key of [alice.key, bob.key]) {
        const res = await api(env, key, method, path)
        expect([res.status, (await json(res)).error.code]).toEqual([403, 'session_required'])
      }
    }
    const shown = await browser(env, alice.session, 'GET', secret)
    expect(shown.status).toBe(200)
    expect(shown.headers.get('cache-control')).toContain('no-store')
    const first = (await json(shown)).secret
    const stored = (await env.store.getWebhook(site.id, made.id)) as WebhookRecord
    expect(first).toBe(openWebhookSecret(env.deps, site.id, made.id, stored.secret))
    // Bob's browser session: no such site.
    expect((await browser(env, bob.session, 'GET', secret)).status).toBe(404)
    const rotated = await json(await browser(env, alice.session, 'POST', rotate))
    expect(rotated.secret).toMatch(/^whsec_/)
    expect(rotated.secret).not.toBe(first)
    expect((await json(await browser(env, alice.session, 'GET', secret))).secret).toBe(
      rotated.secret
    )
  })

  it('the secret: never while an admin impersonates the owner', async () => {
    const { env, boss, add } = await owners()
    const made = await json(await add())
    const start = await browser(env, boss.session, 'POST', '/api/admin/impersonate', {
      email: ALICE,
    })
    expect(start.status).toBe(200)
    const session = /__Host-fling_session=([^;]+)/.exec(start.headers.get('set-cookie') ?? '')?.[1]
    const res = await browser(
      env,
      session as string,
      'GET',
      `/api/sites/team/webhooks/${made.id}/secret`
    )
    expect([res.status, (await json(res)).error.code]).toEqual([403, 'impersonating'])
  })

  it('a Bearer credential sent with a session cookie is refused: the credential is the key', async () => {
    const { env, alice, add } = await owners()
    const made = await json(await add())
    const res = await env.app.request(`/api/sites/team/webhooks/${made.id}/secret`, {
      headers: { authorization: `Bearer ${alice.key}`, cookie: `${SESSION}=${alice.session}` },
    })
    expect(res.status).toBe(403)
  })
})

describe('the capability', () => {
  const capabilities = async (env: Env) =>
    (await json(await env.app.request('/.well-known/fling'))).capabilities
  it('is on with WEBHOOKS and SITE_SECRETS_KEY, off without WEBHOOKS', async () => {
    expect((await capabilities(setup({ webhooks: true }))).webhooks).toBe(true)
    expect((await capabilities(setup({ webhooks: false }))).webhooks).toBe(false)
  })
  it('WEBHOOKS without SITE_SECRETS_KEY refuses to start, as SERVERS does', () => {
    const env = setup({ webhooks: true })
    const config = { ...env.config, secrets: { ...env.config.secrets, siteSecretsKey: undefined } }
    expect(() => buildDeps(config)).toThrow('SITE_SECRETS_KEY is required when WEBHOOKS is on')
  })
})

describe('a site’s delete', () => {
  it('soft: kept without secrets, restored off with a fresh secret', async () => {
    const { env, alice, boss, site, add } = await owners()
    const made = await json(await add(HOOK, ['version.live']))
    const before = (await env.store.getWebhook(site.id, made.id)) as WebhookRecord
    const oldSecret = openWebhookSecret(env.deps, site.id, made.id, before.secret)
    expect((await api(env, alice.key, 'DELETE', '/api/sites/team')).status).toBe(204)
    expect(await env.store.listWebhooks(site.id)).toEqual([])
    const kept = await env.blobs.getJson<Record<string, unknown>>(deletedKey(site.id))
    expect(kept?.webhooks).toEqual([
      {
        id: made.id,
        url: HOOK,
        events: ['version.live'],
        createdBy: ALICE,
        createdAt: made.createdAt,
      },
    ])
    expect(JSON.stringify(kept)).not.toContain(before.secret)
    const restored = await browser(
      env,
      boss.session,
      'POST',
      `/api/admin/deleted/${site.id}/restore`,
      {}
    )
    expect(restored.status).toBe(200)
    const back = (await env.store.getWebhook(site.id, made.id)) as WebhookRecord
    expect(back).toMatchObject({ url: HOOK, events: ['version.live'], active: false, failures: 0 })
    const fresh = openWebhookSecret(env.deps, site.id, made.id, back.secret)
    expect(fresh).toMatch(/^whsec_/)
    expect(fresh).not.toBe(oldSecret)
  })

  it('hard: its webhooks and their delivery log go with it', async () => {
    const { env, alice, site, add } = await owners({ siteDelete: 'hard' })
    const made = await json(await add())
    await env.store.addWebhookLog({
      siteId: site.id,
      webhookId: made.id,
      eventId: 'evt_1',
      type: 'webhook.test',
      at: env.deps.clock.now().toISOString(),
      attempt: 1,
      ok: true,
      status: 200,
      durationMs: 3,
    })
    expect((await api(env, alice.key, 'DELETE', '/api/sites/team')).status).toBe(204)
    expect(await env.store.listWebhooks(site.id)).toEqual([])
    expect(await env.store.listWebhookLogs(site.id, made.id, 10)).toEqual([])
  })
})
