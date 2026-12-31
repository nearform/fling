/**
 * A site's Webhooks in the web UI: who sees the section and who may read a secret, the deep link
 * the CLI and MCP hand people (`/sites/<name>/settings#webhook-<id>`), the add form's checklist,
 * Recent deliveries, the API calls behind each control, and the section as it renders.
 */
import {
  type InstanceMetadata,
  WEBHOOK_DISABLE_AFTER,
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENTS,
  type Webhook,
  type WebhookDelivery,
} from '@fling/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SecretRow, SiteWebhooks, WebhookForm } from '../src/components/site/SiteWebhooks'
import { queryKeys } from '../src/hooks/queries'
import { api } from '../src/lib/api'
import { siteTabOf } from '../src/lib/site-tabs'
import {
  askedSiteTab,
  deliveryRows,
  disabledText,
  durationText,
  eventsNote,
  eventsToSend,
  lastDeliveryText,
  secretAccess,
  splitWebhookUrl,
  tickedEvents,
  WEBHOOK_EVENT_GROUPS,
  webhookIdOfHash,
  webhooksShown,
} from '../src/lib/webhooks'

const owner = { email: 'ana@example.test', admin: false }
const admin = { email: 'root@example.test', admin: true }
const on = { capabilities: { webhooks: true } } as unknown as InstanceMetadata
const off = { capabilities: {} } as unknown as InstanceMetadata

function webhook(overrides: Partial<Webhook> = {}): Webhook {
  return {
    id: 'w1',
    url: 'https://hooks.acme.example/fling',
    events: '*',
    active: true,
    disabledAt: null,
    createdBy: 'ana@example.test',
    createdAt: '2026-12-30T10:00:00.000Z',
    lastDelivery: { at: '2026-12-31T06:41:00.000Z', ok: true, status: 200 },
    ...overrides,
  }
}

function delivery(overrides: Partial<WebhookDelivery>): WebhookDelivery {
  return {
    id: 'd1',
    webhookId: 'w1',
    eventId: 'evt_1',
    type: 'response.created',
    at: '2026-12-31T06:41:00.000Z',
    attempt: 1,
    ok: true,
    status: 200,
    durationMs: 182,
    ...overrides,
  }
}

function respond(status: number, body?: unknown) {
  const fetchMock = vi.fn(
    async () => new Response(body === undefined ? null : JSON.stringify(body), { status })
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function lastRequest(fetchMock: ReturnType<typeof respond>) {
  const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit]
  return {
    url,
    method: init.method,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}

function render(
  node: ReactNode,
  { location = '/sites/plans?tab=settings', webhooks }: { location?: string; webhooks?: Webhook[] }
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (webhooks) {
    client.setQueryData(queryKeys.webhooks('plans'), webhooks)
    for (const w of webhooks) client.setQueryData(queryKeys.webhookDeliveries('plans', w.id), [])
  }
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(StaticRouter, { location }, node))
  )
}

const ownerAccess = { reveal: true, rotate: true }
const adminAccess = { reveal: false, rotate: true }

/** The `<article>` of one webhook in rendered markup. */
const cardOf = (html: string, id: string) =>
  html.slice(html.indexOf(`id="webhook-${id}"`)).split('</article>')[0] ?? ''

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('who sees the Webhooks section', () => {
  it('shows it to owners and admins where the instance has webhooks', () => {
    expect(webhooksShown(on, { role: 'owner' }, owner)).toBe(true)
    expect(webhooksShown(on, { role: 'admin' }, admin)).toBe(true)
    expect(webhooksShown(on, { role: 'publisher' }, owner)).toBe(false)
  })

  it('hides it without the capability, whoever looks', () => {
    expect(webhooksShown(off, { role: 'owner' }, owner)).toBe(false)
    expect(webhooksShown(null, { role: 'owner' }, owner)).toBe(false)
  })

  it('knows the owner on a server before site roles by the site’s owner', () => {
    expect(webhooksShown(on, { owner: 'ana@example.test' }, owner)).toBe(true)
    expect(webhooksShown(on, { owner: 'bo@example.test' }, owner)).toBe(false)
  })
})

describe('what the viewer may do with a secret', () => {
  it('lets owners reveal and rotate', () => {
    expect(secretAccess({ role: 'owner' }, owner)).toEqual({ reveal: true, rotate: true })
  })

  it('lets an admin who isn’t an owner rotate but not reveal (the API answers 404)', () => {
    expect(secretAccess({ role: 'admin' }, admin)).toEqual({ reveal: false, rotate: true })
  })

  it('offers neither while an admin impersonates (the API answers 403)', () => {
    const me = { ...owner, impersonator: 'root@example.test' }
    expect(secretAccess({ role: 'owner' }, me)).toEqual({ reveal: false, rotate: false })
  })
})

describe('the secret link', () => {
  it('reads the webhook from the hash, and nothing else', () => {
    expect(webhookIdOfHash('#webhook-01jabc')).toBe('01jabc')
    expect(webhookIdOfHash('#other')).toBeNull()
    expect(webhookIdOfHash('')).toBeNull()
  })

  it('opens Settings, whatever ?tab= says', () => {
    const tabs = ['access', 'versions', 'settings'] as const
    expect(siteTabOf(askedSiteTab(null, '#webhook-w1'), tabs)).toBe('settings')
    expect(siteTabOf(askedSiteTab('versions', '#webhook-w1'), tabs)).toBe('settings')
    expect(siteTabOf(askedSiteTab('versions', ''), tabs)).toBe('versions')
  })

  it('opens that webhook, marks its secret and leaves the others closed', () => {
    const html = render(createElement(SiteWebhooks, { name: 'plans', access: ownerAccess }), {
      location: '/sites/plans?tab=settings#webhook-w2',
      webhooks: [webhook(), webhook({ id: 'w2', url: 'https://labelling.example/in' })],
    })
    const linked = cardOf(html, 'w2')
    expect(linked).toContain('data-open="true"')
    expect(linked).toContain('data-marked="true"')
    expect(linked).toContain('Signing secret')
    expect(linked).toContain('>Reveal<')
    const other = cardOf(html, 'w1')
    expect(other).toContain('data-open="false"')
    expect(other).not.toContain('Signing secret')
  })
})

describe('the events checklist', () => {
  it('groups every event exactly once', () => {
    const grouped = WEBHOOK_EVENT_GROUPS.flatMap(g => g.events)
    expect([...grouped].sort()).toEqual([...WEBHOOK_EVENTS].sort())
  })

  it('sends * when every event is ticked, the ticked ones otherwise, nothing when none is', () => {
    expect(eventsToSend(WEBHOOK_EVENTS)).toBe('*')
    expect(eventsToSend(['version.live', 'response.created'])).toEqual([
      'response.created',
      'version.live',
    ])
    expect(eventsToSend([])).toBeNull()
    expect(tickedEvents('*')).toEqual([...WEBHOOK_EVENTS])
  })

  it('says what the ticks mean', () => {
    expect(eventsNote(WEBHOOK_EVENTS.length)).toMatch(/any event Fling adds later/)
    expect(eventsNote(0)).toBe('Tick at least one event.')
    expect(eventsNote(2)).toBe(
      `2 of ${WEBHOOK_EVENTS.length} events. New kinds of event Fling adds later are not sent.`
    )
  })

  it('ticks every event and every group in a new webhook’s form', () => {
    const html = render(
      createElement(WebhookForm, { name: 'plans', onCancel: () => {}, onDone: () => {} }),
      {}
    )
    const checked = html.match(/type="checkbox"[^>]*checked/g) ?? []
    expect(checked).toHaveLength(WEBHOOK_EVENTS.length + WEBHOOK_EVENT_GROUPS.length)
    for (const g of WEBHOOK_EVENT_GROUPS) expect(html).toContain(g.label)
    expect(html).toContain(WEBHOOK_EVENT_LABELS['suggestion.taken'])
  })

  it('ticks only a webhook’s own events in its edit form', () => {
    const html = render(
      createElement(WebhookForm, {
        name: 'plans',
        webhook: webhook({ events: ['version.live'] }),
        onCancel: () => {},
        onDone: () => {},
      }),
      {}
    )
    // the event and its one-event group
    expect(html.match(/type="checkbox"[^>]*checked/g)).toHaveLength(2)
  })
})

describe('a webhook’s card', () => {
  it('shows the host, then the rest of the address', () => {
    expect(splitWebhookUrl('https://hooks.acme.example/fling?x=1')).toEqual({
      host: 'hooks.acme.example',
      rest: '/fling?x=1',
    })
    expect(splitWebhookUrl('https://hooks.acme.example/')).toEqual({
      host: 'hooks.acme.example',
      rest: '',
    })
  })

  it('says how the last delivery went', () => {
    const now = Date.parse('2026-12-31T06:43:00.000Z')
    expect(lastDeliveryText(webhook().lastDelivery, now)).toBe('Last delivery 200, 2 minutes ago')
    expect(
      lastDeliveryText({ at: '2026-12-31T06:42:00.000Z', ok: false, error: 'timeout' }, now)
    ).toBe('Last delivery Timed out, 1 minute ago')
    expect(lastDeliveryText(null)).toBe('No deliveries yet')
  })

  it('says why Fling turned it off, and nothing when an owner did', () => {
    const failing = webhook({
      active: false,
      disabledReason: 'failing',
      disabledAt: '2026-12-29T12:00:00.000Z',
      lastDelivery: { at: '2026-12-31T12:00:00.000Z', ok: false, status: 503 },
    })
    expect(disabledText(failing)).toMatch(
      new RegExp(
        `^Fling turned this off on 29 December because ${WEBHOOK_DISABLE_AFTER} deliveries in a row failed`
      )
    )
    expect(disabledText(webhook({ active: false }))).toBeNull()
    expect(disabledText(webhook())).toBeNull()
  })
})

describe('Recent deliveries', () => {
  it('lists the newest first, with what followed a failure', () => {
    const rows = deliveryRows(
      [
        delivery({
          id: 'a',
          eventId: 'e1',
          at: '2026-12-31T06:12:00.000Z',
          ok: false,
          status: 503,
          durationMs: 1200,
        }),
        delivery({
          id: 'b',
          eventId: 'e1',
          at: '2026-12-31T06:17:00.000Z',
          attempt: 2,
          durationMs: 310,
        }),
        delivery({
          id: 'c',
          eventId: 'e2',
          at: '2026-12-31T06:41:00.000Z',
          type: 'webhook.test',
          durationMs: 10_000,
        }),
        delivery({
          id: 'd',
          eventId: 'e3',
          at: '2026-12-31T05:58:00.000Z',
          ok: false,
          status: undefined,
          error: 'timeout',
        }),
      ],
      new Date('2026-12-31T12:00:00.000Z')
    )
    expect(rows.map(r => r.id)).toEqual(['c', 'b', 'a', 'd'])
    expect(rows[0]).toMatchObject({
      label: 'Test',
      outcome: '200',
      note: null,
      duration: '10 s',
    })
    expect(rows[1]).toMatchObject({ outcome: '200', note: 'Attempt 2' })
    expect(rows[2]?.outcome).toBe('503')
    expect(rows[2]?.note).toMatch(/^Tried again at \d\d:\d\d, delivered$/)
    expect(rows[3]).toMatchObject({ ok: false, outcome: 'Timed out', note: null })
  })

  it('times attempts in ms under a second and in seconds above', () => {
    expect(durationText(96)).toBe('96 ms')
    expect(durationText(1234)).toBe('1.2 s')
  })
})

describe('the webhooks API', () => {
  it('lists a site’s webhooks', async () => {
    const fetchMock = respond(200, { webhooks: [webhook()] })
    await expect(api.webhooks('plans')).resolves.toMatchObject([{ id: 'w1' }])
    expect(lastRequest(fetchMock)).toMatchObject({
      url: '/api/sites/plans/webhooks',
      method: 'GET',
    })
  })

  it('adds one, and gets back where to copy its secret, never the secret', async () => {
    const secretUrl = 'http://app.example.test/sites/plans/settings#webhook-w1'
    const fetchMock = respond(201, { ...webhook(), secretUrl })
    const made = await api.createWebhook('plans', {
      url: 'https://hooks.acme.example/fling',
      events: '*',
    })
    expect(made.secretUrl).toBe(secretUrl)
    expect(made).not.toHaveProperty('secret')
    expect(lastRequest(fetchMock)).toEqual({
      url: '/api/sites/plans/webhooks',
      method: 'POST',
      body: { url: 'https://hooks.acme.example/fling', events: '*' },
    })
  })

  it('turns one back on with PATCH active', async () => {
    const fetchMock = respond(200, webhook())
    await api.updateWebhook('plans', 'w1', { active: true })
    expect(lastRequest(fetchMock)).toEqual({
      url: '/api/sites/plans/webhooks/w1',
      method: 'PATCH',
      body: { active: true },
    })
  })

  it('reveals and rotates the secret', async () => {
    let fetchMock = respond(200, { secret: 'whsec_abc' })
    await expect(api.webhookSecret('plans', 'w1')).resolves.toEqual({ secret: 'whsec_abc' })
    expect(lastRequest(fetchMock)).toMatchObject({
      url: '/api/sites/plans/webhooks/w1/secret',
      method: 'GET',
    })
    fetchMock = respond(200, { secret: 'whsec_new' })
    await expect(api.rotateWebhookSecret('plans', 'w1')).resolves.toEqual({ secret: 'whsec_new' })
    expect(lastRequest(fetchMock)).toMatchObject({
      url: '/api/sites/plans/webhooks/w1/rotate',
      method: 'POST',
    })
  })

  it('sends a test, lists deliveries and removes one', async () => {
    let fetchMock = respond(202, { eventId: 'evt_test' })
    await expect(api.testWebhook('plans', 'w1')).resolves.toEqual({ eventId: 'evt_test' })
    expect(lastRequest(fetchMock)).toMatchObject({
      url: '/api/sites/plans/webhooks/w1/test',
      method: 'POST',
    })
    fetchMock = respond(200, { deliveries: [delivery({})] })
    await expect(api.webhookDeliveries('plans', 'w1')).resolves.toHaveLength(1)
    expect(lastRequest(fetchMock).url).toBe('/api/sites/plans/webhooks/w1/deliveries')
    fetchMock = respond(204)
    await api.deleteWebhook('plans', 'w1')
    expect(lastRequest(fetchMock)).toMatchObject({
      url: '/api/sites/plans/webhooks/w1',
      method: 'DELETE',
    })
  })

  it('carries the API’s refusal for the form to show', async () => {
    respond(409, { error: { code: 'too_many_webhooks', message: 'A site has at most 5 webhooks' } })
    await expect(api.createWebhook('plans', { url: 'https://x.example' })).rejects.toMatchObject({
      code: 'too_many_webhooks',
      message: 'A site has at most 5 webhooks',
    })
  })
})

describe('the section', () => {
  const section = (webhooks: Webhook[], access = ownerAccess) =>
    render(createElement(SiteWebhooks, { name: 'plans', access }), { webhooks })

  it('invites the first webhook when there are none', () => {
    const html = section([])
    expect(html).toContain('No webhooks yet')
    expect(html.match(/Add webhook/g)).toHaveLength(1)
  })

  it('lists webhooks closed, with the count and an Add button', () => {
    const html = section([webhook()])
    expect(html).toContain('hooks.acme.example')
    expect(html).toContain('Every event · Last delivery 200')
    expect(html).toContain('>Active<')
    expect(html).toContain('1 of 5 webhooks')
    expect(html).toContain('Add webhook')
    expect(html).not.toContain('Signing secret')
  })

  it('says why Fling turned one off, with Turn on', () => {
    const html = section([
      webhook({ active: false, disabledReason: 'failing', events: ['response.created'] }),
    ])
    expect(html).toContain('>Off<')
    expect(html).toContain('Fling turned this off')
    expect(html).toContain('>Turn on<')
    expect(html).toContain('New response · Last delivery')
    expect(html).not.toContain('>Turn off<')
  })
})

describe('the secret row', () => {
  const row = (access: { reveal: boolean; rotate: boolean }) =>
    render(
      createElement(SecretRow, {
        name: 'plans',
        webhook: webhook(),
        access,
        focus: false,
        onFocused: () => {},
      }),
      {}
    )

  it('is masked, with Reveal, Copy and Rotate for an owner', () => {
    const html = row(ownerAccess)
    expect(html).toContain('whsec_••••')
    expect(html).not.toContain('whsec_abc')
    for (const label of ['>Reveal<', '>Copy<', 'Rotate…']) expect(html).toContain(label)
  })

  it('offers an admin who isn’t an owner Rotate only', () => {
    const html = row(adminAccess)
    expect(html).not.toContain('>Reveal<')
    expect(html).not.toContain('>Copy<')
    expect(html).toContain('Rotate…')
  })

  it('asks before rotating, saying the old secret stops working', () => {
    const html = row(ownerAccess)
    expect(html).toContain('Rotate the signing secret?')
    expect(html).toContain('The current secret stops working straight away')
    expect(html).toContain('Rotate secret')
  })
})
