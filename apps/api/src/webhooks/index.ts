/**
 * What the API offers about a site's webhooks (the `webhooks` capability; without it these answer
 * 404, like a route that isn't there):
 *
 *   GET    /api/sites/:name/webhooks                  the site's webhooks, never a secret
 *   POST   /api/sites/:name/webhooks                  { url, events? } add one (201): the webhook
 *                                                     and `secretUrl`, the app's page where an
 *                                                     owner reveals its secret; never the secret
 *   PATCH  /api/sites/:name/webhooks/:id              { url?, events?, active? } change one;
 *                                                     turning it on clears why it went off
 *   DELETE /api/sites/:name/webhooks/:id              remove one (204)
 *   GET    /api/sites/:name/webhooks/:id/secret       its signing secret: owners, browser only
 *   POST   /api/sites/:name/webhooks/:id/rotate       a new signing secret: browser only
 *   POST   /api/sites/:name/webhooks/:id/test         queue a `webhook.test` message, due now (202)
 *   GET    /api/sites/:name/webhooks/:id/deliveries   its recent delivery attempts, newest first
 *
 * Every one is `site.webhooks` (policy.ts: owners, and admins from their browser session,
 * audited), so a refusal is a 404 like a missing site. A webhook not on the site is 404 too.
 *
 * The secret is for people, never agents: it is revealed and rotated only from a browser session
 * (403 `session_required` for an API key, a `fling login` token or an MCP OAuth token), never while
 * an admin impersonates (403 `impersonating`: it would outlive the session), and revealed to the
 * site's owners only (an admin who isn't one gets the 404 of any refusal). Every other answer
 * leaves it out, so the CLI and MCP hand people the `secretUrl` instead.
 *
 * Refusals besides: 400 `invalid_webhook_url` (url.ts), 409 `too_many_webhooks` once the site has
 * WEBHOOKS_PER_SITE_MAX, 409 `webhook_changed` when it changed while being changed.
 */
import {
  type CreatedWebhook,
  type CreateWebhookRequest,
  CreateWebhookRequestSchema,
  type UpdateWebhookRequest,
  WEBHOOKS_PER_SITE_MAX,
  type Webhook,
  type WebhookDelivery,
} from '@fling/shared'
import { ApiError, conflict, forbidden, notFound } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'
import { requireSite } from '../sites.ts'
import type { SiteRecord, User, WebhookLogRecord, WebhookRecord } from '../store/types.ts'
import type { AuthVia, Deps } from '../types.ts'
import { queueWebhookTest } from './emit.ts'
import { newWebhookSecret, openWebhookSecret, sealWebhookSecret, webhooksOn } from './sign.ts'
import { checkWebhookUrl } from './url.ts'

/** Recent attempts listed, at most. */
export const WEBHOOK_DELIVERIES_LISTED = 50

/** How the request was made, for the browser-only routes. */
export interface Caller {
  via: AuthVia
  impersonator?: string | undefined
}

/** 404 unless the instance has webhooks: the routes are not there without them. */
function requireWebhooks(deps: Deps) {
  if (!webhooksOn(deps.config)) throw notFound()
}

/** 403 unless the request comes from a browser session that isn't an impersonation. */
function requireBrowser(caller: Caller) {
  if (caller.via !== 'session') {
    throw forbidden(
      'A webhook’s signing secret is shown only in the browser: open the site’s settings',
      'session_required'
    )
  }
  if (caller.impersonator !== undefined) {
    throw forbidden('Not while impersonating: a signing secret would outlive it', 'impersonating')
  }
}

/** The app's page where an owner reveals the webhook's secret. */
export const secretUrlOf = (deps: Deps, site: Pick<SiteRecord, 'name'>, id: string) =>
  `${deps.config.appOrigin}/sites/${encodeURIComponent(site.name)}/settings#webhook-${id}`

export function toWebhook(r: WebhookRecord): Webhook {
  return {
    id: r.id,
    url: r.url,
    events: r.events,
    active: r.active,
    ...(r.disabledReason ? { disabledReason: r.disabledReason } : {}),
    disabledAt: r.disabledAt ?? null,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    lastDelivery: r.lastDelivery ?? null,
  }
}

const toDelivery = (r: WebhookLogRecord): WebhookDelivery => ({
  id: r.id,
  webhookId: r.webhookId,
  eventId: r.eventId,
  type: r.type,
  at: r.at,
  attempt: r.attempt,
  ok: r.ok,
  ...(r.status !== undefined ? { status: r.status } : {}),
  ...(r.error !== undefined ? { error: r.error } : {}),
  durationMs: r.durationMs,
})

async function siteFor(deps: Deps, user: User, name: string) {
  requireWebhooks(deps)
  return requireSite(deps, user, name, 'site.webhooks')
}

async function webhookOf(deps: Deps, site: SiteRecord, id: string) {
  const webhook = await deps.store.getWebhook(site.id, id)
  if (!webhook) throw notFound(`No webhook ${id} on ${site.name}`)
  return webhook
}

export async function listWebhooks(deps: Deps, user: User, name: string): Promise<Webhook[]> {
  const site = await siteFor(deps, user, name)
  return (await deps.store.listWebhooks(site.id)).map(toWebhook)
}

export async function createWebhook(
  deps: Deps,
  user: User,
  name: string,
  req: CreateWebhookRequest
): Promise<CreatedWebhook> {
  const site = await siteFor(deps, user, name)
  const { url, events } = CreateWebhookRequestSchema.parse(req)
  const checked = checkWebhookUrl(deps.config, url)
  if ((await deps.store.listWebhooks(site.id)).length >= WEBHOOKS_PER_SITE_MAX) {
    throw conflict(
      `A site has at most ${WEBHOOKS_PER_SITE_MAX} webhooks: remove one first`,
      'too_many_webhooks'
    )
  }
  const id = newId().toLowerCase()
  const at = deps.clock.now().toISOString()
  const record: WebhookRecord = {
    siteId: site.id,
    id,
    url: checked,
    secret: sealWebhookSecret(deps, site.id, id, newWebhookSecret()),
    events,
    active: true,
    failures: 0,
    createdBy: user.email,
    createdAt: at,
    updatedAt: at,
  }
  if (!(await deps.store.putWebhook(record, null))) {
    throw conflict('That webhook was just made: try again', 'webhook_changed')
  }
  return { ...toWebhook(record), secretUrl: secretUrlOf(deps, site, id) }
}

/** Write the webhook as `change` makes it, from what was read; 409 when it changed meanwhile. */
async function changeWebhook(
  deps: Deps,
  site: SiteRecord,
  id: string,
  change: (w: WebhookRecord) => WebhookRecord
): Promise<WebhookRecord> {
  const webhook = await webhookOf(deps, site, id)
  let at = deps.clock.now().toISOString()
  // A change in the same millisecond as the last still moves `updatedAt`, the write's condition.
  if (at <= webhook.updatedAt) at = new Date(Date.parse(webhook.updatedAt) + 1).toISOString()
  const next = { ...change(webhook), updatedAt: at }
  if (!(await deps.store.putWebhook(next, webhook.updatedAt))) {
    throw conflict('The webhook changed meanwhile: look again and retry', 'webhook_changed')
  }
  return next
}

export async function updateWebhook(
  deps: Deps,
  user: User,
  name: string,
  id: string,
  req: UpdateWebhookRequest
): Promise<Webhook> {
  const site = await siteFor(deps, user, name)
  const url = req.url === undefined ? undefined : checkWebhookUrl(deps.config, req.url)
  const next = await changeWebhook(deps, site, id, w => {
    const out: WebhookRecord = { ...w }
    if (url !== undefined) out.url = url
    if (req.events !== undefined) out.events = req.events
    if (req.active !== undefined) {
      out.active = req.active
      // Turned back on: a fresh start, and no reason to be off.
      if (req.active) {
        delete out.disabledReason
        delete out.disabledAt
        out.failures = 0
      }
    }
    return out
  })
  return toWebhook(next)
}

export async function deleteWebhook(deps: Deps, user: User, name: string, id: string) {
  const site = await siteFor(deps, user, name)
  await webhookOf(deps, site, id)
  await deps.store.deleteWebhook(site.id, id)
}

export async function revealSecret(
  deps: Deps,
  user: User,
  caller: Caller,
  name: string,
  id: string
): Promise<{ secret: string }> {
  requireWebhooks(deps)
  requireBrowser(caller)
  // Admins manage webhooks; reading a secret is the owners' alone, so ask as the user without it.
  const { admin: _admin, ...asOwner } = user
  const site = await requireSite(deps, asOwner, name, 'site.webhooks')
  const webhook = await webhookOf(deps, site, id)
  const secret = openWebhookSecret(deps, site.id, id, webhook.secret)
  if (secret === null) {
    throw new ApiError(
      409,
      'secret_unreadable',
      'This webhook’s secret can’t be read (the instance’s key changed): rotate it'
    )
  }
  return { secret }
}

export async function rotateSecret(
  deps: Deps,
  user: User,
  caller: Caller,
  name: string,
  id: string
): Promise<{ secret: string }> {
  requireWebhooks(deps)
  requireBrowser(caller)
  const site = await requireSite(deps, user, name, 'site.webhooks')
  const secret = newWebhookSecret()
  await changeWebhook(deps, site, id, w => ({
    ...w,
    secret: sealWebhookSecret(deps, site.id, id, secret),
  }))
  return { secret }
}

export async function testWebhook(deps: Deps, user: User, name: string, id: string) {
  const site = await siteFor(deps, user, name)
  const webhook = await webhookOf(deps, site, id)
  return { eventId: await queueWebhookTest(deps, site, webhook, user.email) }
}

export async function webhookDeliveries(
  deps: Deps,
  user: User,
  name: string,
  id: string
): Promise<WebhookDelivery[]> {
  const site = await siteFor(deps, user, name)
  await webhookOf(deps, site, id)
  return (await deps.store.listWebhookLogs(site.id, id, WEBHOOK_DELIVERIES_LISTED)).map(toDelivery)
}
