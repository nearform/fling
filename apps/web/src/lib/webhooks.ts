/**
 * The site page's Webhooks section (`webhooks` capability), its rules and words: who sees it and
 * who may read a secret, the deep link (`#webhook-<id>`, the `secretUrl` the CLI and MCP hand
 * people), the add form's event groups and what ticking them sends, and Recent deliveries as rows.
 */
import {
  type InstanceMetadata,
  type Me,
  type SiteDetail,
  WEBHOOK_DISABLE_AFTER,
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENTS,
  type Webhook,
  type WebhookDelivery,
  type WebhookEventName,
  type WebhookEvents,
  type WebhookLastDelivery,
} from '@fling/shared'
import { timeAgo } from './format'

type SiteRole = Pick<SiteDetail, 'role'> & { owner?: string | undefined }
type Viewer = Pick<Me, 'email' | 'admin' | 'impersonator'> | null | undefined

/** The add form's checklist, grouped. Every event is in exactly one group. */
export const WEBHOOK_EVENT_GROUPS: readonly {
  label: string
  events: readonly WebhookEventName[]
}[] = [
  { label: 'Responses', events: ['response.created', 'response.updated'] },
  {
    label: 'Suggested edits',
    events: ['suggestion.created', 'suggestion.removed', 'suggestion.rejected'],
  },
  { label: 'Approvals', events: ['suggestion.taken'] },
  { label: 'Publishes', events: ['version.live'] },
  { label: 'Comments', events: ['comment.created', 'comment.resolved'] },
]

/** Whether the viewer owns the site (servers before site roles name only its owner). */
function owns(site: SiteRole, me: Viewer): boolean {
  if (site.role) return site.role === 'owner'
  return me != null && site.owner === me.email
}

/**
 * Whether the site page shows the Webhooks section: the instance has webhooks and the viewer
 * manages the site's (`site.webhooks`: its owners, and admins).
 */
export function webhooksShown(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined,
  site: SiteRole,
  me: Viewer
): boolean {
  if (instance?.capabilities.webhooks !== true) return false
  return owns(site, me) || site.role === 'admin' || me?.admin === true
}

/**
 * What the viewer may do with a webhook's signing secret. Reading it is the owners' alone (an
 * admin who isn't one is answered 404); both reading and rotating need a session that isn't an
 * impersonation, where the API answers 403.
 */
export function secretAccess(site: SiteRole, me: Viewer): { reveal: boolean; rotate: boolean } {
  const impersonating = me?.impersonator !== undefined
  return { reveal: owns(site, me) && !impersonating, rotate: !impersonating }
}

/** A webhook's element id in the page, the `secretUrl`'s fragment. */
export const webhookAnchor = (id: string) => `webhook-${id}`

/** The webhook a location's hash (`#webhook-<id>`) points at, or null. */
export function webhookIdOfHash(hash: string): string | null {
  const m = /^#webhook-([A-Za-z0-9_-]+)$/.exec(hash)
  return m?.[1] ?? null
}

/** The tab a location asks for: Settings for a webhook's link, whatever `?tab=` says. */
export function askedSiteTab(tabParam: string | null, hash: string): string | null {
  return webhookIdOfHash(hash) ? 'settings' : tabParam
}

/** The events ticked for a webhook's subscription: all of them for `*`. */
export function tickedEvents(events: WebhookEvents): WebhookEventName[] {
  return events === '*' ? [...WEBHOOK_EVENTS] : [...events]
}

/**
 * What a checklist sends: `*` when every event is ticked (so the webhook also hears of events
 * added later), the ticked ones in the catalogue's order, or null when none is.
 */
export function eventsToSend(ticked: Iterable<WebhookEventName>): WebhookEvents | null {
  const set = new Set(ticked)
  const list = WEBHOOK_EVENTS.filter(e => set.has(e))
  if (list.length === 0) return null
  return list.length === WEBHOOK_EVENTS.length ? '*' : list
}

/** The note under the checklist: what the ticks mean. */
export function eventsNote(ticked: number): string {
  const all = WEBHOOK_EVENTS.length
  if (ticked >= all)
    return 'Every event is ticked, so this webhook also gets any event Fling adds later.'
  if (ticked === 0) return 'Tick at least one event.'
  return `${ticked} of ${all} events. New kinds of event Fling adds later are not sent.`
}

/** What a webhook hears, in its card's meta line: "Every event" or the short labels. */
export function eventsSummary(events: WebhookEvents): string {
  return events === '*' ? 'Every event' : events.map(e => WEBHOOK_EVENT_LABELS[e]).join(', ')
}

/** A webhook's address as its card shows it: the host, then the rest quieter. */
export function splitWebhookUrl(url: string): { host: string; rest: string } {
  try {
    const u = new URL(url)
    const rest = `${u.port ? `:${u.port}` : ''}${u.pathname === '/' ? '' : u.pathname}${u.search}`
    return { host: u.hostname, rest }
  } catch {
    return { host: url, rest: '' }
  }
}

/** Why an attempt failed without an answer, in words. */
export function failureText(error: string | undefined): string {
  switch (error) {
    case 'timeout':
      return 'Timed out'
    case 'network':
      return 'Unreachable'
    case 'redirect':
      return 'Redirected'
    case 'url_refused':
      return 'Address refused'
    case 'secret_unreadable':
      return 'Secret unreadable'
    default:
      return error ? error : 'Failed'
  }
}

/** How an attempt went: its status, or why it failed without one. */
export function outcomeText(d: Pick<WebhookLastDelivery, 'ok' | 'status' | 'error'>): string {
  if (d.status !== undefined) return String(d.status)
  return d.ok ? 'Delivered' : failureText(d.error)
}

/** The card's meta line after the events: "Last delivery 200, 2 minutes ago". */
export function lastDeliveryText(last: WebhookLastDelivery | null, now = Date.now()): string {
  if (!last) return 'No deliveries yet'
  return `Last delivery ${outcomeText(last)}, ${timeAgo(last.at, now)}`
}

const dayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' })
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const shortDay = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

/** Why Fling turned a webhook off, and what to do, or null when it is on or an owner turned it off. */
export function disabledText(w: Pick<Webhook, 'active' | 'disabledReason' | 'lastDelivery'>) {
  if (w.active || w.disabledReason !== 'failing') return null
  const when = w.lastDelivery ? ` on ${dayFormat.format(new Date(w.lastDelivery.at))}` : ''
  return `Fling turned this off${when} because ${WEBHOOK_DISABLE_AFTER} deliveries in a row failed. Check the receiver is up, then turn it back on. Messages from while it was off are not sent.`
}

/** "182 ms", "1.2 s", "10 s". */
export function durationText(ms: number): string {
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')} s`
}

function dayText(at: Date, now: Date): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(now) - day(at)) / 86_400_000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return shortDay.format(at)
}

/** One row of Recent deliveries. */
export interface DeliveryRow {
  id: string
  time: string
  day: string
  type: WebhookDelivery['type']
  label: string
  ok: boolean
  outcome: string
  /** what followed: a retry (and whether it got through), or which attempt this was */
  note: string | null
  duration: string
}

/**
 * Recent deliveries, newest first. A failed attempt says when it was tried again and whether that
 * got through; a later attempt that isn't followed says which attempt it was.
 */
export function deliveryRows(
  deliveries: readonly WebhookDelivery[],
  now = new Date()
): DeliveryRow[] {
  const byAttempt = new Map(deliveries.map(d => [`${d.eventId}#${d.attempt}`, d]))
  return [...deliveries]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.attempt - a.attempt))
    .map(d => {
      const at = new Date(d.at)
      const next = byAttempt.get(`${d.eventId}#${d.attempt + 1}`)
      const note = next
        ? `Tried again at ${timeFormat.format(new Date(next.at))}${next.ok ? ', delivered' : ''}`
        : d.attempt > 1
          ? `Attempt ${d.attempt}`
          : null
      return {
        id: d.id,
        time: timeFormat.format(at),
        day: dayText(at, now),
        type: d.type,
        label: WEBHOOK_EVENT_LABELS[d.type],
        ok: d.ok,
        outcome: outcomeText(d),
        note,
        duration: durationText(d.durationMs),
      }
    })
}
