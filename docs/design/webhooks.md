<!-- markdownlint-disable MD013 -->

# Design: site webhooks

Status: built, as described here.

A site's owners point Fling at their own systems: a labelling pipeline, a Slack bot, a ticket
tracker. A **webhook** belongs to a site and covers its root and every Path. For each change it
subscribes to, Fling POSTs one signed JSON message, a **webhook event**, to the webhook's URL. Every
message names the Path it happened in, so one webhook serves a site with many Paths (one per ticket
or report, say) and the receiver routes on `path`.

Terms are CONTEXT.md's, which defines the ones this design adds: **webhook**, **webhook event** and
a webhook's **delivery**. The contract is `packages/shared/src/webhooks.ts` (zod schemas that
receivers written in TypeScript can import); the core is `apps/api/src/webhooks/`.

## 1. Goals and non-goals

Goals:

- Tell a site's systems what happens on it, as it happens, without polling `fling responses` or
  the API.
- One webhook per destination for the whole site, its Paths included: the message says where.
- Signed to the [Standard Webhooks](https://www.standardwebhooks.com) spec, so receivers verify
  with any of its libraries.
- The signing secret never reaches an agent: only an owner's browser session reveals it.
- Write it once: emitting, the outbox, signing, retries and the URL checks are core code over the
  existing ports. Platforms only supply a guarded `fetch` where their runtime can reach private
  addresses, and the one-minute tick.
- Never become a way into the instance's own network or a metadata service.

Non-goals:

- A filter by Path. A webhook hears the whole site; the receiver ignores what it doesn't need.
- Instance-wide webhooks, or webhooks owned by anyone but a site's owners.
- Choosing the secret. Fling generates it.
- Delivery order. Messages usually arrive in order, but a retry can overtake; receivers order by
  `timestamp` when it matters.

## 2. Who may do what

`site.webhooks` in `apps/api/src/policy.ts` is `ownerOrAdminSession`: a site's owners, and admins
from their browser session (audited). The API, the CLI (`fling webhooks`), both MCP servers
(`fling_webhooks`, `fling_webhook_add`, `fling_webhook_remove`, `fling_webhook_test`) and the site's
Settings in the web app offer the same features, all gated on the `webhooks` capability in
`/.well-known/fling`. A site has at most `WEBHOOKS_PER_SITE_MAX` (5) webhooks.

## 3. The event catalogue

`WEBHOOK_EVENTS`. A webhook subscribes to every event (`"*"`, the default) or a list.

| Type | When | `data` |
|---|---|---|
| `response.created` | Someone answers a form | `formId`, `responseId`, `answers`, `summary`, `versionId` (or null) |
| `response.updated` | Someone answers a page's form again, changing their response | as `response.created` |
| `suggestion.created` | Someone suggests an edit | `suggestionId`, `file`, `block`, `before`, `after`, `versionId` |
| `suggestion.removed` | Its author drops a suggested edit | `suggestionId`, `author` |
| `suggestion.rejected` | An owner or publisher rejects a suggested edit | `suggestionId`, `author` |
| `suggestion.taken` | A publish takes a suggested edit in (the approval) | `suggestionId`, `author`, `file`, `block`, `versionId` |
| `version.live` | A version goes live: a publish or a rollback, of the site or a Path | `versionId`, `cause` (`publish` or `rollback`), `previousVersionId` (or null) |
| `comment.created` | Someone comments or replies | `commentId`, `threadId`, `body`, `url` |
| `comment.resolved` | Someone resolves a thread | `commentId`, `body` (the thread's first comment; none for a form response), `url` |
| `webhook.test` | An owner presses Send test (that webhook only, whatever it subscribes to) | `webhookId` |

`suggestion.taken` is sent once per suggestion a publish takes in, beside that publish's
`version.live`. `file` is the version's file the block is in (`notes/index.html`); `block` the
block's key in it; `before` and `after` are plain-text summaries.

## 4. The envelope

```json
{
  "id": "evt_…",
  "type": "response.created",
  "timestamp": "2026-12-31T09:41:00.000Z",
  "site": { "name": "q3-report", "url": "https://q3-report.sites.example.com/" },
  "path": "PAY-412",
  "page": "PAY-412",
  "actor": { "kind": "user", "email": "ana@example.com", "name": "Ana" },
  "data": { "formId": "label", "responseId": "…", "answers": { "verdict": "pass" }, "summary": "Pass", "versionId": "…" }
}
```

- `id`: the event's id, the same on every retry and in the `webhook-id` header. Receivers
  deduplicate on it. It is derived from the cause (the comment, the response's change, the
  suggestion and version, …), so a request retried by a client queues the event once.
- `path`: the Path's folder the change happened in, or `null` at the site's root. A publish's and a
  suggestion's come from their Target; a comment's or a response's from the page's first folder,
  when that folder is a live Path.
- `page`: the page, as a path on the site without its leading or trailing `/`: `PAY-412`,
  `PAY-412/intro.html`, `""` for the home page, or `null` when the event is about no page
  (`version.live`, `webhook.test`).
- `actor`: a signed-in person, or `{ "kind": "guest" }` for someone on a share link (never named:
  unverified).

The message is built and frozen when the change happens. However long its delivery takes, the
receiver gets the change as it was, and every retry sends the same bytes.

## 5. Signing

Standard Webhooks (`apps/api/src/webhooks/sign.ts`), with WebCrypto on every runtime:

- The secret is `whsec_` and the base64 of 32 random bytes. The HMAC key is those bytes.
- Each request carries `webhook-id`, `webhook-timestamp` (seconds since the epoch, when this
  attempt was signed) and `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of
  `<id>.<timestamp>.<body>`.

A receiver checks the signature over the raw body, before parsing it, and refuses an old
timestamp (five minutes is usual) to stop replays:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(secret, headers, rawBody) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const id = headers['webhook-id']
  const ts = headers['webhook-timestamp']
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false
  const want = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64')
  return headers['webhook-signature'].split(' ').some(s => {
    const [v, sig] = s.split(',')
    return v === 'v1' && sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want))
  })
}
```

The `standardwebhooks` packages (`npm i standardwebhooks`, and the same for Python, Go, Ruby, …)
do the same: `new Webhook(secret).verify(rawBody, headers)`.

## 6. The secret

- Fling generates it when a webhook is added, seals it with `SITE_SECRETS_KEY`
  (`apps/api/src/servers/secrets.ts`, bound to its site and webhook) and opens it only to sign a
  message or for an owner's reveal.
- No API answer carries it but `GET /api/sites/:name/webhooks/:id/secret` and
  `POST …/:id/rotate`, and both need an owner's **browser session**: an API key, a `fling login`
  token or MCP OAuth gets 403 `session_required`, and an admin who is impersonating gets 403
  `impersonating`. The reveal is the owners' alone (an admin who isn't one gets 404).
- Adding a webhook answers with `secretUrl`, the app's page for it
  (`/sites/<name>/settings#webhook-<id>`). The CLI prints that link and `fling_webhook_add` tells
  the agent to give it to the user, so the secret goes from the browser to the receiver's
  configuration and no agent ever reads it.
- Rotate issues a new secret at once; the old one stops working with the next message.
- A soft-deleted site's recovery file keeps its webhooks without their secrets. A restore brings
  them back off, each with a new secret, for an owner to copy and turn on.

## 7. Delivery: retries and switching off

The drain (`apps/api/src/webhooks/drain.ts`) runs in the one-minute `notify` tick, beside the mail
drain, with its own share of the budget. It walks the webhook outbox a minute at a time from its
cursor, with the walk, cursor and lease helpers it shares with the mail drain
(`apps/api/src/outbox.ts`). For each delivery due:

1. It leases the delivery, so no other drain sends it meanwhile.
2. It reads the webhook. Gone or off, the delivery is dropped (a test still goes, so an owner can
   try a webhook before turning it back on).
3. It checks the URL again (§8), signs the frozen message and POSTs it: a 10 s timeout, redirects
   not followed, and only a 2xx counts as delivered.
4. It records the attempt (a `WHLOG` item: status or error and duration, no body) and the
   webhook's last delivery.

A failed attempt is retried after 1, 5, 15, 60, 180 and 360 minutes; after the seventh attempt
the delivery is given up. Each give-up adds one to the webhook's streak and a success resets it.
After `WEBHOOK_DISABLE_AFTER` (20) give-ups in a row, Fling turns the webhook off
(`active: false`, `disabledReason: "failing"`, `disabledAt` the time). Settings says when and why,
with Turn on; turning it on clears both and the streak. Messages from while it was off are not
sent. A test is tried once and never adds to the streak.

Finishing or moving a delivery is conditioned on its lease, so a drain that outlived its lease
changes nothing. A message is sent twice only when a drain dies between the send and the finish,
which is why receivers deduplicate on `webhook-id`.

## 8. Egress safety

A webhook's URL is checked when it is saved and again before each send
(`apps/api/src/webhooks/url.ts`). It must be:

- `https:`;
- without credentials (`user:pass@`);
- not an IP literal in a private, loopback, link-local, unique-local, carrier-grade NAT, multicast
  or reserved range, IPv4 or IPv6 (IPv4-mapped and NAT64 forms read as their IPv4), nor
  `localhost`;
- not on the instance's own app or sites domain.

A name that resolves to a private address passes that syntactic check, and DNS can change after
it. So the Node-based platforms (the Node host, Google Cloud, Azure, DigitalOcean) send through
`deps.webhookFetch`, an undici dispatcher whose `lookup` refuses private and metadata addresses
whenever it connects (`platforms/node/src/webhook-fetch.ts`). That closes DNS rebinding to
169.254.169.254 on Cloud Run and Container Apps. Workers and Lambda keep plain `fetch`: neither can
reach the instance's private network or a metadata service.

`WEBHOOKS_ALLOW_PRIVATE` relaxes the first and third rules, for local runtimes and the e2e, whose
receivers run on the same machine. The core ignores it in production (`APP_ENV=production`), and
the Terraform modules, the Helm chart and the Cloudflare deploy config refuse it.

## 9. Records

`apps/api/src/store/records.ts`, behind `WebhookStore` in the `Store`. Nothing scans.

| pk | sk | Item |
|---|---|---|
| `SITE#<siteId>` | `WEBHOOK#<id>` | A webhook: url, sealed secret, events, active, `disabledReason` and `disabledAt`, the streak of give-ups, last delivery. Listed by prefix; deleted with the site |
| `SITE#<siteId>` | `WHEVENT#<eventId>` | An event queued, written once (`ifAbsent`) with its deliveries in one transaction: a retried request queues nothing. TTL 8 days |
| `WHDUE#<minute>` | `<webhookId>#<eventId>` | One delivery: the frozen message, its state, attempts and lease. TTL 8 days past due |
| `SITE#<siteId>` | `WHLOG#<webhookId>#<sortable id>` | One attempt: event type, HTTP status or error, duration. No body. TTL 7 days. Backs Recent deliveries |
| `WEBHOOK` | `CURSOR` | The last minute fully drained |

`packages/conformance/src/store-webhooks.ts` runs these against every Table adapter.

## 10. Emitting

`emitWebhook` (`apps/api/src/webhooks/emit.ts`) is called in the request, after the action's own
writes: a comment or a response, a resolved thread, a suggestion made, dropped, rejected or taken
in, and a version going live. It reads the site's webhooks (one prefix query) and queues one
delivery per active webhook that subscribes. It never sends, never waits on a receiver and never
fails the action: an error is logged and swallowed. Nothing is read while `WEBHOOKS` is off, and
nothing is queued while an admin impersonates the actor.

## 11. Configuration and the tick

`WEBHOOKS=true` turns webhooks on. It needs `SITE_SECRETS_KEY`, which seals the secrets: the
instance refuses to start with `WEBHOOKS` on and no key. Together they turn on the `webhooks`
capability (`apps/api/src/instance.ts`).

Deliveries go out on the one-minute `notify` tick, which runs when mail or webhooks are on. Each
platform has one setting that sets `WEBHOOKS`, provides `SITE_SECRETS_KEY` and starts the tick:

| Platform | Setting | The tick |
|---|---|---|
| AWS | Terraform `webhooks = true` (creates the `site-secrets-key` SSM parameter, shared with site servers) | EventBridge Scheduler, `{"fling":"notify"}` every minute (`infra/tick.tf`) |
| Cloudflare | Deploy config `"WEBHOOKS": true` (`SITE_SECRETS_KEY` becomes a required Worker secret; setup sets it) | The `* * * * *` cron |
| Google Cloud | Terraform `webhooks = true` (generates the `site-secrets-key` secret) | Cloud Scheduler's `notify` job |
| Azure | Terraform `webhooks = true` (generates the `site-secrets-key` Key Vault secret) | The `notify` Container Apps job |
| DigitalOcean | Terraform `webhooks = true` (generates `SITE_SECRETS_KEY`) | The Node host's own timer |
| Self-host | Compose `FLING_WEBHOOKS=on` with `SITE_SECRETS_KEY`; Helm `webhooks: true` with `secrets.siteSecretsKey` | The Node host's own timer |

Never generate a new `SITE_SECRETS_KEY` for a running instance: every sealed secret (webhooks'
and site servers') becomes unreadable.

Locally, `pnpm dev` turns webhooks on with `WEBHOOKS_ALLOW_PRIVATE`, and `POST /dev/notify/drain`
delivers at once (docs/development.md).
