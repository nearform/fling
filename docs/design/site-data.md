<!-- markdownlint-disable MD013 -->

# Design: site data and site files

Status: v1 as described here; later items in [§13](#13-later).

**Site data** is a document store a site's server keeps its state in, and **site files** are the
objects it keeps beside the site, reached by browsers through short-lived links. Both are built on
the ports every platform already has, the instance's Table and Blobs, namespaced by the site's id.
A page hears its site's data change through a **watch** over the instance's live rooms. The how-to
for authors is the [Site data and site files](../site-servers.md#site-data-and-site-files) section
of docs/site-servers.md; this is the design record. It extends
[site servers](site-servers.md).

Terms are CONTEXT.md's, which defines the ones this design adds: **site data**, **collection**,
**document**, **index**, **site file**, **watch** (with the **watch ticket**, **site-data room**
and **change ping**), **site data export** and **dev data**.

## 1. The ask

A site server can call APIs, keep secrets and read its version's files, but it can't remember
anything: an isolate or an environment can go at any time. A poll, a sign-up list or a review
tracker needed a database elsewhere, a secret, open egress, and data that leaves the instance.

- **Shaped by the app.** No schema, no migration, no console. A collection exists once something is
  written to it; validation is the server's own (zod).
- **Every platform, no new infrastructure.** Documents in the instance's Table (DynamoDB, D1,
  Firestore, Cosmos DB, Postgres), files in its Blobs (S3, R2, Cloud Storage, Blob Storage,
  Spaces). Cloudflare needs no new resource; the other stores need a CORS rule.
- **Firebase-sized, not Postgres-sized.** JSON documents, reads by id, lists by declared index,
  all-or-nothing batches and expiry. No joins, ad-hoc queries or aggregates.

## 2. Decisions

| | Decision | As built |
|---|---|---|
| A | **A document store, not SQL.** The Table port runs everywhere; per-site SQL would mean two dialects and new infrastructure on every platform (§12) | `SiteData` over `Table`, `apps/api/src/servers/site-data/store.ts` |
| B | **Only the server reads and writes.** No rules language: the server knows the viewer and decides. A browser gets one link for one upload or one download | Pages reach data only through `/api/*`; a watch carries pings, never documents (§7) |
| C | **Data belongs to the site, not to a version.** Rollback changes code, not data; pull and publish never carry it | Keys use the site's id; versions never hold data (§8) |
| D | **Off on AWS with egress `none`.** The servers' VPC has no route to Fling | No `Deps.serverData` there, so `siteData` and `siteFiles` are false (§6) |
| E | **A capped scan for fields with no index.** Up to 1,000 documents and 16 MB, then 400 `declare_index` naming the field | `SCAN_MAX`, `SCAN_MAX_BYTES` |
| F | **Quotas** of 100 MB of data, 1 GB of files and 25 MB per file per site, raised by admins | `SITE_DATA_BYTES`, `SITE_FILES_BYTES`, `SITE_FILE_BYTES`; `SiteServerState.dataBytes`, `filesBytes`, `fileBytes` |
| G | **Owners and admins read a site's data**; publishers who aren't owners don't | `data.read` and `data.write` in `policy.ts` (§9) |
| H | **Realtime in v1, where the instance has live rooms** | Change pings over `LiveHub.ping` (§7); `siteRealtime` |
| I | **A full Data tab in v1**: browse, export, import, delete | The site page's Data tab, beside `fling data` and `fling_data` |
| J | **One pull request**, ordered commits, one release | The `site-data` branch |

## 3. What authors write

`@nearform/fling/server` gives `db` and `files` beside `viewer`, `file` and `secret`, the same in
a fetch handler and a Node server, typed in the CLI package (`apps/cli/src/server/index.d.ts`).

```ts
import { db, files, FlingDataError } from '@nearform/fling/server'

const todos = db.collection('todos')
await todos.put(id, { title, done: false, owner: me.id })   // create or replace
await todos.create(id, doc)                                  // 409 conflict if the id is taken
await todos.get(id)                                          // { id, ...doc, _rev, _updated } | null
await todos.update(id, { done: true, n: { inc: 1 } }, { rev }) // merge; with rev, only if unchanged
await todos.delete(id)
await todos.list({ where: { owner: me.id }, order: 'desc', limit: 20, cursor })
await db.batch([{ put: ['votes', key, vote], ifAbsent: true }, { update: ['polls', pollId, patch] }])
await db.collection('sessions').put(sid, data, { expiresIn: 3600 })
await db.id()                                                // sortable by time

await files.uploadUrl(key, { size, type })   // { url, method: 'PUT', headers, expires }
await files.downloadUrl(key)                 // { url, expires } | null
await files.put(key, body, { type }); await files.get(key); await files.head(key)
await files.list({ prefix }); await files.delete(key)

await todos.watch({ where: { owner: me.id } }) // { url, expires }: the page opens a WebSocket
```

A refusal is a `FlingDataError` with the core's status and code. `fling.json` declares the indexes:

```json
{ "server": "server.ts", "indexes": { "todos": ["owner", ["done", "due"]] } }
```

The worked example is [`examples/site-servers/photo-board/`](../../examples/site-servers/photo-board/):
one collection indexed by `state`, a file per post uploaded through a link, and a watch.

## 4. Site data

### Key layout

Every key is built in `store.ts` from the site's id; a server names collections and ids, never a
key, so one site can't reach another's items.

| Item | pk | sk |
|---|---|---|
| document | `sd#<siteId>#<collection>` | `<id>` |
| index entry | `sx#<siteId>#<collection>#<index>` | `<encoded values>#<id>` |
| collection (usage, indexes) | `su#<siteId>` | `data#<collection>` |
| an expiring document's size | `su#<siteId>` | `x#<collection>#<id>` |
| the maintenance work's cursors | `su#<siteId>` | `work` |
| site files' usage | `su#<siteId>` | `files` |
| a site file | `su#<siteId>` | `f#<SHA-256 of the key>` |
| an upload in flight | `su#<siteId>` | `fp#<settle at>#<random>` |

Site ids, not names: a renamed site keeps its data, and a new site that takes a deleted one's name
starts empty. One table namespaced by site is how DynamoDB, Firestore and Cosmos DB are meant to be
used, and what Records already does for Fling's own data. Collection names and ids are 1 to 128
characters with no `#` and nothing `storableKey` refuses; an index's name is its fields joined by
`,`. A document is a JSON object of at most 64 KB (its UTF-8 JSON), and field names starting with
`_` are Fling's (`_rev`, `_updated`, `_expires`).

### Per-document contention

A write reads the documents it changes and their collections' items (for the indexes, with no
condition), then writes each document with its index entries in one `transact`, conditional on the
`_rev` it read (or `ifAbsent`). A write that lost a race to the same document reads again and
retries, up to 30 times, then answers 429 `busy`. The author's own conditions (`create`, a `rev`)
are judged against what was read each time and fail as 409 `conflict`. So writes contend only on
the same document; the collection item is never a condition. The collections' usage takes the
change in bytes afterwards with an unconditioned `add`. A batch is at most `TRANSACT_MAX` (25)
items counting index entries, each document once (400 `batch_too_large`).

Expiry is the Table's: a document with `expiresIn` (at most ten years) and its index entries carry
`expiresAt` and read as gone from that instant on every backend. Its size is kept in a size item
that does not expire, so the next write of that id, or the sweep (§5), takes it off the usage.

### Lists and indexes

A list is built on what the Table answers cheaply everywhere, a query of one pk in sk order:

1. **By id**: one query on the collection's pk, paged by cursor, 100 a page by default and at
   most 1,000.
2. **By index**: one query on the index's pk, then `getMany` for the documents. An index is one
   to three fields: equality on the leading fields, then a range or prefix on the last one used,
   ordered by its values and then by id. Values encode so UTF-8 byte order is value order
   (`site-data/encoding.ts`: null, false, true, numbers by their IEEE 754 bits, strings with an end
   marker), so ranges and `order: 'desc'` work on every backend. An entry names its document's
   `_rev`; a list drops an entry whose document is gone or no longer gives the entry's key, and
   deletes it afterwards.
3. **Anything else** reads the whole collection, up to 1,000 documents and 16 MB of them, and past
   that fails with 400 `declare_index`, naming the field and the `fling.json` line to add.

Each reads the table 100 items at a time, and a page ends early, with a cursor, once its documents
reach 4 MB (`READ_MAX_BYTES`), so one list holds a few megabytes at most.

`fling.json` declares at most 10 indexes on a collection and indexes on at most 50 collections;
fields are 1 to 64 characters, not starting with `_`, with no `#` or `,`; an entry's encoded values
are at most 400 bytes.

### The index grace and backfill

The site's indexes follow its **live** version's `fling.json` (`reconcileLive`,
`servers/data-work.ts`): as a version with a server goes live (a publish, a repoint, a rollback),
new indexes are declared and ones no longer declared are dropped. A version without a server leaves
them as they are. The deploy result lists what changed (`indexes`: `added`, `dropped`, `waiting`).

A write keeps the indexes it read, so a write that began before an index was declared doesn't
write its entry. `declareIndex` marks the index `building` with `since`; every such write has
finished `INDEX_GRACE_MS` (150 s, the longest a server request runs anywhere, 120 s on AWS, with a
margin) later, and every later write keeps the index itself. The backfill waits out the grace,
writes the entries of the documents already there, and marks the index `ready`. Meanwhile a list
on it reads the collection if it has at most 1,000 documents, and otherwise answers 409
`index_building`. Dropping works in reverse: the index is `dropping` at once, so writes stop
keeping it, and its entries are deleted once the grace has passed. An index declared again while
being dropped is `waiting`, and is declared once the purge has finished, if the live version still
declares it. A backfill racing a write can leave an entry that no longer fits; a list cleans it.
Local runs and tests may shorten the grace (`SITE_DATA_INDEX_GRACE_SECONDS`, ignored in
production); `fling dev` builds indexes at once.

## 5. Maintenance work

Site data adds work to the maintenance tick, written once in `servers/data-work.ts`. Whatever makes
work queues the site for when it falls due (`queueSiteWork`, the `MAINTAIN/DUE#` queue):

| Work | Queued for | What the tick does |
|---|---|---|
| An index declared | the grace's end | backfills it, then marks it ready |
| An index dropped | the grace's end | deletes its entries, then forgets it |
| A document written with an expiry | the end of the 15-minute slot it expires in (one entry a slot) | takes expired documents' sizes off the usage and pings a delete |
| An upload link | its settling time: the link's 15 minutes plus a 15-minute grace | sets the file item to the object's real size (or removes it) and releases the reservation |
| A site purged | at once | deletes its documents, index entries, usage items and files |

Each visit touches at most `DATA_WORK_ITEMS` (2,000) items and resumes from the cursors in the
`work` item; what is left queues the site again. A purge entry (`MaintenanceDueRecord.purge`) is
not a site to maintain: a site deleted for good (a purge after its restore window, or a hard
delete) queues one, and each run deletes a batch until none is left. Site ids are never reused, so
nothing writes them meanwhile. Archiving, a soft delete and a restore keep the data.

## 6. Reaching the core

The store, the indexes, the quotas and the file links exist once, in `handleSiteData`
(`servers/data-route.ts`), which takes a request already bound to one site. The helper's `db` and
`files` are a thin client of it (`servers/node/data-client.mjs`): `POST <base>/<op>` with the
arguments as JSON, answered `{ result }` or `{ error: { code, message } }`. `files.put` and
`files.get` carry bytes. A platform decides only how a server's call gets there and how the site is
known (`Deps.serverData`):

| Platform | Way in | How the site is known |
|---|---|---|
| Cloudflare | The Fling Worker's `SiteData` entrypoint, handed to the isolate as `env.FLING_DATA` (`servers/entrypoints.ts`). Needs no network, so it works with `globalOutbound: null` | The entrypoint's props, set by the Worker; the isolate can't change them |
| AWS, egress `open` | HTTPS to `/api/_site-data/<op>` on the app origin (`FLING_DATA_URL`) | `FLING_DATA_TOKEN`: the site's id, its token generation and an HMAC of both under `SITE_DATA_KEY`, given to the server with its environment |
| AWS, egress `none` | None: the VPC has no route out (decision D) | — |
| Local runtimes (`pnpm dev`, `fling dev`) | HTTP to the local API, or to `fling dev`'s own `/_fling/` routes | The same token, under the dev key |
| Google Cloud, Azure, DigitalOcean, self-host | None: site servers are off | — |

`siteData` and `siteFiles` are on where servers are and the platform gave a way in
(`serverDataOn`): Cloudflare with servers on, and the HTTP way only with `SITE_DATA_KEY` set (at
least 32 characters). Rotating the key makes servers' tokens stale until each is published again or
its secrets change. A site's token generation (`SiteServerState.dataGen`) moves on each time a
server version goes live and each time its owners or publishers change (someone leaving a group
that holds one of those roles included), and the live server is given the new token at once
(`reconfigureLive`): whoever read a token while they could see the server's code or logs can't use
it once they can't. A site whose server went live before generations has generation 0, whose token
is the HMAC of the site's id alone, until its first such change. The binding is `FLING_DATA`, under the `FLING_*` names already reserved on every platform.

An interface endpoint into the AWS VPC, invoking an internal site-data function, would keep the
logic in the core for about $7 a month per availability zone; gateway endpoints for DynamoDB and S3
would put the store's logic in untrusted code. Neither is built (§13).

A call is refused before any work when the site is gone or deleted (404), archived, its server
stopped by an admin, or its live version without a server (403). Each data call writes a line to
the server's log (`DATA`, the collection or `files`, and the operation; never a document) where the
platform takes lines from Fling: Cloudflare and the local runtimes, not AWS.

## 7. Site files

Objects go under `site-data/<siteId>/<key>` in the instance's Blobs, never under a version's
prefix, so they are never served as pages and never travel with pull or publish. A key is 1 to 512
characters, with no NUL, no leading or doubled `/` and no `.` or `..` segment.

- **Upload link** (`presignSizedPut`, a Blobs method every adapter has): one body of exactly the
  declared size and type, for 15 minutes. S3 and S3-compatible stores sign Content-Length and
  Content-Type, Cloud Storage `x-goog-content-length-range`, and a store that binds neither (Azure
  SAS) signs the host's upload route, which checks both. The core's signed routes (R2, the
  filesystem) check them too.
- **Download link** (`presignGet` with `contentDisposition` and `contentType`): 5 minutes unless
  asked, at most an hour. Inline only for images (not SVG), audio, video and PDF, otherwise an
  attachment, so an uploaded page can't run on the store's origin.
- **In the server**: `put`, `get`, `head`, `list` and `delete` stream through the core; `put` takes
  at most the server's request body limit (`SERVER_BODY_BYTES`).
- **CORS.** A site's page PUTs and GETs from its own origin. The core's signed routes (R2's on
  Cloudflare, the host's upload routes, `fling dev`'s) answer CORS for a site's origin
  (`blobs/cors.ts`); stores reached directly get a rule from their Terraform for
  `https://*.<sites domain>`: S3 with servers and egress `open`, Spaces, Blob Storage (GET and HEAD:
  uploads go through the host) and Cloud Storage (any origin, since it takes no wildcard). The link
  is the authority; CORS only lets the page read the answer.

Visitors' uploads aren't scanned for secrets, as published files are; size and type are checked.

## 8. Lifetime

| When | Site data and files |
|---|---|
| Deploy, rollback, version retention | Untouched. Indexes follow the live version's `fling.json` |
| Archive | Kept, read-only to owners (409 `site_archived`); the server doesn't run |
| Soft delete, restore | Kept; a restore finds them where they were |
| Purge, hard delete | Deleted by the maintenance tick, a batch a run (§5) |
| Rename | Kept: keys use the site's id |
| Pull, publish on a base | Never carried; `fling data export` and `import` move them |
| Paths | No server, so no data |

## 9. Owners and admins: the owner API

`servers/data-api.ts` is the second way in, over the same store and files, for `fling data`, both
MCP servers' `fling_data` and the site page's Data tab:

| Route | What |
|---|---|
| `GET /api/sites/:name/data` | the summary: each collection's documents, bytes and indexes; the files; both quotas |
| `GET …/data/collections/:c?where=&order=&limit=&cursor=` | a page of documents (at most 100) |
| `GET`, `PUT`, `DELETE …/data/collections/:c/:id` | one document; a `PUT` replaces it (`?rev=` to guard) |
| `GET …/data/files?prefix=&limit=&cursor=`, `GET …/data/files/link?key=` | the files; a 5-minute download link |
| `POST …/data/files/upload`, `DELETE …/data/files?key=` | an upload link, as a server's; a delete |
| `GET …/data/export` | the zip, streamed: `data/<collection>.jsonl`, `files/…`, `fling-data.json` |
| `POST …/data/import` | an export's documents, at most 500 a request, ids kept, `_expires` as the time left |
| `DELETE …/data?confirm=<site name>` | everything, a batch a call, until `{ done: true }`; the live version's indexes stay |

Reading is `data.read` (owners, and admins with any credential, audited as reading someone else's
data); changing is `data.write` (owners, and admins from their browser session, audited as a site
change). A refusal is the 404 of a missing site, and every route is 404 where site data is off. The
import has no zip of its own: the client reads the export and sends documents a page at a time and
each file through an upload link, so no request outgrows a platform's limit. Owners' writes go
through the same store, so they keep the indexes, count against the quotas and ping watchers.
The site detail says whether the viewer may read and change the data (`siteData`).

## 10. Realtime: watches

A server can't hold a connection open, so it can't push; the instance can. A watch rides on the
live rooms (`apps/api/src/live.ts`), so `siteRealtime` is on where site data is and the instance
has live rooms: `LIVE` on, `LIVE_URL` set and comments on, with a hub.

- **Watch tickets.** `collection.watch({ where? })` asks the core for a ticket (HMAC under the
  session secret with its own label, so it never passes for a review ticket; 60 s to connect)
  naming one **site-data room**: `sd:<siteId>:<collection>`, or
  `sd:<siteId>:<collection>:<field>=<value>` for one value of the first field of a `ready` index
  (else 400 `watch_index`). The answer is the live socket URL with the ticket. Without realtime it
  is 403 `realtime_off`. Only the site's server can make one, after its own checks.
- **Rooms.** Named rooms are receive-only: a watcher is no peer, nobody hears it join, and what it
  sends is ignored. The ticket carries the site's cap (`SITE_WATCHERS`), so a hub needs no config:
  a Durable Object counts its site's sockets exactly; API Gateway counts the stored watcher records
  (`SITE#<id>/WATCH#<connection>`), so racing connects may pass it by a few; the Node host counts
  per process.
- **Change pings.** After each committed write, `{ type: 'change', collection, id, op }` (op `put`,
  `update` or `delete`), never the document, goes to the collection's room and the room of each
  indexed value the document had before or has now (`LiveHub.ping`). The page fetches again through
  its server, which still decides what each viewer sees. A ping never holds up or fails a write
  (Lambda waits for it before answering, since it freezes after). Hubs that live long enough (in
  process, a Durable Object) coalesce a document's pings within 250 ms; AWS doesn't. A page that
  reconnects lists again: nothing depends on delivery.

## 11. Limits

| Limit | Value | Where |
|---|---|---|
| Site data per site | 100 MB (`SITE_DATA_BYTES`, admin raise) | 413 `quota_exceeded` on a write that adds bytes |
| Site files per site | 1 GB (`SITE_FILES_BYTES`, admin raise), counting uploads in flight | 413 `quota_exceeded` |
| One file | 25 MB (`SITE_FILE_BYTES`, admin raise) | 413 `too_large` |
| A file the server writes itself | `SERVER_BODY_BYTES` (10 MB) | 413 `too_large` |
| Document | 64 KB | 413 `too_large` |
| Batch | 25 items, index entries included | 400 `batch_too_large` |
| List page | 100 by default, at most 1,000 (100 through the owner API); ends early at 4 MB of documents | 400 `invalid_limit` |
| Scan without an index | 1,000 documents, 16 MB | 400 `declare_index` |
| Index | 1 to 3 fields; 10 per collection; 50 collections | the deploy is refused |
| Retries on one document | 30 | 429 `busy` |
| Data calls | 50 per server request, over a one-second window per process (`SERVER_RPS` × 50) | 429 `too_many_calls` |
| Watchers per site | 100 (`SITE_WATCHERS`) | the socket is refused |
| Upload link, download link, watch ticket | 15 min; 5 min (at most 1 h); 60 s | |

Quotas are soft by the writes in flight: racing writes may each pass. Reads never fail for quota.
An upload link reserves its declared size, and an overwrite counts twice until it settles, so the
quota errs towards refusing.

## 12. Why not SQL

Drizzle is a SQL ORM. Per-site SQL would mean D1 or Durable Object SQLite on Cloudflare, a
Postgres schema per site on the Node-based platforms, and Aurora Serverless or DSQL on AWS, which
has no zero-cost relational store: two dialects, a new resource on every platform, migrations of
the author's schema, per-tenant connection limits and isolation inside a shared Postgres. Teams
that want SQL keep a hosted database (Neon, Turso, Supabase) over a site secret and open egress. A
later `siteSql` capability could offer it where a platform makes it cheap, without changing `db`.

## 13. Later

- Site data on AWS with egress `none`, through a Lambda interface endpoint.
- Watch on a range, or on a compound index's later fields.
- A virus scan of visitors' uploads.
- `siteSql`, where a platform makes it cheap.
