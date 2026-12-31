/**
 * `fling webhooks` and the local MCP server's webhook tools, against a mocked Fling with webhooks:
 * the list, add (the page for the secret, never the secret), enable and disable, remove, test and
 * deliveries; and the refusal on a Fling without them.
 */
import type { CreatedWebhook, InstanceMetadata, Webhook, WebhookDelivery } from '@fling/shared'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  runWebhookActive,
  runWebhookAdd,
  runWebhookDeliveries,
  runWebhookRemove,
  runWebhooks,
  runWebhookTest,
} from '../src/commands/webhooks.ts'
import { createMcpServer } from '../src/mcp.ts'
import {
  captureError,
  INSTANCE,
  jsonResponse,
  loggedInStore,
  mockFetch,
  runCleanups,
  SERVER,
  tempDir,
  testContext,
} from './helpers.ts'

afterEach(runCleanups)

const HOOK = 'https://hooks.example.test/fling'
const SECRET_URL = `${INSTANCE.appOrigin}/sites/team/settings#webhook-w1`
const WEBHOOKS_ON: InstanceMetadata = {
  ...INSTANCE,
  capabilities: { ...INSTANCE.capabilities, webhooks: true },
}

const webhook = (over: Partial<Webhook> = {}): Webhook => ({
  id: 'w1',
  url: HOOK,
  events: '*',
  active: true,
  disabledAt: null,
  createdBy: 'alice@example.test',
  createdAt: '2026-12-01T10:00:00.000Z',
  lastDelivery: { at: '2026-12-02T10:00:00.000Z', ok: true, status: 200 },
  ...over,
})

const delivery: WebhookDelivery = {
  id: 'd1',
  webhookId: 'w1',
  eventId: 'evt_1',
  type: 'response.created',
  at: '2026-12-02T10:00:00.000Z',
  attempt: 2,
  ok: false,
  status: 500,
  durationMs: 41,
}

/** A Fling (with webhooks unless `instance` says otherwise) where team has `hooks`. */
async function fling(instance = WEBHOOKS_ON, hooks: Webhook[] = [webhook()], json = false) {
  const bodies: { method: string; path: string; body: unknown }[] = []
  const m = mockFetch({
    'GET /.well-known/fling': () => jsonResponse(instance),
    'GET /api/sites/team/webhooks': () => jsonResponse({ webhooks: hooks }),
    'POST /api/sites/team/webhooks': (url, init) => {
      const body = JSON.parse(String(init.body))
      bodies.push({ method: 'POST', path: url.pathname, body })
      return jsonResponse(
        {
          ...webhook({ events: body.events, lastDelivery: null }),
          secretUrl: SECRET_URL,
        } satisfies CreatedWebhook,
        201
      )
    },
    'PATCH /api/sites/team/webhooks/w1': (url, init) => {
      const body = JSON.parse(String(init.body))
      bodies.push({ method: 'PATCH', path: url.pathname, body })
      return jsonResponse(webhook({ active: body.active }))
    },
    'DELETE /api/sites/team/webhooks/w1': url => {
      bodies.push({ method: 'DELETE', path: url.pathname, body: undefined })
      return new Response(null, { status: 204 })
    },
    'POST /api/sites/team/webhooks/w1/test': () => jsonResponse({ eventId: 'evt_test' }, 202),
    'GET /api/sites/team/webhooks/w1/deliveries': () => jsonResponse({ deliveries: [delivery] }),
  })
  const store = await loggedInStore()
  await store.putServer(SERVER, { instance })
  return { ...(await testContext({ store, fetch: m.fetch, json })), store, bodies, m }
}

describe('fling webhooks', () => {
  it('lists a site’s webhooks', async () => {
    const { ctx, out } = await fling(WEBHOOKS_ON, [
      webhook(),
      webhook({
        id: 'w2',
        events: ['version.live'],
        active: false,
        disabledReason: 'failing',
        lastDelivery: null,
      }),
    ])
    await runWebhooks(ctx, 'team')
    const table = out.content()
    expect(table).toMatch(/ID\s+URL\s+EVENTS\s+STATE\s+LAST DELIVERY/)
    expect(table).toMatch(/w1\s+https:\/\/hooks\.example\.test\/fling\s+all events\s+on\s+200 /)
    expect(table).toMatch(/w2\s+\S+\s+version\.live\s+.*off: its deliveries kept failing/)
  })

  it('adds one and prints where to copy its secret, never a secret', async () => {
    const { ctx, out, log, bodies } = await fling()
    await runWebhookAdd(ctx, 'team', { url: HOOK, events: 'response.created, version.live' })
    expect(bodies).toEqual([
      {
        method: 'POST',
        path: '/api/sites/team/webhooks',
        body: { url: HOOK, events: ['response.created', 'version.live'] },
      },
    ])
    expect(log.lines.join('\n')).toContain('Webhook w1 added to team')
    expect(out.content()).toContain(`Copy the signing secret from ${SECRET_URL}`)
    expect(out.content()).not.toContain('whsec_')
  })

  it('subscribes to all events by default, and refuses an unknown one before calling', async () => {
    const { ctx, bodies } = await fling()
    await runWebhookAdd(ctx, 'team', { url: HOOK })
    expect(bodies[0]?.body).toEqual({ url: HOOK, events: '*' })
    expect(
      await captureError(runWebhookAdd(ctx, 'team', { url: HOOK, events: 'page.viewed' }))
    ).toMatchObject({ message: expect.stringMatching(/Not a webhook event: page\.viewed/) })
    expect(bodies).toHaveLength(1)
  })

  it('turns one on and off, removes it and sends it a test', async () => {
    const { ctx, bodies, log, out } = await fling()
    await runWebhookActive(ctx, 'team', 'w1', false)
    await runWebhookActive(ctx, 'team', 'w1', true)
    await runWebhookRemove(ctx, 'team', 'w1')
    await runWebhookTest(ctx, 'team', 'w1')
    expect(bodies.map(b => [b.method, b.body])).toEqual([
      ['PATCH', { active: false }],
      ['PATCH', { active: true }],
      ['DELETE', undefined],
    ])
    expect(log.lines.join('\n')).toMatch(/Webhook w1 of team is on/)
    expect(log.lines.join('\n')).toMatch(/Test message queued/)
    expect(out.content()).toContain('webhook-id: evt_test')
  })

  it('lists recent deliveries', async () => {
    const { ctx, out } = await fling()
    await runWebhookDeliveries(ctx, 'team', 'w1')
    expect(out.content()).toMatch(/TIME\s+EVENT\s+STATUS\s+DURATION\s+ATTEMPT/)
    expect(out.content()).toMatch(/response\.created\s+\S*failed: 500\S*\s+41 ms\s+2/)
  })

  it('refuses on a Fling without webhooks, before calling it', async () => {
    const { ctx, m } = await fling(INSTANCE)
    expect(await captureError(runWebhooks(ctx, 'team'))).toMatchObject({
      message: expect.stringMatching(/has no webhooks/),
    })
    expect(m.calls.some(c => c.url.pathname.includes('/webhooks'))).toBe(false)
  })
})

describe('the local MCP webhook tools', () => {
  async function connect(instance: InstanceMetadata) {
    const { store, m } = await fling(instance)
    const home = await tempDir()
    const server = createMcpServer({
      store,
      fetch: m.fetch,
      cwd: home,
      servers: [{ url: SERVER, instance, current: true, signedIn: true }],
      locate: { cwd: home, home, platform: process.platform, env: {} },
    })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '0.0.0' })
    await Promise.all([server.connect(serverT), client.connect(clientT)])
    return client
  }
  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? ''
  const TOOLS = [
    'fling_webhooks',
    'fling_webhook_add',
    'fling_webhook_remove',
    'fling_webhook_test',
  ]

  it('are offered only where a Fling has webhooks', async () => {
    const names = async (i: InstanceMetadata) =>
      (await (await connect(i)).listTools()).tools.map(t => t.name)
    expect(await names(WEBHOOKS_ON)).toEqual(expect.arrayContaining(TOOLS))
    const off = await names(INSTANCE)
    for (const t of TOOLS) expect(off).not.toContain(t)
  })

  it('fling_webhook_add gives the link for the secret, never the secret', async () => {
    const client = await connect(WEBHOOKS_ON)
    const r = await client.callTool({
      name: 'fling_webhook_add',
      arguments: { name: 'team', url: HOOK, events: ['response.created'] },
    })
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('Added webhook w1 to team: Fling POSTs response.created')
    expect(text(r)).toContain(
      `Give the user this link to copy the signing secret into their receiver; only they see it, never you: ${SECRET_URL}`
    )
    expect(JSON.stringify(r)).not.toContain('whsec_')
  })

  it('fling_webhooks lists them with a webhook’s deliveries; test and remove say what they did', async () => {
    const client = await connect(WEBHOOKS_ON)
    const list = await client.callTool({
      name: 'fling_webhooks',
      arguments: { name: 'team', id: 'w1' },
    })
    expect(text(list)).toContain(
      `1 webhook on team:\n- [w1] ${HOOK}: all events; on; last delivery 200`
    )
    expect(text(list)).toContain('response.created failed: 500 in 41 ms (attempt 2)')
    const test = await client.callTool({
      name: 'fling_webhook_test',
      arguments: { name: 'team', id: 'w1' },
    })
    expect(text(test)).toMatch(/Queued a webhook\.test message \(webhook-id evt_test\)/)
    const removed = await client.callTool({
      name: 'fling_webhook_remove',
      arguments: { name: 'team', id: 'w1' },
    })
    expect(text(removed)).toMatch(/^Removed webhook w1 from team/)
  })
})
