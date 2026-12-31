/**
 * The webhook drainer: what the platforms' one-minute `notify` tick runs beside the mail drain
 * (runtime/index.ts). It walks the webhook outbox a minute at a time from its cursor (outbox.ts
 * `walkMinutes`, with the cursor, the lag behind the clock and the leases the mail drain uses) and
 * delivers each delivery due then:
 *
 * 1. It leases the delivery. A lease lasts far longer than a send can (`LEASE_MS` against
 *    `WEBHOOK_TIMEOUT_MS`), so while one drain holds it no other sends it; one it can't lease
 *    (another drain holds it) keeps the cursor before its minute.
 * 2. It reads the webhook. Gone, or turned off, the delivery is dropped (a test is sent to a
 *    webhook that is off, so an owner can try it before turning it back on).
 * 3. It signs the frozen message (sign.ts) and POSTs it through `deps.webhookFetch` (the Node
 *    platforms' guarded fetch) or fetch: a 10 s timeout, redirects not followed, and only a 2xx
 *    counts as delivered. The URL is checked again first (url.ts), in case the instance's domains
 *    changed since it was saved.
 * 4. It records the attempt (`WHLOG`, no body) and the webhook's last delivery, then finishes the
 *    delivery on success, or moves it on: retries wait 1, 5, 15, 60, 180 and 360 minutes, then it
 *    is given up. Each give-up adds one to the webhook's streak, a success resets it, and after
 *    `WEBHOOK_DISABLE_AFTER` give-ups in a row the webhook is turned off (`disabledReason:
 *    'failing'`) until an owner turns it back on. A test is tried once and never touches the
 *    streak but to reset it.
 *
 * Finishing and moving a delivery are conditioned on its lease, so a drain whose lease was taken
 * over (it outlived `LEASE_MS`) changes nothing. A delivery is sent more than once only when a
 * drain dies between the send and the finish; receivers deduplicate on `webhook-id`.
 *
 * The drain starts no send it couldn't finish by its deadline (`deadline` less the send timeout),
 * and sends a minute's deliveries a few at a time, so one slow receiver holds up little. Logs name
 * webhooks by id and events by type, never a URL or a body.
 */

import type { WebhookLastDelivery } from '@fling/shared'
import { mapLimit } from '../lib/concurrency.ts'
import { backoffMinutes, leaseFrom, type Outcome, walkEnd, walkMinutes } from '../outbox.ts'
import { addMinutes, type Minute, minuteOf, type WebhookDeliveryRecord } from '../store/types.ts'
import type { Deps } from '../types.ts'
import { errorName, logWebhook } from './log.ts'
import { openWebhookSecret, signWebhook, webhooksOn } from './sign.ts'
import { WEBHOOK_ADDRESS_REFUSED, webhookUrlProblem } from './url.ts'

/** Minutes to wait after each failed attempt; after the last, the delivery is given up. */
export const WEBHOOK_RETRY_MINUTES = [1, 5, 15, 60, 180, 360] as const
/** Attempts before a delivery is given up: the first and one per wait. */
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_MINUTES.length + 1
/** Give-ups in a row, with no success between, after which the webhook is turned off. */
export const WEBHOOK_DISABLE_AFTER = 20
/** How long a receiver has to answer. */
export const WEBHOOK_TIMEOUT_MS = 10_000
/** How long a drain runs by default (a tick gives it its own deadline). */
export const WEBHOOK_DRAIN_BUDGET_MS = 20_000
/** Deliveries of one minute sent at once. */
const CONCURRENCY = 8
/** Minutes walked in one drain, at most; a cursor further behind catches up over several. */
const MINUTES_PER_DRAIN = 120
/** Where the first drain ever starts: this many minutes back. */
const FIRST_DRAIN_MINUTES = 60
/** `flush`: also deliver what is due in the next this many minutes (dev and the e2e). */
const FLUSH_MINUTES = 60

export interface WebhookDrainOptions {
  /** the time to drain as of (default: the clock) */
  now?: Date
  /** stop starting sends that could not finish by this time, in epoch ms */
  deadline?: number
  /**
   * Also deliver what is due in the next hour, without moving the cursor past now:
   * `POST /dev/notify/drain`, so local runs and the e2e need not wait. Never on a tick.
   */
  flush?: boolean
}

export interface WebhookDrainResult {
  /** the last minute fully drained */
  cursor: Minute | null
  /** minutes read */
  minutes: number
  /** delivered: the receiver answered 2xx */
  sent: number
  /** failed attempts moved on to try again */
  retrying: number
  givenUp: number
  /** deliveries to a webhook that is gone or turned off */
  dropped: number
  /** webhooks turned off for failing */
  disabled: number
  /** false when it stopped early (time, a delivery another drain holds) */
  complete: boolean
}

interface Run {
  deps: Deps
  now: Date
  /** start no send after this (epoch ms) */
  sendBy: number
  /** the first minute after the walk's end: nothing is moved before it */
  floor: Minute
  /** deliveries attempted in this drain (a flush meets a retry it moved again) */
  tried: Set<string>
  result: WebhookDrainResult
}

const emptyResult = (): WebhookDrainResult => ({
  cursor: null,
  minutes: 0,
  sent: 0,
  retrying: 0,
  givenUp: 0,
  dropped: 0,
  disabled: 0,
  complete: true,
})

const refOf = (d: WebhookDeliveryRecord) => `${d.webhookId}#${d.eventId}`

/** Drain the webhook outbox (see the header). Nothing to do while the instance has none. */
export async function drainWebhooks(
  deps: Deps,
  opts: WebhookDrainOptions = {}
): Promise<WebhookDrainResult> {
  const result = emptyResult()
  if (!webhooksOn(deps.config)) return result
  const now = opts.now ?? deps.clock.now()
  const deadline = opts.deadline ?? Date.now() + WEBHOOK_DRAIN_BUDGET_MS
  const end = walkEnd(now)
  const run: Run = {
    deps,
    now,
    sendBy: deadline - WEBHOOK_TIMEOUT_MS,
    floor: addMinutes(end, 1),
    tried: new Set(),
    result,
  }
  const cursor = await deps.store.getWebhookCursor()
  result.cursor = cursor
  const walked = await walkMinutes({
    cursor,
    first: addMinutes(end, -FIRST_DRAIN_MINUTES),
    last: opts.flush ? addMinutes(minuteOf(now), FLUSH_MINUTES) : end,
    end,
    most: MINUTES_PER_DRAIN + (opts.flush ? FLUSH_MINUTES : 0),
    deadline: run.sendBy,
    drainMinute: minute => drainMinute(run, minute),
    setCursor: (minute, previous) => deps.store.setWebhookCursor(minute, previous),
  })
  result.cursor = walked.cursor
  result.minutes = walked.minutes
  if (!walked.complete) result.complete = false
  return result
}

/**
 * The dev clock jumped (`POST /dev/clock`, after draining until complete): move the cursor to just
 * behind the clock rather than walk the days between. false when another drain moved it.
 */
export async function skipWebhooksToNow(deps: Deps): Promise<boolean> {
  if (!webhooksOn(deps.config)) return true
  const cursor = await deps.store.getWebhookCursor()
  const end = walkEnd(deps.clock.now())
  if (cursor !== null && cursor >= end) return true
  return deps.store.setWebhookCursor(end, cursor)
}

async function drainMinute(run: Run, minute: Minute): Promise<Outcome> {
  const due = (await run.deps.store.listDueWebhookDeliveries(minute)).filter(
    d => !run.tried.has(refOf(d))
  )
  const outcomes = await mapLimit(due, CONCURRENCY, d => deliverSafely(run, d))
  if (outcomes.includes('stop')) return 'stop'
  return outcomes.includes('busy') ? 'busy' : 'done'
}

async function deliverSafely(run: Run, listed: WebhookDeliveryRecord): Promise<Outcome> {
  if (Date.now() > run.sendBy) return 'stop'
  const { store, clock } = run.deps
  const lease = leaseFrom(clock.now())
  let delivery: WebhookDeliveryRecord | null
  try {
    delivery = await store.leaseWebhookDelivery(listed, lease.now, lease.until)
  } catch (err) {
    logWebhook('error', 'webhook delivery lease failed', {
      webhook: listed.webhookId,
      err: errorName(err),
    })
    return 'busy'
  }
  if (!delivery) return 'busy'
  run.tried.add(refOf(delivery))
  try {
    await deliver(run, delivery)
    return 'done'
  } catch (err) {
    // A store call failed around the send; the lease runs out and a later drain tries again.
    logWebhook('error', 'webhook delivery failed', {
      webhook: delivery.webhookId,
      event: delivery.type,
      err: errorName(err),
    })
    return 'busy'
  }
}

/** What one attempt came to. */
interface Attempt {
  ok: boolean
  status?: number
  error?: string
  durationMs: number
}

async function deliver(run: Run, delivery: WebhookDeliveryRecord) {
  const { deps } = run
  const { store } = deps
  const webhook = await store.getWebhook(delivery.siteId, delivery.webhookId)
  const test = delivery.type === 'webhook.test'
  if (!webhook || (!webhook.active && !test)) {
    run.result.dropped++
    if (!(await store.finishWebhookDelivery(delivery))) lost(delivery)
    return
  }
  const attempt = await send(run, delivery, webhook.url, webhook.secret)
  const at = deps.clock.now().toISOString()
  const number = delivery.attempts + 1
  await store.addWebhookLog({
    siteId: delivery.siteId,
    webhookId: delivery.webhookId,
    eventId: delivery.eventId,
    type: delivery.type,
    at,
    attempt: number,
    ok: attempt.ok,
    ...(attempt.status !== undefined ? { status: attempt.status } : {}),
    ...(attempt.error !== undefined ? { error: attempt.error } : {}),
    durationMs: attempt.durationMs,
  })
  const last: WebhookLastDelivery = {
    at,
    ok: attempt.ok,
    ...(attempt.status !== undefined ? { status: attempt.status } : {}),
    ...(attempt.error !== undefined ? { error: attempt.error } : {}),
  }
  if (attempt.ok) {
    run.result.sent++
    if (!(await store.finishWebhookDelivery(delivery))) lost(delivery)
    await store.recordWebhookDelivery(delivery.siteId, delivery.webhookId, last, 'reset')
    return
  }
  const fields = {
    webhook: delivery.webhookId,
    event: delivery.type,
    attempt: number,
    ...(attempt.status !== undefined ? { status: attempt.status } : {}),
    ...(attempt.error !== undefined ? { error: attempt.error } : {}),
  }
  if (test || number >= WEBHOOK_MAX_ATTEMPTS) {
    run.result.givenUp++
    logWebhook('warn', 'webhook delivery given up', fields)
    if (!(await store.finishWebhookDelivery(delivery))) lost(delivery)
    const now = await store.recordWebhookDelivery(
      delivery.siteId,
      delivery.webhookId,
      last,
      test ? 'keep' : 'add'
    )
    if (now?.active && now.failures >= WEBHOOK_DISABLE_AFTER) await disable(run, now.siteId, now.id)
    return
  }
  run.result.retrying++
  logWebhook('info', 'webhook delivery failed: retrying', fields)
  const wait = backoffMinutes(WEBHOOK_RETRY_MINUTES, number)
  const retryAt = minuteOf(new Date(run.now.getTime() + wait * 60_000))
  let to = retryAt > run.floor ? retryAt : run.floor
  if (to <= delivery.due) to = addMinutes(delivery.due, 1)
  if (!(await store.rescheduleWebhookDelivery(delivery, to, number))) lost(delivery)
  await store.recordWebhookDelivery(delivery.siteId, delivery.webhookId, last, 'keep')
}

const lost = (d: WebhookDeliveryRecord) =>
  logWebhook('warn', 'webhook delivery lease lost', { webhook: d.webhookId, event: d.type })

/** Turn the webhook off for failing, as it is now (it may have changed since it was read). */
async function disable(run: Run, siteId: string, id: string) {
  const { store, clock } = run.deps
  for (let i = 0; i < 3; i++) {
    const webhook = await store.getWebhook(siteId, id)
    if (!webhook?.active || webhook.failures < WEBHOOK_DISABLE_AFTER) return
    const off = {
      ...webhook,
      active: false,
      disabledReason: 'failing' as const,
      updatedAt: clock.now().toISOString(),
    }
    if (await store.putWebhook(off, webhook.updatedAt)) {
      run.result.disabled++
      logWebhook('warn', 'webhook turned off: its deliveries kept failing', {
        webhook: id,
        failures: webhook.failures,
      })
      return
    }
  }
}

/** Sign and POST the message (see the header). Never throws. */
async function send(
  run: Run,
  delivery: WebhookDeliveryRecord,
  url: string,
  sealed: string
): Promise<Attempt> {
  const { deps } = run
  const started = Date.now()
  const done = (fields: Omit<Attempt, 'durationMs'>): Attempt => ({
    ...fields,
    durationMs: Date.now() - started,
  })
  if (webhookUrlProblem(deps.config, url)) return done({ ok: false, error: 'url_refused' })
  const secret = openWebhookSecret(deps, delivery.siteId, delivery.webhookId, sealed)
  if (secret === null) {
    logWebhook('error', 'webhook secret does not open: was SITE_SECRETS_KEY changed?', {
      webhook: delivery.webhookId,
    })
    return done({ ok: false, error: 'secret_unreadable' })
  }
  const timestamp = Math.floor(deps.clock.now().getTime() / 1000)
  const signature = await signWebhook(secret, delivery.eventId, timestamp, delivery.body)
  const fetcher = deps.webhookFetch ?? fetch
  try {
    const res = await fetcher(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Fling-Webhooks/1',
        'webhook-id': delivery.eventId,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signature,
      },
      body: delivery.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    // The answer's body is not kept: let the connection go.
    await res.body?.cancel().catch(() => {})
    if (res.status >= 200 && res.status < 300) return done({ ok: true, status: res.status })
    if (res.status >= 300 && res.status < 400) {
      return done({ ok: false, status: res.status, error: 'redirect' })
    }
    // `redirect: 'manual'` in a browser-like runtime answers an opaque redirect, status 0.
    if (res.status === 0) return done({ ok: false, error: 'redirect' })
    return done({ ok: false, status: res.status })
  } catch (err) {
    return done({ ok: false, error: failureOf(err) })
  }
}

/** A failed fetch, in a word: `timeout`, `address_refused` (the guarded fetch) or `network`. */
function failureOf(err: unknown): string {
  // Node's fetch wraps what went wrong connecting in `cause`.
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 4; depth++) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'timeout'
    if (e.name === WEBHOOK_ADDRESS_REFUSED) return 'address_refused'
    e = e.cause
  }
  return 'network'
}
