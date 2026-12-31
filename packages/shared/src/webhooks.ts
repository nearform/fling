// Site webhooks: the contract between Fling and the systems a site's owners point it at, and the
// API's (`/api/sites/:name/webhooks`) every client reads. Browser-safe (zod only).
//
// A webhook belongs to a site and covers its root and every Path. For each change it subscribes
// to, Fling POSTs one JSON message (a **webhook event**, `WebhookEventSchema`), signed to the
// Standard Webhooks spec with a secret Fling generated. Every message names the Path it happened
// in (`path`, or null at the site's root) and the page (`page`, a path on the site without its
// leading or trailing `/`: `PAY-412`, `""` for the home page), so one webhook serves a site with many Paths and the receiver routes on `path`.
//
// The payload is frozen when the change happens: a retry sends the same bytes, under the same
// `id` (the `webhook-id` header), so a receiver deduplicates on it.

import { z } from 'zod'

/** The most webhooks one site may have. */
export const WEBHOOKS_PER_SITE_MAX = 5
/** Deliveries given up in a row, with no success between, after which Fling turns a webhook off. */
export const WEBHOOK_DISABLE_AFTER = 20
/** Characters in a webhook's URL. */
export const WEBHOOK_URL_MAX = 2048

/** The events a webhook can subscribe to. `webhook.test` is sent only by Test, to one webhook. */
export const WEBHOOK_EVENTS = [
  'response.created',
  'response.updated',
  'suggestion.created',
  'suggestion.removed',
  'suggestion.rejected',
  'suggestion.taken',
  'version.live',
  'comment.created',
  'comment.resolved',
] as const
export const WebhookEventNameSchema = z.enum(WEBHOOK_EVENTS)
export type WebhookEventName = z.infer<typeof WebhookEventNameSchema>

/** Every event type a message can carry: the catalogue and `webhook.test`. */
export const WEBHOOK_EVENT_TYPES = [...WEBHOOK_EVENTS, 'webhook.test'] as const
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]

/** What each event means, in words, for the settings page, the CLI and MCP. */
export const WEBHOOK_EVENT_TEXT: Record<WebhookEventType, string> = {
  'response.created': 'Someone answered a form',
  'response.updated': 'Someone answered a page’s form again, changing their response',
  'suggestion.created': 'Someone suggested an edit',
  'suggestion.removed': 'Its author dropped a suggested edit',
  'suggestion.rejected': 'An owner or publisher rejected a suggested edit',
  'suggestion.taken': 'A publish took a suggested edit in (it was approved)',
  'version.live': 'A version went live: a publish or a rollback, of the site or a Path',
  'comment.created': 'Someone commented or replied',
  'comment.resolved': 'Someone resolved a comment thread',
  'webhook.test': 'A test message, sent from the webhook’s settings',
}

/** Each event's short name, for chips and tables; `WEBHOOK_EVENT_TEXT` says what it means. */
export const WEBHOOK_EVENT_LABELS: Record<WebhookEventType, string> = {
  'response.created': 'New response',
  'response.updated': 'Response changed',
  'suggestion.created': 'Edit suggested',
  'suggestion.removed': 'Suggestion dropped',
  'suggestion.rejected': 'Suggestion rejected',
  'suggestion.taken': 'Suggestion taken in',
  'version.live': 'Version live',
  'comment.created': 'New comment',
  'comment.resolved': 'Thread resolved',
  'webhook.test': 'Test',
}

/** What a webhook subscribes to: every event (`*`), or the ones listed. */
export const WebhookEventsSchema = z.union([
  z.literal('*'),
  z.array(WebhookEventNameSchema).min(1).max(WEBHOOK_EVENTS.length),
])
export type WebhookEvents = z.infer<typeof WebhookEventsSchema>

/** Whether a webhook subscribed to `events` hears of `type` (a test reaches it whatever it lists). */
export function webhookHears(events: WebhookEvents, type: WebhookEventType): boolean {
  return type === 'webhook.test' || events === '*' || events.includes(type)
}

// ---- the message ----------------------------------------------------------------------------

/** Who made the change: a signed-in person, or a guest (never named: unverified). */
export const WebhookActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), email: z.string(), name: z.string().nullable() }),
  z.object({ kind: z.literal('guest') }),
])
export type WebhookActor = z.infer<typeof WebhookActorSchema>

/** A form response: its form, its id (the comment it is), the answers and the version answered. */
const ResponseDataSchema = z.object({
  formId: z.string(),
  responseId: z.string(),
  answers: z.record(z.string(), z.unknown()),
  /** the response's summary line, as the review page shows it */
  summary: z.string(),
  versionId: z.string().nullable(),
})

/** A suggested edit, as its author made it. */
const SuggestionCreatedDataSchema = z.object({
  suggestionId: z.string(),
  /** the version's file the block is in (`notes/index.html`) */
  file: z.string(),
  /** the block's key in its file */
  block: z.string(),
  /** plain-text summaries of the block before and after */
  before: z.string(),
  after: z.string(),
  /** the version it was suggested on */
  versionId: z.string(),
})

/** A suggestion that was dropped or rejected; `author`: who suggested it. */
const SuggestionClosedDataSchema = z.object({
  suggestionId: z.string(),
  author: z.string(),
})

/** A suggestion a publish took in: the version it went live in. */
const SuggestionTakenDataSchema = z.object({
  suggestionId: z.string(),
  author: z.string(),
  file: z.string(),
  block: z.string(),
  versionId: z.string(),
})

/** A version that went live, and how: a publish or a rollback. */
const VersionLiveDataSchema = z.object({
  versionId: z.string(),
  cause: z.enum(['publish', 'rollback']),
  /** the version it replaced, null for the first */
  previousVersionId: z.string().nullable(),
})

/** A comment: a thread's first or a reply (`threadId` is the thread's first comment). */
const CommentCreatedDataSchema = z.object({
  commentId: z.string(),
  threadId: z.string(),
  body: z.string(),
  /** the page it is on */
  url: z.string(),
})

const CommentResolvedDataSchema = z.object({
  commentId: z.string(),
  /** the thread's first comment, as it reads now; absent for a form response */
  body: z.string().optional(),
  url: z.string(),
})

const WebhookTestDataSchema = z.object({ webhookId: z.string() })

/** Each event type's `data`. */
export const WEBHOOK_DATA_SCHEMAS = {
  'response.created': ResponseDataSchema,
  'response.updated': ResponseDataSchema,
  'suggestion.created': SuggestionCreatedDataSchema,
  'suggestion.removed': SuggestionClosedDataSchema,
  'suggestion.rejected': SuggestionClosedDataSchema,
  'suggestion.taken': SuggestionTakenDataSchema,
  'version.live': VersionLiveDataSchema,
  'comment.created': CommentCreatedDataSchema,
  'comment.resolved': CommentResolvedDataSchema,
  'webhook.test': WebhookTestDataSchema,
} satisfies Record<WebhookEventType, z.ZodType>

export type WebhookEventData = {
  [K in WebhookEventType]: z.infer<(typeof WEBHOOK_DATA_SCHEMAS)[K]>
}

const envelope = {
  /** the event's id, the same on every retry (`webhook-id`): `evt_…` */
  id: z.string(),
  /** when it happened (ISO 8601) */
  timestamp: z.string(),
  site: z.object({ name: z.string(), url: z.string() }),
  /** the Path's folder it happened in, or null at the site's root */
  path: z.string().nullable(),
  /**
   * the page, as a path on the site without its leading or trailing `/` (`PAY-412`,
   * `PAY-412/intro.html`, `""` for the site's home page), or null when it is about no page
   * (`version.live`)
   */
  page: z.string().nullable(),
  actor: WebhookActorSchema,
}

const eventOf = <T extends WebhookEventType>(type: T) =>
  z.object({ ...envelope, type: z.literal(type), data: WEBHOOK_DATA_SCHEMAS[type] })

/** One message, as a receiver gets it: the envelope, and `data` by `type`. */
export const WebhookEventSchema = z.discriminatedUnion('type', [
  eventOf('response.created'),
  eventOf('response.updated'),
  eventOf('suggestion.created'),
  eventOf('suggestion.removed'),
  eventOf('suggestion.rejected'),
  eventOf('suggestion.taken'),
  eventOf('version.live'),
  eventOf('comment.created'),
  eventOf('comment.resolved'),
  eventOf('webhook.test'),
])
export type WebhookEvent = z.infer<typeof WebhookEventSchema>

// ---- the API --------------------------------------------------------------------------------

/** How the last delivery went: `ok` only for a 2xx; `status` when the receiver answered. */
export const WebhookLastDeliverySchema = z.object({
  at: z.string(),
  ok: z.boolean(),
  status: z.number().int().optional(),
  error: z.string().optional(),
})
export type WebhookLastDelivery = z.infer<typeof WebhookLastDeliverySchema>

/** A webhook as its site's owners see it: never its secret (`WebhookSecretSchema`). */
export const WebhookSchema = z.object({
  id: z.string(),
  url: z.string(),
  events: WebhookEventsSchema,
  active: z.boolean(),
  /** why it is off when Fling turned it off: its deliveries kept failing */
  disabledReason: z.enum(['failing']).optional(),
  /** when Fling turned it off for failing (ISO 8601), or null; turning it back on clears it */
  disabledAt: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  lastDelivery: WebhookLastDeliverySchema.nullable(),
})
export type Webhook = z.infer<typeof WebhookSchema>

export const WebhookListSchema = z.object({ webhooks: z.array(WebhookSchema) })
export type WebhookList = z.infer<typeof WebhookListSchema>

const WebhookUrlSchema = z.string().trim().min(1).max(WEBHOOK_URL_MAX)

/** POST /api/sites/:name/webhooks */
export const CreateWebhookRequestSchema = z.object({
  url: WebhookUrlSchema,
  events: WebhookEventsSchema.default('*'),
})
export type CreateWebhookRequest = z.input<typeof CreateWebhookRequestSchema>

/**
 * A webhook just made. The secret is never in an API answer but the reveal: `secretUrl` is the
 * app's page where an owner, signed in from a browser, reveals it
 * (`/sites/<name>/settings#webhook-<id>`).
 */
export const CreatedWebhookSchema = WebhookSchema.extend({ secretUrl: z.string() })
export type CreatedWebhook = z.infer<typeof CreatedWebhookSchema>

/**
 * GET /api/sites/:name/webhooks/:id/secret, and a rotation's answer: the signing secret
 * (`whsec_…`). Owners only, from a browser session only (no API key, CLI token or MCP OAuth).
 */
export const WebhookSecretSchema = z.object({ secret: z.string() })
export type WebhookSecret = z.infer<typeof WebhookSecretSchema>

/** PATCH /api/sites/:name/webhooks/:id: what changes (at least one). */
export const UpdateWebhookRequestSchema = z
  .object({
    url: WebhookUrlSchema.optional(),
    events: WebhookEventsSchema.optional(),
    active: z.boolean().optional(),
  })
  .refine(r => r.url !== undefined || r.events !== undefined || r.active !== undefined, {
    message: 'Change the url, the events or whether it is active',
  })
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequestSchema>

/** POST /api/sites/:name/webhooks/:id/test: the test message's id (its `webhook-id`). */
export const WebhookTestResponseSchema = z.object({ eventId: z.string() })
export type WebhookTestResponse = z.infer<typeof WebhookTestResponseSchema>

/** One delivery attempt, for "Recent deliveries". No body: the receiver's answer is not kept. */
export const WebhookDeliverySchema = z.object({
  id: z.string(),
  webhookId: z.string(),
  eventId: z.string(),
  type: z.enum(WEBHOOK_EVENT_TYPES),
  at: z.string(),
  /** 1 for the first attempt */
  attempt: z.number().int(),
  ok: z.boolean(),
  /** the receiver's HTTP status, when it answered */
  status: z.number().int().optional(),
  /** why it failed without an answer (`timeout`, `network`, `redirect`, …) */
  error: z.string().optional(),
  durationMs: z.number().int(),
})
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>

export const WebhookDeliveryListSchema = z.object({ deliveries: z.array(WebhookDeliverySchema) })
export type WebhookDeliveryList = z.infer<typeof WebhookDeliveryListSchema>

// ---- the clients' words (CLI, MCP) ------------------------------------------------------------

/** Where an owner copies a webhook's signing secret, said once the webhook is made. */
export const webhookSecretNote = (secretUrl: string) => `Copy the signing secret from ${secretUrl}`

/** What a webhook subscribes to, in words: "all events" or its list. */
export const webhookEventsText = (events: WebhookEvents) =>
  events === '*' ? 'all events' : events.join(', ')

/** Whether a webhook sends, in words, with why Fling turned it off. */
export const webhookStateText = (w: Pick<Webhook, 'active' | 'disabledReason'>) =>
  w.active ? 'on' : w.disabledReason === 'failing' ? 'off: its deliveries kept failing' : 'off'

/** How a delivery went: "200", "failed: 500", "failed: timeout". */
export const webhookOutcomeText = (d: Pick<WebhookLastDelivery, 'ok' | 'status' | 'error'>) =>
  d.ok ? String(d.status ?? 'ok') : `failed: ${d.status ?? d.error ?? 'error'}`

/**
 * A list of events as a person types it (`response.created,version.live`, or `*` / `all` for
 * every one); an error names what isn't an event.
 */
export function parseWebhookEvents(
  raw: string | readonly string[]
): { events: WebhookEvents } | { error: string } {
  const names = (typeof raw === 'string' ? raw.split(',') : raw.flatMap(r => r.split(',')))
    .map(n => n.trim())
    .filter(Boolean)
  if (names.length === 0 || names.some(n => n === '*' || n === 'all')) return { events: '*' }
  const unknown = names.filter(n => !(WEBHOOK_EVENTS as readonly string[]).includes(n))
  if (unknown.length) {
    return {
      error: `Not a webhook event: ${unknown.join(', ')}. The events: ${WEBHOOK_EVENTS.join(', ')} (or * for all)`,
    }
  }
  return { events: [...new Set(names)] as WebhookEventName[] }
}
