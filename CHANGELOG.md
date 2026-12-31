# Changelog

Every user-visible change to Fling, in any part of it (the server, the web UI, the CLI, the MCP
servers, the Claude Desktop extension and the plugin), with upgrade notes where a change asks
something of you. One version covers them all: a release is tagged `v<version>` and published as a
GitHub Release with its section below as the notes ([Releasing](docs/development.md#releasing)).

Every pull request that changes behaviour adds a bullet under `## Unreleased`: a bold lead naming
the change, then what it does, in plain British English. Upgrade notes start with "Upgrade note:"
or "Upgrading:". `pnpm release <version>` moves the Unreleased bullets under the new version.

Up to 0.6.0, each release was the CLI's alone (tagged `cli-v<version>`).

## Unreleased

- **Pulling another Path into the same folder keeps its files.** `fling pull --force` (and `fling_pull` with `force`) over an earlier pull of another Path, or of the whole site, no longer deletes the files it just wrote that have the same name in the folder, such as `index.html`.

## 0.32.0 (2026-12-31)

- **Shared with me includes sites open to everyone.** The private sites other people have opened to everyone signed in are now in the Sites page's Shared with me tab, `fling ls --shared`, `fling_list { shared: true }` and `GET /api/shared` (`via.everyone`), marked Everyone. Until now only their address found them. Guests don't get them, and public sites stay out. Upgrade note: members can now see the names of all such sites, including any that got that level from an older default. Set a site to Only you, or to specific people, to keep it off the list.

## 0.31.0 (2026-12-31)

- **Connected apps can read more than `/mcp`.** With its user's access token, an app connected by OAuth can list their sites and those shared with them, fetch thumbnails, and ask for a card (title, access, when it was published and by whom) for up to 20 addresses with `POST /api/cards`. A site its user can't open gives nothing, the same as one that doesn't exist. Every other API route still refuses the token. The `connectedApps` capability.
- **Sites and review pages inside another app.** `EMBED_ORIGINS` names the apps, such as a team chat, that may show them in a frame, to people who have connected the app to Fling. The frame gets a sign-in of its own that views and reviews and can do nothing else, and ends after 12 hours, or when the person disconnects the app. Nobody may embed unless it is set. On AWS, set it in the Terraform module's `instance` and apply. The `embed` capability.
- **Search in the site lists.** `GET /api/sites` and `GET /api/shared` take `q`: part of a site's name or, for shared sites, of its owner's address.
- **A resolved thread's webhook says what it was about.** `comment.resolved` carries the thread's first comment as `body`.

## 0.30.0 (2026-12-31)

- **Site webhooks.** A site's owners can point Fling at URLs of theirs that hear of each form response, suggested edit (made, dropped, rejected, taken in), publish or rollback, and comment, on the site and every Path in it: one JSON message per change, signed to the Standard Webhooks spec, naming the Path (`path`) and the page (`page`, without its leading or trailing `/`). Add them on the site's Settings tab, with `fling webhooks` or the `fling_webhook_*` MCP tools; the signing secret is shown only to an owner's browser session, and the CLI and MCP give its link. Failed deliveries are retried for about 10 hours, and a webhook whose last 20 deliveries were given up is turned off until an owner turns it on. `WEBHOOKS_ALLOW_PRIVATE` is ignored in production. Upgrade note: webhooks are off until you turn them on: Terraform `webhooks = true` on AWS, Google Cloud, Azure and DigitalOcean (each provides `SITE_SECRETS_KEY` and the one-minute tick, even without mail), `"WEBHOOKS": true` in the Cloudflare deploy config (`SITE_SECRETS_KEY` becomes a required secret; `setup.mjs` sets it if missing), `FLING_WEBHOOKS=on` with `SITE_SECRETS_KEY` in Compose, or `webhooks: true` with `secrets.siteSecretsKey` in the Helm chart.
- **Workers Logs can be turned off on Cloudflare.** `"WORKERS_LOGS": false` in the deploy config stops the Worker's log lines being kept in the dashboard, which bills per event. It stays on by default, and `wrangler tail` shows live logs either way.

## 0.29.0 (2026-12-19)

- **Admins can end one person's access.** Admin → Users → **End access** signs the person out everywhere (browser sessions, CLI and CI keys, connected apps, site cookies) and keeps them out, even where the email policy, `ADMIN_EMAILS` or an invitation admits them, until **Restore access**. Their sites and data stay. Both are audited (`access.end`, `access.restore`), need the admin's browser session, and Restore lets them sign in afresh while everything issued before the end stays ended. `GET /api/admin/users` gains `denied`.
- **API keys lapse when unused.** A key unused for `API_KEY_IDLE_DAYS` (default 90) stops working; `fling login` makes a new one. Keys in use never lapse. Upgrade note: keys idle for longer than that stop working when you upgrade.
- **Sign-in and site cookies resist other sites.** The sign-in flow's cookie is `__Host-fling_oauth` on the app origin (over https), so a site's script can't plant one; signing in while the release deploys may need starting again. A request that carries two `fling_site` or two `fling_pass` cookies counts as carrying none, on every platform, so the visitor signs in again. A site server's response can't set a cookie named `fling_*` or one with a `Domain`: those `Set-Cookie` headers are dropped, the server's own host-only cookies still pass. While an admin impersonates someone, signing in, starting and stopping all leave the admin's own site cookie.
- **Tokens from an outside authorization server need a verified email.** `MCP_AUTHORIZATION_SERVER` tokens are admitted as OIDC sign-in is: `email_verified` must be true and standing decides. Upgrade note: if that server sends no `email_verified`, set `OIDC_ASSUME_EMAIL_VERIFIED=true`.
- **A site server's data token is renewed.** `FLING_DATA_TOKEN` changes whenever a server version goes live and whenever the site's owners or publishers change (including someone leaving a group that holds one of those roles); the live server is given the new one and earlier tokens get 401. Upgrade note: servers live before this release keep their token until their site's next publish or role change; republish, or rotate `SITE_DATA_KEY`, to end it sooner.
- **Groups named in `SERVERS` are the admins'.** With `SERVERS=groups:<slug>`, only an admin can create or delete a group with that slug (403 `group_reserved`); a group that already holds it keeps working, and only an admin deletes it.
- **Suggestions only land in blocks the editor offers.** A suggestion naming a script, style, textarea, title, iframe, noscript, template, svg or math element (or anything inside one), a custom element, `pre`, or a shape its block doesn't take is refused (400 `invalid_suggestion`); one already stored shows as stale and is never taken in. Each person may have 100 suggestions waiting per site or Path, and a site or Path holds 4 MB of them (409 `too_many_suggestions`); changing your own suggestion is never blocked. The suggestions log is compacted as it grows.
- **Forms schemas are bounded.** A `pattern` or `patternProperties` key must be at most 200 characters and must not nest repeats (such as `(a+)+`) or have more than two open-ended repeats (`*`, `+`, `{n,}`, counting one more when it doesn't start with `^`); a schema can't refer back to itself with `$ref`, chain more than 32, expand past 5,000 subschemas or nest about 60 deep. On a form with a pattern, each answer is at most 2,048 characters. Form globs match in linear time, with the same results. Upgrade note: a site whose live forms file breaks these rules still shows its forms, but answers are refused ("The form's schema can't be used") until you fix the file (`fling forms check` says what to change, e.g. use `"format": "email"` rather than an email pattern) and deploy again.
- **Uploads, zips and site data stay within their limits as they arrive.** A zip whose entries overlap or are cut short is refused, and so is an entry that inflates past its declared size. Chunked MCP uploads are refused part by part once a file passes about 25 MB or the upload about 100 MB (as base64), 5,000 parts or 1,000 files. A site data `list()` page ends early, with a cursor, once it holds 4 MB, and a list with no index fails with `declare_index` once the collection is over 16 MB as well as over 1,000 documents. Large crafted pages and server bundles no longer slow publishing.
- **Live sockets take only room-sized messages.** A frame over 4 KB closes the socket (1009), and on Cloudflare the live upgrade ignores client-sent `x-fling-live-*` headers.
- **Response emails go only to those who may see the response.** A notification about a form response, or a reply in its thread, skips recipients who can't see it (a Path owner on an `own` form, for instance).
- **Deleting a site is final for its share link.** While a site is being deleted, every change to it answers 404, and compact share links name their site (`>label|siteId`), so a name another site takes later serves nothing through an old link. Upgrade note: compact share keys written before this release don't name their site until an admin chooses **Compact** again in Admin → Routes; on AWS, compact share links answer 404 between the API's deploy and the CloudFront Function's.
- **The CLI and local MCP server keep keys and files where they belong.** `FLING_API_KEY` is sent only to the server `FLING_URL` names, or else to the current one: never to an address from `--server`, a tool argument or a folder's site link. `fling login` ignores a callback without its own `state`. `fling deploy` and `fling_deploy` refuse a path through a dot-folder or into the CLI's config folder, and the secret scan (in the CLI and on the server) catches Fling API keys. Upgrade note: CI that runs `FLING_API_KEY=… fling deploy --server <url>` without `FLING_URL` must set `FLING_URL=<url>`.
- **`fling dev` and `fling_dev` are local only.** The dev server answers only `localhost`, `127.0.0.1` and `[::1]` at its own port (421 otherwise), and a site server runs under Node's permission model: it reads its folder and Fling's helpers, writes nothing, and starts no processes or workers.
- **`fling setup` installs the released extension.** It downloads the Claude Desktop extension of the CLI's own version from the GitHub Release, never a Fling's copy; the extension reaches your Flings through the CLI's logins.
- **Deploys come from `main`.** The deploy guides for Google Cloud, Azure and Cloudflare make a `main`-only branch rule on the GitHub environment a required step, with the commands; on Google Cloud the workload identity also trusts only workflows dispatched from `github.branch` (default `main`). Upgrade note: on Google Cloud, `terraform apply` adds the branch to the trust; dispatch deploys from `main`.
- **A Cloudflare deploy refuses a site cookie on the whole zone.** Where the app host and the sites domain share only the zone apex (or the app is the apex), the deploy stops unless the deploy config sets `SITE_COOKIE_ZONE_ONLY_FLING: true`, saying the zone serves only Fling. Upgrade note: such instances add that key (only if every host in the zone is this Fling) or move the sites under the app host.

## 0.28.3 (2026-12-19)

- **Site data answers only its own operations.** A site server's call to an operation name that is not one of site data's own (such as a name every JavaScript object inherits) is refused as an unknown operation.

## 0.28.2 (2026-12-19)

- **The CLI and its MCP server learn what a Fling's new release brings.** When a Fling answers with another release than the one stored at sign-in, the CLI fetches its metadata again rather than storing the release number alone. So the local MCP server (Claude Code plugin, Claude Desktop extension) offers the new release's tools, such as the suggested edits ones from 0.28, after its next restart, without signing in again.

## 0.28.1 (2026-12-19)

- **Publishing from a CLI, Claude Desktop extension or plugin older than 0.28.0 works again on a 0.28 Fling.** An owner's publish of an html site came back with the new hint that nobody can suggest edits to it, a hint code older clients refuse, so they reported a failure although the site was live. A Fling now gives a client only the hint codes it knows, unless the client says it reads any (`x-fling-hints: any`, which the CLI and its MCP server send from this release), and clients read hint codes they don't know without failing.

## 0.28.0 (2026-12-19)

- **Suggested edits on HTML sites.** An owner chooses who can suggest edits, a second question in the site's Access section under who can open it: Nobody (the default), Specific people and teams, or Everyone who can open it; owners and publishers are always included unless it's Nobody, and suggesting needs sign-in. They set it in the web app, with `fling suggestions <name> off|people|everyone` (`--email`, `--group`) or with `fling_set_suggestions`; a publish of an html site where nobody can suggest says how to turn it on. The review page has a Comment | Suggest switch: in Suggest, people change the text, lists and tables of a page in place (bold, italic, links, lists, table rows and columns, undo, revert), and each change is a suggestion, never live. The panel has Comments, Suggestions and Forms tabs, and Show suggestions lays them over the page. Owners and publishers take suggestions in with Publish accepted on the review page, or by pulling: `fling pull` (and `fling_pull`) writes the files with them spliced in, `--no-suggestions` skips them, and deploying on that base takes them in; `fling_suggestions_list` and `fling_suggestion_reject` (and `fling suggestions --reject`) review them. Only the suggested elements' bytes change. A suggestion to a block the author has changed since is marked stale and left out. Each version keeps the suggestions it took in and those rejected, with who made and decided each, shown in its version history. People suggesting together see each other on the page: who is in which block, their caret, and their suggestions as they land; a block someone else is in asks before you suggest there too. A table suggestion's card says which rows, columns and cells it changed ("1 row added: …", "February → March"). Instances turn suggested edits off with `SUGGESTIONS=false`; the `suggestEdits` capability says whether they are on.
- **The review page's header, reworked.** **Review** opens the panel, whose count is the open comments and the suggestions waiting; the panel has Comments, Suggestions and Forms tabs, and its filter icon holds the page scope (this page or all pages) with the other filters. **Show** (the eye) turns the comment pins (Shift+C) and the suggestions (Shift+S) on the page on and off. Where the instance has suggested edits there is no Add comment button: click **Comment** again, or press C, to pin a comment. Help, the theme and your account sit at the far right. Picking a suggestion in the panel takes the page to its block.

## 0.27.1 (2026-12-18)

- **Review mode stops on a page that redirects off the site.** The frame used to undo the redirect
  and load the page again for ever, flickering between the two sites. Now a meta refresh to another
  site is cancelled, so the page stays, and a message says where it goes, with **Open in new tab**;
  a page whose script sends it away as it opens is not loaded again, and the frame is left blank.
- **Copy and cancel selected text in review mode.** Selecting text in the page focuses the new
  comment; Ctrl+C (⌘C) there copies the selected text, and Esc unselects it in the page as it
  cancels the comment.

## 0.27.0 (2026-12-14)

- **Site servers remember things: site data, site files and watches.** A server keeps documents with the server helper's `db` (collections of JSON documents up to 64 KB: `get`, `put`, `create`, `update` with `{ inc }` and a `rev` guard, `delete`, `list`, all-or-nothing `db.batch` of up to 25 items, `expiresIn`, and `db.id()` for ids that sort by time) and files with `files` (`uploadUrl` and `downloadUrl` hand the page a link for one upload of an exact size and type, or one download, for minutes; `put`, `get`, `head`, `list` and `delete` in the server). A `list` with `where` uses an index declared in `fling.json`'s new `indexes` (`{"posts": ["state", ["author", "createdAt"]]}`, up to three fields: equality, then a range or prefix); without one it reads the collection, up to 1,000 documents, then answers `declare_index`. The site's indexes follow its live version: a deploy that adds one says so, and it builds over the next few minutes. A page hears its data change through `collection.watch({ where? })`: a socket URL whose messages name the collection, the id and the operation, never the document. Data and files belong to the site, not a version: rollbacks, pull and publish leave them, a rename keeps them, and they are deleted when the site is purged. Each site may keep 100 MB of data (`SITE_DATA_BYTES`), 1 GB of files (`SITE_FILES_BYTES`) and files of 25 MB (`SITE_FILE_BYTES`), which admins raise per site; past them a write answers `quota_exceeded`. At most 100 sockets watch one site (`SITE_WATCHERS`). Instances advertise `siteData`, `siteFiles` and `siteRealtime`: on Cloudflare with servers, on AWS with servers and `SERVERS_EGRESS=open` (with `none` the servers' network reaches nothing, Fling included), and realtime where the instance has live rooms. Live rooms no longer need comments on: `LIVE` and the platform's `LIVE_URL` turn them on, and review mode's rooms (the `live` capability) still come with comments. The `photo-board` example (`examples/site-servers/photo-board/`), `docs/site-servers.md` and the design record `docs/design/site-data.md` show how. Upgrade notes:
  - On AWS, take the module's new tag and apply it: with servers on it generates the SSM parameter `site-data-key` (`SITE_DATA_KEY`, which signs each server's token for its data), and with egress `open` it gives the sites bucket a CORS rule for `https://*.<sites domain>` (PUT, GET, HEAD) so pages can use site files' links. Deploy the release after applying; until the key is there, site data is off. Servers published before get their token when they are next published or their secrets change.
  - On Google Cloud, Azure and DigitalOcean the modules give the bucket or storage account the same CORS rule; apply the new tag. Site data stays off there with site servers.
  - Self-hosters with Compose: MinIO answers CORS for the sites' origins (`MINIO_API_CORS_ALLOW_ORIGIN` in the Compose files); another S3-compatible store needs the same rule. Site servers, and so site data, stay off on the Node host.
  - Cloudflare needs nothing new: data goes in D1 and files in R2, through a binding.
- **Manage a site server's data.** A site's owners see and change what its server keeps: `fling data <name>` sums up each collection, its indexes and the files against the quotas, with `ls` (by id or `--where` on an index), `get`, `put`, `rm`, `files`, `export` (a zip of JSON lines and files), `import` and `clear --yes`. `fling info` shows the quota used, and `fling deploy` (and the MCP deploy and publish results) says how much data a server using `db` or `files` has and its indexes' states. The `fling_data` MCP tool does the same from an assistant, and `fling_server_template` gives a todo server that keeps its data, with an index in `fling.json`. The API is under `/api/sites/<name>/data`; admins read any site's data, and change it only from the browser. `fling dev` keeps a server's data in `.fling/` (never published), builds its indexes at once and serves its upload links; `--reset-data` empties it, and `fling data export --from-dev` and `import --to-dev` move it to and from a site.
- **The Data tab on the site page.** A site's owners and admins see what its server keeps, between **Server** and **Settings**: the data and files against their quotas; each collection with its documents, size and indexes (ready or building), its documents a page at a time as `name: value` fields, found by an indexed field's value, and the one you open as a list of its fields (the indexed ones marked, a file's key linked to the file) or as JSON; and the files by key, with Download. Owners, and admins from the browser, delete a document or file, import an export's zip or a collection's JSON lines, and clear everything once they type the site's name. **Export everything** downloads the same zip as `fling data export`, made in the browser; a file it can't download from where the files are stored is left out, and it says how many. The site detail (`GET /api/sites/<name>`) says whether you may read and change its data (`siteData`).

## 0.26.0 (2026-12-13)

- **The review page's comments panel is lighter and quicker to use.** The panel is one white surface, and threads are rows: each leads with its pin's number (a page icon for a page note), then the author's name, a short time ("53m", the date in its tooltip) and "Outdated" when it was written on an earlier version, with a check to resolve it and a **⋯** menu (copy a link to the thread, delete) that show on hover, focus or selection. The selected thread is a softly tinted card, a quote is a soft inset box, and the new-comment box is one soft line that opens into a field showing what it is pinned to above the text (the selected text as a one-line quote, or "Pinned box" or "Pinned spot", with × to remove the pin), and one row below with **Pin** and **Note** chips, ✕ to cancel and a round button to post (reply and edit fields have the same ✕ and post or save buttons). A thread shows its first comment and "N replies · last by …" until you select it; only the selected thread shows its replies and a reply box, and a resolved thread is one line. **All pages** groups threads under each page's address, which stays in view as you scroll. One **Filter** menu shows open, resolved or all threads, or only yours, and sorts them by page order, newest or unread first. A dot marks what others wrote since you last had the review open in this browser.
- **Move and resize a pin.** On the review page, the new comment's box can be dragged to move it, or resized by its corner handles, before you post; a spot's pin is dragged by the pin. With the box or pin focused, the arrow keys move it (Shift: 1 px) and Alt with the arrows resizes it. The same goes for your own posted threads: select one and its box or pin shows the handles, and the new place is saved when you let go (put back, with a message, if saving fails). A pin on selected text stays on its text, and nobody moves anyone else's. `PATCH /api/sites/<name>/comments/<id>` takes `{ anchor }` for this: a thread's author only, a spot or a box only, and it doesn't mark the comment edited (`updatedAt` stays).
- **Page notes.** A comment with no pin is a page note, about the page as a whole: the new-comment box offers **Pin** or **Note**, and each page lists its notes at the top, with a page icon instead of a number.
- **Comment mode, keyboard shortcuts and help on the review page.** A **Comment** button (or C) starts comment mode; J and K move between threads, R replies, E resolves or reopens, Shift+C shows or hides the pins (the eye button in the header does too) and Esc leaves comment mode. They work whenever you aren't typing, from the page or the site in the frame. **?** (or the help button) lists them and explains review mode.
- **The comments panel can be resized.** Beside the site, drag its edge (or focus it and use the arrow keys); the width is kept per browser. On a narrow screen, drag the bar at the top of the sheet to snap it to a peek, half or nearly the full height.
- **Pins and threads point at each other.** Pointing at a thread raises its pin, pointing at a pin marks its thread, and counts at the top and bottom of the frame show pins scrolled out of view; clicking one scrolls to the nearest.
- **Edit your own comments.** On the review page, **Edit** in a comment's or reply's **⋯** menu turns its text into a field in place: Enter or the check button saves it, Esc or ✕ cancels. An edited comment says "edited", with when in its tooltip. Only a comment's author can edit it, owners and admins included; a response to a form is never edited (a form answered once per page is answered again instead). `fling comment <name> "text" --edit <id>`, the `fling_comment_edit` MCP tool and `PATCH /api/sites/<name>/comments/<id>` with `{ body }` do the same, and comments carry `canEdit`.
- **@mentions in comments.** Write `@` and someone's email in a comment, a reply or an edit to mention them: they get an email (**Someone mentions you in a comment**, a new notification you can turn off), and hear of that comment only as a mention. Only people who can open the site, as its access stands, can be mentioned; a mention of anyone else stays plain text, tells them nothing, and comes back as `mentionsIgnored`, which `fling comment` and the MCP tools report. Sending checks again, so a site closed to someone before the email goes never reaches them, and an edit emails only the people it newly mentions. On the review page, typing **@** suggests the site's people who can open it (owners, publishers, its audience and their groups' members, commenters; `GET /api/sites/<name>/people`), marks a mention of someone who can't before you post, shows mentions by name (as chips, with the address as the tooltip and yours highlighted; the comments list carries `names` for the addresses its comments mention; a mention that reached nobody stays plain text), and **Filter** gains **Mentions me**. Picking someone puts `@` and their name in the box, and the comment is sent and stored with their address, so the CLI, MCP tools and emails show the address. At most 10 mentions a comment.
- **Reactions on comments.** React to a comment or reply with 👍 ❤️ 🎉 👀 ✅ or 😄: on the review page, the smiley offers the six (beside the check and **⋯** until a comment has a reaction, then after its reactions), and each reaction shows as a pill with its count (click it to add yours or take it back; point at it to see who reacted). One of each per person, at most 50 on a comment, and nobody is emailed; deleting a comment deletes its reactions. Anyone who can read a site's comments can react. `fling react <name> <id> <emoji> [--remove]` (the emoji or its name, such as `eyes`), the `fling_comment_react` MCP tool and `PUT`/`DELETE /api/sites/<name>/comments/<id>/reactions/<emoji>` do the same; `fling comments` and `fling_comments_list` show reactions, and every comment carries `reactions`.
- **Hand to your agent.** A button on the comments panel copies a prompt that sends your AI assistant to the site's open comments through Fling's tools. `fling_comments_list` and `fling comments` now say what to do with open threads: pull the live version, change what each asks for, deploy on the pulled base, reply saying what changed and resolve it, leaving open any thread not addressed.

## 0.25.0 (2026-11-30)

- **A rollback of an archived site or Path says it is not served.** `fling rollback` (with or without `--path`) and `fling_rollback` say the version is now current but the site, or the Path, stays archived and is not served until one of its owners unarchives it, rather than that it now serves the version. A Path on an archived site is said to be not served too. Otherwise they say what they did before.
- **Rolling back an archived Path keeps it archived**, as for a site; only its owners take it out of the archive. A Path's publishers roll it back as before, and the version they pick is the one it serves once an owner unarchives it. An archived Path rolled back needs no room among the site's live Paths.
- **The MCP servers' tools are written once** (internal). The tools both servers offer (`fling_list`, `fling_info`, the comment, group, form and notification tools, and the rest) have one handler each in `@fling/shared/mcp`, run over the remote server's in-process operations or the local server's HTTP client, so what they say and return can't drift apart. The remote server builds its tool descriptions and instructions once per instance instead of on every request, and reads the instance metadata once per request. The differences this settles are below; on the local server (the `fling` CLI's `fling mcp`, the Claude Desktop extension and the Claude Code plugin) they arrive when a release publishes the CLI.
- **The remote MCP server says what went wrong.** A tool that fails unexpectedly answers "Something went wrong in Fling, not in what you sent" with a reference to give the Fling's admin, logged beside the error, as the API does; a bad input (one the API would answer with `validation_failed`) says which field is wrong instead of reporting an internal error. A tool's own refusals of its input (`"x" is not a Path`, ``Pass `add` or `remove` ``) no longer end with `(bad_request)`.
- **`fling_whoami` names the Fling** it is signed in to, rather than saying "Fling".
- **The local MCP server answers as the remote one does.** Until a release publishes the CLI, `fling mcp`, the Claude Desktop extension and the Claude Code plugin keep their own wording; from then on their shared tools say and return what the remote server's do:
  - `fling_comment_add` returns the review page (`reviewUrl`) in its data, and `fling_comments_list` leaves resolved threads out of `comments` unless `includeResolved` is set.
  - `fling_list` lists each site on its own line (URL, access, your role, share link) rather than only counting them; `fling_info` shows the access, owners and publishers, and the last ten versions.
  - `fling_share` calls a refreshed link `rotated`, and a revoke returns the site; `fling_delete` says the name is free again and returns `name`, `deleted` and `recoverable`; `fling_archive`, `fling_group_delete` and `fling_admin_deleted` use the remote wording.
  - `fling_check_name` says "Free suggestions", and what publishing an existing site does; `fling_whoami` and `fling_check_name` no longer repeat the Fling's address in their data, and `fling_files` and `fling_read_files` return the remote server's fields (no `url`, no `path`).
  - Every shared tool's result ends with the Fling it went to (`Fling: <host> (<name>)`), and a refusal from the Fling ends with its error code, as on the remote server.
  - `fling_rollback` says a site server's refusal (a public site's server, a missing secret) as what to do next, as publishing does.
  - `fling_paths_template` and `fling_paths_check` are offered where a Fling set up on the computer has Paths, like the forms and site server templates.
- **A publish without a home page asks the same question everywhere.** `fling_publish`, `fling_upload_finish` and `fling_deploy` stop with one wording (no index.html at the root, or in the Path's folder; up to 20 of the HTML pages named; call again with the same arguments plus `listHtml`), and the same data: `status: needs_decision`, `name`, `reason: no_index_html` and every HTML page in `htmlPages`.
- **A Markdown home page counts as a home page everywhere.** A folder whose only home page is Markdown (`index.md`, `README.md` or a lone `.md` file) is published straight away by `fling_publish` and `fling_upload_finish`, as by `fling deploy` and `fling_deploy`, instead of being asked about a generated listing of its HTML pages. The site's files in the web app no longer warn that its root will 404. A Markdown file too big for Fling to render (over 2 MB) doesn't count, in the CLI as on the server.
- **Rolling back a Path queues its maintenance.** Making an earlier version of a Path current queues the site for retention, as a publish does, so the version it replaced is pruned in time on instances that only maintain queued sites.
- **One platform runtime for the ticks and the data migrations** (internal). Every platform's entry point hands its trigger to the core's `@fling/api/runtime` (`runTick`, `runMigrationJob`; `instanceFileEnv` in `@fling/api/runtime/node`), which owns the budgets, the log lines and the views flush, instead of a copy of its own. What operators can see:
  - The views a runtime holds are written after every tick on every platform, as AWS did.
  - Node host, Google Cloud and Azure: a notify tick drains for at most 20 s (`DRAIN_BUDGET_MS`), as AWS and Cloudflare do, instead of 50 s.
  - Node host: the purge of expired items logs its own `purged expired items` line (as on Cloudflare) instead of a `purged` field on `maintenance`; `POST /ticks/maintain` answers it as `extras.purge.count`. The startup's `migrations` line is the job's (the runner's report, with `data`), after a `schema migrations` line with the schema migrations applied.
  - `notify drain failed` is an `error` line and `maintenance failed` a `warn` line everywhere, with the error's name in `err`; AWS logs them too now, and `servers sweep failed` gives the error's name. Azure and the Node host log the runner's `migrate` progress lines, as AWS does.
  - AWS and Cloudflare run their own maintenance work (the site servers' sweep; the D1 purge and the server-log compaction) beside maintenance, until its deadline; a notify tick without a mailer does nothing and returns `{"mail":false}`.
  - Google Cloud, Azure and the Node host no longer write the site cookie key into the route table: only AWS's CloudFront Function reads it there.
- **Publishing a site's earlier version again refreshes its Paths listing.** A publish whose files are a version the site had before (the `repointed` shortcut) renders the home page's Paths listing for that version, and gets the Paths hints, as any other publish does. Its home page used to keep the listing of the version it replaced, or show none.
- **Publishing a Path's earlier version again queues its maintenance.** A `repointed` publish to a Path queues the site for retention, as any other publish does, and the Path takes that version's title (none, if its home page has no `<title>`) rather than keeping the one it had.
- **Finalizing a publish to an archived Path takes one of its owners.** A Path archived after a publish to it was staged is restored only when one of its owners (or the site's) finalizes it, as for a site: anyone else gets 400 `owner_only`, where the publish used to restore it. An admin restoring a Path only as an admin is audited, as for a site.
- **A Path's version being deleted is named like a site's.** Publishing or finalizing a version of a Path that retention is deleting says `Version <id> of /<folder>/ of "<site>" is being deleted: deploy again in a minute` (409 `retry_later`), as for a site.
- **Publishing, deleting and restoring read less.** A publish the server holds the bytes of (remote MCP) reads none of them back, and a finalize keeps the pages it read for the secret scan to render them; a publish lists the site's Paths once after it is saved (a new Path's also once before, to check there is room); a delete and a restore handle a site's Paths, records and files several at a time.

## 0.24.5 (2026-11-26)

- **A Slack card keeps its picture.** The thumbnail is a link signed by Fling that doesn't expire, served from `/api/integrations/slack/thumbnails/…` while the site is live, instead of a storage link that expired after an hour. Slack fetches the picture again whenever it shows the message, so older cards showed a broken image. Cards posted before this release keep the broken one; post the link again for a new card.

## 0.24.4 (2026-11-26)

- **The web app shows the Fling release.** Small, at the bottom of the side navigation above **Collapse**: "Fling 0.24.3", or "v0.24.3" while the navigation is collapsed, linked to that release's notes. It is the `release` the instance publishes in `/.well-known/fling`, so it shows what the server runs, and nothing where an older server doesn't say.
- **Slack cards say who can open a site only when it isn't everyone signed in.** A members-level site's card shows when it was published and by whom; a site limited to its owners, named people or teams, or a public one, still says so.

## 0.24.3 (2026-11-26)

- **Slack previews: short and wide, and on every link.** The site's card is one block: the title, who can open it and when it was last published, then **Review** and **Open** as links, with the thumbnail small beside them. The title opens the site's review page (the site itself where comments are off), and the card no longer links the site's page in the app. A link whose site the poster can't open gets a neutral card with only the site's name, the same whether the site exists or not; so do archived sites, share links and other pages of the instance. Slack makes no preview of its own for a domain an app claims, so these links showed nothing. Each Slack event logs one line: how many links, how many name a site, whether the poster was recognised and how many got the site's card.

## 0.24.2 (2026-11-26)

- **Slack previews work on Cloudflare.** The Worker answered every link posted in Slack with no card: its call back to Slack failed (`Illegal invocation`, a `fetch` the Workers runtime refuses to run on another object). It now calls Slack as every runtime allows.

## 0.24.1 (2026-11-26)

- **Slack's events reach the API on every platform.** The Slack app's request URL is `https://<app host>/api/integrations/slack/events`, under `/api/`, which every platform's host and edge send to the API; 0.24.0's `/integrations/slack/events` went to the web UI instead, so Slack could not verify it. The e2e scenario checks the route through each local runtime's host. Upgrade note: in the Slack app, under **Event Subscriptions**, change the request URL to the new address (`docs/slack/manifest.yml` has it).

## 0.24.0 (2026-11-26)

- **Rich previews in Slack.** With a Slack app set up for the instance (`SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN`, from `docs/slack/manifest.yml`), a site's link posted in the workspace gets a card: the home page's title and thumbnail, who can open it, when it was last published and by whom, and **Open**, **Review** and **Details** buttons. A card appears only when the person who posted the link can open the site, as Fling knows them by their Slack profile's email; any other link keeps Slack's plain card. The events arrive at `POST /integrations/slack/events`, and `/.well-known/fling` advertises `slackUnfurls`. Each deploy guide has a **Link previews in Slack** section.

## 0.23.0 (2026-11-26)

- **Admin → Deleted pages through any number of deleted sites.** It shows 50 at a time with **Load more**, newest or oldest first, so an admin can reach and clear the ones kept longest; the name search still finds a delete however old. `GET /api/admin/deleted` takes `order` (`newest`, `oldest`), `limit` (up to 500) and `cursor`, and returns the next page's `cursor`; `fling admin deleted` takes `--oldest`, `--limit`, `--cursor` and `--all`, and `fling_admin_deleted` on both MCP servers takes `order`, `limit` and `cursor`. Upgrade note: without `limit` the endpoint returns a page of 50, where it returned the newest 500 at once; a CLI or MCP server older than this release lists the newest 50.

## 0.22.0 (2026-11-25)

- **Review mode counts views.** Each page that loads on a site's review page (`/review/<name>`) counts a view, as it would opened directly, including each page a reviewer moves to inside the frame. The review shell reports it for the framed page, once per load, through the same access checks as any view, and records no viewer, cookie or page address. The preview on a site's page in the web app still counts none. Sites already live count review-mode views without being published again.
- **Sites nobody uses can be archived for you.** An operator sets `ARCHIVE_INACTIVE_DAYS` and a live site nobody has viewed or published for that long is archived: taken offline, its name, files and versions kept, and back with an unarchive or a publish. Its owners are always told first, by email (`site.archive_due`, a new kind under **Your sites** in notification settings) and on the site page ("Will be archived on …", `archiveDue` on `GET /api/sites/:name`), `ARCHIVE_WARN_DAYS` before (7 unless set); a view, a publish or an unarchive since starts it over. `DELETE_ARCHIVED_DAYS` also deletes a site the policy archived that long after, warned the same way (`site.delete_due`), never one an owner archived, and only where the Fling sends email; the delete is soft unless `SITE_DELETE=hard`. `PURGE_DELETED_DAYS` deletes kept deleted sites for good that long after their delete, with the checks of Admin → Deleted. Owners exempt a site with **Keep** (`PUT /api/sites/:name/keep`, `fling keep <name> [--off]`, `fling_keep` on both MCP servers and in the Claude Desktop extension), and admins from their browser session; `fling info` and `fling_info` say a site is kept, was archived by the policy, or will be archived or deleted on a date. The policy starts in dry run: Admin → Archive policy (`GET /api/admin/archive-policy`) shows the settings, what it would do in the next 7 days and what it did lately, and only an admin's browser session turns it live (`PUT /api/admin/archive-policy`, audited); admins read the same with any credential from `fling admin archive-policy` and (where the policy is on, archiving or purging only) `fling_admin_archive_policy`, which end with the link to switch it. It waits while views aren't counted, and until they have been for `ARCHIVE_INACTIVE_DAYS`. What it does is on the audit log as `archive-policy`. Going back to dry run takes back the warnings it gave, so going live again always warns first. A site an admin restores after the policy deleted it comes back archived as an owner's archive is, and the policy never deletes it again. Instances advertise it as the `archivePolicy` capability, and purging on its own as `purgeDeleted`. The Guide's Archive policy page (admins) and Sites nobody uses page (owners) explain it; the AWS deploy guide's Archive policy section says how to turn it on and what it costs. Upgrade note: `ARCHIVE_INACTIVE_DAYS`, `DELETE_ARCHIVED_DAYS` and `PURGE_DELETED_DAYS` are 0 (off) unless set, and the policy starts in dry run even once they are, so upgrading changes nobody's sites; settings that contradict each other (a warning as long as the wait, deleting without archiving) stop the API starting.
- **Deleted sites can be recovered.** Deleting a site or a Path takes it down and frees its name at once, but its files stay in the blob store with a recovery file beside them (`sites/<id>/deleted.json`: its records, its secrets' names but never their values, who deleted it and when), and an admin can restore it from their browser session at Admin → Deleted: under its own name if it is free (or another they give), with its owners, publishers and audience (less the groups since deleted and the people no longer on the Fling, which it lists; when no owner is left, the admin becomes one), its versions, comments and form responses, its current version live again on the site and its Paths, archived if it was, and without its share link. A site server comes back waiting for its secrets, and starts once its owner sets them; one that needs none starts at once. A Path deleted on its own is restored into its site. Admins list what is kept with `fling admin deleted`, `fling_admin_deleted` on both MCP servers, or `GET /api/admin/deleted` (any admin credential); restoring is `POST /api/admin/deleted/:siteId/restore` (and `…/paths/:pathId/restore`), a browser session's only. An admin can also delete what is kept for good from Admin → Deleted ("Delete for good", `DELETE /api/admin/deleted/:siteId` and `…/paths/:pathId`, a browser session's only): its files, its Paths' too, and its record go, audited as `site.purge` or `path.purge`; it is refused while a restore is under way or while the site or Path is live. Admin → Usage shows how many deleted sites and Paths are kept and their size. Every delete is on the audit log now, an owner's own included, and so is every restore. Deletes say whether they can be recovered (the `recoverableDeletes` capability). `SITE_DELETE=hard` keeps deleting for good, as before. Upgrade note: the files of deleted sites stay in the sites bucket until an admin restores them or deletes them for good on Admin → Deleted. Sites deleted before this release are gone as before.
- **Deploys check the instance, not the whole scenario.** A deploy on any platform ends by checking that `/.well-known/fling` answers for the instance with the new release, and creates nothing; the e2e scenario runs on each platform's local runtime (`pnpm e2e`, part of `pnpm gate`). `pnpm --filter @fling/e2e smoke` and the Cloudflare deploy script's `--skip-smoke` are gone. Upgrade note: the `FLING_E2E_API_KEY`, `FLING_E2E_MEMBER_API_KEY`, `FLING_E2E_ADMIN_API_KEY` and `FLING_E2E_OUTSIDER_API_KEY` secrets are no longer read and can be deleted from GitHub, along with the test users' API keys on the instance.

## 0.21.0 (2026-11-24)

- **Claude uploads the files it makes, instead of typing them out again.** Files Claude writes with code execution go up from its sandbox: `fling_upload_begin` returns a short Python script that zips them and uploads the zip in parts to a signed URL on the Fling's own host, and `fling_upload_finish` publishes it as you, through the same checks and secret scan as any publish. The URL can only store that upload's parts, never publish. Claude's sandbox reaches only the hosts Claude allows, so when the host isn't allowed yet the script says so and Claude stops: it tells you which host to allow and where, and publishes inline only if you ask it to. Without code execution Claude publishes inline, and for a big site suggests turning code execution on. The Claude Desktop extension has the same two tools, and maps a Cowork sandbox path (`/sessions/<vm>/mnt/outputs/…`) to its folder on your computer, so `fling_deploy` publishes Cowork's files from disk. Instances advertise it as the `sandboxUpload` capability. Upgrade note: for Claude to upload directly, the Fling's host is added to **Additional allowed domains**, on claude.ai in a browser: **Organization settings → Capabilities** (a Team or Enterprise Owner) or **Settings → Capabilities** (a paid individual plan) ([Claude's sandbox](platforms/aws/DEPLOY.md#claudes-sandbox-allow-your-flings-host)).
- **AWS: the edge key is checked within the request that starts it.** A new Lambda instance checks that the edge holds the sites' signing key beside its first request, and now answers only once that check is done. Left running after the answer, it waited in the frozen instance for the next request, sometimes for minutes, and a wait over five minutes failed with `edge key sync failed` (`Signature not yet current`). The first request of a new instance can take a few milliseconds longer.
- **Maintenance deletes a replaced home page once.** A site's replaced rendered home pages come off its list once they are deleted, so maintenance no longer deletes them again on every visit for two days, and its `homes` count is the pages deleted in that run. The site's last change stays as it was.
- **AWS: the saved queries run.** `route-table-usage` was refused by Logs Insights (a column shared its name with a parsed field), and `maintenance-lap` adds how long the sweep worked, over how many runs and how many sites, which are what grow while one run goes round every site. Upgrade note: on AWS, take the module's new tag and apply it for the fixed queries.

## 0.20.0 (2026-11-24)

- **Your sites, together.** The Sites page opens with **Activity**: the views and pushes of every live site you own or publish, added up. Folded, as it starts, it is one row: a small line of the 28 days and their totals; open, it adds the 12 months and a line you can read day by day, and it stays as you left it. Each site in the list has a small line of its views over the 28 days, with their total, coloured against the busiest of your sites so the busy ones stand out. Only where the Fling counts views: with `SITE_VIEW_COUNTS=off` neither appears and nothing is asked for. They come with the list itself (`GET /api/sites?metrics=1`: each live site's days and them all added up, for up to the 200 updated last), read in one batch however many sites there are; `fling stats` and `fling_stats` without a site's name show the same totals. The storage port gains `getMany`, a read of many known items at once, on every platform.
- **Admin → Routes says how much room is left.** Usage shows the store's size in a unit that reads (4.0 KB rather than 0.00 MB) and, on AWS, what a route takes on average and about how many more fit. Maintenance shows the last lap's sites, how long the sweep worked at them and over how many runs, and about how many sites one run gets through at that pace.

## 0.19.0 (2026-11-23)

- **Admins turn view counting on or off for every site.** Admin → Usage has a **View counting** switch. Off takes the view beacon off every site's pages and counts nothing more, keeping the views counted so far (site pages, `fling stats` and `fling_stats` say counting is off); on puts it back. Maintenance applies the change to every live site, a batch a run, without publishing anything again: owners see no new version, and no push is counted. The page shows how far it has got, and the audit log records who turned it on or off. Only an admin in a browser session can use it (`PUT /api/admin/usage/view-counting`, `admin.usage.write`). Upgrade note: the first maintenance run after upgrading adds view counting to every site published before 0.18.0, the same way, so they count views without being published again. `SITE_VIEW_COUNTS=off` stays the operator's hard off, and removes the switch.

## 0.18.0 (2026-11-22)

- **Admin → Usage shows how every site is used.** A new admin page: every site's views and pushes together over 28 days and 12 months (a daily chart with the busiest day, a calendar of the 28 days, a bar a month), how many live sites were viewed in the last 7, 28 and 90 days and how many never have been, the 20 most viewed over 28 days, and the live sites unused longest ("Gathering dust"). The site figures come from maintenance's last lap of every site, so they are as fresh as that lap, and the page says when it finished. All sites shows when each site was last viewed. `GET /api/admin/usage` answers the same.

- **Sites count their views and pushes.** A site's owners, publishers and admins see how often it was viewed and published, per day for 28 days, per week for 8 weeks and per month for 12 months, with when it was last viewed and last pushed: on the site page, with `fling stats <name>`, and with `fling_stats` on both MCP servers (`GET /api/sites/:name/metrics`). Only counts are kept, nothing about who viewed: each HTML page a version serves has a copy with a small script that tells the site's own host, once per page load, that the page was viewed (`/_fling-seen`, after the same access checks as the page); the copy is served in its place, and what `fling pull` hands out is the page as published. Previews and the review page don't count, nor do pages being prerendered, a single-page app's navigations, or pages whose Content-Security-Policy blocks inline scripts. A push is a version going live: a publish, a rollback, or the same on a Path. `SITE_VIEW_COUNTS=off` turns view counting off (pushes are still counted): no new copies are made, and each site stops serving its copies at its next change. Sites count views from their next publish. Upgrade note: on AWS, deploy this release first, then take the module's new tag and apply it: the sites distribution gains a `/_fling-seen` behaviour to the API, without which views are not counted there. With site servers on, the module gives the API the sites distribution's ARN as the SSM parameter `<ssm_prefix>sites-distribution-arn` rather than in its environment, which this release reads and earlier ones don't: once the new module is applied, roll the API back no further than this release (an earlier one refuses to start with servers on). Rolling back before then needs nothing: an earlier edge ignores the route value's new `c` and serves the pages as published.

## 0.17.0 (2026-11-22)

- **A Fling sets how many live Paths a site may have.** `PATHS_PER_SITE_MAX` (1 to 1000, 1000 unless set) counts a site's live Paths, the published ones that aren't archived: publishing to a new Path, or bringing back an archived one, is refused with `too_large` once a site has that many, saying to archive one (`fling paths archive <site> <folder>`) or publish to an existing Path. Archived Paths don't count; a site still keeps at most 1000 Paths in all. The instance publishes the number as `limits.pathsPerSite`: `fling paths` says how many live Paths a site has of it, `fling_paths` states it, the Guide shows the instance's number, and on that refusal both MCP servers and the plugin tell the agent to list the site's oldest Paths and ask the user before archiving any. Cloudflare's setup takes `--paths-per-site`. Upgrade note: on AWS each live Path is a key in the KeyValueStore's shared 5 MB, so the Terraform module's new `paths_per_site` input (default 200) sets it; once an instance takes the module's new tag and applies it, its sites may have 200 live Paths each. Sites that already have more keep them all but can't add any until they are under it. Set `paths_per_site` to keep a higher number.

- **Site lists come a page at a time.** All sites, on the Sites page for admins, loads 50 sites at a time by name with **Load more**, however many the instance holds: it is ordered by name only, its search finds names that start with what you type, and `?owner=<email>` narrows it to the sites that address owns or publishes, directly or through a group, shown as a chip that clears it. On Admin → Users the Sites count gives way to a **Sites** link per user that opens that list. `fling ls --limit <n>` lists one page and prints the command for the next (`--after <cursor>`), and `fling_list` takes `limit` and `cursor` on both MCP servers, saying how to get the next page; without them every site is listed, as before, so installed CLIs keep working. `GET /api/sites` and `GET /api/shared` page the same way when given `limit`, in the order `sort` asks for. Listing logs `many groups` when a person is in more than 50 groups.

- **Admin → Routes shows maintenance's last lap, and the AWS module saves queries to watch it.** The page shows how long maintenance last took to go round every site and when it finished, or that it hasn't finished a lap yet. The AWS module saves three CloudWatch Logs Insights queries on the API's log group, under `<name>/`: maintenance lap lengths, the route table's usage, and KeyValueStore writes retried; `platforms/aws/DEPLOY.md` (Saved queries) explains them, and `docs/platforms/cloudflare.md` where the same lines and KV and D1 usage are seen on Cloudflare. The `<name>-route-table-full` alarm points to Admin → Routes. Upgrade note: on AWS, take the module's new tag and apply it for the saved queries and the alarm's text.

- **Admin → Users shows the last sign-in to the day.** The Last sign-in column says "today", "yesterday" or how many days ago, with the date beside it. Each sign-in still records its exact time on the user (invitations show that), but the admin's users list is written only when a person's name or picture changes or on their first sign-in of a UTC day, so a busy instance's sign-ins cost one write, not two.

- **A revocation leaves the route table after 8 days.** When an admin revokes an invitation, the entry that stops the person's 7-day site cookie at the edge is taken off a day after the last such cookie expires, rather than after 30 days, leaving more of the route table for sites. Entries already on the list keep the 30 days they were given.

## 0.16.0 (2026-11-22)

- **Admin pages have a menu down the left, and the audit log a page of its own.** Users, Invitations, Mail, Audit, Routes and Settings are a menu with icons beside each admin page. Audit lists what admins did: impersonations, invitations, changes to other people's sites and route format choices. On the Sites page, Archived comes after Shared with me; the Sites, Groups and site page tabs have icons, and line up with the heading above them.

- **The route table can take three times as many sites, and says how full it is.** Admin has a Routes page: on AWS, how much of the CloudFront KeyValueStore's 5 MB is used, and a choice of format. Compact stores each site's route in about a third of the space and a share link as a pointer to its site's; maintenance rewrites every site's routes into the format chosen, and the page shows its progress. The edge reads both formats. Every maintenance run logs the store's usage, and from 70% the AWS module's new `<name>-route-table-full` alarm goes off (notifying `alarm_actions`, if set). Upgrade note: before rolling back to a release before 0.16.0, choose JSON in Admin → Routes and wait until the page says the rewrite has finished.

- **Maintenance reaches every site, however many there are.** Maintenance (version retention, stale deploys, replaced home pages, the revocation list) runs every 15 minutes on every platform, for up to 4 minutes a run, and works first from a queue: publishing, staging a deploy and replacing a home page queue the site for when its work falls due, so a site's old versions are deleted on time whatever its name or the instance's size. Behind the queue a sweep goes through every site, carrying on from where the last run stopped, and logs how long each lap takes (`maintenance lap`). `MAINTENANCE_SWEEP_ENABLED=off` keeps maintenance to the queue alone. Upgrade note: on AWS the API function's default timeout (`lambda.timeout` in the Terraform module) goes from 30 s to 300 s to give maintenance its time, and the schedule from hourly to every 15 minutes, so take the module's new tag and apply it; on Google Cloud, Azure and the Node host the module or image change takes effect with the release.

## 0.15.0 (2026-11-21)

- **Self-host Fling, or run it on DigitalOcean.** One container image of the Node host (`platforms/node/Dockerfile`) runs a whole Fling from its environment, with the web app, the sites' pages and the Claude Desktop extension built in, as an unprivileged user with a health check. Self-hosters run it with Docker Compose (the image, Postgres, MinIO and Caddy, which gets a wildcard certificate over ACME DNS-01) or a Helm chart (several replicas behind an Ingress, a migrate hook after every upgrade); DigitalOcean runs it on App Platform with Managed PostgreSQL and Spaces, from a Terraform module and a deploy workflow. The Node host stores site files in any S3-compatible store (`STORAGE_DRIVER=s3`, `SITES_BUCKET`, `S3_*`), binding each upload by its MD5 or SHA-256, verifies a managed Postgres's TLS against `DATABASE_CA_CERT`, and answers `/healthz` to probes on any address. Site servers stay off there. Nothing changes on AWS or Cloudflare.
- **Fling on Google Cloud.** An instance can now run on Google Cloud: the Node host as one Cloud Run service behind a global external Application Load Balancer, with one Certificate Manager certificate for the app and every site, its data in Firestore, its sites' files in Cloud Storage, its secrets in Secret Manager and its ticks from Cloud Scheduler, which signs each call with a Google ID token the service checks. Uploads go straight to Cloud Storage, bound to each file's MD5; a client that sends none uploads through the server. Live review rooms need the service on one instance (the default); site servers are not available there yet. A Terraform module (`platforms/gcp/infra`, tagged `infra-gcp-v*`) builds it, with the generated secrets never in its state and GitHub deploys through Workload Identity Federation, and the `Deploy (Google Cloud)` workflow ships a release to it and runs the smoke test. See `platforms/gcp/DEPLOY.md`. Nothing changes on AWS or Cloudflare.
- **A file's path is at most 900 bytes of UTF-8.** Deploys, publishes and uploads refuse a longer path with a 400 (`fling deploy` says so before it uploads), counted in bytes rather than characters, so a path in Chinese or emoji is held to the same size as one in ASCII. Every key made from a path then fits every store: DynamoDB's and S3's 1,024-byte keys and the 1,500 bytes Firestore indexes. A file already stored at a longer path (up to 1,024 characters, the earlier limit) keeps serving, can still be pulled, and can be removed by a publish on a base (`remove`), but can't be uploaded again.
- **A site that isn't public, and a share link, send their files `private` on Cloudflare and Node.** The Worker and the Node host answer with the file's own Cache-Control but `private` in place of `public` and no `s-maxage`, as a site server's answers already were, so no shared cache in front of them (Cloud CDN on Google Cloud) keeps a file only the access checks may hand out. Browsers cache as before. Nothing changes on AWS, where CloudFront caches behind the checks.
- **Fling on Azure.** `platforms/azure` runs a whole Fling on Azure: the Node host on Container Apps behind Front Door Standard (the app host and a managed wildcard certificate for the sites), its data in Cosmos DB (serverless, one partition, so every change is one transaction), site files in Blob Storage, live review rooms on Web PubSub and email through Azure Communication Services (`MAIL_DRIVER=acs`). The notifications and maintenance ticks and the data migrations run as Container Apps jobs; secrets come from Key Vault; every service is reached with a managed identity. A Terraform module (`platforms/azure/infra`, tagged `infra-azure-v*`) builds it and the **Deploy (Azure)** workflow ships it; see `platforms/azure/DEPLOY.md`. Uploads on Azure pass through the Fling server, which checks each file's SHA-256, because Blob Storage's signed URLs can't be bound to a file's contents. Front Door holds a site's files for at most a minute and never stores what a signed-in viewer is sent, so a publish, a rollback or a change to who can open a site reaches every visitor within a minute. Site servers are not available on Azure yet. Nothing changes on AWS or Cloudflare.

## 0.14.0 (2026-11-21)

- **One finalize of a deploy at a time.** A second finalize of the same deploy while one is checking its files answers 409 `finalize_in_progress` and changes nothing; finalize again a moment later and it answers for what the first made live. A finalize that stopped part way holds the deploy for at most 5 minutes.
- **File paths, Path folders and email addresses holding NUL or broken Unicode are refused with a 400.** Such text (a lone surrogate, half of an emoji's UTF-16 pair) can't be stored as part of a key, and was a server error; deploys, Path publishes, audiences, owners, publishers, groups, invitations and sign-in links now say what is wrong instead.
- **Fling on Node, for the platforms to come.** `platforms/node` runs a whole Fling in one Node server: the API, the web app, the sites and the live review rooms, routed by host as the Cloudflare Worker routes them, with its data in Postgres through Drizzle ORM (`DATABASE_URL`, or Postgres in process for one machine; drizzle-kit's migrations, applied on start; a direct or session-mode connection, not a pooler in transaction mode), site files on disk and email over SMTP. Several processes on one Postgres share their review rooms through it. A scheduler can call its ticks and migrations at `POST /ticks/notify`, `/ticks/maintain` and `/ticks/migrate` with the `TICK_SECRET` secret as a bearer token; without it they answer 404. It is the base for Fling on Fly.io, DigitalOcean, self-hosting and the Postgres fallback elsewhere, and the e2e scenario now passes on it as a third local runtime. It takes request bodies of up to 32 MiB (`MAX_REQUEST_BYTES`), and checks an upload's signature before it reads the upload; a body over the limit is a 413 on every route, a site server's included. Nothing changes on AWS or Cloudflare.
- **The CLI and the local MCP server send each file's MD5 as well as its SHA-256.** Object stores other than S3 and R2 (Google Cloud Storage, Azure Blob, DigitalOcean Spaces, MinIO, Tigris) check an upload's MD5 rather than its SHA-256, so a Fling on one of them can still accept only the exact bytes you deployed while you upload straight to the store. Nothing changes on AWS or Cloudflare. Older clients keep working everywhere: a store that needs the MD5 and doesn't get it takes the upload through the Fling server instead. On a store that checks only the MD5, Fling also reads every uploaded file back before the version goes live and refuses one that isn't the file the manifest names (409 `upload_mismatch`), so a deploy there reads its files once more. Uploads there go to a staging key and are copied into the version, where no upload link reaches, before they are checked, so nothing sent to an upload link meanwhile is ever served.
- **Email over SMTP.** `MAIL_DRIVER=smtp` sends Fling's emails through any provider or relay that takes SMTP, with `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY` (`tls`, `starttls` by default, or `none` outside production) and `SMTP_USER`, and the password as the `SMTP_PASSWORD` secret. A provider's refusal is never lost: rate limits and the provider's sending quotas (Amazon SES's `454 Throttling failure: Daily message quota exceeded.` among them) wait and retry (a recipient's full mailbox is theirs, not yours, and holds nothing back), a suppressed or refused recipient is recorded as such, and the admins' Mail page shows the reply's code. It is for the platforms that run on Node; AWS and Cloudflare keep SES and Email Service.
- **Revoked invitations come off the edge's list on every instance, mail or not.** The sweep that takes a revocation off the sites' revocation list after 30 days ran on the one-minute notifications tick, which an instance has only with mail, so an instance without mail kept every entry for good. It now runs in the hourly maintenance every instance has, on AWS and Cloudflare alike, and works through every entry that is due (up to 10,000 a run) rather than 100. A sweep that fails is logged and the rest of maintenance still runs.

## 0.13.3 (2026-11-16)

- **A brand-new site's home page waits for it rather than showing a 404.** For a few seconds after a first publish, the edge may not have the site's address yet. If you're signed in to Fling and can open the site, its home page now says "Your fling is flung, but hasn't fully arrived yet" and reloads by itself once the site is there (it gives up after 30 s). It asks the API only at the root of an address the edge doesn't know, and anyone who can't open the site sees the usual 404, so it says nothing about private sites.

## 0.13.2 (2026-11-16)

- **Site servers without secrets publish on AWS.** A server that declared no secrets failed its first publish with a bare 500: Lambda refuses an empty environment value, and Fling set its list of secret names to an empty one. It now leaves the list out. Setting a secret to an empty value is refused on every platform (400 `invalid_secret_value`) because Lambda can't hold one.
- **A fault in Fling says what happened and what to do.** An unexpected error answers "Something went wrong in Fling, not in what you sent", says to try again, and gives a short reference to send your Fling's admin. The same reference is in the API's log line with the real error, so an admin can search for it. A server Fling can't set up on its platform answers 500 `server_setup_failed`, which names the site and says the fault is not in it. The CLI and MCP tools say the same in plain words when an older Fling or a proxy answers a bare 5xx.

## 0.13.1 (2026-11-15)

- **Security: a change to a site is never undone by a request already in flight.** A publish, a rollback, a thumbnail, a home page refresh or a server change read the site when it started and wrote it back whole when it finished, so an owner's change made meanwhile (removing a publisher, narrowing the audience, revoking the share link, archiving, deleting) or an admin's server stop could be silently reversed. Each save of a site now carries a revision and lands only over the one it read; otherwise the site is read again, the request's rights are checked again, and only its own change is made to the newer copy. A publisher removed meanwhile gets 404, a site archived meanwhile stays archived (400 `owner_only` for a publisher), a deleted site stays deleted, and a change that keeps losing the race answers 409 `site_changed`. Sites saved before this release need no migration.
- **Security: only a site's owners, publishers and admins pull its server.** `fling pull`, `fling_pull` and `fling_read_files` gave anyone who could open a site its server's bundle, `_fling/server.mjs`, with whatever it inlined from `server/`: the data the guide says visitors never see. A viewer's pull now holds the files a visitor sees, without the bundle or the server's `fling.json`.
- **Security: a site server's bundle is never served, however its path is spelled.** The sites host checked for `/_fling/` and dot segments before decoding the path, so `/_fling%2Fserver.mjs` or `/%5Ffling/server.mjs` served `_fling/server.mjs`, with anything bundled into it, to anyone who could open the site. The checks now run on the decoded path the store reads, and a path with an encoded `/`, `\` or NUL is refused outside `/api/` (a site's server still gets its paths as they came).
- **Security: patched Hono, its Node server and node-forge.** Hono 4.13.16 (CSRF, `mount()`, router, form validator and `css` helper fixes), `@hono/node-server` 2.1.6 (backslash paths, WebSocket upgrade crash) and node-forge 1.4.3 in the CLI's `.mcpb` packer.
- **`fling dev`: a site server's answer arrives whole.** An answer from the server under `fling dev` could now and then arrive empty, or not at all: Node cancelled its body if it collected garbage before the answer went out. Answers are held until they are sent.
- **`fling dev` renders Markdown as a published site does.** A `.md` file is served as its rendered page (`?raw=1` for the source), and a folder without an `index.html` gets its `index.md`, `README.md` or only Markdown file as its home page, re-rendered when the files change. `fling dev` served Markdown as raw text and gave `/` the 404 page.
- **AWS: site servers can be created.** The module's IAM fence (infra-aws-v1.4.1) fences creating and tagging a server's Web Function by name, as it does every other Web Function action: Web Functions do not evaluate tag conditions on `CreateWebFunction`, so 1.4.0's refused every new server (an internal error on the first publish or secret). Upgrade note: on AWS, move the module to `infra-aws-v1.4.1` and apply.

## 0.13.0 (2026-11-15)

- **Site servers.** A site can carry a small backend: put a `server.ts` (or `server.js`) beside
  `index.html` and Fling runs it for `/api/*` on the site's own address, behind the site's access,
  for calling an API with a key, posting to a webhook or keeping data off the page. `fling deploy`
  bundles it with its npm dependencies into `_fling/server.mjs`, which is part of the version, so a
  rollback rolls the code back, and the version goes live only once the server answers its start
  probe. `fling.json` names the **site secrets** it needs and an optional health path. Secrets are
  set with `fling secrets set <site> NAME` (from stdin, or `--from .env NAME`) or on the site
  page's Server tab, never shown again, and setting the last one a waiting version needs puts it
  live. The server learns who is calling from `x-fling-viewer` (a per-site **viewer id**, the
  email and whether they are a guest). `fling dev` runs a folder and its server locally with
  secrets from `.env` and `.env.local`; `fling logs` (and `fling_logs` on both MCP servers, and the
  Server tab) reads seven days of request lines and output. The local MCP's `fling_deploy` bundles
  and `fling_dev` runs a folder; the remote MCP's `fling_publish` takes a dependency-free
  `_fling/server.mjs` (start from `fling_server_template`) with `fling.json` among the files or as
  `siteServer`. A public site with a server asks first (`--yes`, `confirmPublicServer`), the review
  page says when a site has one, and admins can stop a site's server or change its limits from its
  Server tab. Off unless an instance turns it on with `SERVERS` (`admins`, `members` or
  `groups:<slug>,…`), advertised as the `servers` and `serversEgress` capabilities. The new
  instance values are `SERVERS`, `SERVERS_EGRESS` (`none`, the default, or `open`),
  `SERVERS_MAX_SITES` (50), `SERVER_TIMEOUT_SECONDS` (30), `SERVER_CPU_MS` (1000, Cloudflare
  only), `SERVER_RPS` (100), `SERVER_ENVIRONMENTS` (2, AWS only) and `SERVER_BODY_BYTES` (10 MB),
  plus the secret `SITE_SECRETS_KEY` (32 random bytes, required when servers are on), which seals
  site secrets. See [docs/site-servers.md](docs/site-servers.md) and the Guide's Site servers part.
  `fling pull` (and `fling_pull`) of a site with a server writes its `fling.json` beside the built
  bundle and says the folder holds the bundle, not the server's source, which Fling never stores;
  `fling_read_files` returns the config as `server`. A publish on a base that keeps the base's
  `_fling/server.mjs` and sends no `fling.json` keeps the base version's secrets and health path.
- Upgrade note: on AWS the module needs the AWS provider 6.72 or later in 6.x, so run
  `terraform init -upgrade` once before the next plan, whether or not you turn servers on. To turn
  them on, set the module's `servers = { enabled = true }` (with `egress = "open"` if servers may
  reach the internet; `none` builds a VPC with no way out and a network connector, which takes up
  to ten minutes to create), apply, set `SERVERS` in `INSTANCE`, and deploy: Terraform generates
  `site-secrets-key`, and requests to a server are capped at 120 s. On Cloudflare servers run on
  the Worker Loader, which is in open beta on Workers Paid: check the account has it, run
  `setup.mjs --servers members` (or set `SERVERS` in `INSTANCE` and rerun setup, which adds
  `SITE_SECRETS_KEY` once), then deploy. Never replace `SITE_SECRETS_KEY`: every stored site secret
  would become unreadable.
- **The site page has tabs.** Under the overview, **Access** (who can open the site, its owners
  and publishers) is the one it opens on; **Versions** has its versions and Paths, **Server** its
  site server, secrets and logs, and **Settings** archive and delete. A tab you have nothing in is
  left out, a publish waiting for secrets marks the Server tab, and `?tab=` in the address opens
  one directly.

## 0.12.0 (2026-11-13)

- **The remote MCP server can trust an outside authorization server.** Set
  `MCP_AUTHORIZATION_SERVER` to its issuer and MCP clients sign in there: the protected-resource
  metadata names it, and `/mcp` accepts its access tokens for this instance's resource, for anyone
  with standing. Connections made with Fling's own server keep working.

## 0.11.2 (2026-11-06)

- **The Gemini app connects.** Gemini registers six redirects at once, on Google's production,
  sandbox and test relays and under both `/r/` and `/a/`, and the default
  `OAUTH_REDIRECT_ALLOWLIST` allowed only one of them, so registration failed with "The Google
  redirect URL was rejected". The default now allows all six. A refused registration logs
  `oauth_register_refused` with the redirect URI. Upgrade note: if you set
  `OAUTH_REDIRECT_ALLOWLIST`, replace its `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*`
  entry with `https://oauth-redirect.googleusercontent.com/r/*`, `…/a/*`, and the same two for
  `oauth-redirect-sandbox.googleusercontent.com` and `oauth-redirect-test.googleusercontent.com`.

## 0.11.1 (2026-11-05)

- **Connectors that identify themselves by a document connect on Cloudflare.** Fling fetches a
  client's metadata document (how Claude Code and ChatGPT sign in) in a way the Workers runtime
  allows, and logs why a fetch failed.

## 0.11.0 (2026-11-05)

- **ChatGPT, the Gemini app and Cursor's web agents connect.** Add your Fling as a connector in
  ChatGPT or Gemini, as in Claude. The remote MCP server accepts ChatGPT's client (its Client ID
  Metadata Document, which prefers `private_key_jwt` but also supports public clients), and the
  default `OAUTH_REDIRECT_ALLOWLIST` adds ChatGPT's, Cursor's web and the Gemini app's redirects.
  The Gemini app's redirect names the user, so an entry ending in `*` now allows a last path segment
  after it. Upgrade note: an instance that sets `OAUTH_REDIRECT_ALLOWLIST` must add
  `https://chatgpt.com/connector_platform_oauth_redirect`,
  `https://www.cursor.com/agents/mcp/oauth/callback` and
  `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*` to it.
- **The guide.** Every instance serves a user guide at `/guide`: how to connect Claude, ChatGPT or Gemini,
  use the CLI and the web app, publish, share, run team sites with Paths, and collect feedback, with
  the instance's own address in every command and only the features it has. It is readable signed
  out, searchable, and linked from the side nav, Get started, the end of `fling setup` and both MCP
  servers' instructions.

## 0.10.1 (2026-11-05)

- **Security updates to dependencies.** The web UI runs on React Router 7.18, and the tests on
  Vitest 4.1. Patched versions of undici, sharp, tmp and zod replace the vulnerable ones pulled in
  by Miniflare and the Claude Desktop extension's packer. Nothing changes in how Fling behaves.

## 0.10.0 (2026-11-05)

- **Paths: one site, a folder per ticket.** A one-folder path publish (`fling deploy ./plan
  --name payments-plans --path PAY-412`, `path` on `fling_publish`) now publishes that folder as a
  Path: its own versions, rollback, owners and publishers, served at `/PAY-412/`, with the site's
  access. Publishing a Path never changes the site's own pages or another Path, so teammates
  publishing different Paths never collide, and each rolls back alone. Whoever makes a Path owns
  it; the site's owners own it too, and a site publisher can't replace someone else's Path
  (`path_not_yours`). `fling paths <site>`, `--path` on `versions`, `rollback`, `files`, `owners`
  and `publishers`, `fling_paths` and `path` on `fling_info`, `fling_rollback` and `fling_files`,
  `/api/sites/<name>/paths`, and a Paths section and Path page in the web UI. Comments on a Path's
  pages go to its owners. Forms stay the site's: a Path publish carrying a forms config is refused,
  and the site's forms reach a Path's pages through their `paths` patterns. The `paths` capability.
- **The site's home page lists its Paths.** A site with Paths and no index.html of its own gets a
  listing of them with search, sort and "2 hours ago" dates for the last week; an index.html of its own lists them wherever it puts a
  Paths block (`<!-- fling:paths -->`, or a template repeated per Path), and the data is at
  `/_fling-paths.json`. `fling paths init --template plans|docs|reports|minimal` and
  `fling_paths_template` write a starter page; `fling paths check` and `fling_paths_check` check
  one. Publish results (and `fling deploy --json`, which now gives the `versionId`) carry hints: `paths_index_missing` when a site has several Paths and a home
  page that doesn't list them, `paths_block_hidden` when a publish sends files under a Path's
  folder, which the Path hides. The skill offers a team site when it sees one coming, and asks
  first.
- **Markdown is served as pages.** `.md` files are rendered as GitHub-flavoured Markdown when a
  version goes live, and served rendered; `?raw=1` serves the source, a page of its own on the review page (a comment on it reopens there). A folder's `index.md`, else
  `README.md`, else its only Markdown file, is its home page. The `markdown` capability.
- **Retention.** `VERSION_RETENTION` (default 0: keep every version) keeps that many complete
  versions of each site and Path besides the current one. An hourly maintenance run marks the
  rest and deletes them at least an hour later, unless one is published again or rolled back to
  meanwhile; it also deletes deploys staged and never finalized for a day, and replaced rendered
  home pages.
- **One kind of partial publish.** A publish can no longer replace a nested folder of a site and
  carry the rest forward: `path` is one top-level folder, a Path, and `reports/2026` is refused.
  A publish on a pulled version (`base`, after `fling pull` or `fling_read_files`) still sends only
  what changed, for the site or, with `path`, for one Path; `fling pull --path F` pulls that Path.
- Upgrade note: on AWS, the module adds an hourly EventBridge Scheduler schedule and its role
  (`<namespace>-<env>-<name>-maintain`), so `terraform apply` creates them. Versions published
  before this release keep serving Markdown as it is until they are published again. A folder
  that was path-published before is the site's own folder: publish it with `--path` once to make
  it a Path, which then hides the site's copy. Rolling back to an earlier release stops serving
  Paths (their folders serve the site's own copy, or 404) until you roll forward again; nothing is
  lost. A CLI or MCP server from before this release that path-publishes a nested folder gets a
  400; one folder works as a Path.

## 0.9.0 (2026-11-03)

- **The CLI says when a newer Fling release is out.** After a command, when the server it used
  runs a newer release (`release` in `/.well-known/fling`) than the CLI, it prints one line on
  stderr, "Fling 0.9.0 is out (this CLI is 0.8.0)", with the commands that update it: the
  `npm i -g` of the latest CLI, then `fling setup`. It uses the metadata the CLI already holds,
  at most once a day per server, and never under `--json`, off a terminal, in CI or with `FLING_NO_UPDATE_CHECK` set. The local MCP
  server puts the same news in its instructions and in the session's first `fling_publish` or
  `fling_deploy` result, so Claude passes it on.
- **`Fling-Release` on every response.** The API, sign-in and MCP routes say which release the
  server runs in a `Fling-Release` header (the metadata's `release`). The CLI and its MCP server
  store a release that differs from the one they hold, so the update check notices a new server
  release from any call, not only after signing in again. It needs both the server and the CLI
  on this release; older CLIs ignore the header.
- **`fling setup` refreshes what it installed.** With the plugin already in Claude Code, setup
  updates the `fling` marketplace and the plugin without asking, says which version it went from
  and to, and says to restart Claude Code; a failed refresh is reported and no longer fails setup.
  The Claude Desktop extension it opens is the CLI's own version (the server's copy when the server
  runs that release, otherwise the CLI's GitHub Release), and setup reads the server's metadata
  again when you are already signed in.
- **`fling doctor` and `fling_doctor`.** A read-only check of the CLI (version, Node.js, the latest
  on npm, `fling` on PATH), its config (location, file permissions, `FLING_URL` / `FLING_API_KEY`
  in effect), each Fling (reachable, release, sign-in, features), the Claude Code plugin and
  marketplace, and the Claude Desktop extension, one line per check with the fix. `--json` prints
  the checks; the exit code is 1 on a problem. The local MCP server's `fling_doctor` runs the same
  checks for Claude.
- **Answering forms on the review page.** While a form tab is open, selecting text in the page no
  longer starts a comment, so the text can be copied into an answer. With one form on a page,
  "Save and next" saves the answer and opens the next page without one; "Save" stays on the page.

## 0.8.0 (2026-11-03)

- **Forms.** A site can ship `fling.forms.json` with its deploy: forms (JSON Schemas) its reviewers
  answer on the review page, for labels, ratings, rubric scores or eval judgements. A page-kind
  form takes one answer per reviewer per page, in a tab named after the file's `title`, with each
  reviewer's progress; a comment-kind form is a type of comment, pinned like any other.
  `"visibility": "own"` shows reviewers only their own answers, and owners and admins everyone's.
  The file is never served; a path publish or a deploy of a pulled folder keeps it, and `fling pull`
  brings it back. New commands: `fling forms <name>`, `fling forms init`, `fling forms check` and
  `fling responses` (a table with progress, or JSON, JSON Lines and CSV). New MCP tools on both
  servers: `fling_forms`, `fling_forms_template`, `fling_forms_check`, `fling_responses_list` and
  `fling_response_submit`; `fling_publish` and `fling_deploy` take `forms`. The site page links to
  the new responses page, a page × reviewer grid per form with the downloads.

- **Forms come with comments.** The `forms` capability is on wherever comments are, with no new
  configuration: `COMMENTS=false` turns both off. Operators have nothing to do: the comment record
  gains optional response fields (v2), which need no migration. Rolling back to 0.7.0 keeps every
  comment readable; a response shows as its summary text.

## 0.7.0 (2026-11-01)

- **Two sign-in providers.** A Fling can offer a Google client and another OpenID Connect issuer
  side by side, listed in its metadata (`auth.providers`). On one, `fling login` (and
  `fling_login`) opens the Fling's login page with a button for each, and comes back with a key
  whichever is used. A Fling with one provider signs in as before. Upgrade note for operators: an
  instance with `OIDC_ISSUER` that still has the `google-client-id` and `google-client-secret`
  parameters now offers Google too; delete them if it shouldn't. Without `OIDC_DISPLAY_NAME`, an
  issuer Fling doesn't know is labelled "Single sign-on" rather than its host name.

- **One version for all of Fling.** The server, the web UI, the CLI, the MCP servers, the Claude
  Desktop extension and the plugin are released together under one version, continuing the CLI's
  numbering, with this changelog for all of them. Each release is a GitHub Release with its notes
  and the extension attached. A server says which release it runs as `release` in
  `/.well-known/fling`. The npm package no longer ships a copy of the changelog; its README links
  here.

- **Path publish.** `fling deploy <dir> --name <site> --path <folder>` publishes the folder into
  that folder of the site (`<site>/30-10-26/`) and keeps the rest. When someone else published the
  site meanwhile it deploys once more on top of theirs. `fling versions` has a PATH column and
  `fling info` a Published to line. The MCP tools take `path` on `fling_publish` (and the remote
  `fling_upload_begin`) and `sitePath` on `fling_deploy`. On a Fling without the `pathPublish`
  capability they refuse instead of replacing the whole site.

- **Pull.** `fling pull <name> [dir]` downloads a site's files into a folder, for anyone signed in
  who can open the site (`--version-id` for another version, for owners and publishers; `--path`
  for one folder). `fling deploy` of that folder publishes on the version pulled and uploads only
  what changed; if someone published the site since, it stops and says so rather than overwrite
  their work (`--force` publishes anyway). The MCP tools gain `fling_pull` (local),
  `fling_read_files` (both servers, for agents that can't download) and `base` and `remove` on
  `fling_publish`, so an agent can change one file of a site without sending the rest. The site
  page shows the `fling pull` command to those who may pull. On a Fling without the `pull`
  capability the commands say so.

- **Owners and publishers.** `fling owners <name>` and `fling publishers <name>` show who owns and
  who publishes a site and, with `--add`, `--remove`, `--set <emails>`, `--group` and
  `--remove-group <slugs>`, change one list. Owners are equal; publishers publish and roll back,
  and change nothing else. `fling ls` has a ROLE column (owner, publisher or admin) and `fling
  info` shows Owners, Publishers and You. The MCP tools `fling_set_owners` and
  `fling_set_publishers` take the same changes as `fling_set_audience`, and `fling_info` and
  `fling_list` say the user's role. On a Fling without the `siteRoles` capability the commands say
  so and change nothing.

- **Who published.** Each version records who published it. `fling versions` shows a BY column,
  `fling info` a Published by line for the current version, and `fling_info` names the publisher
  of each version. Versions published before a Fling recorded it show `-`.

- **Access levels.** A site is open to only you, teams, specific people, everyone signed in or
  anyone. `fling deploy --access only_me|members|groups|people|public` (with `--add <emails>` and
  `--group <slugs>`) chooses it for a new site; without it a new site gets the Fling's default,
  only you unless the Fling says otherwise, and the deploy says who can open it. A re-deploy never
  changes it. `fling access <name> --only-me | --members | --public` changes it later; `fling ls`
  shows an ACCESS column in place of VISIBILITY, and `fling info` an Access line (the detailed one
  is now Who). The MCP tools `fling_deploy` and `fling_publish` take `access` (with `emails` and
  `groups`), and `fling_set_access` sets any level. Upgrade note: on a Fling with the new default,
  a site you create without `--access` is no longer visible to everyone signed in; pass
  `--access members` for that, or `fling access <name> --members` afterwards.

- **Notifications.** On a Fling with email, `fling notifications` shows what it tells you about
  (sites shared with you, groups you are added to, comments on your sites and replies in your
  threads), per event and channel, marking the ones you chose. `fling notifications set <event>
  <channel> on|off|default` changes one, `mute` and `unmute` switch everything, and `sent` lists
  what was sent to you in the last 30 days. The MCP tools `fling_notifications` and
  `fling_notifications_set` (`muted`, `cells: [{ event, channel, value }]`) do the same on a Fling
  with the `notifications` capability.

## 0.6.0

- `fling groups --members a,b` lists only the groups whose members are exactly those people, to
  find a group to use before making another. The MCP tool `fling_groups` takes `members` for the
  same.

- **Shared with me.** `fling ls --shared` lists the restricted sites other people have shared with
  you, by address or through a group you are in, with their owner and how (`--sort` as for
  `fling ls`; `--json`: `{ name, url, reviewUrl?, owner, via: { direct, groups }, createdAt,
  updatedAt }`). The MCP tool `fling_list` takes `shared: true` for the same list, on a Fling with
  the `audiences` capability.

- **Groups.** `fling groups` lists the groups of people on a Fling (`--mine`: yours), and `show`,
  `create`, `add`, `remove`, `rename` and `delete` manage them. Anyone can see a group and use it;
  only its owner can change it. `fling access <name> --group <slugs>` / `--remove-group` put groups
  in a site's audience. The MCP tools `fling_groups`, `fling_group_show`, `fling_group_create`,
  `fling_group_members`, `fling_group_rename` and `fling_group_delete` do the same on a Fling with
  the `groups` capability, and `fling_set_audience` takes `addGroups`, `removeGroups` and
  `setGroups`. A site's `audience.groups` is `[{ slug, name, size }]`, and sites carry
  `audienceGroups`.
- `fling access <name>` shows who can open a private site and, with `--add`, `--remove` or
  `--clear`, limits it to listed people (its audience) or opens it to everyone signed in again.
  It warns while a share link still opens a restricted site, and when the site is public (the
  audience applies once it is private). `fling info` shows the same line.
- The MCP tool `fling_set_audience` (`add`, `remove`, `set`, `clear`) does the same, on a Fling
  that has the `audiences` capability, and `fling_info` says who can open the site.
- Sites in `--json` output carry `restricted` (private with an audience) and `audienceSize`;
  `fling info --json` adds the `audience` itself.
- `fling ls` lists the last updated site first. `--sort updated|created|name` picks the order
  (`created`: newest first; `name`: A–Z). The MCP tool `fling_list` takes the same `sort`.

## 0.5.1

- `fling comments` shows the text a thread is pinned to (`> …` under its header), when a reviewer
  pinned it by selecting text in review mode. The MCP tools return it as the anchor's `quote`.

## 0.5.0

- **One MCP server for every Fling.** The local MCP server (`fling mcp` and the Claude Desktop
  extension) knows every Fling the CLI remembers. Every tool that talks to a Fling takes an
  optional `server` (an address, host or unique part of it), and calls use that Fling's own key.
  An unknown or ambiguous `server` fails with the list of Flings.
- **The server is chosen explicitly when there are several.** With one Fling (or none) nothing
  changes: calls go to it. With several, the instructions and tool descriptions list them by host
  and mark the current one, and tell Claude to settle at the start of a conversation which Fling it
  uses (from your words, or by asking you, suggesting your current one), say so, and pass it as
  `server` on every call. A call without `server`, reads included, doesn't run: it answers with the
  list so Claude can ask. `fling mcp --server` and `FLING_URL` still pin one. The CLI's commands
  are unchanged and follow `fling use`.
- `fling_servers` lists the Flings on this computer (address, name, who is signed in, which is
  current), read when called; `{use: <server>}` makes one current, as `fling use` does.
- `fling_login` takes `server` to sign in to another Fling, including a new one. It becomes the
  current Fling only when none is.
- Deploy, publish and comment results end with the Fling they went to.
- **One extension.** The extension has the same identity whichever Fling serves it, so installing
  it from another Fling updates it in place. The address a Fling bakes in (`FLING_MCPB_SERVER_URL`
  at build time, `FLING_ADD_SERVER` in the extension) is added to the remembered Flings when the
  server starts, if it isn't there yet; it never replaces a stored key and becomes current only
  when none is. The extension's **Fling server** setting is gone.
- Upgrading: remove older Fling extensions from Claude Desktop (Settings → Extensions), then
  install it once from any of your Flings. Earlier extensions were each tied to one Fling.

## 0.4.0

- **Several Flings.** The CLI remembers every Fling you sign in to, each with its own API key, and
  uses the current one. `fling login <url>` and `fling setup <url>` add a Fling (or refresh its
  login) and make it current without signing you out of the others. `fling use` lists them, with
  each one's name and your email; `fling use <url>` switches (a full address, its host or the start
  of it). `fling logout <url>` signs out of another Fling and forgets it; a bare `fling logout`
  still removes the current Fling's key and keeps the Fling. `fling whoami` shows which Fling is
  current.
- `--server` and `FLING_URL` pick a remembered Fling for one command and use its stored key (an
  address you haven't signed in to has no key; `FLING_API_KEY` still overrides). The local MCP
  server uses the current Fling unless `FLING_URL` (the Claude Desktop extension's **Fling server**)
  names one, and signing in from it makes that Fling current only when no other is.
- Upgrading: `~/.fling/config.json` from 0.3 is read as-is, as one remembered Fling that is
  current. It is rewritten in the new shape (`current` plus `servers`, keyed by address) the next
  time the CLI saves it, so an older CLI can no longer read it after that.

## 0.3.0

**Breaking: no default server.** The CLI works with any Fling deployment, so it no longer has one
built in.

- `fling login <url>` (or `fling setup <url>`) signs in to the Fling at that address. The CLI
  reads the server's `/.well-known/fling` (its name, sites domain, sign-in method) and remembers
  both in `~/.fling/config.json`; later commands, and `fling login` without a URL, use them.
  `FLING_URL` and `--server` still override it.
- Upgrading from 0.2: if you logged in with 0.2, nothing changes; the server you logged in to is
  kept, and its metadata is fetched the first time it is needed. A config without a server (a new
  machine, or a key set by hand) fails with `No Fling server set — run fling login <url> …`
  instead of assuming a server.
- Site URLs shown before a deploy come from the server's metadata instead of being guessed from
  the server URL.
- The local MCP server (`fling mcp`, the Claude Desktop extension) names your Fling and its sites
  domain in its tool descriptions. The extension's **Fling server** setting has no built-in
  default; the copy a Fling serves at `/downloads/fling.mcpb` has its address filled in.
- Comments: `fling comments`, `fling comment` (and `--reply`), `fling resolve`, `fling uncomment`;
  the local MCP server gains `fling_comments_list`, `fling_comment_add`, `fling_comment_resolve`
  and `fling_comment_delete` on an instance with the `comments` capability.
- On an instance with comments, a deploy (`fling deploy`, and the MCP server's `fling_deploy` and
  `fling_publish`) also gives the review page, the link to share for feedback: in the output box,
  as `reviewUrl` in `--json` and in the MCP result, where it leads.

## 0.2.0

`fling setup`, a new look, and help by default.
