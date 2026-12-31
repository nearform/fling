import { describe, expect, it } from 'vitest'
import {
  CreateWebhookRequestSchema,
  UpdateWebhookRequestSchema,
  WEBHOOK_DATA_SCHEMAS,
  WEBHOOK_EVENT_TEXT,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_EVENTS,
  WebhookEventSchema,
  webhookHears,
} from '../src/webhooks.ts'

const envelope = {
  id: 'evt_1',
  timestamp: '2026-12-31T10:00:00.000Z',
  site: { name: 'q3-report', url: 'https://q3-report.sites.example.test/' },
  path: 'PAY-412',
  page: '/PAY-412/',
  actor: { kind: 'user', email: 'ann@example.test', name: null },
}

describe('webhook events', () => {
  it('every type has its data schema and its words', () => {
    for (const type of WEBHOOK_EVENT_TYPES) {
      expect(WEBHOOK_DATA_SCHEMAS[type]).toBeDefined()
      expect(WEBHOOK_EVENT_TEXT[type]).toBeTruthy()
    }
  })

  it('parses an envelope by type and refuses data of another type', () => {
    const live = {
      ...envelope,
      type: 'version.live',
      data: { versionId: 'v2', cause: 'rollback', previousVersionId: 'v3' },
    }
    expect(WebhookEventSchema.parse(live)).toEqual(live)
    expect(WebhookEventSchema.safeParse({ ...live, type: 'comment.created' }).success).toBe(false)
    const guest = { ...live, path: null, page: null, actor: { kind: 'guest' } }
    expect(WebhookEventSchema.parse(guest)).toEqual(guest)
  })

  it('a webhook hears what it lists, everything for `*`, and always a test', () => {
    expect(webhookHears('*', 'comment.created')).toBe(true)
    expect(webhookHears(['version.live'], 'version.live')).toBe(true)
    expect(webhookHears(['version.live'], 'comment.created')).toBe(false)
    expect(webhookHears(['version.live'], 'webhook.test')).toBe(true)
  })
})

describe('webhook requests', () => {
  it('a new webhook subscribes to everything unless it lists events', () => {
    expect(CreateWebhookRequestSchema.parse({ url: 'https://hooks.example.test/x' }).events).toBe(
      '*'
    )
    expect(
      CreateWebhookRequestSchema.safeParse({ url: 'https://h.example.test', events: [] }).success
    ).toBe(false)
    expect(
      CreateWebhookRequestSchema.safeParse({
        url: 'https://h.example.test',
        events: ['webhook.test'],
      }).success
    ).toBe(false)
    expect(
      CreateWebhookRequestSchema.parse({
        url: 'https://h.example.test',
        events: [...WEBHOOK_EVENTS],
      }).events
    ).toHaveLength(WEBHOOK_EVENTS.length)
  })

  it('an update changes something', () => {
    expect(UpdateWebhookRequestSchema.safeParse({}).success).toBe(false)
    expect(UpdateWebhookRequestSchema.parse({ active: true })).toEqual({ active: true })
  })
})
