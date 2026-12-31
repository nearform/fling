/**
 * The site page's Webhooks section, in Settings (`webhooks` capability), for those who manage the
 * site's webhooks (`site.webhooks`: its owners, and admins). Each webhook is an inset card: its
 * address, what it hears and how its last delivery went, Active or Off. Opening one shows its
 * events, its signing secret (masked until Reveal, with Copy and Rotate), Send test and its
 * Recent deliveries. A webhook Fling turned off after its deliveries kept failing says so, with
 * Turn on. The add form ticks every event, grouped as the catalogue reads; all of them sends `*`.
 *
 * The secret is read only here: the CLI and MCP hand people the webhook's `secretUrl`
 * (`/sites/<name>/settings#webhook-<id>`), and landing on that hash opens the webhook, scrolls to
 * it and puts focus on its secret. Reading a secret is the owners' alone, so an admin who isn't
 * one has no Reveal or Copy; rotating shows the new secret to whoever rotated it. Neither is
 * offered while an admin impersonates (the API refuses both).
 */
import {
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENT_TEXT,
  WEBHOOK_EVENTS,
  WEBHOOKS_PER_SITE_MAX,
  type Webhook,
  type WebhookEventName,
  type WebhookEvents,
} from '@fling/shared'
import { ChevronRightIcon, EllipsisHorizontalIcon } from '@heroicons/react/20/solid'
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useLocation } from 'react-router-dom'
import { useWebhookActions, useWebhookDeliveries, useWebhooks } from '../../hooks/queries'
import { api, errorMessage } from '../../lib/api'
import { copyText } from '../../lib/clipboard'
import {
  deliveryRows,
  disabledText,
  eventsNote,
  eventsSummary,
  eventsToSend,
  lastDeliveryText,
  splitWebhookUrl,
  tickedEvents,
  WEBHOOK_EVENT_GROUPS,
  webhookAnchor,
  webhookIdOfHash,
} from '../../lib/webhooks'
import { ConfirmModal } from '../ConfirmModal'
import { SiteSection } from './SiteSection'

const DESCRIPTION =
  'Send what happens on this site and its Paths to your own systems: responses, suggested edits, approvals, publishes and comments. Each message is signed and names the Path it happened in.'

/** What the viewer may do with a secret (`secretAccess`, lib/webhooks.ts). */
export interface SecretAccess {
  reveal: boolean
  rotate: boolean
}

export function SiteWebhooks({ name, access }: { name: string; access: SecretAccess }) {
  const list = useWebhooks(name)
  const { hash } = useLocation()
  const target = webhookIdOfHash(hash)
  const [adding, setAdding] = useState(false)
  /** the webhooks opened by hand; the deep link's opens itself */
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(target ? [target] : []))
  /** the webhook whose secret takes focus: the deep link's, or one just added */
  const [focus, setFocus] = useState<string | null>(target)
  /** the webhook marked as the one asked for, until another is */
  const [marked, setMarked] = useState<string | null>(target)

  useEffect(() => {
    if (!target) return
    setOpen(prev => new Set(prev).add(target))
    setFocus(target)
    setMarked(target)
  }, [target])

  const toggle = (id: string) =>
    setOpen(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const clearFocus = useCallback(() => setFocus(null), [])
  const webhooks = list.data ?? []
  const full = webhooks.length >= WEBHOOKS_PER_SITE_MAX
  const canAdd = list.isSuccess && webhooks.length > 0 && !adding && !full

  return (
    <SiteSection
      title="Webhooks"
      description={DESCRIPTION}
      actions={
        canAdd && (
          <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}>
            Add webhook
          </button>
        )
      }
    >
      <div className="webhooks">
        {list.isPending && (
          <span
            className="loading loading-spinner loading-sm text-muted"
            role="status"
            aria-label="Loading webhooks"
          />
        )}
        {list.isError && (
          <p className="webhook-error" role="alert">
            {errorMessage(list.error)}
          </p>
        )}
        {list.isSuccess && webhooks.length === 0 && !adding && (
          <div className="webhook-empty">
            <p>
              <strong>No webhooks yet</strong>
              Add one to send each form response, suggested edit, publish and comment to a URL of
              yours, say a Slack bot, a ticket tracker or a labelling pipeline.
            </p>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setAdding(true)}
            >
              Add webhook
            </button>
          </div>
        )}
        {webhooks.map(w => (
          <WebhookCard
            key={w.id}
            name={name}
            webhook={w}
            open={open.has(w.id)}
            onToggle={() => toggle(w.id)}
            focusSecret={focus === w.id}
            marked={marked === w.id}
            onFocused={clearFocus}
            access={access}
          />
        ))}
        {adding && (
          <WebhookForm
            name={name}
            onCancel={() => setAdding(false)}
            onDone={id => {
              setAdding(false)
              setOpen(prev => new Set(prev).add(id))
              setFocus(id)
              setMarked(id)
            }}
          />
        )}
        {list.isSuccess && webhooks.length > 0 && (
          <p className="webhook-meta">
            {webhooks.length} of {WEBHOOKS_PER_SITE_MAX} webhooks
            {full && ': remove one to add another'}
          </p>
        )}
      </div>
    </SiteSection>
  )
}

function WebhookUrl({ url }: { url: string }) {
  const { host, rest } = splitWebhookUrl(url)
  return (
    <span className="webhook-url">
      <span className="webhook-host">{host}</span>
      <span className="webhook-rest">{rest}</span>
    </span>
  )
}

/** A label whose words change without the control changing width: both are laid out. */
function Swap({ on, off, showing }: { on: string; off: string; showing: boolean }) {
  return (
    <span className="webhook-swap">
      <span aria-hidden={showing}>{off}</span>
      <span aria-hidden={!showing}>{on}</span>
    </span>
  )
}

function WebhookCard({
  name,
  webhook,
  open,
  onToggle,
  focusSecret,
  marked,
  onFocused,
  access,
}: {
  name: string
  webhook: Webhook
  open: boolean
  onToggle: () => void
  focusSecret: boolean
  /** the one the deep link asked for, or just added: its secret row is highlighted */
  marked: boolean
  onFocused: () => void
  access: SecretAccess
}) {
  const actions = useWebhookActions(name)
  const [editing, setEditing] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const card = useRef<HTMLElement>(null)
  const menu = useRef<HTMLDetailsElement>(null)
  const bodyId = useId()
  const reason = disabledText(webhook)
  const off = !webhook.active

  useEffect(() => {
    if (!focusSecret || !open) return
    card.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [focusSecret, open])

  const setActive = (active: boolean) => {
    setError(null)
    actions.update.mutate(
      { id: webhook.id, change: { active } },
      { onError: e => setError(errorMessage(e)) }
    )
  }

  if (editing) {
    return (
      <WebhookForm
        name={name}
        webhook={webhook}
        onCancel={() => setEditing(false)}
        onDone={() => setEditing(false)}
      />
    )
  }

  return (
    <article
      ref={card}
      id={webhookAnchor(webhook.id)}
      className="webhook-card"
      data-open={open}
      data-state={off ? 'off' : 'active'}
      data-marked={marked || undefined}
    >
      <div className="webhook-head">
        <button
          type="button"
          className="webhook-title"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
        >
          <WebhookUrl url={webhook.url} />
          <span className="webhook-meta">
            {eventsSummary(webhook.events)} · {lastDeliveryText(webhook.lastDelivery)}
          </span>
        </button>
        <div className="webhook-end">
          <div className="webhook-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEditing(true)}>
              Edit
            </button>
            {!off && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={actions.update.isPending}
                onClick={() => setActive(false)}
              >
                Turn off
              </button>
            )}
            <details ref={menu} className="dropdown dropdown-end">
              <summary
                className="btn btn-sm btn-ghost webhook-icon list-none"
                aria-label="More actions"
              >
                <EllipsisHorizontalIcon className="size-4" aria-hidden="true" />
              </summary>
              <ul className="dropdown-content popover-surface z-50 mt-1 w-44 p-1.5">
                <li>
                  <button
                    type="button"
                    className="nav-item flex w-full px-2.5 py-1.5 text-sm text-error"
                    onClick={() => {
                      menu.current?.removeAttribute('open')
                      setRemoving(true)
                    }}
                  >
                    Remove webhook
                  </button>
                </li>
              </ul>
            </details>
          </div>
          <span className={`webhook-pill ${off ? 'webhook-pill-off' : 'webhook-pill-on'}`}>
            {off ? 'Off' : 'Active'}
          </span>
        </div>
      </div>

      {off && (
        <div className="webhook-reason">
          <p>{reason ?? 'Turned off: Fling sends it nothing until it is turned back on.'}</p>
          <button
            type="button"
            className="btn btn-sm"
            disabled={actions.update.isPending}
            onClick={() => setActive(true)}
          >
            Turn on
          </button>
        </div>
      )}
      {error && (
        <p className="webhook-error" role="alert">
          {error}
        </p>
      )}

      {open && (
        <div className="webhook-body" id={bodyId}>
          <Row label="Events">
            <div className="webhook-chips">
              {tickedEvents(webhook.events).map(e => (
                <span key={e} className="webhook-chip" title={`${e}: ${WEBHOOK_EVENT_TEXT[e]}`}>
                  {WEBHOOK_EVENT_LABELS[e]}
                </span>
              ))}
            </div>
          </Row>
          <Row label="Signing secret">
            <SecretRow
              name={name}
              webhook={webhook}
              access={access}
              focus={focusSecret}
              onFocused={onFocused}
            />
          </Row>
          <Row label="Test">
            <TestRow name={name} id={webhook.id} />
          </Row>
          <Deliveries name={name} id={webhook.id} />
        </div>
      )}

      <ConfirmModal
        isOpen={removing}
        title="Remove this webhook?"
        message={
          <p>
            Fling stops sending to <code className="text-xs">{webhook.url}</code>, and its signing
            secret is gone for good.
          </p>
        }
        confirmText="Remove webhook"
        confirmButtonClass="btn-error"
        isLoading={actions.remove.isPending}
        onCancel={() => setRemoving(false)}
        onConfirm={() =>
          actions.remove.mutate(webhook.id, {
            onSettled: () => setRemoving(false),
            onError: e => setError(errorMessage(e)),
          })
        }
      />
    </article>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="webhook-row">
      <div className="webhook-row-label">{label}</div>
      <div className="webhook-row-value">{children}</div>
    </div>
  )
}

const MASK = 'whsec_••••••••••••••••••••••••'

export function SecretRow({
  name,
  webhook,
  access,
  focus,
  onFocused,
}: {
  name: string
  webhook: Pick<Webhook, 'id' | 'url'>
  access: SecretAccess
  focus: boolean
  onFocused: () => void
}) {
  const [secret, setSecret] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null)
  const first = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!focus) return
    first.current?.focus({ preventScroll: true })
    onFocused()
  }, [focus, onFocused])

  const read = async (): Promise<string | null> => {
    if (secret) return secret
    setBusy(true)
    try {
      const { secret: s } = await api.webhookSecret(name, webhook.id)
      setSecret(s)
      return s
    } catch (e) {
      setNote({ text: errorMessage(e), tone: 'error' })
      return null
    } finally {
      setBusy(false)
    }
  }

  const reveal = async () => {
    setNote(null)
    if (shown) return setShown(false)
    if (await read()) setShown(true)
  }

  const copy = async () => {
    setNote(null)
    const s = await read()
    if (!s) return
    try {
      await copyText(s)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setNote({ text: 'Couldn’t copy: reveal it and copy it by hand.', tone: 'error' })
    }
  }

  const rotate = async () => {
    setBusy(true)
    setNote(null)
    try {
      const { secret: s } = await api.rotateWebhookSecret(name, webhook.id)
      setSecret(s)
      setShown(true)
      setNote({ text: 'New secret made. Give it to your receiver now.', tone: 'ok' })
    } catch (e) {
      setNote({ text: errorMessage(e), tone: 'error' })
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  const canCopy = access.reveal || secret !== null
  return (
    <>
      <div className="webhook-secret">
        <output className="webhook-secret-value" aria-label="Signing secret">
          {shown && secret ? secret : MASK}
        </output>
        {(access.reveal || access.rotate) && (
          <div className="webhook-secret-actions">
            {access.reveal && (
              <button
                ref={first}
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={reveal}
              >
                <Swap off="Reveal" on="Hide" showing={shown} />
              </button>
            )}
            {canCopy && (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={copy}>
                <Swap off="Copy" on="Copied" showing={copied} />
              </button>
            )}
            {access.rotate && (
              <button
                ref={access.reveal ? undefined : first}
                type="button"
                className="btn btn-sm webhook-danger"
                disabled={busy}
                onClick={() => setConfirming(true)}
              >
                Rotate…
              </button>
            )}
          </div>
        )}
      </div>
      <p
        className={`webhook-meta webhook-note ${note?.tone === 'error' ? 'webhook-note-error' : note ? 'webhook-note-ok' : ''}`}
        role={note?.tone === 'error' ? 'alert' : undefined}
      >
        {note ? (
          note.text
        ) : access.reveal ? (
          <>
            Your receiver checks each message’s <code>webhook-signature</code> with this. Only
            owners can see it, and only here.
          </>
        ) : access.rotate ? (
          'Only the site’s owners can see it. Rotating makes a new one and shows it to you.'
        ) : (
          'Only the site’s owners can see it, from their own session.'
        )}
      </p>
      <ConfirmModal
        isOpen={confirming}
        title="Rotate the signing secret?"
        message={
          <>
            <p>
              Fling makes a new secret for{' '}
              <code className="text-xs">{displayHost(webhook.url)}</code> and signs every message
              from now on with it.
            </p>
            <p className="webhook-warn">
              The current secret stops working straight away. Until your receiver has the new one,
              it will reject Fling’s messages.
            </p>
          </>
        }
        confirmText="Rotate secret"
        confirmButtonClass="btn-error"
        isLoading={busy}
        onCancel={() => setConfirming(false)}
        onConfirm={rotate}
      />
    </>
  )
}

const displayHost = (url: string) => {
  const { host, rest } = splitWebhookUrl(url)
  return host + rest
}

function TestRow({ name, id }: { name: string; id: string }) {
  const { test } = useWebhookActions(name)
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null)
  return (
    <div className="webhook-test">
      <div className="webhook-test-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={test.isPending}
          onClick={() => {
            setNote(null)
            test.mutate(id, {
              onSuccess: () =>
                setNote({
                  text: 'Test queued. It appears in Recent deliveries within a minute.',
                  tone: 'ok',
                }),
              onError: e => setNote({ text: errorMessage(e), tone: 'error' }),
            })
          }}
        >
          Send test
        </button>
      </div>
      <span
        className={`webhook-meta webhook-note ${note?.tone === 'error' ? 'webhook-note-error' : note ? 'webhook-note-ok' : ''}`}
        role={note?.tone === 'error' ? 'alert' : 'status'}
      >
        {note ? (
          note.text
        ) : (
          <>
            Sends a <code>webhook.test</code> message within a minute.
          </>
        )}
      </span>
    </div>
  )
}

function Deliveries({ name, id }: { name: string; id: string }) {
  const [open, setOpen] = useState(true)
  const deliveries = useWebhookDeliveries(name, id, open)
  const rows = deliveries.data ? deliveryRows(deliveries.data) : []
  return (
    <details
      className="webhook-deliveries"
      open={open}
      onToggle={e => setOpen(e.currentTarget.open)}
    >
      <summary>
        <ChevronRightIcon className="size-3.5" aria-hidden="true" />
        Recent deliveries <span className="webhook-meta">· last 7 days</span>
      </summary>
      {deliveries.isPending && open && (
        <span className="loading loading-spinner loading-xs text-muted" role="status" />
      )}
      {deliveries.isError && (
        <p className="webhook-error" role="alert">
          {errorMessage(deliveries.error)}
        </p>
      )}
      {deliveries.isSuccess && rows.length === 0 && (
        <p className="webhook-meta">Nothing sent yet. Send a test to see one here.</p>
      )}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Event</th>
              <th>Status</th>
              <th className="webhook-num webhook-dur">Took</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id}>
                <td>
                  {r.time}
                  <span className="webhook-sub">{r.day}</span>
                </td>
                <td>
                  {r.label}
                  <span className="webhook-sub webhook-mono">{r.type}</span>
                </td>
                <td className={r.ok ? 'webhook-ok' : 'webhook-bad'}>
                  {r.outcome}
                  {r.note && <span className="webhook-sub">{r.note}</span>}
                </td>
                <td className="webhook-num webhook-dur">{r.duration}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  )
}

/** The add form, or a webhook's edit form: its address and the events it hears. */
export function WebhookForm({
  name,
  webhook,
  onCancel,
  onDone,
}: {
  name: string
  /** the webhook being changed; none to add one */
  webhook?: Pick<Webhook, 'id' | 'url' | 'events'>
  onCancel: () => void
  onDone: (id: string) => void
}) {
  const actions = useWebhookActions(name)
  const [url, setUrl] = useState(webhook?.url ?? '')
  const [ticked, setTicked] = useState<ReadonlySet<WebhookEventName>>(
    () => new Set(webhook ? tickedEvents(webhook.events) : WEBHOOK_EVENTS)
  )
  const [error, setError] = useState<string | null>(null)
  const urlId = useId()
  const address = useRef<HTMLInputElement>(null)
  // The form opened at someone's asking: the address is where they start.
  useEffect(() => address.current?.focus(), [])
  const events = eventsToSend(ticked)
  const pending = actions.create.isPending || actions.update.isPending

  const set = (list: readonly WebhookEventName[], on: boolean) =>
    setTicked(prev => {
      const next = new Set(prev)
      for (const e of list) {
        if (on) next.add(e)
        else next.delete(e)
      }
      return next
    })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!events) return
    setError(null)
    const onError = (err: unknown) => setError(errorMessage(err))
    if (webhook) {
      const change: { url?: string; events?: WebhookEvents } = {}
      if (url.trim() !== webhook.url) change.url = url.trim()
      if (JSON.stringify(events) !== JSON.stringify(webhook.events)) change.events = events
      if (!change.url && !change.events) return onDone(webhook.id)
      actions.update.mutate({ id: webhook.id, change }, { onSuccess: w => onDone(w.id), onError })
    } else {
      actions.create.mutate({ url: url.trim(), events }, { onSuccess: w => onDone(w.id), onError })
    }
  }

  return (
    <form
      className="webhook-form"
      onSubmit={submit}
      aria-label={webhook ? 'Edit webhook' : 'Add webhook'}
    >
      <div>
        <label htmlFor={urlId} className="webhook-legend">
          Address
        </label>
        <input
          id={urlId}
          className="webhook-input"
          type="url"
          inputMode="url"
          required
          ref={address}
          placeholder="https://hooks.example.com/fling"
          value={url}
          onChange={e => setUrl(e.target.value)}
        />
        <p className="webhook-meta">
          An https address on the public internet. Fling sends it a signed POST for each event.
        </p>
      </div>
      <div>
        <span className="webhook-legend">Events</span>
        <div className="webhook-groups">
          {WEBHOOK_EVENT_GROUPS.map(g => (
            <EventGroup
              key={g.label}
              label={g.label}
              events={g.events}
              ticked={ticked}
              onChange={set}
            />
          ))}
        </div>
        <p className="webhook-meta webhook-groups-note">{eventsNote(ticked.size)}</p>
      </div>
      {error && (
        <p className="webhook-error" role="alert">
          {error}
        </p>
      )}
      <div className="webhook-foot">
        <span className="webhook-meta">
          {webhook
            ? 'The signing secret stays the same.'
            : 'Fling makes the signing secret. You copy it from here once the webhook is added.'}
        </span>
        <button type="button" className="btn btn-sm" onClick={onCancel} disabled={pending}>
          Cancel
        </button>
        <button type="submit" className="btn btn-sm btn-primary" disabled={pending || !events}>
          {webhook ? 'Save' : 'Add webhook'}
        </button>
      </div>
    </form>
  )
}

function EventGroup({
  label,
  events,
  ticked,
  onChange,
}: {
  label: string
  events: readonly WebhookEventName[]
  ticked: ReadonlySet<WebhookEventName>
  onChange: (events: readonly WebhookEventName[], on: boolean) => void
}) {
  const count = events.filter(e => ticked.has(e)).length
  const all = count === events.length
  const some = count > 0 && !all
  const group = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (group.current) group.current.indeterminate = some
  }, [some])
  return (
    <fieldset className="webhook-group">
      <legend className="sr-only">{label}</legend>
      <label className="webhook-check webhook-group-head">
        <input
          ref={group}
          type="checkbox"
          className="webhook-checkbox"
          checked={all}
          onChange={e => onChange(events, e.target.checked)}
        />
        <span>{label}</span>
      </label>
      <div className="webhook-group-items">
        {events.map(e => (
          <label key={e} className="webhook-check">
            <input
              type="checkbox"
              className="webhook-checkbox"
              value={e}
              checked={ticked.has(e)}
              onChange={ev => onChange([e], ev.target.checked)}
            />
            <span>
              <span className="webhook-check-label">{WEBHOOK_EVENT_LABELS[e]}</span>
              <span className="webhook-check-text">{WEBHOOK_EVENT_TEXT[e]}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
