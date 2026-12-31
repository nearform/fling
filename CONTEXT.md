# Fling — domain glossary

**Site** — a named folder of static files served at `<name>.<sites domain>`. Names are one global
namespace, first come first served. A site has many versions and at most one current version.
Every site is in the instance's **site directory** (`SITES/SITE#<name>` in
`apps/api/src/store/records.ts`): an index item carrying its listing and access level, written with
the site and listed to admins alone.

**Version** — one immutable set of files, identified by a hash of its manifest (path + sha256 of
every file). `pending` until it passes publication, then `complete`. It records who published it
(`publishedBy`, the email of whoever made it live; `apps/api/src/publication.ts`), for a publish
on a pulled version its **base** (`base`), and for a **Path**'s version the Path's folder (`path`).
Rollback only ever points a site (or a Path) at a complete version. **Retention** may delete old
ones.

**Path** — a top-level folder of a site with its own versions, rollback, owners and publishers,
served at `/<folder>/` (`PathRecord` at `SITE#<siteId>/PATH#<folder>`; `apps/api/src/paths.ts`).
Who can open it is the site's. Its versions are stored like a site's, under its own storage id
(`sites/<pathId>/<versionId>/…`, the folder taken off), so publishing one never touches the site's
version or another Path, and teammates publishing different Paths never collide. The edge finds it
by `path:<siteId>/<folder>` in the route table (the site's value says `p` when it has live ones)
and serves it in place of the site's own copy of that folder. Policy asks of it as the site
actions on `pathPolicySite`: its owners and the site's change it, its publishers publish to it; a
site publisher making a new Path owns it (403 `path_not_yours` to publish someone else's). A
**live Path** is published and not archived (`isLivePath`); only live ones have a route key, so a
site may have at most the instance's `PATHS_PER_SITE_MAX` of them (`pathsPerSite`, published as
`limits.pathsPerSite`; 1000 unless set, 200 on AWS), checked before one goes live
(`ensureRoomForLivePath`, 413 `too_large`), and at most `MAX_PATHS_PER_SITE` Paths in all,
archived ones included; folders of at most `MAX_PATH_FOLDER_LENGTH` characters. `/api/sites/<name>/paths`,
`fling paths`, `fling_paths`; the `paths` capability.

**Target** — what versions belong to: a site (its root) or one of its **Path**s
(`targetOf` in `apps/api/src/target.ts`). Each has its own versions, its own storage id for their
files, its own current version and what policy is asked of about it; publication, rollback, the
routes, retention, view counting, pull, delete and restore act on a target, written once for both:
going live (`goLive` in `apps/api/src/publication.ts`, as a publish, a rollback or a server's
start), its routes (`syncRoutes` in `apps/api/src/route-sync.ts`), archiving (`archiveTarget` in
`apps/api/src/sites.ts`) and a delete (`removeTarget` in `apps/api/src/deletion.ts`). A plain value
over the site and Path records, read through each time, never a cache. Not a site
server's target (`SiteRecord.server.target`, `applyServer` in `apps/api/src/servers/index.ts`),
which is where the platform reaches the server.

**Site server** — a version's `_fling/server.mjs`: one bundled ES module, importing only `node:*`
and Fling's helpers, run for the site's `/api/*` after every access check the site's files get
(`apps/api/src/servers/`; the port is `SiteServers`, `servers/types.ts`). A fetch handler or a
plain Node server. Who may publish one is `SERVERS` (the `servers` capability); a version that has
one carries its **server mark** (`VersionRecord.server`: the secrets its `fling.json` declares, its
health path) and the site's route value says `f`. Only at a site's root, never in a Path.

**Site data token** — `FLING_DATA_TOKEN`, how a server reaches its site's data and files over HTTP
(`siteDataToken`, `apps/api/src/servers/data-route.ts`): the site's id and its **token
generation** (`SiteServerState.dataGen`, absent is 0), signed with `SITE_DATA_KEY`. The generation
moves on when a server version goes live and when the site's owners or publishers change (a group
holding a role losing a member included), and the live server is given the new token, so an
earlier one stops working. Cloudflare's binding needs none.

**Invoke** — the routing decision's answer for `/api/*` on a site with a server
(`packages/shared/src/site-routing.ts`): the request goes on to the version's server without the
browser's cookies, with the **viewer** (`x-fling-viewer`: id, email, guest; null on a public site
or through a share link). Writes from another origin are refused (403 `cross_origin`).

**Viewer id** — `v_` and 13 base32 characters of an HMAC of a person's email for one site
(`viewerIdOf`): how a site's logs name who called, different on every site. Only an admin
resolves one to an address (`POST /api/admin/sites/:name/viewers/resolve`, audited).

**Site secret** — a value a site's server reads as `process.env.NAME` (`apps/api/src/servers/secrets.ts`,
`SITE#<id>/SECRET#<name>`): set by owners and publishers, sealed in the Table under the instance's
`SITE_SECRETS_KEY`, never returned. A version gets only the ones its `fling.json` declares; going
live with one unset is 409 `secrets_missing`. Setting or removing one redeploys: the live server is
reconfigured and probed again (servers/api.ts).

**Waiting for secrets** — a pending version a publish could not take live only for unset secrets
(`SiteServerState.awaiting`, publication.ts): setting the last of them publishes it. If its server
then fails to start, it keeps waiting, and every later secret set or removed tries it again
(servers/api.ts). Only the latest publish waits; staging another version, or any version going
live, ends the wait, and so does any other refusal.

**Start probe** — the one request a server answers before its version goes live (servers/index.ts
`startServer`): its health path must answer 2xx, else any answer from `/api/` will do. No answer is
422 `server_failed_to_start`, with the first lines it printed.

**Arrival** — a site just published that the edge may not have yet (`sites.ts` `siteArrival`):
live, the visitor's to open, and changed in the last 30 s. The sites' 404 page asks the API only at
the root of a host whose `/_fling-version` is a 404, and then holds ("Your fling is flung, but
hasn't fully arrived yet") and reloads once the edge has it (`apps/web/src/lib/arrival.ts`).

**Error reference** — the short id an unexpected failure is given (`lib/errors.ts` `errorRef`):
logged beside the real error and shown to whoever hit it, with what to do next, so they can send it
to an admin, who finds the log line by searching for it. A 500 `internal`, and a server the platform
can't set up (500 `server_setup_failed`), carry one as `ref`.

**Server log** — a site server's output and Fling's request line for each invoke (method, path,
status, duration, viewer id, version), kept `SERVER_LOG_DAYS` (`ServerLogs`, servers/types.ts;
`GET /api/sites/:name/logs`).

**Site data** — the document store a site's server keeps its state in
(`apps/api/src/servers/site-data/store.ts`, `SiteData`): collections of documents in the
instance's Table, keyed by the site's id (`sd#<siteId>#…`, `sx#…`, `su#…`), so it belongs to the
site, not to a version, and a renamed site keeps it. The core builds every key; a server never names
one. Each write of documents and their index entries is one transact of at most 25 items (400
`batch_too_large`), conditional on each document alone, so writes contend only on the same
document; the collections' usage takes the change afterwards. A site keeps at most
`SITE_DATA_BYTES` (100 MB unless set), which an admin may raise for one site
(`SiteServerState.dataBytes`); a write past it is 413 `quota_exceeded` (soft by the writes in
flight), and reads never fail for it.

**Collection** (site data's) — a named set of documents in a site's data, made by the first write
to it (`Collection` in the server helpers, `servers/site-data/store.ts`); its item (`su#<siteId>`/`data#<collection>`) holds its usage and its indexes. Names are 1 to
128 characters with no `#`.

**Document** — a JSON object of at most 64 KB in a collection (`SiteDocument`,
`servers/site-data/store.ts`), under an id the author chooses or
`id()` makes (sortable by time). Read with its `_rev` (new on every write: an update or delete with
a `rev` fails with 409 `conflict` if somebody wrote in between) and `_updated`; field names starting
with `_` are Fling's. It may expire (`expiresIn`).

**Index** (site data's) — an ordered list of one to three of a collection's fields that a list can
ask by, declared in `fling.json`'s `indexes` (`SiteDataIndexesSchema`, `packages/shared/src/site-server.ts`)
and kept to the live version's as it goes live (`reconcileLive`, `servers/data-work.ts`): equality, then a range or prefix on the last field used, in the fields' value order
(`servers/site-data/encoding.ts`), each entry written with its document. A new one is `building`
until its backfill, which waits out `INDEX_GRACE_MS` for writes that read the indexes before, has
been through the collection (meanwhile a large collection's lists answer 409 `index_building`). A
list skips and deletes entries that no longer fit their document. Without an index, a list reads
the whole collection, up to 1,000 documents, and past that fails with 400 `declare_index`.

**Watch** (site data's) — how a page hears its site's data change (`servers/site-data/realtime.ts`,
`collection.watch({ where? })` in the server helpers; the `siteRealtime` capability, on with site
data where the instance has **Live rooms**). The server asks; the answer is the live socket URL with
a **watch ticket** (60 s to connect) naming a **site-data room**: `sd:<siteId>:<collection>`, or
`…:<field>=<value>` for one value of a field a ready index starts with (else 400 `watch_index`;
403 `realtime_off` without live rooms). After each committed write the core sends a **change
ping**, `{ type: 'change', collection, id, op }` and never the document, to the collection's room
and each indexed value's the document had before or has now; the page refetches through its
server. Pings never hold up or fail a write, and are coalesced per document within 250 ms where
the hub lives long enough. A site has at most `SITE_WATCHERS` (100) watchers.

**Site file** — an object a site's server keeps in the instance's Blobs, under
`site-data/<siteId>/<key>` (`apps/api/src/servers/site-files.ts`, `SiteFiles`): outside every
version, so it belongs to the site, is never served as a page and never travels with pull or
publish. A key is 1 to 512 characters with no NUL, no leading or doubled `/` and no `.` or `..`
segment. Browsers reach one only through links the server makes: an upload link
(`presignSizedPut`) takes one body of exactly the declared size and type for 15 minutes, and a
download link lasts 5 minutes unless asked (at most an hour) and is an attachment unless the type is
an image (not SVG), audio, video or PDF. A site keeps at most `SITE_FILES_BYTES` (1 GB unless set),
each file at most `SITE_FILE_BYTES` (25 MB), both raised per site by an admin
(`SiteServerState.filesBytes`, `fileBytes`); a link reserves its size in the usage item
(`su#<siteId>`/`files`) and settles on the object's real size once it has expired. Past a quota is
413 `quota_exceeded`, a file too large 413 `too_large`.

**Site data export** — a site's documents and files in one zip (`packages/shared/src/site-data-archive.ts`):
a `data/<collection>.jsonl` per collection, the files under `files/`, and `fling-data.json` naming
them. The owner API (`GET /api/sites/:name/data/export`) streams it; `fling data export` builds the
same zip from the API's pages and download links, and `import` writes one back in pages of
documents (ids kept, `_expires` as the time left) and upload links. The site page's **Data tab**
(`apps/web/src/components/site/SiteData.tsx`, `lib/site-data.ts`) builds it in the browser the same
way, leaving out files whose storage won't answer the app's origin, and is offered where the site
detail's `siteData` says the viewer may read the data. Reading and changing a site's
data is `data.read` and `data.write` in `policy.ts`: its owners, and admins (changes only from the
browser session, audited).

**Dev data** — `fling dev`'s site data and files, in the folder's `.fling/` (`apps/cli/src/dev-data.ts`):
the core's handler over a file-backed Table and fs Blobs, indexes built at once, upload links served
by the dev server, no realtime. Never published (a dotfolder).

**Path publish** — a deploy to one top-level folder of a site (`DeployRequest.path`, e.g.
`PAY-412`, spelled as in `packages/shared/src/publish-path.ts`): the files sent (each under the
folder, else 400 `outside_path`) become the **Path**'s new version, making the Path on first use.
A nested folder (`reports/2026`) is not a Path and is refused. `fling deploy <dir> --name <site>
--path <folder>`, `path` on `fling_publish` and `fling_upload_begin`, `sitePath` on the local
`fling_deploy`, behind the `pathPublish` capability.

**Paths block** — the marker in a site's root index.html (`<!-- fling:paths -->`, or a
`<!-- fling:paths -->`…`<!-- /fling:paths -->` template repeated per Path) that Fling fills in with
the site's live Paths, with search, sort and "2 hours ago" dates for the last week
(`packages/shared/src/paths-index.ts`). The API renders
the page whenever the site or a Path changes (`refreshHome` in `apps/api/src/paths.ts`) to
`sites/<id>/_rendered/<hash>.html`, the listing's data beside it as `.json`; the route value names
the hash (`i`), and the edge serves them for `/` and `/_fling-paths.json`. A site with Paths and no
index.html gets the default listing. Starter pages: `packages/shared/src/paths-templates.ts`
(`fling paths init`, `fling_paths_template`; `fling paths check`, `fling_paths_check`).

**Publish hint** — something a publish result suggests the publisher do (`PublishHintSchema`):
`paths_index_missing` (several Paths, a home page that doesn't list them) and `paths_block_hidden`
(the site's own files under a Path's folder).

**Markdown rendering** — every `.md` file of a version is rendered at go-live as a GitHub-flavoured
page at `.rendered/<path>.html` beside its files (`apps/api/src/rendering.ts`,
`packages/shared/src/markdown.ts`), and the edge serves it for the file unless the request says
`?raw=1` (the route's `m`). A folder without an index.html has its `index.md`, else `README.md`,
else its only Markdown file, as its home page. The `markdown` capability.

**Maintenance** — the scheduled work that deletes what nothing serves any more
(`apps/api/src/maintenance.ts`): every 15 minutes on every platform, up to 4 minutes a run
(`MAINTAIN_EVERY_MS`, `MAINTAIN_BUDGET_MS`). It works first from the **maintenance queue**
(`MAINTAIN/DUE#<dueAt>#<siteId>`): going live, staging a deploy and replacing a home page queue
the site for when that work falls due, and maintaining a site queues it again for its next due
time. Then the **sweep** goes through every site, a page at a time from where the last run stopped
(`MAINTAIN/CURSOR`), starting again at the top after each **lap** (its length is logged,
`maintenance lap`, and the last one kept for Admin → Routes). The sweep reaches what nothing queued; `MAINTENANCE_SWEEP_ENABLED=off` turns
it off.

**Retention** — how many complete versions of each site and Path are kept besides the current one
(`VERSION_RETENTION`, 0 = all; carried out by maintenance). Older ones are marked
`pruning`, then at least an hour later claimed `sweeping` and deleted, files and records; one
published again or rolled back to meanwhile is kept.

**Soft delete** — what deleting a site or a Path does unless the instance sets
`SITE_DELETE=hard` (`config.siteDelete`, advertised as `recoverableDeletes`; `removeTarget` in
`apps/api/src/deletion.ts`): it takes the site down and frees its name at once, but keeps its files
in the blob store, with a recovery file beside them and a deleted-site record, so an admin can
restore it. Every delete, soft or hard, an owner's own included, is audited (`site.delete`,
`path.delete`). A **hard delete** removes the files too and keeps nothing. What a soft delete kept
stays until an admin restores it or purges it.

**Purge** — "Delete for good" on Admin → Deleted (`purgeSite`, `purgePath` in
`apps/api/src/deletion.ts`; `admin.deleted.purge`, browser session only): deletes a deleted site's
kept files (its Paths' too) and its deleted-site record, audited as `site.purge` or `path.purge`.
It refuses a record marked `restoring` and any id still live, and marks the record `purging` so a
restore can't start meanwhile. The archive policy purges through the same checks (`purgeRecord`).

**Archive policy** — archiving the sites nobody uses (`apps/api/src/archive-policy.ts`,
`packages/shared/src/archive-policy.ts`), a step of maintenance: a live site whose **activity** is
older than `ARCHIVE_INACTIVE_DAYS` is archived as the policy (`archivedBy: 'policy'`, audited with
the actor `archive-policy`); `DELETE_ARCHIVED_DAYS` deletes what it archived that long after, and
`PURGE_DELETED_DAYS` purges deleted-site records that old. All 0 (off) unless set; the
`archivePolicy` capability. It always warns first: nothing is archived or deleted unless its owners
were told (`site.archive_due`, `site.delete_due`, the site's `policyWarning`) at least
`ARCHIVE_WARN_DAYS` before, while it was live, and a warning holds only while it stays live, so
going live again after a dry run warns first. A site an admin restores comes back without the
policy's marks, so the policy never deletes it again. Purging on its own is the `purgeDeleted`
capability. Without mail it archives but never deletes. It is
**paused** while views aren't counted, and until they have been for `ARCHIVE_INACTIVE_DAYS`.

**Activity** — what the archive policy measures a site by: the latest of its last view, its last
push, its creation and its last unarchive (`unarchivedAt`), or for a site with no activity record,
its newest version's date (`activityOf`, `apps/api/src/archive-policy.ts`). A view, a publish or an
unarchive moves it, and takes back a warning given before.

**Dry run** — the archive policy working out what it would do and doing none of it: no warning,
archive, delete or purge, no email. It starts in dry run and stays there until an admin turns it
live on Admin → Archive policy (`PUT /api/admin/archive-policy`, `admin.archive.write`, browser
session only, audited as `archive_policy.switch`; `ARCHIVE/POLICY`), whose preview lists what falls
due in the next 7 days. Admins read it with any credential (`fling admin archive-policy`,
`fling_admin_archive_policy`); neither switches it.

**Keep** — a site's flag (`SiteRecord.keep`) that exempts it from the archive policy: no warning,
archive, delete, and once deleted no purge. Its owners and admins (browser session, audited) set it
(`site.keep`: `PUT /api/sites/:name/keep`, `fling keep`, `fling_keep`).

**Recovery file** — `sites/<siteId>/deleted.json` (and `sites/<pathId>/deleted.json` for each Path,
`deletedKey` in `apps/api/src/blobs/types.ts`): the snapshot a soft delete writes before anything
comes down, `format: 1`. It holds the domain records (the site, its versions, comments and form
responses, its Paths' ids; a Path's: its Path record and versions), the names of its secrets
(never their values), who deleted it, when, and the bytes kept. A retried delete keeps the first.
Read only by a restore (`SiteRecoverySchema`, `PathRecoverySchema`).

**Deleted-site record** — `DELETED/SITE#<siteId>` (or `DELETED/PATH#<pathId>` for a Path deleted on
its own), with copies to list them by when (newest or oldest first, a page at a time) and by exact site name (`DeletedSiteRecord`,
`apps/api/src/store/types.ts`): name, owner, who deleted it, when, bytes kept and a site's Paths. No
expiry. `DELETED/TOTALS` adds them up for Admin → Usage. Admins list them (`GET
/api/admin/deleted`, `fling admin deleted`, `fling_admin_deleted`; `admin.deleted.read`).

**Restore** — an admin putting a soft-deleted site or Path back, from their browser session only
(Admin → Deleted; `POST /api/admin/deleted/:siteId/restore`, `…/paths/:pathId/restore`;
`admin.deleted.restore`; `restoreSite`, `restorePath` in `apps/api/src/deletion.ts`): under its own
name if free (or one the admin gives), with its owners, publishers and audience less the groups gone
and the people no longer on the instance, its versions and comments, its current version live again
on the site and its Paths, archived if it was, without its share link, and its site server waiting
for its secrets. Safe to retry when it fails midway.

**Base** — the version a publish after a pull builds on (`DeployRequest.base`, of the site or,
with `path`, of a Path; `layerOn` in `apps/api/src/publication.ts`). The new version is the files sent
plus the base's other files, copied forward with `Blobs.copy`; a sent file the base already has
byte for byte is kept rather than uploaded. A complete publish on a base (the whole folder) leaves
out the base's files the client did not send; a partial one (`partial`) keeps them, less those
named in `remove`. It goes live only while the base is still current: otherwise 409
`base_changed`, and the client pulls again rather than overwrite someone else's work. This is
the only partial publish.

**Pull** — downloading a version's files to change them and publish again on it as the base
(`apps/api/src/pull.ts`, `GET /api/sites/:name/pull`; policy `site.pull`). Anyone signed in who can
see a site may pull its current version while it is live; another version, or an archived site's,
also needs `version.read`. With `path`, it pulls that Path. The API never streams the bytes: it answers with each file's path,
SHA-256 and a short-lived signed GET (`Blobs.presignGet`). `fling pull <name> [dir]` and the local
`fling_pull` download them; `fling_read_files` (both MCP servers; `packages/shared/src/read-files.ts`)
returns them inline, a page at a time, for agents that cannot download. `Site.canPull` tells the
web UI whether to offer the command. All behind the `pull` capability.

**Site link** — `.fling-site.json` in a pulled folder (`apps/cli/src/pull.ts`): the server, the
site, the version pulled and each file's SHA-256. `fling deploy` of the folder (and the local
`fling_deploy`) reads it and publishes to that site on that version as the base, and rewrites it
after; `--force` publishes over whatever is live instead. It is a dotfile, so it is never
published.

**Owner** — someone who holds a site: a person or a group the site's owners name
(`SiteRecord.owners`, `apps/api/src/store/types.ts`; contract in `packages/shared/src/site-roles.ts`).
Owners are equal: they publish, roll back, change its access and settings, its owners and
publishers and its share link, archive and delete it (`policy.ts`). A site always keeps at least one
person as an owner (400 `last_owner`), so it carries on when its creator is away or leaves; a group
alone never counts. Only members hold a role (400 `email_not_allowed`): a **Guest** never does, even
through a group. At most 20 addresses and 5 groups. Set with `PATCH /api/sites/<name> { owners }`
(the whole list, groups by slug), which only owners (and admins from their browser session) may;
`fling owners`, `fling_set_owners` and the site page's Owners and publishers section
(`apps/web/src/components/site/SiteTeam.tsx`, which warns that naming a group trusts whoever
manages it), all behind the `siteRoles` capability. Someone made an owner hears of it
(`site.owner_added`, group members included). Every owner hears of a new comment thread, the members of owner groups included. In a listing
(admin All sites, Shared with me, the audit log) a site's `owner` is its first person owner.

**Publisher** — someone who publishes a site without owning it: a person or a group its publishers
name (`SiteRecord.publishers`; at most 50 addresses and 10 groups, `PATCH { publishers }`).
Publishers deploy, roll back, and read the site, its versions, its owners, publishers and audience;
they get no share link (`shareUrl: null`) and change nothing else. A deploy of theirs that would
change the site's `visibility`, `spa` or a never-live site's `access` is a 400 `owner_only`
(`apps/api/src/publication.ts`), and a version they make live keeps the site's settings; nor may
they restore an archived site by publishing to it (also `owner_only`). Someone
named in both lists is an owner (the server takes them out of the publishers). The caller's role on
a site is `Site.role` (`owner`, `publisher` or `admin`): `fling ls` shows it as ROLE, `fling info`
as You, and the web marks a publisher's sites with a Publisher badge. Set with `fling publishers`,
`fling_set_publishers` and the site page's Owners and publishers section, which a publisher sees
read-only, without the Access section, the share link or the danger zone. Someone made a publisher
hears of it (`site.publisher_added`).

**Creator** — who first deployed a site (`SiteRecord.email`). It never changes and grants nothing by
itself: the creator is an owner only while the owners name them. It keys the name claim, the
`USER#<email>/SITE#<name>` index item and the old-layout version keys.

**Role item** — how a site reaches the lists of those who hold a role on it
(`USER#<email>/ROLE#<siteId>` and `GROUP#<groupId>/ROLE#<siteId>` in
`apps/api/src/store/records.ts`): a full copy of the site with the role, written by `putSite` for
every owner and publisher but the creator (whose index item stands in), and removed when they lose
it. Someone's sites (`listSites` in `apps/api/src/sites.ts`, `GET /api/sites`) are the union of the
sites they created, while they still hold a role, their role items and their groups' role items,
each copy asked of policy. Deleting a group takes it out of every site's owners and publishers.

**Manifest** — the list of files in a version: path, sha256, size, content type.

**Publication** — the only way a version becomes live (`apps/api/src/publication.ts`). It owns:

- **Admission** — whether a manifest may be published at all, checked in a fixed order: size
  limits (413), path rules (400 `dotfile` / `secret_file`), then the schema (400).
- **Staging** — for bytes the server never sees (CLI): upload URLs that only accept the exact
  bytes named in the manifest (sha256 signed into the URL) and expire quickly.
- **Publishing** — staged bytes are read back and scanned for secrets before the version goes
  live; bytes the server holds (remote MCP) are scanned before they are written. There is no way
  to skip the scan. A publish on a pulled **base** scans the files it sends and copies the rest
  from its base.

**Never published** — dotfiles, gitignored files, secret files (keys, certificates, credentials)
and files containing secrets. The CLI and local MCP check first for early, specific messages;
Publication is the guarantee.

**Share link** — `s--<token>.<sites domain>`: serves a site to anyone with the link, whatever its
access level (a restricted one, an `only_me` one included: handing out the link is the owners'
choice). The address
is the secret, so responses on a share host say `Referrer-Policy: no-referrer` and the browser
sends it to no one (`siteResponseHeaders` in `packages/shared/src/site-routing.ts`). Known limits:
a page's own `<meta name="referrer">` still wins, and on AWS only the responses the CloudFront
Function makes itself carry the header; the files S3 serves keep the browser's default
(`strict-origin-when-cross-origin`, which sends the origin cross-site).

**Site page** — `/sites/<name>` on the app origin (`apps/web/src/pages/Site.tsx`): everything about
one of your sites: the overview, then tabs (`?tab=`, `apps/web/src/lib/site-tabs.ts`): Access (who can open it,
owners and publishers; the one it opens on), Versions (and its Paths), Server (the site server,
secrets and logs) and Settings (archive and delete), each in sections under `components/site/`,
and a tab the viewer has nothing in left out; the lists of people and groups share `components/PeoplePicker.tsx`. The site list links each row to it.
Its overview shows the site's **preview** while it is live.

**Preview** — the home page of a live site as a desktop browser shows it (1280 × 800,
`PREVIEW_VIEWPORT` in `packages/shared/src/thumbnails.ts`), scaled down to a tile in the site
page's overview with CSS, loaded when it comes into view, and out of reach of the pointer, the
keyboard and screen readers (a link over it opens the site; `components/site/SitePreview.tsx`). Its
frame holds the review shell in **preview mode** (`previewShellUrl`), so it loads private and
restricted sites as review mode does. The `thumbnails` capability.

**Metrics** — a site's counts, never who: **views** and **pushes** per UTC day, ISO week and
month, with when it was last viewed and last pushed (`packages/shared/src/metrics.ts`;
`apps/api/src/views.ts`). Each count is added to its day, week and month at once
(`SITE#<id>/METRIC#<D|W|M>#<bucket>`), and each bucket expires on its own, so nothing rolls them
up; `SITE#<id>/ACTIVITY` holds the last view, last push and the first count (`since`). Owners,
publishers and admins read them (`site.metrics.read`: `GET /api/sites/:name/metrics`,
`fling stats`, `fling_stats`, the site page). The Sites list reads its live sites' metrics with it,
in one batch (`GET /api/sites?metrics=1`, `listedMetrics`, `Store.getSitesMetrics`). The `metrics`
capability.

**Usage** — Admin → Usage (`instanceUsage`, `apps/api/src/views.ts`; `GET /api/admin/usage`):
every site's views and pushes added together as they are counted (`METRICS/<D|W|M>#<bucket>`, one
add a flush), and a **usage tally** maintenance's sweep keeps as it goes round the site directory
(`tallySite`: live sites viewed in 7, 28 and 90 days, never viewed, the most viewed, the longest
unused), kept on its cursor and, at the end of a lap, as the last lap's (`lastUsage`).

**Push** — a version going live on a site or one of its Paths: a publish, the repointed shortcut,
a rollback (`countPush`). Counted after it is live, so a failed publish counts nothing.

**View** — a page load the **view beacon** reported (`packages/shared/src/view-beacon.ts`): a
script in a copy of each HTML page of a version (`.counted/<path>`, made at go-live by
`apps/api/src/rendering.ts`, `VersionRecord.counted`) that posts to `/_fling-seen`
(`SITE_SEEN_PATH`) on the site's own host. The routing decision lets it through after the same
access checks as a page and serves the copies while the route value says `c`. The platform counts
views in a **ViewCounter** (memory, written in batches). In review mode the review shell posts the
view for each page load in its frame whose page carries the beacon (`countsView`,
`apps/web/src/lib/review-shell.ts`), since a page framed by its own site doesn't post its own. Not
counted: prerendering until shown, the preview (the shell in preview mode), any other page framed
by its own site, SPA navigations. `SITE_VIEW_COUNTS=off`
stops it; the `viewCounts` capability.

**View counting** — an admin's switch for every site (Admin → Usage; `VIEWS/COUNTING`,
`setViewCounting` in `apps/api/src/views.ts`, `viewCountingOn` in `apps/api/src/view-counting.ts`), within what `SITE_VIEW_COUNTS` allows: on, live
versions are served from their counted copies and views are counted; off, the pages as published
and nothing counted, the counts so far kept. Maintenance's **rollout** (`rolloutViewCounting`)
applies a change to every live site without a new version, and the first time, adds the copies to
the sites live before view counting existed.

**Slack preview** — the card Fling posts under a site's link in its Slack workspace (Slack calls
it an unfurl), when the person who posted the link can open the site: title, thumbnail, who can
open it, last published. Needs the instance's Slack app (`slackUnfurls`). `apps/api/src/slack/`.

**Thumbnail** — a small PNG of a site's home page (at most 480 × 300 and 200 KB), kept beside its
files (`thumbnailKey`, `apps/api/src/blobs/types.ts`) and recorded on the site as the version it was
taken of and when (`SiteRecord.thumbnail`; listings carry when, as `thumbnailAt`). Browsers take
them: when an owner or publisher opens the site page and the thumbnail is missing or of another
version than the current one (`wantsThumbnail`), the preview asks the shell to draw the settled
home page of the current version (`apps/web/src/preview-capture.ts`, with modern-screenshot, in the
shell's bundle only). The shell draws only a page it knows to be of that version: the sites host
says which version it serves at `/_fling-version` (`SITE_VERSION_PATH`, header `x-fling-version`),
and the shell asks before and after loading the page (`apps/web/src/lib/preview-version.ts`). Just
after a publish the edge can still serve the previous version for up to about a minute; the shell
then draws nothing (`captureFailed`, `stale`) and the next view by an owner or publisher retries.
The page uploads it, as the version the shell says it shows, with `PUT /api/sites/<name>/thumbnail?version=<id>` (`site.thumbnail` in
`policy.ts`: owners, publishers, and admins from their browser session). The server takes a PNG of a
thumbnail's size for the current version only (409 `version_changed` otherwise) and leaves the
site's `updatedAt` alone. `GET /api/sites/<name>/thumbnail` serves it to whoever may `site.view`,
cached for good at the address the listings give (`?v=<when it was taken>`, `thumbnailUrl`) and
revalidated by its ETag otherwise. Archiving keeps it; deleting the site deletes it. Every site list
(yours, Shared with me, All sites) shows it, or the instance's logo mark faded while there is none,
as rows or as a grid of small cards (the List / Grid switch, kept per browser). The `thumbnails`
capability.

**Site order** — how site lists are sorted, the same in every client: `sortSites`
(`packages/shared/src/site-sort.ts`), last updated first by default, or created (newest first) or
name (A–Z). The web list keeps it in `?sort=`, `fling ls` takes `--sort` and `fling_list` `sort`.

**Access level** — who can open a site, one of five, narrowest first: **only you** (`only_me`, its
owners and publishers alone), **teams** (`groups`) and **specific people** (`people`), both an audience (one site may
name groups and addresses; its level is `people` when it names an address), **everyone signed in**
(`members`) and **public** (`public`). The contract (names, labels, descriptions, the mapping onto
visibility, restriction and audience, the CLI's and MCP's words) is
`packages/shared/src/access.ts`; `applyAccess` and `initialAccess` in `apps/api/src/sites.ts` set
it. A new site gets the level its first deploy names (`access` on `POST …/deploys`, `fling deploy
--access`, `access` on `fling_deploy` and `fling_publish`), else the instance's default,
`SITE_DEFAULT_ACCESS` (`only_me` unless set to `members`), published as `defaultAccess` in the
metadata. A re-deploy never changes it. `PATCH /api/sites/<name> { access, audience? }`, `fling
access --only-me | --members | --public`, `fling_set_access` and the site's Access section change
it; the `accessLevels` capability.

**Private** — not public: open to every signed-in member of the instance, unless it is
restricted. **Public** — anyone can open the site itself; its review page and comments still need
sign-in (`comment.*` in `policy.ts` is for signed-in users only). Making a public site private gives
it back the access it had (only you, its audience, or every member).

**Restricted** — a private site only its owners, publishers and audience see, and only they take part
in its comments (`SiteRecord.restricted`; `isRestricted` in `policy.ts`). With an empty audience,
only its owners and publishers: the `only_me` level. A record from before access levels has no `restricted`, and is
restricted exactly when its audience names someone, so every existing site keeps its access.

**Audience** — the people, besides its owners and publishers, who may see a restricted site: addresses, each one the
instance's email policy admits or, while `INVITES` is on, one from outside that adding invites as a
guest (**Invitation**), and groups (`SiteRecord.audience`, `apps/api/src/sites.ts`; contract in
`packages/shared/src/audience.ts`). As the API reports it, each address says whether it has signed
in yet and whether it is a guest (`guestsAmong`, `apps/api/src/invitations.ts`). Clients name a group by its slug; the audience
stores its id. Editing the audience alone (`PATCH { audience }`, `fling access --add`,
`fling_set_audience`) restricts the site when it names someone and opens it to every member when
it is emptied; the `only_me` and `members` levels empty it. The audience is kept, and ignored,
while the site is public. Each address also gets a
**direct grant** (`USER#<email>/SHARED#<siteId>`), a projection for listing the sites shared with
someone; each group a group-site item (`GROUP#<id>/SITE#<siteId>`), so deleting the group can take
it out of every audience. Only owners change it; publishers see it. Both carry the site's **listing** (`SharedListing` in
`apps/api/src/store/types.ts`): its id, name, owner, when it was created and updated, and whether
it is archived, live and restricted, rewritten by `putSite` whenever one of those changes. Set with `PATCH /api/sites/<name> { audience }`, `fling access` and
`fling_set_audience`; the `audiences` capability.

**Group** — a named list of people, such as a team, that any audience may name
(`apps/api/src/groups.ts`; contract in `packages/shared/src/groups.ts`): a slug unique on the
instance (a claim, `GROUPNAME#<slug>`), a display name, an **owner** (who made it) and up to 500
members, each an address the email policy admits or, while `INVITES` is on, one from outside that
adding invites as a guest (marked as one in the group's detail). Every member of the instance lists groups, sees
who is in one and uses it in their sites' audiences; only the owner renames it, changes its members
or deletes it (`canGroup` in `policy.ts`; no co-managers, and admins get nothing extra), except a
**reserved group**, one whose slug `SERVERS` names (`groups:<slug>`): only an admin makes one
(`admin.groups.reserved`) or deletes it, owner or not (`reservedSlugs`, `groups.ts`). Each
member has a **membership** item (`USER#<email>/GROUP#<id>`), what policy reads for a restricted
site. Deleting a group never widens who sees a site: it leaves the audiences that name others too,
and where it was the only entry its id stays, matching nobody, so the site is its owners' and
publishers' alone (shown as "a deleted group", `#<id>`) until an owner changes it. It leaves every
site's owners and publishers. The groups of exactly a given set of
people (`GET /api/groups?members=…`, `fling groups --members`, `fling_groups { members }`) come
from the memberships, intersected, then compared with each group's member count, never a scan:
how clients suggest a group that already holds the people listed. `/api/groups`, `fling groups`,
the `fling_group*` tools and the web's group editor (`apps/web/src/components/GroupEditor.tsx`,
opened from the Groups page and a site's Access section); the `groups` capability.

**Shared with me** — the private sites of others that someone may see: those whose audience
names them, by address or through a group they are a member of, and, for members, those open to
every member (`via.everyone`, shown as Everyone) (`listShared` in
`apps/api/src/sites.ts`; `SharedSite` in `packages/shared/src/api.ts`). Read from index items
alone, one query per source (their direct grants, their memberships, each group's site items),
and from the listing those items carry, so no site is read; a group counts only while they are in
it. Those open to every member come from the site directory, read whole. Archived sites, sites with
no current version, sites they own or publish and public sites are left out. An item the audience no longer backs (two saves of a site racing) can
list a site's name, nothing more: opening the site still goes through policy and the site pass. A
sharee sees the name, URL, review page, owner, when it was updated and how it reached them,
nothing of the owners' (versions, share link, audience). `GET /api/shared`, `fling ls --shared`,
`fling_list { shared: true }` and the Sites page's Shared with me tab; the `audiences` capability.

**Site pass** — how the edge lets someone into a restricted site (an `only_me` one included)
without holding its audience: a
host-only `fling_pass` cookie, signed with the site HMAC key, naming the site's id and the viewer,
for 5 minutes (`packages/shared/src/site-cookie.ts`). The edge sends a visitor without one to
`/auth/login`, where the API asks policy and sends a viewer to `/_fling-pass?t=<handoff>` on the
site's host (a 60-second signed **handoff**), and anyone else to the same path with a **deny
handoff** naming only the site. The edge turns the handoff into the pass, and the deny handoff into
a `fling_pass` that says the site refused them (`SITE_DENIED_TTL_SECONDS`, 10 seconds): while it
lasts, the site answers as a missing one, its 404 page at the address asked for. An expired pass
renews through the same redirects, so taking someone out of an audience shuts them out within 5
minutes, and someone added gets in within 10 seconds. A guest's `fling_site` on a members-level site
goes the same way: `/auth/login` refreshes the cookie and asks policy, so a guest gets the deny
handoff, and someone who has become a member since their cookie was set goes straight back.

**Connected app** — an app a person connected by OAuth (an AI assistant, a chat), acting with their
access token (`apps/api/src/auth/connected-app.ts`). Besides `/mcp` the token opens only the routes
in `isConnectedAppRoute`: their lists of sites (`q` searches them), thumbnails, site cards and, with
`EMBED_ORIGINS`, embed addresses. It never carries admin rights there. The `connectedApps` capability.

**Site card** — what a site's address shows in a conversation, for a reader who can open the site:
title, access, when it was published and by whom (`apps/api/src/site-cards.ts`). Slack previews
draw it for whoever posted the link; `POST /api/cards` gives it to a connected app for each reader.
Forbidden, missing, archived and never-published sites all give the same `null`.

**Embed session** — the sign-in of a frame inside another app (`EMBED_ORIGINS`, the `embed`
capability; `apps/api/src/auth/embed.ts`). A connected app gets an **embed ticket** from
`POST /api/embed`, an address good once and for 60 seconds; the frame opens it and gets a cookie of
its own, `SameSite=None; Partitioned`, for 12 hours. It views and reviews (`EMBED_ACTIONS` in
`policy.ts`, `isEmbedRoute`), never as an admin, and ends with the app's grant or the person's
access. The review page is served for frames at `/embed/review/<name>`, the only page of the app
another origin may frame. On the sites' hosts the frame holds a partitioned site pass, for a
members-level site too.

**Sign-in** — OpenID Connect, through an instance's **sign-in providers**, each behind the
`IdentityProvider` interface (`apps/api/src/auth/oidc.ts`), which proves who someone is. There are
up to two: `google`, a Google OAuth client (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, on
`/auth/google/callback`), and `oidc`, any issuer (`OIDC_ISSUER`, labelled `OIDC_DISPLAY_NAME`, on
`/auth/callback`). The metadata lists them (`auth.providers`) and the login page shows a button for
each; `/auth/login?provider=<id>` starts one, and without a choice between two the browser goes to
the login page to choose. A sign-in is finished only on the callback of the provider that started
it. The **email policy** (`admitIdentity`, `auth/identity.ts`), kept apart from the providers and
the same for all of them, decides who gets in: a verified email listed in `ALLOWED_EMAILS` or on a
domain in `ALLOWED_EMAIL_DOMAINS` (production needs at least one; the public metadata names the
domains, never the addresses), or one with **standing** from an invitation. An issuer may also turn
someone away itself (`SignInRefused`), and the login page then says they have no access. Someone
invited from outside the policy, who usually can't sign in at an issuer, signs in with a **sign-in
link** instead: with the `invites` capability the login page offers the providers first and, below
them, "Email me a sign-in link". A user is their email, whichever provider they use; the issuer's
`sub` is not stored.

**Outside authorization server** — an OAuth server, named by `MCP_AUTHORIZATION_SERVER`, that
MCP clients sign in at instead of Fling's own (`apps/api/src/oauth/external.ts`). `/mcp` accepts
its JWT access tokens bound to `<APP_ORIGIN>/mcp`, for the person its `email` names, admitted as
an OIDC sign-in is (`admitIdentity`): `email_verified` must be true (a missing claim counts only
with `OIDC_ASSUME_EMAIL_VERIFIED`), and standing decides whether they may use Fling.

**Standing** — whether someone may be signed in, and as what (`standingOf`,
`apps/api/src/auth/standing.ts`): `member` when the email policy admits them, they are an admin
or they hold a live member invitation; `guest` with a live guest invitation while some audience
still names them (a direct grant or a group membership); else `none`. Invitations count only
while `INVITES` is on: with it off, standing is the configuration alone. Every sign-in admits by it
and every request rechecks it (session, API key, OAuth and MCP tokens, refresh); an address an
admin denied (**ending access**) is `none` whatever else admits it. With `none` the
request is a 401, so removing a domain or revoking an invitation cuts access at once. The edge
holds no standing, so revoking also puts the person on the **revocation list**; removing a domain
from the configuration does not, and a member's `fling_site` from before it keeps opening
members-level sites until it expires (7 days). A request's user is already read, so the policy
admitting them costs no further read; a bare address costs one (its user record, for the deny).

**Revocation list** — how revoking an invitation reaches the sites' edge
(`apps/api/src/revocations.ts`): a route-table key `revoked:<mac>` (the HMAC of the email under the
site cookie key, so no address is at the edge) whose value is the expiry a `fling_site` issued at
that moment has. A member's cookie expiring no later than it was issued by the revocation's second, and the
edge (`site-routing.ts`) sends it to sign in, where someone without standing is refused and anyone
re-invited gets a fresh cookie. Entries stay 30 days, past the last cookie they could stop, kept as
`REVOKED/<dueAt>#<mac>` records that maintenance (every platform's 15-minute tick) sweeps. On Cloudflare the
Worker reads the list from KV alone, so a revocation reaches every location within about a
minute.

**Invitation** — an address outside the email policy that may sign in
(`INVITE#<email>/INVITE`, with a directory copy at `INVITES/INVITE#<email>`, in
`apps/api/src/store/records.ts`): its role (`member` or `guest`), who invited them, how (`admin`,
`share` or `group`) and when. One per address: an admin's invite upgrades a guest to a member,
nothing demotes one, and revoking sets `revokedAt`, kept for the record; a later invite starts
afresh. Made by sharing (`apps/api/src/invitations.ts`, while `INVITES` is on): an audience or a
group that newly adds an outside address invites it as a guest, at most `INVITES_PER_DAY` a day
per person (`too_many_invites`), and the share's email carries their first sign-in link. Made by an
admin (Admin → Invitations, `/api/admin/invitations`): a member, emailed a 7-day sign-in link at
once. Admins list and revoke them; every invitation and revocation is in the audit log. An admin
impersonating someone invites nobody (403 `impersonating`: an invitation outlives the session),
though they may name someone invited already. The API, the CLI (`fling access --add`) and both MCP
servers (`fling_set_access`, `fling_set_audience`, the group tools) take outside addresses the same
way, and their wording says so while the `invites` capability is on.

**Guest** — a user whose standing is `guest`: someone from outside the instance invited to review
what is shared with them (`guest` on the policy actor and principal, `apps/api/src/policy.ts`).
They see and comment on the sites whose audience names them and on public sites; they never
reach members-level private sites, create sites or groups, list groups, invite anyone, or hold API
keys or app connections. Over MCP they get only the reviewing tools. Their `fling_site` cookie
says so (`g: 1`, `packages/shared/src/site-cookie.ts`), and the edge sends it through the site pass
on a members-level site, where they get a refusal (the site answers as a missing one); restricted
sites let them in by the site pass, like anyone. `/api/me` says `guest`, and the web app shows them
only Shared with me (no Groups, Connections, Get started or quick start). Wherever people are
listed (an audience, a group's members, Admin → Users) a Guest badge marks them, and the CLI and
MCP say "(guest)".

**Sign-in link** — an emailed single-use link that signs an invited person in
(`apps/api/src/auth/sign-in-link.ts`; `MAGIC#<sha256 of the token>/MAGIC` in
`apps/api/src/store/records.ts`): 32 random bytes of which only the hash is stored and the token
never logged, alive 15 minutes when asked for and 7 days when it comes with an invitation
(`mintSignInLink`). `POST /auth/link` answers 202 whatever the address and mails a link only to
someone whose standing comes from a live invitation, at most 5 an hour per address and 30 a
minute for the instance. Mail scanners open every link, so opening it (`GET /auth/link?t=`) takes
nothing: it sends the browser to the confirm page (`/sign-in/link`, the token in the URL's
fragment, which the page then clears from the address bar), and only that page's button, a form
`POST /auth/link/verify` from the app's own origin, takes the link (a conditional delete, so
once), checks standing again and signs in. A used, expired or no-longer-invited link lands on the
login page (`link_used`, `link_expired`, `not_invited`) with the form to ask for another.

**Admin** — a user listed in `ADMIN_EMAILS` (checked on every request; never published), who
must still be admitted to sign in. Admins see every user (`USERS/USER#<email>` index items, with the
last sign-in) and every site's listing (the site directory, `GET /api/admin/sites`, by name a
page at a time, searched by a name prefix or narrowed to the sites one address owns or publishes;
the Sites page's All sites tab, shown to admins alone, ordered by name only, each row opening the
site's page, and reached from each user's **Sites** link on Admin → Users). Admins **administer** every site (the `admin` and `admin-token` roles in `policy.ts`):
with any credential they open, read and review any site, restricted ones included; from their
browser session they also change it as an owner would (access, settings, owners and publishers,
archive, roll back, share link, delete, anyone's comment). Nobody but an owner or a publisher
deploys: an admin who is also a publisher deploys, and may then change the settings as an admin. What an admin does only
because they are one is audited: `site.change` for each change, `site.open` for each site pass to
a restricted site (`auditAdmin` in `apps/api/src/sites.ts`); the owners are not emailed. The site
page tells an admin whose site it is. They may **impersonate** a user: from a browser session
only, they act as that user, with that user's rights alone, for at most 60 minutes, with a banner
on every page, and stop to return to their own session. While impersonating they can create
nothing that outlives the session (no API keys or `fling login`, no OAuth approvals, no further
impersonation). Every start and stop is audited. Starting and stopping set the admin's own
`fling_site`, never one in the user's name.

**Ending access** — an admin's way to sign one person out everywhere and keep them out
(`endAccess`, `apps/api/src/admin.ts`, Admin → Users; browser session only, audited as
`access.end` first). It denies them (`accessDeniedAt` on the user: their standing is `none`
whatever the email policy, `ADMIN_EMAILS` or an invitation says, so every sign-in and credential is
refused), stamps `accessEndedAt` (every session, API key, app connection and outside token issued
at or before it is dead for good), deletes their API keys and app connections, and puts them on
the revocation list. Their sites and data stay. **Restoring access** (`restoreAccess`, audited as
`access.restore`) lifts the deny; what ended stays ended, so they sign in afresh.

**API key idle timeout** — an API key unused for `API_KEY_IDLE_DAYS` (default 90) stops working,
counted from its `lastUsedAt` (stamped at most every 5 minutes) or, never used, its creation
(`apps/api/src/auth/api-keys.ts`). App connections lapse the same way: a refresh token lasts 30
days from the last refresh.

**Audit log** — what admins did (impersonations, invitations and revocations, ending someone's
access and restoring it, changes to other
people's sites, opening restricted ones, restoring deleted sites), every site or Path deleted, by
anyone, and every invitation made by sharing
(`apps/api/src/audit.ts`): an `AUDIT` item per entry, time-ordered and kept 180 days, and a log
line. Admin → Audit shows the latest 50 (`GET /api/admin/audit`).

Admins also read the instance's **settings** (`/admin/settings`, `GET /api/admin/settings`,
`admin.settings.read`; from a browser session or an admin's API key): every key of the env schema
in `apps/api/src/config.ts` with the value the instance runs with and whether the deployment set
it or it is the default, grouped (`SETTING_GROUP`), and the secrets by name only, set or not,
never their values. Read only: changing a setting is a deploy.
The `admin.*` actions are in `policy.ts` (`canInstance`).

**Why Fling?** — the page in `why/` that says what Fling is for. An admin publishes it on their
instance as a public site named `why-fling` (`WHY_SITE_NAME`, `packages/shared/src/distribution.ts`);
while it is public and live, `GET /api/why` gives its URL and the Get started page links to it, in a
new tab.

**Guide** — the user guide every instance serves at `/guide` in its web app, readable signed out:
how to use each feature from an assistant, the command line and the web app. Its pages are Markdown
in `apps/web/content/guide/<part>/<page>.md` (parts in `GUIDE_PARTS`, frontmatter and placeholders
in `packages/shared/src/guide.ts`), bundled into the app, so an instance shows the guide of its own
release. A page writes `{{instance:…}}` for anything instance-specific and `{{fact:…}}` for a number
or name the code owns (`packages/shared/src/guide-facts.ts`); `requires` hides it, or a passage of
it, on an instance without a capability. Each page names the code it describes (`sources`) and the
commit it was last checked at (`verified`); `scripts/docs-stale.mjs` and the Stop hook in
`.claude/settings.json` flag a page when that code changes, and `/doc-sync` brings it back in line.
The `guide` capability; `fling setup` and both MCP servers point people at it.

**Policy** — who may do what to a site: `can(actor, action, site)` in `apps/api/src/policy.ts`, a
pure function every site route and MCP tool goes through. Actors resolve to a set of roles on the
site (`rolesOf`), and may do what any of them allows: **owner** and **publisher** (its owners and
publishers name them, by address or through a group; never a guest), **admin** and
**admin-token**, **viewer** (a signed-in user in its audience, by address or through a group),
**member** (any other signed-in user), **guest** (a signed-in guest not in its audience: public
sites only), **share** (holds its current share link), **anonymous**. A user's groups are loaded
(`actorOn` in `apps/api/src/sites.ts`) only for a site whose owners or publishers name groups, or a
restricted one whose audience does. What a role may do depends on the site's access: public,
private, or restricted. `site.view` and the comment actions reach beyond its owners and publishers
(on a restricted site, only to its viewers and share-link holders; on an `only_me` one, to
share-link holders alone). A refusal looks
like a missing site (404). Groups have their own, smaller table, `canGroup(actor, action, group)`:
anyone signed in may read one, its owner may change or delete it, and a refusal is a 403 (groups
are not secret).

**Comment** — a note on one page of a site (`COMMENT#<id>` in the site's partition, ids sortable by
time): a **thread** or a one-level **reply** to one. It records the page **path** and the version
being served when it was written, so it outlives new versions; an optional **pin** marks the spot
it is about, recorded as an anchor. Owners, publishers and members read, write and
resolve; authors **edit** their own (nobody else's: `comment.edit.own`, `editComment` in
`apps/api/src/comments.ts`, which sets `updatedAt` and marks it edited) and delete their own,
owners any. A response to a form is never edited: it is answered again. The author is a user (`{ kind: 'user', email }`) or,
later, a share-link visitor (`{ kind: 'guest', name }`, with a signed per-site cookie; not a
**Guest**, who signs in as a user).

**Review mode** — `/review/<name>` on the app origin (`apps/web/src/pages/Review.tsx`): the site,
untouched (the edge only rewrites), in a frame beside its comments. The frame holds the review
shell, which reports where the frame is; comments attach to that path and the path bar follows it.
Clicking a pin selects its thread, and selecting a thread scrolls to its pin. With a live room,
the header shows who else is reviewing (one circle per person, you first) and the shell draws
their pointers on the same page. The **comments panel** sits beside the frame while the frame
keeps most of the width, and over the site as a sheet from the bottom when it can't (a container
query in `theme.css`); the header's toggle shows and hides it, the choice is kept per browser
(`panelOpen`, `apps/web/src/lib/review.ts`), and a thread link or a clicked pin shows it. Beside
the frame it is as wide as the reviewer drags its edge (kept per browser, between 18rem and what
leaves the frame 55% of the width); as a sheet it snaps to a peek, half or nearly all of the
height (`components/review/PanelResizer.tsx`). Its threads scroll as one list under the
new-comment box, one line until it is used: the page's, or every page's under a heading per page,
each page's **page notes** first and then its pins, numbered as their pins are. A thread is a row
showing its first comment and its reply count until selected; only the selected thread shows its
replies and a reply box, and a resolved one is a single line. One Filter menu picks open, resolved
or all threads, only the reviewer's own, only those that mention them, and the order (page order, newest, unread first). What
others wrote since the reviewer last had the review open in this browser is marked unread. The
pointer over a thread marks its pin and over a pin its thread, and the shell counts the pins
scrolled out of view at the frame's edges. The keyboard shortcuts are defined once
(`apps/web/src/lib/review-shortcuts.ts`) for the key handler, the shell (which forwards them from
the frame) and the help (`?`). **Hand to your agent** copies a prompt (`agentPrompt`) that sends an
AI assistant to the open comments through `fling_comments_list` or `fling comments`, whose
results say what to do with them (`ADDRESS_COMMENTS`, `packages/shared/src/comments.ts`). On a
narrow header the path bar, reload, open, presence, pins, help and theme fold behind one
button. It needs the sites
domain under the app's registrable domain: the `fling_site` cookie is on that parent, a same-site
frame sends it (and a restricted site's pass is set within the frame), and nothing in front of the sites may forbid framing (the e2e checks).
`COMMENTS=false` turns comments off (the `comments` capability). Publish results (CLI, both MCP
servers) lead with the review page as the link to share for feedback (`reviewUrl`).

**Who can suggest edits** — the second question in a site's Access section, under who can open it:
Nobody (`off`, the default), Specific people and teams (`people`: addresses and groups, groups
stored by id) or Everyone who can open it (`everyone`) (`SiteRecord.suggest`, absent is `off`;
`applySuggest` in `apps/api/src/sites.ts`; contract in `packages/shared/src/suggest.ts`). Owners
and publishers are always included unless it is Nobody; suggesting needs sign-in, and guests never
suggest. A Path has no setting of its own: its pages take the site's. Owners set it
(`PATCH { suggest }`, `site.suggestions`); `site.suggest` in policy.ts asks it. Instances turn
suggested edits off with `SUGGESTIONS=false`; the `suggestEdits` capability is it and comments.

**Suggestion** — a suggested edit to one block (a paragraph, heading, list, table or cell) of a
page of an html site: its file, the block's place and key, a hash of the block as it is in the
file, the new contents and who made it (`apps/api/src/suggestions.ts`). Never live: it reaches the
site only when the site's owners or publishers take it in with a publish (`suggestion.take`), or
reject it. The latest suggestion to a block wins; someone else's earlier one is **replaced**, kept
for its author with its text until they drop it. One whose block changed in the file since is
**stale**, left out and kept for its author. Each version keeps its credit: the suggestions it
took in and those rejected since the version before (`suggestionsCreditKey`,
`sites/<storageId>/_suggestions/<versionId>.json`). A target's suggestions are a **DocLog** doc,
`suggest/<storage id>` (the site's id for its own pages, the Path record's id for a Path's, so a
new Path at an old folder starts with none), folded into what is open, replaced and rejected
(`foldSuggestions`), and dropped when the target is purged. A suggestion is **taken in** when a
publish goes live with it: Publish accepted on the review page (`POST …/suggestions/publish`), or
a deploy on a pulled base that names it (`DeployRequest.suggestions`, from `fling pull`, which
splices the open suggestions into the files it writes); both splice with `applySuggestions` in
`@fling/doc`, so every byte outside the suggested elements stays as the author wrote it. A target
holds at most 500 suggestions, 100 from one person and 4 MB of them in all
(`SUGGESTIONS_PER_TARGET_MAX`, `SUGGESTIONS_PER_AUTHOR_MAX`, `SUGGESTIONS_BYTES_PER_TARGET_MAX` in
`apps/api/src/suggestion-service.ts`), checked and appended in one step (`DocLog.append` with
`ifLast`), and a new suggestion compacts the log when it holds much more than the fold needs.

**Block** — the unit a suggestion changes: an element of a page's file that holds only text and
inline elements (a paragraph, heading, list item, cell: one of `TEXT_BLOCKS`), a whole simple
list, or a table once a row or column changes (`analyse` in
`packages/doc/src/html/editor/analyse.ts`). Nothing in or under code, raw text, media, form
controls, embedded documents, SVG, MathML or a custom element is a block (`NOT_BLOCKS`), and
`takesSuggestion` (`packages/doc/src/html/clean-rules.ts`) refuses a suggestion anywhere else, or
in a shape its block doesn't take, wherever one is accepted, cleaned or taken in. It is named by its
**chain**, the tag and position among same-tag siblings at each level from `<body>` (`Chain`,
`chainKey` in `packages/doc/src/html/source.ts`), which means the same in the browser's DOM and in
parse5's tree of the file. Only a block that is in the file with the same text takes suggestions;
what a page's script built or changed stays read-only.

**Suggest mode** — the review page's second mode beside Comment (`ModeSwitch`,
`apps/web/src/components/review/`): the review shell makes the page's blocks contenteditable with
`@fling/doc/html/editor` (`startSuggesting`), and each settled change is sent as a suggestion. Show
suggestions lays open suggestions over the page in either mode, for people who can suggest; the
live site never shows them.

**DocLog** — the append-only log of a doc's entries (`seq`, `at`, `who`, `kind`, `body`), folded by
its user into what the doc is now (`apps/api/src/doc-log/types.ts`). Appends racing on one doc all
land, in `seq` order with no gaps a reader could skip; compaction folds the log into a snapshot of
the entries that still matter. Its one adapter is written once over the Table (`TableDocLog`,
`apps/api/src/doc-log/table.ts`: `DOCLOG#<doc>`, entries `E#<seq>`, snapshot parts and its head)
for every platform, held to the port by `docLogConformance` in `packages/conformance`.

**Mention** — `@<email>` in a comment's text (`mentionsIn`, `packages/shared/src/comments.ts`; at
most `MENTIONS_MAX` a comment): it emails that person (`comment.mention`, and not also
`comment.created` or `comment.reply`) if they can see the site and its comments as its access
stands now, asked of policy as a request of theirs would be (`canBeMentioned`,
`apps/api/src/mentions.ts`). A mention of anyone else stays plain text, nobody is told, and the
answer lists it as `mentionsIgnored`; delivery asks again, so a site narrowed meanwhile tells
nobody. An edit tells only the people it newly mentions. Review mode suggests the site's
**people** as `@` is typed (`GET /api/sites/<name>/people`, `sitePeople` in
`apps/api/src/comments.ts`): its owners and publishers (its live Paths' too), its audience, the
members of the groups those name and its commenters, each kept only if they can see it, so the
list never names anyone the site doesn't. The review page shows a mention as `@<name>`: a chip
with the profile name (the comments list's `names`, only for the addresses its comments mention;
else the address before the @), the reviewer's own highlighted, and plain text for a mention the
people endpoint says reaches nobody (its `cannotSee` for the addresses neither named nor the
reviewer, `mentionsToCheck`); its fields show a picked or loaded
mention by name and send `@<email>` (`mentionsToEmails`, `apps/web/src/lib/review.ts`). The
Filter menu has **Mentions me**.

**Reaction** — one person's emoji on a comment or reply, from a fixed set (`REACTIONS`: 👍 ❤️ 🎉 👀
✅ 😄, each with a name such as `eyes`, `packages/shared/src/comments.ts`). A record of its own
(`REACTION#<commentId>#<emoji>#<person>` in the site's partition, beside the comments), so adding one
again changes nothing and two people reacting at once never overwrite each other. Whoever may read
a site's comments may react (`comment.react`, `reactToComment` in `apps/api/src/comments.ts`), at
most `REACTIONS_PER_COMMENT_MAX` on a comment; a reaction notifies nobody, and deleting a comment
deletes its reactions. Every comment carries its reactions summed by emoji (`reactions`: count,
whether one is the caller's, who). Review mode shows them as pills under each comment.

**Page note** — a thread with no pin (`anchor: null`): about a page as a whole rather than a
spot on it. The comments panel lists a page's notes above its pins, with a page icon in place of a
number, and the new-comment box offers **Note** beside **Pin** (`isPageNote`,
`apps/web/src/lib/review.ts`). There are no notes on a whole site.

**Review shell** — `/_fling/review.html`, a static page served on every sites host
(`apps/web/src/review-shell-main.ts`; `routeSiteRequest` passes it through like the 404 page). It
frames the site on the site's own origin, so it can see what the app can't: the path and hash
route (SPA navigation included), scroll and the element under a click. It keeps the frame on the
site (an other-origin link or form is stopped and the review page offers to open it in a new
tab), turns a click (a spot) or a drag (a box) into an anchor in comment mode or with Alt held, reports text the
reviewer selects as an anchor with its quote (the review page pins the new comment to it unless a
pin was placed), draws pins (the selected one with its area, the hovered one raised), counts the
pins out of view at the top and bottom edges, and draws other reviewers' pointers. The one pin
the review page marks **adjustable** (the new comment's, or a selected thread of the reviewer's
own, never one on quoted text) can be dragged, resized by its box's corner handles or moved with
the arrow keys; the shell makes its anchor afresh where it lands and reports it (`pinAdjusted`),
and for a posted thread the page saves it (`PATCH …/comments/:id { anchor }`, the author only). It forwards
review mode's shortcut keys pressed in the page, unless the reviewer is typing, without taking
them from the site. It talks to the review page over the **review bridge**
(`packages/shared/src/review-bridge.ts`), postMessage with each side accepting only the other's
origin; the shell holds no data. In **preview mode** (`?mode=preview`, the site page's
**Preview**) it only frames the home page and, when the page asks, draws it as a **Thumbnail**.

**Anchor** — where a pin points (`CommentAnchorSchema`, `packages/shared/src/comments.ts`):
viewport percentages (`x`, `y`, always present, the last resort), and when the shell made it, a
CSS selector for the element plus the point inside it, the document point, the scroll and
viewport at the time, and the page's hash route. An **area** (a drawn box or selected text) adds
its size in the element and the document, with the spot as its top-left corner; selected text
also keeps its **quote**, which the shell finds again inside the element first. The shell
resolves it in that order (`apps/web/src/lib/review-shell.ts`), so a pin lands on the same element
on another screen size.

**Forms config** — `fling.forms.json` at the top of a deployed folder, a version's forms
(`FormsConfigSchema`, `packages/shared/src/forms.ts`; `DeployRequest.forms`). The CLI takes it out
of the manifest, so it is never a site file, checks it against the folder's pages
(`checkFormsConfig`; `fling forms check`, `fling_forms_check`) and sends it with the deploy;
`fling forms init` and `fling_forms_template` write a starter (`forms-templates.ts`). Its `title`
(at most 40 characters, such as "Labels" or "Evals") names the feature wherever the site's forms
appear: the review page's tab, the responses page and the export's file name, so the UI never
says a generic "Forms". It holds up to 20 forms in at most 64 KB. Each version has its own, a blob
beside its manifest (`formsKey`, `apps/api/src/forms.ts`); a publish on a base keeps its base's
unless the deploy sends one (`null` removes it), and a pull returns it. `fling forms <name>` and
`fling_forms` show the live version's. The `forms` capability, on with comments.

**Form** — one set of questions a site asks its reviewers (`FormDefinitionSchema`,
`packages/shared/src/forms.ts`): an `id`, a `title`, a JSON Schema (draft 2020-12, an object at the
root, no remote `$ref`) with an optional UI schema for the web's form, a **kind**, the **paths** it
applies to (globs over review paths, `!` to leave some out; every page without them) and a
**visibility**. The server validates answers with `@cfworker/json-schema`, the same on every
platform; the web renders the form with react-jsonschema-form (`apps/web/src/components/ResponseForm.tsx`).

**Response** — a reviewer's answers to a form on one page: a **comment** carrying `response`
(`{ formId, data, versionId }`, `CommentResponse` in `packages/shared/src/comments.ts`; `addComment`
in `apps/api/src/comments.ts`), its `body` a readable summary (`responseSummary`). Data that does
not fit the schema is a 400 `invalid_response` naming each field. A **page-kind** form takes one
response per reviewer per page, with no pin: its id is `R<hash of form, path, author>`, so
answering again changes it in place (`Store.updateResponse`) and tells no one; the review page
shows it in a tab of its own, with the reviewer's progress. A **comment-kind** form is a type in the
new-comment box: each response is a new thread, pinned like any other, that can be replied to and
resolved. **Visibility** `everyone` (the default) shows responses to every reader of the comments;
`own` shows reviewers only their own, and everyone's to owners and admins (`response.read.all`,
`canSeeResponse` in `policy.ts`), for blind labelling. A site holds up to 10,000 responses
(`RESPONSES_PER_SITE_MAX`). The export (`GET /api/sites/<name>/responses`, `responsesOf` in
`apps/api/src/forms.ts`; `fling responses`, `fling_responses_list`) lists them as JSON with each
form's progress, as JSON Lines or as CSV, and the **responses page** (`/sites/<name>/responses`,
`apps/web/src/pages/Responses.tsx`) shows a page × reviewer grid per form with the downloads.

**Live room** — a site's realtime channel in review mode (`apps/api/src/live.ts`, protocol in
`packages/shared/src/review-live.ts`): everyone with the site's review page open is a **peer**
(`{id, name, colour}`; one per connection, named from their profile, coloured from their email)
who sees the others' pointers and hears `comments` when any comment changes, then refetches the
list through policy. A **live ticket** (`POST /api/sites/:name/live`, `comment.read`) is a 60-second
HMAC-signed pass naming the room and the peer; the client opens `${url}?ticket=…`, says `hello`
and is answered `welcome`. The core publishes through the **LiveHub** port (`publish(siteId,
message)`); the room logic (`relay`, `joinRoom`, `receive`, `leaveRoom`) is the core's and every
hub only keeps connections: in memory locally and in the **Node host** (`live-memory.ts`), a
Durable Object per site on Cloudflare, API Gateway WebSockets with live connection records
(`SITE#<id>/LIVE#<connectionId>`) on AWS. A site also has receive-only **site-data rooms** for
its **Watch**ers, who are no peers: the hub's `ping(siteId, rooms, change)` reaches them. Every hub
passes `liveHubConformance`.

**Suggesting with others** — Suggest mode in a live room. A live ticket says whether its peer may
suggest edits (`suggest`, from `site.suggest`), and the room passes on only such a peer's
`editing` (the block of a file they are in, or none) and `caret` (their caret or selection in it,
as character offsets into the block's text), stamped with the sender and each peer's carets
throttled (`relay`, `CaretThrottle`); the room keeps nothing, so a client says it again to each
newcomer. The review shell draws the others in a page's blocks, their outline, name, caret and
tinted selection in their colour (`@fling/doc/html/editor`'s `presence.ts`), and the room's
`suggestions` ping lands their suggestions near-live. A block someone else is in is an **advisory
lock**: entering it asks first (Cancel, or Suggest anyway); nothing arbitrates, the latest
suggestion wins and the earlier one shows its author as replaced.

**Live fan-out** — how the processes of one instance share their live rooms (`LiveFanout`,
`apps/api/src/live-memory.ts`): each `MemoryLiveHub` tells the fan-out every room event (a join, a
message, a leave, a publish) and hears the others', keeping the peers of other processes as
remote presence that expires after `LIVE_CONNECTION_TTL_SECONDS` should their process stop
without saying so. In process by default (`LocalFanout`); Postgres `LISTEN`/`NOTIFY` on the
instance's channel for processes that share a Postgres (`PostgresFanout`,
`platforms/node/src/live/postgres-fanout.ts`). `LIVE_URL` says where clients connect; `LIVE=false` turns rooms off (the `live`
capability).

**Event** — something that happened that may concern people, such as a site shared with them or
a comment on their site, named by a stable key (`site.shared`, `comment.reply`, …). Its id is
derived from its cause, so a retried request records it once (`NOTIFY#<eventId>/EVENT`). The
**event catalogue** (`EVENT_CATALOGUE`, `packages/shared/src/notifications.ts`) lists every event
with its title, section, default per channel, whether it has a cool-down and the capability it
needs; clients build their settings from it.

**Channel** — a way a notification reaches someone: `email` so far (`ChannelId`,
`packages/shared/src/notifications.ts`). Email goes out through the **Mailer** port
(`apps/api/src/mail/types.ts`): `MemoryMailer` (tests, the e2e's Node runtime) and `FileMailer`
(`pnpm dev`, into `.fling-dev/mail/`) in the core, `SesMailer` (`platforms/aws/src/mail/ses.ts`)
and `CloudflareMailer` (`platforms/cloudflare/src/mail/email.ts`, over the `send_email` binding)
on the platforms, each built in its platform's `deps.ts`, `AcsMailer`
(`platforms/azure/src/mail/acs.ts`, `MAIL_DRIVER=acs`, Azure Communication Services Email), and
`SmtpMailer`
(`platforms/node/src/mail/smtp.ts`, `MAIL_DRIVER=smtp`, for any provider or relay that takes SMTP)
for the platforms on Node; all pass `mailerConformance`.
`MAIL_DRIVER` turns it on (the `email` capability), and with any channel on, the `notifications`
capability.

**Notification preferences** — what one person hears about: per event and channel `on` or `off`,
and a `muted` switch (`USER#<email>/NOTIFYPREFS`, keyed by address, so someone who never signed in
has them too). Only the cells they set are stored; the rest take the catalogue's defaults
(`effectivePreference`). A cell for an event the catalogue no longer has is ignored and dropped on
the next write. Everyone sees and changes theirs from every client (`GET`/`PUT
/api/me/notifications`, the web's Settings → Notifications at `/settings/notifications`,
`fling notifications`, the MCP tools `fling_notifications` and `fling_notifications_set`;
`apps/api/src/notifications/settings.ts`), with what was sent to them in the last 30 days
(`GET /api/me/notifications/sent`). An admin impersonating them may read them but not change them
(`account.notifications.change`): they are the person's consent. Nor may that admin read what was
sent to them (`account.notifications.sent`): admins never read other people's mail.

**Outbox** — notifications on their way, in Records (`apps/api/src/store/records.ts`): the event,
a fan-out marker, a **pending** notification per recipient, and batches due at a minute
(`NDUE#<minute>`), drained a minute at a time from a cursor that stays about 75 seconds behind
the clock, so a minute is complete before it is read. The outbox is the queue on every platform;
each only supplies the one-minute tick. A **batch** is what goes out as one message: one
recipient, one channel, one site (or none, for shares and groups), due 2 minutes after its first
notification, with everything that arrives meanwhile folded in. A drainer leases it (a conditional
update that sets a lease token; finishing or rescheduling it is conditioned on that token), so
overlapping drains never send it twice. A failed send is recorded (`NOTIFY/FAILURE#<id>`, no
address) for the admins' mail page, and retried with backoff or given up. After a message about comments on a site, the
recipient's next batch for that site waits out a **cool-down** (`coolDownUntil` on their batch
pointer). Webhook **deliveries** are a second outbox (`WHDUE#<minute>`) with the same minute walk,
cursor and leases (`apps/api/src/outbox.ts`), drained beside it in the same tick.

**Webhook** — a URL a site's owners give Fling, with a signing secret Fling generates, to hear of
the site's changes (`packages/shared/src/webhooks.ts`, `apps/api/src/webhooks/`). It belongs to the
site and covers its root and every Path; it subscribes to every **webhook event** (`*`) or a list.
At most 5 per site, managed only by its owners (and admins from their browser session;
`site.webhooks`). The secret is sealed with SITE_SECRETS_KEY and shown only to an owner's browser
session: the API, the CLI and MCP give the link to its settings page (`secretUrl`), never the secret.
After 20 deliveries given up in a row Fling turns it off (`disabledReason`, `disabledAt`) until an
owner turns it on. On with `WEBHOOKS` and SITE_SECRETS_KEY (the `webhooks` capability).
`docs/design/webhooks.md`.

**Webhook event** — one change a webhook hears of, sent as one signed JSON message
(`WebhookEventSchema`): `response.created|updated`, `suggestion.created|removed|rejected|taken`,
`version.live`, `comment.created|resolved`, and `webhook.test` from Send test. Its envelope names the
site, the Path it happened in (`path`, null at the root), the page without its leading or trailing
`/` (`page`), the actor and the event's `data`. Its `id`, derived from the cause, is the same on
every retry (`webhook-id`); it is signed to the Standard Webhooks spec (`webhooks/sign.ts`).
Queued in the request by `emitWebhook` (`webhooks/emit.ts`), never sent there.

**Delivery** (a webhook's) — one webhook event on its way to one webhook
(`WHDUE#<minute>/<webhookId>#<eventId>`, `apps/api/src/store/records.ts`): the message frozen at
emit time, its attempts and lease. The webhook drain (`apps/api/src/webhooks/drain.ts`) POSTs it
with a 10 s timeout and no redirects; only a 2xx delivers it. A failure is retried after 1, 5, 15,
60, 180 and 360 minutes, then given up. Each attempt is logged (`WHLOG`, no body) for Recent
deliveries. URLs must be https, without credentials, not a private address nor the instance's own
domains, and the Node-based platforms send through a fetch that refuses private and metadata
addresses (`deps.webhookFetch`).

**Notification hub** — `apps/api/src/notifications/`: actions call `notify` (in the request: the
event and its fan-out marker, never a send, never a failure of the action; nothing while an admin
impersonates), and each platform's one-minute tick calls `drain` (the Cloudflare cron, the AWS
scheduler's `{"fling":"notify"}`), which fans events out to their recipients (never the actor),
re-checks policy, the email policy, preferences and suppression at send time, and delivers each
batch through its channel, rendered with `TEMPLATES`. Every email carries an **unsubscribe link**,
`/notifications/unsubscribe?t=<token>` on the app origin (a token HMAC-signed with SESSION_SECRET
naming the address, event and channel; `GET` shows a page, `POST` unsubscribes, with Undo).

**Test email** — the one message Fling sends on request: an admin sends it from the mail page
(`/admin/mail`, `apps/api/src/notifications/mail-admin.ts`) to any address, straight to the
Mailer, not through the outbox, to check the sender's setup. Browser session only, at most 10 an
hour per admin (`USER#<admin>/NTEST#<hour>`). The same page shows the mail settings and the last 24
hours of sending, with no addresses or content.

**Suppression** — an address Fling does not mail, after a hard bounce or a complaint
(`SUPPRESS#<email>/SUPPRESS`); checked at send time. One the provider reported at send time
expires after 30 days (`SUPPRESSION_MS`, `apps/api/src/notifications/drain.ts`).

**Core** — `apps/api`: the API with no cloud SDK in it (a lint rule bans `@aws-sdk/*`,
`cloudflare:*` and `@cloudflare/*` there and in `packages/shared`). It talks to storage through three
ports:
**Table** (keyed items: get, many gets at once, prefix query, conditional put/update/delete, transactions, expiry),
**Blobs** (site files and manifests, including upload URLs bound to the file's digest) and
**RouteTable** (the keys the edge routes site hosts by; `usage()` where the store has a size
limit).

**Route format** — how the API writes the route table's values (`packages/shared/src/kvs.ts`
`RouteFormat`; `apps/api/src/route-format.ts`, read by `routeFormat` in
`apps/api/src/route-sync.ts`): `json`, which every release's edge reads, or
`compact` (`~<id>|<v>|<flags>…`, about a third of the size, a share link as a pointer `>` to its
site's value that names the site's id, `><label>|<id>`), for a store with a size limit (CloudFront KeyValueStore: 5 MB). The edge reads both
(`parseRoute` in `site-routing.ts`). An admin chooses it in Admin → Routes (`ROUTES/FORMAT`);
route writes take it at once and maintenance rewrites every site's routes into it. Before a
rollback to a release before 0.16.0, `json` and its rewrite finished.

**Sandbox upload** — how files Claude made in its code-execution sandbox reach a Fling without
passing through the conversation: `fling_upload_begin` returns a signed archive URL on the app host
(`PUT /api/uploads/:id/archive?part=&of=`) and a Python script around it, which zips the files and
PUTs the zip in parts; `fling_upload_finish`, as the user, unpacks it (`@fling/shared/zip`) and
publishes it through publication. The URL stores parts only. Claude's sandbox reaches only the
hosts Claude's settings allow, so the app's host must be one (`sandboxAllowAdvice`).
`packages/shared/src/sandbox-upload.ts`, `apps/api/src/mcp/publish.ts`.

**Upload binding** — what holds a presigned upload to the exact bytes the manifest names: the
SHA-256 (`x-amz-checksum-sha256`) where the store checks one, the MD5 (`Content-MD5`, from the
manifest's optional `md5`) where it checks only that. A store that checks neither, or an upload
whose manifest has no MD5, goes through **host uploads** (`HostUploads`,
`apps/api/src/blobs/host-uploads.ts`): signed `/blob-upload` and `/blob-download` routes on the
app host that check the SHA-256 themselves before writing to the store. On a store bound by MD5
(`Blobs.uploadDigest`), uploads land at a staging key (`stagedObjectKey`), and publication copies
each one into the version and checks the copy's SHA-256 and scans it there, since the version id
and kept files trust it; no presigned URL can write a version's own keys.

**Finalize claim** — what lets one finalize of a version run at a time (`finalizing` in
`apps/api/src/publication.ts`, `Store.claimFinalize`): a Table item taken ifAbsent before the
uploads are copied and checked, released after, lapsing after 5 minutes. Another finalize
meanwhile is 409 `finalize_in_progress`.

**Storable text** — text every store keeps as it is: no NUL and no lone surrogate
(`packages/shared/src/text.ts`). A user string that becomes part of a stored key (a file path, a
Path's folder, an email address) must be storable text, refused at admission with a 400 otherwise.

**Records** — the domain persistence (users, keys, sites, versions, OAuth, uploads), written once
over Table and exposed to routes as the `Store` interface. Every record carries `v`, the version of
its shape; reads upgrade older records and tolerate one version ahead. Keys are site-centric: a
site's partition (`SITE#<id>`) holds its record and versions; the sites a user created and those
they hold a role on are index items (`USER#<email>/SITE#<name>`, **Role item**); a site is found by
name through its name claim.

**Revision** — how many times a site's record has been saved (`SiteRecord.revision`; absent counts
as 0). `putSite` writes the next one only while the stored record still has the one its copy was
read at, else nothing is written and it throws `SiteChanged` (`apps/api/src/store/records.ts`). A
change to a site goes through `writeSite` or `changeSite` (`apps/api/src/sites.ts`): on
`SiteChanged` they read the site again, ask policy again, and make the change to the newer copy, so
a request in flight never undoes a change made meanwhile. A delete marks the site first with a
save of its own (`SiteRecord.deleting`, `markDeleting` in `apps/api/src/deletion.ts`), after which
every save is refused (404) and its routes stay gone, so nothing saved while it runs (a new share
link, a publish) outlives the delete.

**Migration** — a one-off rewrite of stored data, written once against Table
(`apps/api/src/migrations/NNNN-*.ts`), idempotent and resumable, with its checkpoint and lock in
`MIGRATION#NNNN` items. Deploys run the pending ones (`runMigrations`); they are the only code that
scans the table.

**Site routing** — how a request to a sites host becomes a site version's file, a sign-in redirect
or the 404 page: one pure decision, `routeSiteRequest` (`packages/shared/src/site-routing.ts`).
The edge only rewrites: the CloudFront Function (`edge/`, generated around it) maps the decision
onto CloudFront; a host that serves the sites itself (the Cloudflare Worker, the **Node host**)
carries it out through the core's **sites host** (`handleSiteRequest`,
`apps/api/src/sites-host.ts`): the lookups, the cookies, the decision's headers on every answer,
and the platform's own ways to read an object, one of Fling's pages, or invoke a site server.

**Indexing** — sites are not indexed. `/robots.txt` on every sites host is Fling's own
`Disallow: /` (`ROBOTS_TXT`, from `apps/web/sites-robots.txt`), in place of any the site has, and
responses say `X-Robots-Tag: noindex`: all of them on Cloudflare, those the CloudFront Function
makes itself on AWS. Fling's pages on sites hosts (the 404 page, the review shell) also say
`noindex` and `no-referrer` in meta tags.

**Platform** — `platforms/<cloud>`: one cloud's entry point and adapters for the ports
(`platforms/aws`: Lambda, DynamoDB, S3, CloudFront KeyValueStore, SSM; `platforms/cloudflare`: one
Worker, D1, R2, Workers KV with D1 behind it; `platforms/gcp`: the **Node host** on Cloud Run,
Firestore, Cloud Storage, Secret Manager, Cloud Scheduler; `platforms/azure`: the **Node host** on
Container Apps behind Front Door, the **Cosmos DB Table**, Blob Storage, Web PubSub, Communication
Services Email, Key Vault references, and Container Apps jobs for the ticks and migrations;
`platforms/digitalocean`: the **Node host image** on App Platform, Managed PostgreSQL, Spaces).
`platforms/node` holds what platforms on Node share and runs on its own: the **Node host**, the
**Postgres Table** and the SMTP mailer; with its image, Compose file and Helm chart it is the
self-host platform. `platforms/s3` holds `S3Blobs`, the Blobs adapter for every store that speaks
the S3 API (S3, Spaces, MinIO).

**Node host** — all of an instance in one Node HTTP server (`createNodeHost`,
`platforms/node/src/host.ts`), routing by host as the Cloudflare Worker does: the API, the UI, host
uploads and the **tick endpoints** on the app host; the sites host on `*.<sites domain>`; live
rooms over WebSockets (`apps/api/src/live-ws.ts`) with a **Live fan-out**. Every adapter is passed
in. `platforms/node/src/main.ts` runs it from the environment; the e2e's `node` runtime runs that.

**Node host image** — the container image of the Node host (`platforms/node/Dockerfile`): the
entry point bundled with its dependencies (`platforms/node/scripts/build.mjs`), the web build and
the Claude Desktop extension, configured entirely from the environment, so one image serves every
instance. Self-host (Compose, Helm) and DigitalOcean run it; `FLING_ENTRY` bundles another
platform's entry point into the same image.

**Tick endpoints** — the Node host's `POST /ticks/notify`, `/ticks/maintain` and `/ticks/migrate`
on the app host, for a scheduler or a deploy, behind a caller check the platform supplies
(`TickAuthorizer`; by default `Authorization: Bearer <TICK_SECRET>`; on Google Cloud a Google-signed
ID token of the scheduler's or the deploy's service account, `platforms/gcp/src/ticks.ts`). Without
one they answer 404.

**Postgres Table** — the Table on Postgres (`PostgresTable`, `platforms/node/src/table/postgres.ts`),
through Drizzle ORM over `pg` or PGlite: one `items(pk, sk COLLATE "C", data jsonb, expires_at)`
table in a schema of its own, conditions checked under per-key advisory locks so exactly one of
racing writers wins, and migrations drizzle-kit generates (`platforms/node/drizzle/`, recorded in
`<schema>.fling_migrations`). Expired items are hidden
at once and purged by maintenance. Every adapter, including the core's memory/fs ones,
passes the same suites from `packages/conformance`, and every platform passes the same e2e
scenario (`packages/e2e`) on its local runtime.

**Cosmos DB Table** — the Table on one Cosmos DB for NoSQL container (`CosmosTable`,
`platforms/azure/src/table/cosmos.ts`): every item in one logical partition, so every write is one
transactional batch bound to the ETags of what it read, and a write that loses a race starts again
from its reads; sk ordered by its hex copy (`skx`), so the order is byte order under any
collation. One logical partition holds at most 20 GB, the ceiling of an instance on it.

**Firestore Table** — the Table on Firestore in Native mode (`FirestoreTable`,
`platforms/gcp/src/table/firestore.ts`): one document per item in the `items` collection, its ID a
hash of the key, the sort key stored as bytes so queries come back in UTF-8 byte order, the other
fields as JSON, and every condition, update and `transact` in a Firestore transaction. A `ttl`
Timestamp feeds the TTL policy; reads hide expired items at once.

**Logical platform** — the contract every **Platform** meets whatever cloud it is on: the ports,
their semantics, the sites host, ticks, secrets, domains, deploy and local runtime, and the design
choices behind them. `docs/design/platform.md`.

**Platform runtime** — the core's side of a platform's entry point (`@fling/api/runtime`,
`apps/api/src/runtime/index.ts`): `runTick` runs a **Tick**, `runMigrationJob` the data
migrations (once within a budget, or `untilDone`), and `instanceFileEnv`
(`@fling/api/runtime/node`, Node only) reads a build's `instance.json`. The entry point only
turns its trigger into one of these calls.

**Tick** — one scheduled run of the core's recurring work: `notify` (every minute, with mail or
**Webhooks**: the notifications drain and the webhook drain, each with its share of the budget) or `maintain` (every 15 minutes: **Maintenance**). It runs for the core's
budget or what its trigger has left, with the platform's **tick extras** beside it (its own work
for the tick, each named and logged on its own, such as a store's purge of expired items), and
writes the views the runtime holds when it ends.

**Platform doc** — one platform's mapping of the **Logical platform** onto its cloud, supported or
proposed, all written to one template: `docs/platforms/<name>.md`, indexed in
`docs/platforms/README.md` and linked from the platform's `DEPLOY.md`.

**Release** — one version of all of Fling (server, web UI, CLI, MCP servers, Claude Desktop
extension, plugin), `x.y.z` in semver, tagged `v<x.y.z>` on `main` and described by its section of
`CHANGELOG.md`. Not to be confused with a site's **Version**. `pnpm release` (`scripts/release.mjs`)
cuts one; its tag publishes the CLI and the GitHub Release and deploys AWS
(`.github/workflows/release-cli.yml`, then `deploy.yml`). A server publishes the release it runs as
`release` in `/.well-known/fling` (`apps/api/src/instance.ts`, from the root `package.json`).

**Update check** — the CLI comparing its own version with the **Release** of the Fling it talked
to, from the metadata it already holds, and saying on stderr when a newer one is out (at most once
a day per server; never under `--json`, off a terminal, in CI or with `FLING_NO_UPDATE_CHECK`). The
local MCP server tells Claude instead. `apps/cli/src/update-check.ts`. The stored release is kept
current by the **Release header**: `Fling-Release: <release>` on every response of the API,
sign-in and MCP routes (`RELEASE_HEADER` in `packages/shared/src/instance.ts`, set by
`releaseHeader` in `apps/api/src/middleware.ts`); the CLI's API client stores a release that
differs (`recordRelease`, `apps/cli/src/instance.ts`). It needs the server and the CLI both on
the release that added it.

**Doctor** — `fling doctor` and the local MCP tool `fling_doctor`: read-only checks of a machine's
Fling setup (CLI, config, each Fling, Claude Code plugin, Claude Desktop extension), each warning
and problem with its fix. `apps/cli/src/doctor.ts`.
