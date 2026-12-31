---
title: Webhooks
part: feedback
order: 40
summary: Send each form response, suggested edit, publish and comment on a site to a URL of yours.
requires: [webhooks]
sources: [packages/shared/src/webhooks.ts, apps/api/src/webhooks/**, apps/web/src/components/site/SiteWebhooks.tsx, apps/web/src/lib/webhooks.ts, apps/cli/src/commands/webhooks.ts, apps/cli/src/webhooks.ts, packages/shared/src/mcp-tools.ts]
verified: 7eece3e
---

A webhook sends what happens on your site to a system of yours, as it happens: a Slack bot, a
ticket tracker, a labelling pipeline. You give {{instance:name}} a URL, and for every change you
choose it POSTs a signed JSON message there. One webhook covers the whole site and every
[Path](/guide/team-sites/paths) in it, and each message says which Path it happened in, so a site
with a Path per ticket needs only one.

Only a site's owners, and admins in the web app, add and manage its webhooks. A site has at most
{{fact:webhooks-per-site-max}}.

## What it can send

| Event | When |
|---|---|
| `response.created` | Someone answers a [form](/guide/feedback/forms) |
| `response.updated` | Someone answers a page's form again, changing their response |
| `suggestion.created` | Someone [suggests an edit](/guide/feedback/suggested-edits) |
| `suggestion.removed` | Its author drops a suggested edit |
| `suggestion.rejected` | An owner or publisher rejects a suggested edit |
| `suggestion.taken` | A publish takes a suggested edit in: it was approved |
| `version.live` | A version goes live: a publish or a rollback, of the site or a Path |
| `comment.created` | Someone [comments](/guide/feedback/comments) or replies |
| `comment.resolved` | Someone resolves a thread |

A webhook hears every event unless you choose some. **Send test** sends `webhook.test`, whatever
it hears.

Every message has the same envelope, then `data` for its event:

```json
{
  "id": "evt_…",
  "type": "response.created",
  "timestamp": "2026-12-31T09:41:00.000Z",
  "site": { "name": "q3-report", "url": "{{instance:site:q3-report}}" },
  "path": "PAY-412",
  "page": "PAY-412",
  "actor": { "kind": "user", "email": "ana@example.com", "name": "Ana" },
  "data": { "formId": "label", "responseId": "…", "answers": { "verdict": "pass" }, "summary": "…", "versionId": "…" }
}
```

- `path` is the Path's folder, or `null` at the site's root. Route on it.
- `page` is the page, without a leading or trailing `/` (`PAY-412/intro.html`, `""` for the home
  page), or `null` when the event is about no page, as for `version.live`.
- `id` stays the same if the message is sent again. Ignore an `id` you have already handled.

## In your assistant

> "Send every form response on q3-report to https://<your-receiver>/fling"

> "Which webhooks does q3-report have, and did the last deliveries work?"

> "Send a test to q3-report's webhook"

Your assistant adds the webhook and gives you a link to its page in the web app. Open it and copy
the signing secret there: your assistant never sees it.

## On the command line

```sh
fling webhooks q3-report                                         # list them, with each one's id
fling webhooks add q3-report --url https://<your-receiver>/fling
fling webhooks add q3-report --url https://<your-receiver>/fling --events response.created,version.live
fling webhooks test q3-report <id>                               # a webhook.test, shortly
fling webhooks deliveries q3-report <id>                         # recent attempts and their status
fling webhooks disable q3-report <id>                            # keep it, send nothing
fling webhooks enable q3-report <id>
fling webhooks remove q3-report <id>
```

`add` prints the page where you copy the signing secret, never the secret itself.

## In the web app

Open the site from **Sites** and choose its **Settings** tab. **Webhooks** is at the top.

- **Add webhook** asks for the URL and the events, grouped as Responses, Suggested edits,
  Approvals, Publishes and Comments.
- Open a webhook to see its **Signing secret**: **Reveal** shows it, **Copy** copies it and
  **Rotate…** makes a new one (the old one stops working at once). Only owners can reveal it,
  and only here, signed in; an admin who rotates it sees the new one.
- **Send test** sends a `webhook.test` message. **Recent deliveries** lists the latest
  attempts: when, the event, the status your receiver answered and how long it took.
- **Turn off** stops sending and keeps the webhook. **Remove webhook**, in the **…** menu, deletes
  it and its secret.

## Check the signature

Each message carries three headers, to the [Standard Webhooks](https://www.standardwebhooks.com)
spec: `webhook-id`, `webhook-timestamp` and `webhook-signature`. Check the signature with the
secret before you trust a message. The `standardwebhooks` library, for Node, Python, Go and others,
does it in one call:

```js
import { Webhook } from 'standardwebhooks'

const wh = new Webhook(process.env.FLING_WEBHOOK_SECRET) // whsec_…
const message = wh.verify(rawBody, headers) // throws if the signature or the time is wrong
```

Check the body exactly as it arrived, before parsing it.

## When it goes wrong

- **The URL is refused.** It must start with `https://`, carry no user name or password, and not
  point at a private or local address or at {{instance:name}} itself.
- **There is no Webhooks section.** Only the site's owners and admins see it. Ask an owner, or see
  [Owners and publishers](/guide/share/owners-and-publishers).
- **Deliveries fail.** Your receiver must answer with a 2xx status within
  {{fact:webhook-timeout}}; a redirect counts as a failure. Each failed message is tried again
  after {{fact:webhook-retries}}, then given up. **Recent deliveries** shows what it answered.
- **The webhook says Off, and that Fling turned it off.** {{fact:webhook-disable-after}}
  messages in a row were given up. Check your receiver is up, then **Turn on** (or
  `fling webhooks enable`). Messages from while it was off are not sent.
- **The signature doesn't match.** Check the raw body, not one parsed and written out again, and
  the secret since its last rotation.

## Good to know

- Messages can arrive out of order: one tried again arrives after later ones, and those due in
  the same minute are sent together. Order by `timestamp` when it matters.
- A message is built when the change happens, and every retry sends the same bytes.
- If a deleted site is restored, its webhooks come back turned off, each with a new secret.
