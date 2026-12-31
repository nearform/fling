/**
 * Store conformance for webhooks: a site's webhooks, and the outbox the webhook drainer works
 * through (an event queued once, leases, moving a delivery on, finishing it, the attempt log and
 * the cursor), including the races the outbox exists to survive. Part of `storeConformance`.
 *
 * Delivery partitions are per minute and shared by everything due then, so each test works in its
 * own random minute far in the future (which also keeps every item clear of expiry) and with
 * fresh site ids; a shared table needs no cleanup.
 */
import { randomInt, randomUUID } from 'node:crypto'
import type {
  Minute,
  SiteRecord,
  Store,
  WebhookDeliveryRecord,
  WebhookRecord,
} from '@fling/api/store'
import { describe, expect, it } from 'vitest'

const uid = () => randomUUID().replaceAll('-', '').slice(0, 12)

/** A random minute between the years 2200 and about 2960. */
function minute(): Minute {
  const ms = Date.UTC(2200, 0, 1) + randomInt(0, 400_000_000) * 60_000
  return new Date(ms).toISOString().slice(0, 16)
}
const plus = (m: Minute, n: number) =>
  new Date(Date.parse(`${m}:00.000Z`) + n * 60_000).toISOString().slice(0, 16)
const at = (m: Minute, seconds = 0) =>
  new Date(Date.parse(`${m}:00.000Z`) + seconds * 1000).toISOString()

function webhook(siteId: string, overrides: Partial<WebhookRecord> = {}): WebhookRecord {
  return {
    siteId,
    id: uid(),
    url: 'https://hooks.example.test/fling',
    secret: 'sealed',
    events: '*',
    active: true,
    failures: 0,
    createdBy: 'owner@example.test',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const delivery = (siteId: string, webhookId: string, eventId: string, m: Minute) => ({
  siteId,
  webhookId,
  eventId,
  type: 'comment.created' as const,
  body: JSON.stringify({ id: eventId, type: 'comment.created' }),
  createdAt: at(m),
})

/** Queue one delivery due at `m`; the delivery as listed. */
async function queued(store: Store, m: Minute): Promise<WebhookDeliveryRecord> {
  const siteId = uid()
  const eventId = `evt_${uid()}`
  expect(
    await store.queueWebhookDeliveries(siteId, eventId, [delivery(siteId, 'w1', eventId, m)], m)
  ).toBe(true)
  const listed = (await store.listDueWebhookDeliveries(m)).find(d => d.eventId === eventId)
  if (!listed) throw new Error('the delivery was not listed')
  return listed
}

export function webhookStoreConformance(factory: () => Store | Promise<Store>) {
  describe('webhooks', () => {
    it('are created once, listed by site, changed only as read and deleted', async () => {
      const store = await factory()
      const siteId = uid()
      const a = webhook(siteId)
      const b = webhook(siteId, { events: ['version.live'] })
      expect(await store.putWebhook(a, null)).toBe(true)
      expect(await store.putWebhook(a, null)).toBe(false)
      expect(await store.putWebhook(b, null)).toBe(true)
      expect(await store.putWebhook(webhook(uid()), null)).toBe(true)
      const listed = await store.listWebhooks(siteId)
      expect(listed.map(w => w.id).sort()).toEqual([a.id, b.id].sort())
      expect(await store.getWebhook(siteId, b.id)).toEqual(b)

      const changed: WebhookRecord = {
        ...a,
        active: false,
        disabledReason: 'failing',
        disabledAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }
      expect(await store.putWebhook(changed, a.updatedAt)).toBe(true)
      // A save of a copy read before that one writes nothing.
      expect(await store.putWebhook({ ...a, url: 'https://x.example.test' }, a.updatedAt)).toBe(
        false
      )
      expect(await store.getWebhook(siteId, a.id)).toEqual(changed)

      // Turned back on: the fields it drops are gone, not kept from the item before.
      const { disabledReason: _reason, disabledAt: _at, ...rest } = changed
      const on = { ...rest, active: true, updatedAt: '2026-01-03T00:00:00.000Z' }
      expect(await store.putWebhook(on, changed.updatedAt)).toBe(true)
      expect(await store.getWebhook(siteId, a.id)).toEqual(on)

      await store.deleteWebhook(siteId, a.id)
      expect(await store.getWebhook(siteId, a.id)).toBeNull()
      expect((await store.listWebhooks(siteId)).map(w => w.id)).toEqual([b.id])
    })

    it('record each delivery and keep the streak of give-ups', async () => {
      const store = await factory()
      const w = webhook(uid())
      await store.putWebhook(w, null)
      const failed = { at: '2026-01-01T00:01:00.000Z', ok: false, status: 500 }
      expect((await store.recordWebhookDelivery(w.siteId, w.id, failed, 'add'))?.failures).toBe(1)
      const added = await Promise.all([
        store.recordWebhookDelivery(w.siteId, w.id, failed, 'add'),
        store.recordWebhookDelivery(w.siteId, w.id, failed, 'add'),
      ])
      expect(added.map(x => x?.failures).sort()).toEqual([2, 3])
      const kept = await store.recordWebhookDelivery(w.siteId, w.id, failed, 'keep')
      expect(kept).toMatchObject({ failures: 3, lastDelivery: failed })
      const ok = { at: '2026-01-01T00:02:00.000Z', ok: true, status: 204 }
      expect(await store.recordWebhookDelivery(w.siteId, w.id, ok, 'reset')).toMatchObject({
        failures: 0,
        lastDelivery: ok,
        url: w.url,
      })
      expect(await store.recordWebhookDelivery(w.siteId, uid(), ok, 'reset')).toBeNull()
    })

    it('are deleted with their site, with their attempts', async () => {
      const store = await factory()
      const owner = `w-${uid()}@example.test`
      const s: SiteRecord = {
        id: uid(),
        email: owner,
        name: `s-${uid()}`,
        visibility: 'private',
        spa: false,
        archived: false,
        currentVersionId: null,
        shareToken: null,
        audience: { emails: [], groups: [] },
        owners: { emails: [owner], groups: [] },
        publishers: { emails: [], groups: [] },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      await store.createSite(s)
      const w = webhook(s.id)
      await store.putWebhook(w, null)
      await store.addWebhookLog({
        siteId: s.id,
        webhookId: w.id,
        eventId: 'evt_1',
        type: 'webhook.test',
        at: new Date().toISOString(),
        attempt: 1,
        ok: true,
        status: 200,
        durationMs: 12,
      })
      await store.deleteSite(s)
      expect(await store.listWebhooks(s.id)).toEqual([])
      expect(await store.listWebhookLogs(s.id, w.id, 10)).toEqual([])
    })
  })

  describe('webhook deliveries', () => {
    it('an event is queued once, one delivery per webhook', async () => {
      const store = await factory()
      const m = minute()
      const siteId = uid()
      const eventId = `evt_${uid()}`
      const both = [delivery(siteId, 'w1', eventId, m), delivery(siteId, 'w2', eventId, m)]
      const racing = await Promise.all([
        store.queueWebhookDeliveries(siteId, eventId, both, m),
        store.queueWebhookDeliveries(siteId, eventId, both, m),
      ])
      expect(racing.filter(Boolean)).toHaveLength(1)
      // A retry in a later minute queues nothing either.
      expect(await store.queueWebhookDeliveries(siteId, eventId, both, plus(m, 3))).toBe(false)
      const listed = await store.listDueWebhookDeliveries(m)
      expect(listed.map(d => d.webhookId).sort()).toEqual(['w1', 'w2'])
      expect(listed[0]).toMatchObject({
        siteId,
        eventId,
        type: 'comment.created',
        due: m,
        state: 'due',
        attempts: 0,
        body: both[0]?.body,
      })
      expect(await store.listDueWebhookDeliveries(plus(m, 3))).toEqual([])
      expect(await store.queueWebhookDeliveries(siteId, `evt_${uid()}`, [], m)).toBe(false)
    })

    it('one of racing leases wins; an expired lease can be taken over', async () => {
      const store = await factory()
      const m = minute()
      const d = await queued(store, m)
      const until = at(m, 300)
      const racing = await Promise.all([
        store.leaseWebhookDelivery(d, at(m), until),
        store.leaseWebhookDelivery(d, at(m), until),
      ])
      const won = racing.filter(x => x !== null)
      expect(won).toHaveLength(1)
      expect(won[0]).toMatchObject({ state: 'leased', leaseUntil: until, type: d.type })
      expect(await store.leaseWebhookDelivery(d, at(m, 10), at(m, 400))).toBeNull()
      const taken = await store.leaseWebhookDelivery(d, at(m, 301), at(m, 600))
      expect(taken?.lease).toBeDefined()
      expect(taken?.lease).not.toBe(won[0]?.lease)
      // The first lease is lost: finishing or moving with it changes nothing.
      expect(await store.finishWebhookDelivery(won[0] as WebhookDeliveryRecord)).toBe(false)
      expect(
        await store.rescheduleWebhookDelivery(won[0] as WebhookDeliveryRecord, plus(m, 5), 1)
      ).toBe(false)
      expect(await store.finishWebhookDelivery(taken as WebhookDeliveryRecord)).toBe(true)
      expect(await store.listDueWebhookDeliveries(m)).toEqual([])
      expect(await store.leaseWebhookDelivery(d, at(m, 700), at(m, 900))).toBeNull()
    })

    it('a leased delivery moves to a later minute, due again, with the same message', async () => {
      const store = await factory()
      const m = minute()
      const d = await queued(store, m)
      const leased = (await store.leaseWebhookDelivery(
        d,
        at(m),
        at(m, 300)
      )) as WebhookDeliveryRecord
      await expect(store.rescheduleWebhookDelivery(leased, m, 1)).rejects.toThrow()
      expect(await store.rescheduleWebhookDelivery(leased, plus(m, 5), 1)).toBe(true)
      expect(await store.listDueWebhookDeliveries(m)).toEqual([])
      const [moved] = await store.listDueWebhookDeliveries(plus(m, 5))
      expect(moved).toMatchObject({
        eventId: d.eventId,
        type: d.type,
        body: d.body,
        due: plus(m, 5),
        state: 'due',
        attempts: 1,
      })
      expect(moved?.lease).toBeUndefined()
      expect(
        await store.leaseWebhookDelivery(moved as WebhookDeliveryRecord, at(m), at(m, 300))
      ).not.toBeNull()
    })

    it('lists a webhook’s attempts newest first, apart from its other webhooks’', async () => {
      const store = await factory()
      const siteId = uid()
      for (const [i, status] of [500, 502, 200].entries()) {
        await store.addWebhookLog({
          siteId,
          webhookId: 'w1',
          eventId: 'evt_1',
          type: 'comment.created',
          at: at('2999-12-31T23:58', i),
          attempt: i + 1,
          ok: status === 200,
          status,
          durationMs: 40,
        })
      }
      await store.addWebhookLog({
        siteId,
        webhookId: 'w2',
        eventId: 'evt_2',
        type: 'webhook.test',
        at: at('2999-12-31T23:59'),
        attempt: 1,
        ok: false,
        error: 'timeout',
        durationMs: 10_000,
      })
      const logs = await store.listWebhookLogs(siteId, 'w1', 2)
      expect(logs.map(l => [l.attempt, l.status, l.ok])).toEqual([
        [3, 200, true],
        [2, 502, false],
      ])
      expect(logs.map(l => l.type)).toEqual(['comment.created', 'comment.created'])
      expect((await store.listWebhookLogs(siteId, 'w2', 10)).map(l => [l.type, l.error])).toEqual([
        ['webhook.test', 'timeout'],
      ])
    })

    it('the cursor moves only from the minute read', async () => {
      const store = await factory()
      const start = await store.getWebhookCursor()
      const m = minute()
      expect(await store.setWebhookCursor(m, start)).toBe(true)
      expect(await store.getWebhookCursor()).toBe(m)
      expect(await store.setWebhookCursor(plus(m, 1), start)).toBe(false)
      const racing = await Promise.all([
        store.setWebhookCursor(plus(m, 1), m),
        store.setWebhookCursor(plus(m, 2), m),
      ])
      expect(racing.filter(Boolean)).toHaveLength(1)
    })
  })
}
