/**
 * `emitWebhook`: how an action tells a site's webhooks that something happened. Called in the
 * request, after the action's own writes, it reads the site's webhooks (one prefix query) and
 * queues one delivery for each active webhook that subscribes to the event, with the event's
 * marker, in one transaction (`Store.queueWebhookDeliveries`). It never sends, never waits on a
 * receiver, and never fails the action (an error is logged and swallowed). The drainer delivers.
 *
 * The message is built and frozen here (`WebhookDeliveryRecord.body`): what a receiver gets is
 * the change as it was, however long its delivery takes, and every retry sends the same bytes.
 *
 * Event ids are derived from the cause (`<type>:<siteId>:<commentId>`, `…:<updatedAt>` for a
 * response answered again, `…:<suggestionId>:<versionId>` for one taken in, and so on), so a
 * retried request queues the event once.
 *
 * Nothing is read or queued while the instance has webhooks off (`WEBHOOKS`), nor while an admin
 * impersonates the actor: nothing done in an impersonated session may outlive it.
 *
 * `path` is the Path the change happened in, from its Target: a suggestion's and a publish's are
 * known; a comment's or a response's page is mapped as `targetForFile` (suggestion-service.ts)
 * maps a file, by its first folder, read only once some webhook will hear of it.
 */
import { createHash } from 'node:crypto'
import {
  type CommentAuthor,
  siteLabel,
  siteUrl,
  type WebhookActor,
  type WebhookEvent,
  type WebhookEventData,
  type WebhookEventName,
  webhookHears,
} from '@fling/shared'
import type { Acting } from '../notifications/notify.ts'
import { isLivePath } from '../paths.ts'
import {
  type CommentRecord,
  minuteOf,
  type SiteRecord,
  type WebhookRecord,
} from '../store/types.ts'
import type { Target } from '../target.ts'
import type { Deps } from '../types.ts'
import { errorName, logWebhook } from './log.ts'

/**
 * Where the change happened: in a target (the site's root or a Path) and, when it is about one,
 * on a page; or only on a page of the site, whose Path is worked out from its first folder.
 */
export type WebhookPlace = { target: Target; page: string | null } | { page: string }

/** Who made the change: a comment's author, or a signed-in person by address. */
export type WebhookActorOf = CommentAuthor | { kind: 'guest' } | string

/** An event as an action reports it. */
export type NewWebhookEvent = {
  [K in WebhookEventName]: {
    type: K
    /** what makes the id: the same cause, the same event */
    cause: string
    actor: WebhookActorOf
    place: WebhookPlace
    data: WebhookEventData[K]
  }
}[WebhookEventName]

/** The message id of the event with this type and cause: `evt_` and 32 hex characters. */
export const webhookEventId = (type: string, cause: string) =>
  `evt_${createHash('sha256').update(`${type}:${cause}`).digest('hex').slice(0, 32)}`

/** Queue the event for the site's webhooks that hear of it. Never throws. */
export async function emitWebhook(
  deps: Deps,
  site: SiteRecord,
  event: NewWebhookEvent,
  acting: Acting = {}
): Promise<void> {
  if (!deps.config.webhooks || acting.impersonator !== undefined) return
  try {
    const webhooks = (await deps.store.listWebhooks(site.id)).filter(
      w => w.active && webhookHears(w.events, event.type)
    )
    if (webhooks.length === 0) return
    const now = deps.clock.now()
    const id = webhookEventId(event.type, event.cause)
    const { path, page } = await placeOf(deps, site, event.place)
    const message = {
      id,
      type: event.type,
      timestamp: now.toISOString(),
      site: { name: site.name, url: siteUrlOf(deps, site) },
      path,
      page: page === null ? null : messagePage(page),
      actor: await actorOf(deps, event.actor),
      data: event.data,
    } as WebhookEvent
    const body = JSON.stringify(message)
    await deps.store.queueWebhookDeliveries(
      site.id,
      id,
      webhooks.map(w => ({
        siteId: site.id,
        webhookId: w.id,
        eventId: id,
        type: event.type,
        body,
        createdAt: message.timestamp,
      })),
      minuteOf(now)
    )
  } catch (err) {
    logWebhook('error', 'webhook emit failed', { event: event.type, err: errorName(err) })
  }
}

/**
 * A page as a message names it: a path on the site without its leading or trailing `/`
 * (`/PAY-412/` → `PAY-412`, `/PAY-412/intro.html` → `PAY-412/intro.html`, `/` → `""`).
 */
export const messagePage = (page: string) => page.replace(/^\/+|\/+$/g, '')

const siteUrlOf = (deps: Deps, site: SiteRecord) =>
  siteUrl(siteLabel(site.name), deps.config.sitesDomain, `${deps.config.siteScheme}:`)

/** The page's URL on the site (`page`: `/notes/`). */
export const pageUrl = (deps: Deps, site: SiteRecord, page: string) =>
  `${siteUrlOf(deps, site)}${page.replace(/^\//, '')}`

async function placeOf(deps: Deps, site: SiteRecord, place: WebhookPlace) {
  if ('target' in place) return { path: place.target.path?.folder ?? null, page: place.page }
  const file = place.page.replace(/^\//, '')
  const slash = file.indexOf('/')
  if (slash > 0) {
    const path = await deps.store.getPath(site.id, file.slice(0, slash))
    if (path && isLivePath(path)) return { path: path.folder, page: place.page }
  }
  return { path: null, page: place.page }
}

async function actorOf(deps: Deps, actor: WebhookActorOf): Promise<WebhookActor> {
  const email = typeof actor === 'string' ? actor : actor.kind === 'user' ? actor.email : null
  if (email === null) return { kind: 'guest' }
  const name = (await deps.store.getUser(email))?.name?.trim()
  return { kind: 'user', email, name: name && name !== email ? name : null }
}

/**
 * Test (`POST …/webhooks/:id/test`): a `webhook.test` message to this one webhook, due now, whether
 * it is on or off. Its id is the event's (`evt_…`).
 */
export async function queueWebhookTest(
  deps: Deps,
  site: SiteRecord,
  webhook: Pick<WebhookRecord, 'id'>,
  by: string
): Promise<string> {
  const now = deps.clock.now()
  const id = webhookEventId('webhook.test', `${site.id}:${webhook.id}:${now.toISOString()}`)
  const message: WebhookEvent = {
    id,
    type: 'webhook.test',
    timestamp: now.toISOString(),
    site: { name: site.name, url: siteUrlOf(deps, site) },
    path: null,
    page: null,
    actor: await actorOf(deps, by),
    data: { webhookId: webhook.id },
  }
  await deps.store.queueWebhookDeliveries(
    site.id,
    id,
    [
      {
        siteId: site.id,
        webhookId: webhook.id,
        eventId: id,
        type: 'webhook.test',
        body: JSON.stringify(message),
        createdAt: message.timestamp,
      },
    ],
    minuteOf(now)
  )
  return id
}

// --- what the actions call ---

/** A comment was added (a thread or a reply): `comment.created`. */
export function emitComment(deps: Deps, site: SiteRecord, comment: CommentRecord, acting: Acting) {
  return emitWebhook(
    deps,
    site,
    {
      type: 'comment.created',
      cause: `${site.id}:${comment.id}`,
      actor: comment.author,
      place: { page: comment.path },
      data: {
        commentId: comment.id,
        threadId: comment.parentId ?? comment.id,
        body: comment.body,
        url: pageUrl(deps, site, comment.path),
      },
    },
    acting
  )
}

/**
 * A form was answered: `response.created` for a new response, `response.updated` for a page's
 * response answered again (each answer its own event, by `updatedAt`).
 */
export function emitResponse(
  deps: Deps,
  site: SiteRecord,
  response: CommentRecord,
  acting: Acting
) {
  if (!response.response) return Promise.resolve()
  const again = response.updatedAt !== undefined
  const { formId, data, versionId } = response.response
  const payload = {
    formId,
    responseId: response.id,
    answers: data,
    summary: response.body,
    versionId,
  }
  const base = {
    actor: response.author,
    place: { page: response.path },
    data: payload,
  }
  return emitWebhook(
    deps,
    site,
    again
      ? {
          type: 'response.updated',
          cause: `${site.id}:${response.id}:${response.updatedAt}`,
          ...base,
        }
      : { type: 'response.created', cause: `${site.id}:${response.id}`, ...base },
    acting
  )
}

/** A thread was resolved (`resolvedAt`: when): `comment.resolved`. */
export function emitResolved(deps: Deps, site: SiteRecord, comment: CommentRecord, acting: Acting) {
  return emitWebhook(
    deps,
    site,
    {
      type: 'comment.resolved',
      cause: `${site.id}:${comment.id}:${comment.resolvedAt}`,
      actor: comment.resolvedBy ?? { kind: 'guest' },
      place: { page: comment.path },
      data: {
        commentId: comment.id,
        ...(comment.response === undefined ? { body: comment.body } : {}),
        url: pageUrl(deps, site, comment.path),
      },
    },
    acting
  )
}
