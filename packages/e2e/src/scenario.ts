/**
 * The end-to-end scenario: what a Fling instance must do, whatever platform it runs on. It talks
 * to `appOrigin` only as a user would: the real CLI (apps/cli, run from source) for deploys and site
 * commands, plain HTTP for the sites, the API and the remote MCP endpoint.
 *
 *   metadata → whoami → deploy v1 (`--access public`) → view → metrics (the push counted; with
 *   view counts, the page's beacon, a beacon counted as a view, a cross-origin one refused, a
 *   review-mode page load counted and a preview-mode one not) →
 *   robots.txt → the version served
 *   (`/_fling-version`) → 404 / trailing-slash → deploy v2 (keeps its access) → view, and the
 *   version served follows → versions (who published) → rollback to v1 → open to
 *   members: anonymous redirect to sign-in, member view (with a site cookie) → share link (its answers send no Referer) → a new
 *   site with no `--access` (the instance's default; only you: the member is refused, the share
 *   link serves it; then open to members, the member sees it) → comments (owner and member, each editing only their own text and pins; the owner mentions the member, not an outsider; anonymous refused) → forms (a site
 *   deployed with fling.forms.json, which is not served; a page-kind response answered twice is one
 *   row, a bad one a 400, a comment-kind one a pinned thread; on an `own` form the member sees only
 *   their own responses and the owner everyone's; the CSV export; the config comes back with a pull
 *   and goes again with its deploy) → live room (two peers: pointers,
 *   comment changes) → admin (the users list; every site's listing, the owner's site included;
 *   the settings, secrets by name only; the owner's site read by key, changed only from the
 *   browser, audited; impersonating the owner: their sites, no API key, stop) → audience (restricted to the member:
 *   they get in through the site pass, an outsider finds nothing, the share link still serves) →
 *   group (the member makes one the owner can see and use but not change; the owner names it in
 *   the audience; the outsider, once in it, gets in, and once out is refused; deleting it leaves
 *   the site to its owner) → owners and publishers (the member, made a publisher, deploys, lists
 *   the site as its publisher, is refused its access and owners and rolls back; the last person
 *   owner can't be removed; the member is made an owner and taken out; a group's member publishes
 *   through the group) → invitations (where on, with the dev mailbox: an outsider shared with
 *   signs in by the emailed link, sees the site through the pass and comments, finds members-only
 *   sites missing and may not deploy, mint a key or make a group; revoked, refused; an admin's
 *   member invitation signs another outsider in, who deploys, and once revoked finds their site
 *   cookie sent to sign in by the revocation list) → thumbnails (the owner keeps a PNG of the
 *   current version; the publisher replaces it and reads it; an outsider is refused until the
 *   audience names them; another version is a 409) → path publish (a publisher replaces one
 *   folder; rollback removes it) → pull (a member who can view the site pulls it but may not
 *   deploy it; the owner pulls it twice, deploys one folder with a page changed and one deleted,
 *   on the version pulled, and the other is refused as stale; remote MCP reads the files and
 *   publishes one on a base) → suggested edits (where on: an html site's publish hints nobody can
 *   suggest; the member, refused while off, is named and suggests a text block, a paragraph made a
 *   list and a table row, is refused a block hashed wrong and has scripts cleaned out; the owner
 *   lists them by CLI and MCP, rejects one, pulls the rest spliced in byte for byte and deploys,
 *   and the version credits them to the member; a suggestion on a block the owner changes is
 *   stale and left out of the next pull; Publish accepted takes one in on its base, the live
 *   room passing on the member's editing and caret and hearing each change) → site servers
 *   (where on: the workshop-quote example, bundled by the
 *   CLI, waits for its site secret and goes live once `fling secrets set --from` sets it; its
 *   /api/* gives a member their viewer, validates, refuses a cross-origin write, keeps its bundle
 *   and build inputs unserved, sends anonymous visitors to sign in and, restricted, answers an
 *   outsider as a missing site; `fling logs` has the request with the viewer id; a node:http
 *   server, rolled back to a version without one; the remote MCP's template published as it is;
 *   where on, site data and files: a server writes and lists documents by id, hands out an upload
 *   link the scenario PUTs a file to and a download link it reads back, and a second site reads
 *   none of the first's data, nor with a token forged from its own; a version declaring an index
 *   says so, and, where the runtime has `/dev/maintain`, lists by it once the tick has built it;
 *   `fling data` gives the owner the summary and a note, exports the first site's data, imports
 *   it into the second, whose server then lists it, and clears it)
 *   → soft delete (where deletes are recoverable, local runs only: a site with a Path and a comment, deleted with
 *   the CLI, 404s and frees its name for a new site; an admin lists it (any credential) and,
 *   from the browser session only, restores it under a new name with its Path and comment; a Path
 *   deleted on its own is listed and restored; then both sites are deleted and their records
 *   purged) → conditional-write race (concurrent first deploys of one name) →
 *   MCP publish → clean up (every site it made is removed) → archive policy (last, as it moves
 *   the dev clock on for good; where on, with an admin session and the dev clock: an idle site and
 *   a kept one; in dry run the preview lists the idle one and nothing is done or sent; live, its
 *   owner is warned, it is archived and stops serving, warned again, deleted (listed as the
 *   policy's in Admin → Deleted) and purged, the kept one untouched; back to dry run, the kept one
 *   deleted and purged).
 *
 * Notifications ride along where their causes happen: the settings answer wherever the instance
 * has email, and where the dev drain exists (`POST /dev/notify/drain`, local runs only) the
 * scenario drains the outbox and reads, as each recipient, what was sent to them: the comment and
 * reply (a burst folded into one email), the share, the group add and the group share, a new
 * publisher and owner (directly and through a group), nothing for the actor, and nothing after an
 * opt-out.
 *
 * Content checks poll (up to `propagationMs`): a changed route can take a moment to reach the
 * sites host the check lands on. New sites must not need it: the CLI's readiness
 * wait covers them, and the scenario fails if a new site is not routed when the CLI says it is.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { blockInFile, type Chain, chainKey, hash, type Kind, range } from '@fling/doc/html'
import {
  ARCHIVE_POLICY_ACTOR,
  type ArchivePolicyStatus,
  ArchivePolicyStatusSchema,
  DeletedSitesSchema,
  defaultAccessOf,
  deletedText,
  GUIDE_ROUTE,
  INSTANCE_METADATA_PATH,
  type InstanceMetadata,
  InstanceMetadataSchema,
  instanceMetadataUrl,
  type LiveServerMessage,
  RELEASE_HEADER,
  type RestoreResult,
  SERVER_HELPER_MODULE,
  SiteDetailSchema,
} from '@fling/shared'
import { SITE_SEEN_PATH } from '@fling/shared/route-keys'
import { VIEW_BEACON } from '@fling/shared/view-beacon'
import { zipSync } from 'fflate'
import { REPO, runCli, runCliOutcome } from './cli.ts'

/** The Slack app's request URL on the app origin (routes/slack.ts in @fling/api). */
const SLACK_EVENTS_PATH = '/api/integrations/slack/events'

import { cookiePairs, devSession, type Session } from './sign-in.ts'

export interface ScenarioOptions {
  appOrigin: string
  session: Session
  /**
   * A second user of the instance, for what a member may do to someone else's site (comments);
   * without one those checks are skipped.
   */
  member?: Session
  /**
   * An admin of the instance (ADMIN_EMAILS): with a browser session (`cookie`) the users list and
   * an impersonation of `session`; with only an API key the list, and impersonation refused.
   * Without one, skipped.
   */
  admin?: Session
  /**
   * A user outside a restricted site's audience, who isn't an admin. Without one, the audience
   * checks find the admin reading the site anyway (an admin reads any site) and the group checks
   * add the admin to the group; without either, those checks are skipped.
   */
  outsider?: Session
  /**
   * The instance's Slack app's signing secret (SLACK_SIGNING_SECRET), where the runtime set one:
   * a signed URL check proves Slack's events reach the API through the instance's own host.
   * Without it, or without `slackUnfurls`, skipped.
   */
  slackSigningSecret?: string
  /**
   * The instance may call a receiver on this machine (WEBHOOKS_ALLOW_PRIVATE, local runtimes
   * only), and has the dev drain (`POST /dev/notify/drain`): the webhook step starts one and checks
   * what it is sent. Without it, or without the `webhooks` capability, skipped.
   */
  webhookReceiver?: boolean
  /** how long a changed route may take to show (default 5 s) */
  propagationMs?: number
  log?: (line: string) => void
}

class ScenarioError extends Error {}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ScenarioError(message)
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

interface Fetched {
  status: number
  location: string | null
  text: string
  headers: Headers
}

async function get(url: string, headers: Record<string, string> = {}): Promise<Fetched> {
  const res = await fetch(url, {
    redirect: 'manual',
    headers: { 'cache-control': 'no-cache', ...headers },
  })
  return {
    status: res.status,
    location: res.headers.get('location'),
    text: await res.text(),
    headers: res.headers,
  }
}

/**
 * As a browser would: follow redirects from `url`, sending each host the cookies it holds (`jar`:
 * host → `a=1; b=2`, starting with the ones given) and keeping those it sets. Where it ended up.
 */
async function browse(
  url: string,
  jar: Record<string, string>
): Promise<Fetched & { url: string; hops: string[] }> {
  const hops: string[] = []
  let at = url
  for (let i = 0; i < 10; i++) {
    const host = new URL(at).host
    const res = await get(at, jar[host] ? { cookie: jar[host] } : {})
    const held = new Map(
      (jar[host] ?? '')
        .split(/;\s*/)
        .filter(Boolean)
        .map(c => [c.split('=')[0] as string, c] as const)
    )
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(';')[0] as string
      held.set(pair.split('=')[0] as string, pair)
    }
    jar[host] = [...held.values()].join('; ')
    if (res.status < 300 || res.status >= 400 || !res.location) return { ...res, url: at, hops }
    hops.push(`${res.status} ${at}`)
    at = new URL(res.location, at).toString()
  }
  throw new ScenarioError(`too many redirects from ${url}: ${hops.join(' → ')}`)
}

/**
 * Someone signed in (`session`, their app cookie; `siteCookie`, their `fling_site`) whom a
 * restricted site, or a members-level one to a guest, refuses: a browser goes
 * from `siteUrl` through sign-in and the site's `/_fling-pass` back to `siteUrl`, which answers
 * 404 with the sites' 404 page, exactly as a site that does not exist.
 */
async function refusedAt(
  siteUrl: string,
  appOrigin: string,
  session: string,
  who: string,
  siteCookie?: string
) {
  const jar: Record<string, string> = { [new URL(appOrigin).host]: session }
  // The browser's `fling_site`, which the sites host sees (a guest's goes through the pass).
  if (siteCookie) jar[new URL(siteUrl).host] = siteCookie
  const end = await browse(siteUrl, jar)
  const origin = new URL(siteUrl).origin
  const route = `${end.hops.join(' → ')} → ${end.status} ${end.url}`
  check(
    end.hops.some(h => h.includes(`${appOrigin}/auth/login?`)) &&
      end.hops.some(h => h.includes(`${origin}/_fling-pass?t=`)),
    `${who}: not refused through sign-in and the site pass path: ${route}`
  )
  const unknown = await get(siteUrl.replace(/\/\/([^.]+)\./, '//$1-nobody.'))
  check(
    end.url === new URL(siteUrl).href &&
      end.status === 404 &&
      unknown.status === 404 &&
      end.text === unknown.text,
    `${who}: not the sites' 404 page at the site's address (${route}; unknown site ${unknown.status})`
  )
}

/** Poll until `ok`, or fail with the last response. */
async function eventually(
  what: string,
  url: string,
  ok: (r: Fetched) => boolean,
  opts: { timeoutMs: number; headers?: Record<string, string> }
): Promise<Fetched> {
  const start = Date.now()
  let last: Fetched | undefined
  for (;;) {
    last = await get(url, opts.headers)
    if (ok(last)) return last
    if (Date.now() - start > opts.timeoutMs) break
    await sleep(1000)
  }
  throw new ScenarioError(
    `${what}: ${url} answered ${last.status}${last.location ? ` → ${last.location}` : ''}: ${last.text.slice(0, 200)}`
  )
}

/**
 * Metrics: the publish just made counted a push; with view counts on, the page carries the view
 * beacon (served from its counted copy), and a beacon posted the way a browser posts it, on the
 * site's own host, is counted and read back from the site's metrics, while one from another
 * origin is refused. A runtime writes views at most every few seconds, so the read polls, posting
 * the beacon again each time round for a runtime that writes only after a view.
 *
 * Review mode, as a browser runs it: the review shell frames the page, whose own beacon skips in
 * a frame of its own site, and the shell posts the view for it (the shell carries the post); the
 * count goes up. A preview-mode load fetches the same shell and page and posts nothing, so every
 * view counted is one of the posts made here: no page fetch counts, and a review-mode load counts
 * once, not once for the shell and again for the page.
 */
async function metricsChecks(o: {
  api: (method: string, path: string, body?: unknown) => Promise<Response>
  siteUrl: string
  name: string
  page: string
  viewCounts: boolean
  propagationMs: number
  step: (line: string) => void
}) {
  const read = async () => {
    const res = await o.api('GET', `/api/sites/${o.name}/metrics`)
    check(res.ok, `GET /api/sites/${o.name}/metrics: ${res.status} ${await res.clone().text()}`)
    return (await res.json()) as {
      viewCounts: boolean
      totals: { days: { views: number; pushes: number } }
    }
  }
  const first = await read()
  check(first.totals.days.pushes >= 1, `metrics after a publish: ${JSON.stringify(first.totals)}`)
  check(first.viewCounts === o.viewCounts, `metrics viewCounts ${first.viewCounts}`)
  if (!o.viewCounts) {
    o.step('metrics: the publish counted a push (view counts off here, skipped)')
    return
  }
  check(o.page.includes(VIEW_BEACON), 'the page was served without the view beacon')
  const origin = new URL(o.siteUrl).origin
  const beacon = (from: string, fetchSite: string) =>
    fetch(`${origin}/_fling-seen`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: from, 'sec-fetch-site': fetchSite },
    })
  const crossed = await beacon('https://elsewhere.example.test', 'cross-site')
  const crossedText = await crossed.text()
  check(
    crossed.status === 403 && crossedText.includes('cross_origin'),
    `cross-origin beacon: ${crossed.status} ${crossedText.slice(0, 200)}`
  )
  let posts = 0
  /** Load a page with `load` until the count is above `above`; the count then. */
  const countedAbove = async (above: number, load: () => Promise<void>) => {
    const deadline = Date.now() + Math.max(30_000, o.propagationMs)
    let views = 0
    for (;;) {
      await load()
      views = (await read()).totals.days.views
      if (views > above || Date.now() > deadline) break
      await sleep(2000)
    }
    return views
  }
  const post = async (headers: Record<string, string> = {}) => {
    const sent = await fetch(`${origin}/_fling-seen`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin, 'sec-fetch-site': 'same-origin', ...headers },
    })
    await sent.arrayBuffer()
    check(sent.status === 204, `beacon: ${sent.status}`)
    posts++
  }
  const views = await countedAbove(0, () => post())
  check(views >= 1, `views never counted: ${views}`)
  o.step(`metrics: a push for the publish; the page carries the beacon, ${views} view(s) counted`)

  const shellUrl = (mode: string) => `${origin}/_fling/review.html?path=%2F${mode}`
  const framed = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' }
  /** The shell and the page it frames, as a browser loads them. */
  const loadFramed = async (mode: string) => {
    const shell = await get(shellUrl(mode), { 'sec-fetch-dest': 'iframe' })
    check(shell.status === 200, `review shell${mode}: ${shell.status}`)
    check(shell.text.includes(SITE_SEEN_PATH), 'the review shell does not post views')
    const page = await get(`${origin}/`, { ...framed, referer: shellUrl(mode) })
    check(page.text.includes(VIEW_BEACON), `the framed page${mode} has no view beacon`)
  }
  // Preview mode: the shell posts nothing; review mode: one post per page load in the frame.
  await loadFramed('&mode=preview')
  const reviewed = await countedAbove(views, async () => {
    await loadFramed('&mode=preview')
    await loadFramed('')
    await post({ referer: shellUrl(''), 'sec-fetch-dest': 'empty' })
  })
  check(reviewed > views, `a review-mode page load counted no view: ${reviewed}`)
  check(
    reviewed <= posts,
    `${reviewed} views counted for ${posts} posts: a page load counted without its post`
  )
  o.step(`metrics: a review-mode page load counts a view (${reviewed}), a preview-mode one none`)
}

interface CliSite {
  name: string
  url: string
  visibility: string
  access?: string
  shareUrl?: string | null
  currentVersionId?: string | null
}

function siteDir(root: string, label: string, files: Record<string, string>) {
  const dir = join(root, label)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

const page = (title: string, marker: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><h1>${marker}</h1></body></html>\n`

/** A remote MCP tool call as `session`: the tool's result. */
async function mcpTool(
  appOrigin: string,
  session: Session,
  tool: string,
  args: Record<string, unknown>
): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> } | undefined> {
  const res = await fetch(`${appOrigin}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    }),
  })
  check(res.status === 200, `MCP ${tool}: ${res.status} ${await res.clone().text()}`)
  return ((await res.json()) as { result?: Awaited<ReturnType<typeof mcpTool>> }).result
}

interface SentJson {
  id: string
  channel: string
  eventKeys: string[]
  subject: string
  providerId: string | null
  sentAt: string
}

interface NotificationSettingsJson {
  channels: string[]
  muted: boolean
  cells: Record<string, Record<string, string>>
}

/**
 * What each person was sent, on an instance with the dev drain: `take` drains the outbox now
 * (`POST /dev/notify/drain`, which also delivers what is due in the next hour, so nothing waits
 * for a tick or a fold) and returns the messages `GET /api/me/notifications/sent` lists for them
 * that it has not returned before.
 */
interface Mailbox {
  take(session: Session): Promise<SentJson[]>
}

/** The mailbox, or null where there is no dev drain (a deployed instance). */
async function devMailbox(appOrigin: string, sessions: Session[]): Promise<Mailbox | null> {
  const drain = async () => {
    const res = await fetch(`${appOrigin}/dev/notify/drain`, { method: 'POST' })
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) {
      return null
    }
    return (await res.json()) as { sent?: unknown; complete?: boolean }
  }
  const first = await drain()
  if (typeof first?.sent !== 'number') return null
  const sent = async (session: Session) => {
    const res = await fetch(`${appOrigin}/api/me/notifications/sent`, {
      headers: { authorization: `Bearer ${session.apiKey}`, accept: 'application/json' },
    })
    check(res.status === 200, `GET /api/me/notifications/sent as ${session.email}: ${res.status}`)
    return ((await res.json()) as { sent: SentJson[] }).sent
  }
  const seen = new Set<string>()
  for (const session of sessions) for (const m of await sent(session)) seen.add(m.id)
  return {
    async take(session) {
      // A drain stops early when the background tick holds a batch or moved the cursor: again.
      for (let i = 0; i < 10; i++) {
        const result = await drain()
        check(result, 'POST /dev/notify/drain stopped answering')
        if (result.complete) break
        await sleep(500)
      }
      const fresh = (await sent(session)).filter(m => !seen.has(m.id))
      for (const m of fresh) seen.add(m.id)
      return fresh
    },
  }
}

/** One email, about exactly these events (folded, in any order), from this instance. */
function oneEmail(got: SentJson[], keys: string[], instance: string, who: string) {
  const [m] = got
  check(
    got.length === 1 &&
      m?.channel === 'email' &&
      m.providerId &&
      m.eventKeys.length === keys.length &&
      keys.every(k => m.eventKeys.includes(k)) &&
      m.subject.startsWith(`${instance}: `),
    `${who}: want one email about ${keys.join(' + ')}, got ${JSON.stringify(got)}`
  )
}

function noEmail(got: SentJson[], who: string) {
  check(got.length === 0, `${who}: want no email, got ${JSON.stringify(got)}`)
}

export async function runScenario(opts: ScenarioOptions): Promise<void> {
  const log = opts.log ?? (line => console.log(line))
  const step = (line: string) => log(`  ✓ ${line}`)
  const propagationMs = opts.propagationMs ?? 5_000
  const appOrigin = opts.appOrigin.replace(/\/+$/, '')
  const nonce = randomBytes(4).toString('hex')
  const name = `e2e-${nonce}`
  const raceName = `e2e-${nonce}-race`
  const mcpName = `e2e-${nonce}-mcp`
  const sandboxName = `e2e-${nonce}-sandbox`
  const mineName = `e2e-${nonce}-mine`
  const work = mkdtempSync(join(tmpdir(), 'fling-e2e-'))
  const fling = (...args: string[]) =>
    runCli(args, {
      serverUrl: appOrigin,
      apiKey: opts.session.apiKey,
      configDir: join(work, 'cli'),
    })
  /** The CLI, for a step that expects a refusal: its exit and its JSON either way. */
  const flingTry = (...args: string[]) =>
    runCliOutcome(args, {
      serverUrl: appOrigin,
      apiKey: opts.session.apiKey,
      configDir: join(work, 'cli'),
    })
  /** The CLI as someone else, with a config dir of their own. */
  const flingAs =
    (session: Session) =>
    (...args: string[]) =>
      runCli(args, {
        serverUrl: appOrigin,
        apiKey: session.apiKey,
        configDir: join(
          work,
          `cli-${createHash('sha256').update(session.email).digest('hex').slice(0, 8)}`
        ),
      })
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${opts.session.apiKey}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const made: string[] = []

  try {
    // Metadata: the instance describes itself, for this origin.
    const metaRes = await fetch(instanceMetadataUrl(appOrigin))
    check(metaRes.ok, `${instanceMetadataUrl(appOrigin)} answered ${metaRes.status}`)
    const meta: InstanceMetadata = InstanceMetadataSchema.parse(await metaRes.json())
    check(
      meta.appOrigin === appOrigin,
      `metadata appOrigin ${meta.appOrigin}, expected ${appOrigin}`
    )
    step(`instance "${meta.name}": sites at ${meta.siteScheme}://<name>.${meta.sitesDomain}`)
    // Every response names the release the metadata says (Fling-Release), for clients to compare.
    const meRes = await api('GET', '/api/me')
    await meRes.arrayBuffer()
    for (const [what, res] of [
      [INSTANCE_METADATA_PATH, metaRes],
      ['/api/me', meRes],
    ] as const) {
      const header = res.headers.get(RELEASE_HEADER)
      check(
        header === (meta.release ?? null),
        `${what}: ${RELEASE_HEADER} ${header}, the metadata's release ${meta.release}`
      )
    }
    step(`${RELEASE_HEADER}: ${meta.release ?? '(none)'} on every response, as the metadata says`)
    // The Claude Desktop extension, where the Get started page links to it: a zip (an mcpb) or,
    // where none was built (local runs), a 404; never the web UI's index.html under its name.
    const mcpb = await fetch(`${appOrigin}/downloads/fling.mcpb`, { redirect: 'manual' })
    const mcpbBytes = new Uint8Array(await mcpb.arrayBuffer())
    check(
      mcpb.status === 404 ||
        (mcpb.status === 200 && mcpbBytes[0] === 0x50 && mcpbBytes[1] === 0x4b),
      `downloads/fling.mcpb: ${mcpb.status} ${mcpb.headers.get('content-type')}, not a zip`
    )
    step(`Claude Desktop extension: ${mcpb.status === 200 ? 'a zip' : 'none built (404)'}`)

    // The user guide: a deep link into it loads the web app, signed out, on an instance with one
    // that serves its web app (the local Node runtime serves only the API).
    const servesApp = (await (await fetch(`${appOrigin}/`)).text()).includes('<div id="root"')
    if (meta.capabilities.guide === true && servesApp) {
      const guide = await fetch(`${appOrigin}${GUIDE_ROUTE}/start/connect`, { redirect: 'manual' })
      const html = await guide.text()
      check(
        guide.status === 200 && html.includes('<div id="root"'),
        `${GUIDE_ROUTE}/start/connect: ${guide.status}, not the web app`
      )
      step(`the guide: ${GUIDE_ROUTE}/start/connect loads the web app, signed out`)
    }

    const who = (await fling('whoami')) as { email?: string }
    check(who.email === opts.session.email, `whoami: ${JSON.stringify(who)}`)
    step(`signed in as ${who.email}`)

    // Notifications: where the instance has email, the settings answer (nothing is sent here).
    // Where the dev drain exists too, the steps below check what each person is sent.
    let mail: Mailbox | null = null
    if (meta.capabilities.email === true) {
      check(meta.capabilities.notifications === true, 'email without the notifications capability')
      const settings = await api('GET', '/api/me/notifications')
      const body = (await settings.json()) as NotificationSettingsJson
      check(
        settings.status === 200 && body.channels.includes('email') && body.cells,
        `GET /api/me/notifications: ${settings.status} ${JSON.stringify(body)}`
      )
      const people = [opts.session, opts.member, opts.admin, opts.outsider].filter(
        (s): s is Session => s !== undefined
      )
      mail = await devMailbox(appOrigin, people)
      step(
        `notifications: settings answer; ${mail ? 'the dev drain is here, so mail is checked' : 'no dev drain, so nothing is sent or checked'}`
      )
    } else {
      step('notifications: no email on this instance (skipped)')
    }

    // Slack's events: through the instance's own host to the API, where only a signed request is
    // read. The URL check is what Slack sends when an admin sets the app's request URL.
    if (meta.capabilities.slackUnfurls === true && opts.slackSigningSecret) {
      const url = `${appOrigin}${SLACK_EVENTS_PATH}`
      const body = JSON.stringify({ type: 'url_verification', challenge: nonce })
      const unsigned = await fetch(url, { method: 'POST', body })
      check(unsigned.status === 401, `POST ${SLACK_EVENTS_PATH} unsigned: ${unsigned.status}`)
      const ts = String(Math.floor(Date.now() / 1000))
      const sig = `v0=${createHmac('sha256', opts.slackSigningSecret).update(`v0:${ts}:${body}`).digest('hex')}`
      const signed = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': ts,
          'x-slack-signature': sig,
        },
        body,
      })
      const answer = (await signed.json().catch(() => null)) as { challenge?: string } | null
      check(
        signed.status === 200 && answer?.challenge === nonce,
        `POST ${SLACK_EVENTS_PATH} signed: ${signed.status} ${JSON.stringify(answer)}`
      )
      step(
        `Slack events: ${SLACK_EVENTS_PATH} refuses an unsigned request, answers Slack's URL check`
      )
    } else {
      step('Slack events: no Slack app on this instance (skipped)')
    }

    // Deploy (the CLI: manifest, presigned uploads, finalize, readiness wait) and view.
    const v1 = siteDir(work, 'v1', {
      'index.html': page('v1', `v1 ${nonce}`),
      'docs/index.html': page('docs', `docs ${nonce}`),
      'style.css': 'h1 { color: rebeccapurple }\n',
    })
    // Access levels: a new site says who can open it (`--access`); older instances, `--public`.
    const levels = meta.capabilities.accessLevels === true
    const deployedAt = Date.now()
    const first = (await fling(
      'deploy',
      v1,
      '--name',
      name,
      ...(levels ? ['--access', 'public'] : ['--public'])
    )) as {
      status: string
      ready: boolean
      site: CliSite
    }
    made.push(name)
    check(first.status === 'live', `first deploy: ${JSON.stringify(first)}`)
    check(first.ready, 'the CLI gave up waiting for the new site to be routed')
    const siteUrl = first.site.url
    const v1Id = first.site.currentVersionId
    check(v1Id, 'deploy returned no currentVersionId')
    const home = await get(siteUrl)
    check(
      home.status === 200 && home.text.includes(`v1 ${nonce}`),
      `view ${siteUrl}: ${home.status}`
    )
    check(
      (home.headers.get('content-type') ?? '').startsWith('text/html'),
      `content-type ${home.headers.get('content-type')}`
    )
    step(`deployed ${name} and viewed it at ${siteUrl}`)
    if (meta.capabilities.metrics === true) {
      await metricsChecks({
        api,
        siteUrl,
        name,
        page: home.text,
        viewCounts: meta.capabilities.viewCounts === true,
        propagationMs,
        step,
      })
    } else {
      step('metrics: not on this instance (skipped)')
    }
    // Review mode iframes sites from the app origin: nothing on the way may forbid framing them.
    const csp = home.headers.get('content-security-policy') ?? ''
    check(
      !home.headers.get('x-frame-options') && !/frame-ancestors/i.test(csp),
      `site responses refuse framing: x-frame-options ${home.headers.get('x-frame-options')}, csp ${csp}`
    )
    // The review shell review mode frames, on the site's own origin: served, filled in, frameable.
    const shell = await get(`${siteUrl}_fling/review.html?path=%2F`)
    const shellCsp = shell.headers.get('content-security-policy') ?? ''
    check(
      shell.status === 200 &&
        /text\/html/.test(shell.headers.get('content-type') ?? '') &&
        shell.text.includes(`content="${meta.appOrigin}"`) &&
        !shell.headers.get('x-frame-options') &&
        !/frame-ancestors/i.test(shellCsp),
      `review shell: ${shell.status} ${shell.headers.get('content-type')}, x-frame-options ${shell.headers.get('x-frame-options')}, csp ${shellCsp}`
    )
    step('review shell served on the site host, frameable')
    // Sites are not indexed: every sites host's robots.txt is Fling's.
    const robots = await get(`${siteUrl}robots.txt`)
    check(
      robots.status === 200 && /^Disallow: \/$/m.test(robots.text),
      `robots.txt: ${robots.status} ${robots.text.slice(0, 80)}`
    )
    step('robots.txt on the site host disallows everything')
    // Which version the host serves, as the preview shell asks before it draws a thumbnail: an
    // answer the edge makes itself, so its header reaches the browser on every platform.
    const servedNow = await get(`${siteUrl}_fling-version`)
    check(
      servedNow.status === 204 &&
        servedNow.headers.get('x-fling-version') === v1Id &&
        servedNow.headers.get('cache-control') === 'no-store',
      `/_fling-version: ${servedNow.status}, x-fling-version ${servedNow.headers.get('x-fling-version')} (current ${v1Id}), cache-control ${servedNow.headers.get('cache-control')}`
    )
    step('/_fling-version says the current version')
    // Arrival, which the sites' 404 page asks at the root of a host the edge doesn't know yet: a
    // site just published is arriving for 30 s; a name with no site never is, and its host's
    // /_fling-version is the 404 the page tells it by.
    const arrival = await (await api('GET', `/api/sites/${name}/arrival`)).json()
    if (Date.now() - deployedAt < 25_000) {
      check(arrival.arriving === true, `arrival of ${name}: ${JSON.stringify(arrival)}`)
    }
    const nowhere = `no-site-${nonce}`
    const none = await (await api('GET', `/api/sites/${nowhere}/arrival`)).json()
    check(none.arriving === false, `arrival of ${nowhere}: ${JSON.stringify(none)}`)
    const unknown = await get(`${siteUrl.replace(`//${name}.`, `//${nowhere}.`)}_fling-version`)
    check(unknown.status === 404, `/_fling-version on a host with no site: ${unknown.status}`)
    step('arrival: a site just published is arriving, a missing one is not, its host 404s')

    const css = await get(`${siteUrl}style.css`)
    check(css.status === 200 && css.text.includes('rebeccapurple'), `style.css: ${css.status}`)
    const docs = await get(`${siteUrl}docs`)
    check(
      docs.status === 301 && docs.location === '/docs/',
      `/docs: ${docs.status} ${docs.location}`
    )
    const missing = await get(`${siteUrl}nope.html`)
    check(missing.status === 404, `missing file: ${missing.status}`)
    const dotfile = await get(`${siteUrl}.env`)
    check(dotfile.status === 404, `dotfile: ${dotfile.status}`)
    step('files, trailing-slash redirect, 404 for missing files and dotfiles')

    // A second version, then roll back to the first.
    const v2 = siteDir(work, 'v2', { 'index.html': page('v2', `v2 ${nonce}`) })
    // A re-deploy keeps the site's access: v2 is served to anyone, as v1 was.
    const second = (await fling('deploy', v2, '--name', name, ...(levels ? [] : ['--public']))) as {
      status: string
      site: CliSite
    }
    check(second.status === 'live', `second deploy: ${JSON.stringify(second)}`)
    await eventually('v2 served', siteUrl, r => r.text.includes(`v2 ${nonce}`), {
      timeoutMs: propagationMs,
    })
    const v2Id = second.site.currentVersionId
    await eventually(
      '/_fling-version says v2',
      `${siteUrl}_fling-version`,
      r => r.status === 204 && !!v2Id && r.headers.get('x-fling-version') === v2Id,
      { timeoutMs: propagationMs }
    )
    step('deployed v2, and /_fling-version says so')

    const versions = (await fling('versions', name)) as {
      versions: { id: string; publishedBy?: string }[]
    }
    check(
      versions.versions.length === 2 &&
        versions.versions.every(v => v.publishedBy === opts.session.email),
      `versions: ${JSON.stringify(versions)}`
    )
    step('versions record who published them')
    await fling('rollback', name, v1Id)
    await eventually('rollback served', siteUrl, r => r.text.includes(`v1 ${nonce}`), {
      timeoutMs: propagationMs,
    })
    step('rolled back to v1')

    // Private: anonymous visitors are sent to sign in; members (with the site cookie) see it.
    if (levels) await fling('access', name, '--members')
    else await fling('visibility', name, 'private')
    const loginPrefix = `${appOrigin}/auth/login?return=`
    const redirect = await eventually(
      'private redirect',
      `${siteUrl}docs/?q=1`,
      r => r.status === 302 && (r.location ?? '').startsWith(loginPrefix),
      { timeoutMs: propagationMs }
    )
    const back = decodeURIComponent((redirect.location ?? '').slice(loginPrefix.length))
    check(back === `${siteUrl}docs/?q=1`, `sign-in return URL ${back}`)
    if (opts.session.siteCookie) {
      const member = await get(siteUrl, { cookie: opts.session.siteCookie })
      check(
        member.status === 200 && member.text.includes(`v1 ${nonce}`),
        `member view: ${member.status}`
      )
      step('private: anonymous → sign-in redirect, member with the site cookie → served')
    } else {
      step('private: anonymous → sign-in redirect (no site cookie with this sign-in)')
    }

    // A share link serves the private site to anyone.
    const shared = (await fling('share', name)) as { shareUrl?: string; ready?: boolean }
    check(shared.shareUrl, `share: ${JSON.stringify(shared)}`)
    const viaShare = await get(shared.shareUrl)
    check(
      viaShare.status === 200 && viaShare.text.includes(`v1 ${nonce}`),
      `share link ${shared.shareUrl}: ${viaShare.status}`
    )
    step(`share link ${shared.shareUrl} serves it without signing in`)
    // A share host's address is its secret: what the edge answers there sends no Referer on, and
    // a site host's keeps the browser's default. Both say noindex.
    const shareAnswer = await get(new URL('docs', shared.shareUrl).href)
    check(
      shareAnswer.status === 301 &&
        shareAnswer.headers.get('referrer-policy') === 'no-referrer' &&
        shareAnswer.headers.get('x-robots-tag') === 'noindex',
      `share host ${shareAnswer.status}: referrer-policy ${shareAnswer.headers.get('referrer-policy')}, x-robots-tag ${shareAnswer.headers.get('x-robots-tag')}`
    )
    check(
      !redirect.headers.get('referrer-policy') &&
        redirect.headers.get('x-robots-tag') === 'noindex',
      `site host redirect: referrer-policy ${redirect.headers.get('referrer-policy')}, x-robots-tag ${redirect.headers.get('x-robots-tag')}`
    )
    step('share host answers say no-referrer, site host answers keep the default; both noindex')

    // A new site with no access asked for gets the instance's default: only its owner, unless the
    // instance opens new sites to everyone signed in.
    if (levels) {
      made.push(mineName)
      await defaultAccessStep({
        appOrigin,
        meta,
        name: mineName,
        work,
        nonce,
        fling,
        opts,
        step,
        propagationMs,
      })
    } else {
      step('access levels: not on this instance (skipped)')
    }

    // Comments (review mode's data): the owner through the CLI, a member through the API, the
    // remote MCP tools; anonymous callers refused. Only where the instance has them.
    if (meta.capabilities.comments === true) {
      await commentsStep({ appOrigin, name, v1Id, fling, opts, step, mail, instance: meta.name })
    } else {
      step('comments: turned off on this instance (skipped)')
    }

    // Forms (structured feedback on the review page): a site deployed with fling.forms.json, its
    // responses answered, refused, kept private to their authors and exported, and the config
    // pulled back. Only where the instance has them.
    if (meta.capabilities.forms === true) {
      await formsStep({
        appOrigin,
        name: `e2e-${nonce}-forms`,
        nonce,
        work,
        levels,
        fling,
        made,
        opts,
        step,
        mail,
        instance: meta.name,
      })
    } else {
      step('forms: not on this instance (skipped)')
    }

    // Live rooms (review mode's realtime): two people in the site's room. Only where the instance
    // has them.
    if (meta.capabilities.live === true) {
      await liveStep({ appOrigin, name, opts, step })
    } else {
      step('live rooms: turned off on this instance (skipped)')
    }

    // Admins: the users list, and acting as the owner (who isn't an admin) through impersonation.
    if (opts.admin) {
      await adminStep({ appOrigin, name, opts, step })
    } else {
      step('admin: no admin session (skipped)')
    }

    // Audiences: the owner limits the private site to the member; the site pass lets them in.
    if (meta.capabilities.audiences === true) {
      await audienceStep({
        appOrigin,
        name,
        siteUrl,
        shareUrl: shared.shareUrl,
        marker: `v1 ${nonce}`,
        comments: meta.capabilities.comments === true,
        fling,
        opts,
        step,
        propagationMs,
        mail,
        instance: meta.name,
      })
    } else {
      step('audiences: not on this instance (skipped)')
    }

    // Groups: a list of people the member owns, used by the owner in the site's audience.
    if (meta.capabilities.audiences === true && meta.capabilities.groups === true) {
      await groupStep({
        appOrigin,
        name,
        nonce,
        siteUrl,
        comments: meta.capabilities.comments === true,
        fling,
        flingAs,
        opts,
        step,
        mail,
        instance: meta.name,
      })
    } else {
      step('groups: not on this instance (skipped)')
    }

    // Owners and publishers: the member publishes the owner's site, then co-owns it for a while.
    if (meta.capabilities.siteRoles === true) {
      await rolesStep({
        appOrigin,
        name,
        nonce,
        work,
        groups: meta.capabilities.groups === true,
        fling,
        flingAs,
        opts,
        step,
        mail,
        instance: meta.name,
      })
    } else {
      step('owners and publishers: not on this instance (skipped)')
    }

    // Path publish: a publisher replaces one folder of a site and the rest stays served.
    if (meta.capabilities.pathPublish === true) {
      await pathPublishStep({
        name: `e2e-${nonce}-path`,
        nonce,
        work,
        levels,
        roles: meta.capabilities.siteRoles === true,
        paths: meta.capabilities.paths === true,
        markdown: meta.capabilities.markdown === true,
        fling,
        flingAs,
        made,
        opts,
        step,
        propagationMs,
      })
    } else {
      step('path publish: not on this instance (skipped)')
    }

    // Thumbnails: owners and publishers keep a PNG of the home page; whoever views the site reads it.
    if (meta.capabilities.thumbnails === true) {
      await thumbnailStep({
        appOrigin,
        name: `e2e-${nonce}-thumb`,
        work: work,
        nonce,
        levels,
        roles: meta.capabilities.siteRoles === true,
        audiences: meta.capabilities.audiences === true,
        fling,
        made,
        opts,
        step,
      })
    } else {
      step('thumbnails: not on this instance (skipped)')
    }

    // Pull: whoever can open a site downloads it; a deploy of the folder publishes on the version
    // pulled, sends only what changed, and is refused once someone else has published.
    if (meta.capabilities.pull === true) {
      await pullStep({
        appOrigin,
        name: `e2e-${nonce}-pull`,
        nonce,
        work,
        levels,
        fling,
        flingAs,
        made,
        opts,
        step,
        propagationMs,
      })
    } else {
      step('pull: not on this instance (skipped)')
    }

    // Suggested edits: a member suggests changes to an html site's blocks; the owner rejects one,
    // takes the rest in by pull and deploy, and one more with Publish accepted.
    if (meta.capabilities.suggestEdits === true && meta.capabilities.pull === true) {
      await suggestStep({
        appOrigin,
        name: `e2e-${nonce}-suggest`,
        nonce,
        work,
        levels,
        live: meta.capabilities.live === true,
        fling,
        made,
        opts,
        step,
        propagationMs,
      })
    } else {
      step('suggestions: not on this instance (skipped)')
    }

    // Webhooks: a site's webhook hears, signed, of a Path going live, a form response on it and a
    // suggestion taken in there. Only where the runtime lets webhooks call this machine.
    if (
      meta.capabilities.webhooks === true &&
      meta.capabilities.pathPublish === true &&
      meta.capabilities.forms === true &&
      opts.webhookReceiver &&
      opts.session.cookie
    ) {
      await webhooksStep({
        appOrigin,
        name: `e2e-${nonce}-hook`,
        nonce,
        work,
        levels,
        suggestions: meta.capabilities.suggestEdits === true,
        fling,
        made,
        opts,
        step,
      })
    } else {
      step('webhooks: not on this instance, or no receiver it may call (skipped)')
    }

    // Invitations: an outsider shared with signs in by the emailed link and reviews as a guest;
    // an admin revokes them and invites another outsider as a member. Only where the instance has
    // them and the dev mailbox (`/dev/mail`) shows the links, with an admin's browser session.
    if (meta.capabilities.invites === true && mail && opts.admin?.cookie) {
      await invitationStep({
        appOrigin,
        nonce,
        work,
        fling,
        flingAs,
        made,
        opts,
        step,
        comments: meta.capabilities.comments === true,
        propagationMs,
      })
    } else {
      step('invitations: off, or no dev mailbox or admin session (skipped)')
    }

    // Site servers: a site's own backend at /api/*, published, called, logged and rolled back.
    // Only where the instance runs them (the `servers` capability).
    if (meta.capabilities.servers === true) {
      await serversStep({
        appOrigin,
        nonce,
        work,
        meta,
        fling,
        flingTry,
        made,
        opts,
        step,
        propagationMs,
      })
      if (meta.capabilities.siteData === true && meta.capabilities.siteFiles === true) {
        await siteDataStep({
          appOrigin,
          nonce,
          work,
          fling,
          made,
          opts,
          step,
          propagationMs,
          realtime: meta.capabilities.siteRealtime === true,
        })
      } else {
        step('site data: not on this instance (the siteData capability is off; skipped)')
      }
    } else {
      step('site servers: not on this instance (the servers capability is off; skipped)')
    }

    // Soft delete: a deleted site and a deleted Path are kept, and an admin's session restores
    // them, then deletes them for good. Only where deletes are recoverable (SITE_DELETE is not
    // `hard`) and with an admin's browser session: without one nothing could clean up what it
    // keeps.
    if (meta.capabilities.recoverableDeletes === true && opts.admin?.cookie) {
      await softDeleteStep({
        appOrigin,
        nonce,
        work,
        levels,
        paths: meta.capabilities.pathPublish === true && meta.capabilities.paths === true,
        comments: meta.capabilities.comments === true,
        fling,
        flingTry,
        opts,
        step,
        log,
        propagationMs,
      })
    } else {
      step('soft delete: deletes are not recoverable here, or no admin browser session (skipped)')
    }

    // Conditional writes under a race: concurrent first deploys of one fresh name. Each creates
    // the name claim, the site and its index item in one conditional transaction; exactly one
    // wins, the others' conditions fail (rolled back) and they find the winner's site.
    const content = page('race', `race ${nonce}`)
    const manifest = {
      files: [
        {
          path: 'index.html',
          sha256: createHash('sha256').update(content).digest('hex'),
          size: Buffer.byteLength(content),
          contentType: 'text/html; charset=utf-8',
        },
      ],
    }
    made.push(raceName)
    const raced = await Promise.all(
      Array.from({ length: 4 }, () =>
        api('POST', `/api/sites/${raceName}/deploys`, { manifest, visibility: 'public' })
      )
    )
    const statuses = raced.map(r => r.status)
    check(
      statuses.every(s => s === 200 || s === 201),
      `concurrent deploys: ${statuses.join(', ')}`
    )
    const versionIds = new Set(
      await Promise.all(raced.map(async r => ((await r.json()) as { versionId: string }).versionId))
    )
    check(versionIds.size === 1, `concurrent deploys disagree: ${[...versionIds].join(', ')}`)
    // Finish it with the CLI (same content, so the same version): live, and listed once.
    const raceDir = siteDir(work, 'race', { 'index.html': content })
    const raceDeploy = (await fling('deploy', raceDir, '--name', raceName, '--public')) as {
      site: CliSite
    }
    const viaRace = await get(raceDeploy.site.url)
    check(viaRace.text.includes(`race ${nonce}`), `view ${raceDeploy.site.url}: ${viaRace.status}`)
    const listed = (await (await api('GET', '/api/sites')).json()) as {
      sites: { name: string }[]
    }
    const matches = listed.sites.filter(s => s.name === raceName)
    check(matches.length === 1, `${raceName} is listed ${matches.length} times`)
    step('conditional writes: 4 concurrent first deploys of one name → one site')

    // `fling ls` lists the last updated first; `--sort name` lists A–Z.
    const lsSites = async (...args: string[]) =>
      ((await fling('ls', ...args)) as { sites: { name: string; updatedAt: string }[] }).sites
    const byUpdated = await lsSites()
    check(
      byUpdated.every((s, i) => i === 0 || byUpdated[i - 1].updatedAt >= s.updatedAt),
      `fling ls is not last updated first: ${byUpdated.map(s => s.name).join(', ')}`
    )
    const byName = (await lsSites('--sort', 'name')).map(s => s.name)
    check(
      byName.every((n, i) => i === 0 || byName[i - 1] <= n),
      `fling ls --sort name is not A–Z: ${byName.join(', ')}`
    )
    // `--limit` lists one page and the cursor for the next; two pages are the list's first four.
    const lsPage = async (...args: string[]) =>
      (await fling('ls', '--sort', 'name', '--limit', '2', ...args)) as {
        sites: { name: string }[]
        cursor: string | null
      }
    const firstPage = await lsPage()
    const secondPage = firstPage.cursor ? await lsPage('--after', firstPage.cursor) : { sites: [] }
    const paged = [...firstPage.sites, ...secondPage.sites].map(s => s.name)
    check(
      firstPage.sites.length === Math.min(2, byName.length) &&
        (firstPage.cursor !== null) === byName.length > 2 &&
        paged.join() === byName.slice(0, 4).join(),
      `fling ls --limit 2 pages ${paged.join(', ')}, not ${byName.slice(0, 4).join(', ')}`
    )
    step('fling ls: last updated first, --sort name A–Z, --limit pages with --after')

    // The remote MCP connector publishes inline content.
    const mcp = await fetch(`${appOrigin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.session.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'fling_publish',
          arguments: {
            name: mcpName,
            ...(levels ? { access: 'public' } : { public: true }),
            files: [{ path: 'index.html', content: page('mcp', `mcp ${nonce}`) }],
          },
        },
      }),
    })
    made.push(mcpName)
    check(mcp.status === 200, `MCP publish: ${mcp.status} ${await mcp.clone().text()}`)
    const result = (
      (await mcp.json()) as {
        result?: { isError?: boolean; structuredContent?: { url?: string; status?: string } }
      }
    ).result
    check(
      result && !result.isError && result.structuredContent?.url,
      `MCP publish: ${JSON.stringify(result)}`
    )
    const mcpUrl = result.structuredContent.url
    const viaMcp = await get(mcpUrl)
    check(
      viaMcp.status === 200 && viaMcp.text.includes(`mcp ${nonce}`),
      `view ${mcpUrl}: ${viaMcp.status}`
    )
    step(`MCP publish → ${mcpUrl}`)

    // Sandbox upload: what Claude's code-execution sandbox does with the script fling_upload_begin
    // returns (the zip, PUT in parts to the signed URL), then finish as the user.
    if (meta.capabilities.sandboxUpload) {
      const begun = await api('POST', `/api/sites/${sandboxName}/uploads`, { access: 'public' })
      check(
        begun.status === 200,
        `sandbox upload begin: ${begun.status} ${await begun.clone().text()}`
      )
      const { uploadId, script, host } = (await begun.json()) as {
        uploadId: string
        script: string
        host: string
      }
      const archiveUrl = script.match(/^URL = "(.*)"$/m)?.[1]
      check(
        archiveUrl && new URL(archiveUrl).host === host && new URL(archiveUrl).origin === appOrigin,
        `sandbox upload URL ${archiveUrl} is not on ${appOrigin}`
      )
      const zip = zipSync({
        'site/index.html': new TextEncoder().encode(page('sandbox', `sandbox ${nonce}`)),
      })
      const half = Math.ceil(zip.length / 2)
      for (const [n, part] of [zip.slice(0, half), zip.slice(half)].entries()) {
        const put = await fetch(`${archiveUrl}&part=${n}&of=2`, {
          method: 'PUT',
          body: part as Uint8Array<ArrayBuffer>,
          headers: { 'content-type': 'application/zip' },
        })
        check(put.status === 200, `sandbox upload part ${n}: ${put.status}`)
      }
      const unsigned = await fetch(`${appOrigin}/api/uploads/${uploadId}/archive?part=0&of=1`, {
        method: 'PUT',
        body: zip as Uint8Array<ArrayBuffer>,
      })
      check(unsigned.status === 403, `an unsigned archive part: ${unsigned.status}, expected 403`)
      const finished = await api('POST', `/api/uploads/${uploadId}/finish`, {})
      made.push(sandboxName)
      check(
        finished.status === 200,
        `sandbox upload finish: ${finished.status} ${await finished.clone().text()}`
      )
      const done = (await finished.json()) as { kind: string; site?: { url: string } }
      check(
        done.kind === 'published' && done.site,
        `sandbox upload finish: ${JSON.stringify(done)}`
      )
      const viaSandbox = await get(done.site.url)
      check(
        viaSandbox.status === 200 && viaSandbox.text.includes(`sandbox ${nonce}`),
        `view ${done.site.url}: ${viaSandbox.status}`
      )
      step(`sandbox upload: a zip in 2 signed parts on ${host}, published → ${done.site.url}`)
    } else {
      step('sandbox upload: not on this instance (skipped)')
    }
  } finally {
    for (const site of made) {
      await fling('rm', site, '--yes').catch(err => log(`  ! could not remove ${site}: ${err}`))
    }
    rmSync(work, { recursive: true, force: true })
  }
  step(`removed ${made.join(', ')}`)

  // The archive policy, last: it moves the instance's clock on for good, so it runs once
  // everything else is done and only its own sites are live.
  await archivePolicyStep({ appOrigin, nonce, opts, step, log, propagationMs })
}

interface CommentJson {
  id: string
  parentId: string | null
  path: string
  versionId: string | null
  resolvedAt: string | null
  canDelete: boolean
  canEdit?: boolean
  body: string
  updatedAt?: string
  author: { kind: string; email?: string }
  reactions?: { emoji: string; count: number; mine: boolean; by: string[] }[]
}

async function commentsStep(ctx: {
  appOrigin: string
  name: string
  v1Id: string
  fling: (...args: string[]) => Promise<unknown>
  opts: ScenarioOptions
  step: (line: string) => void
  mail: Mailbox | null
  instance: string
}) {
  const { appOrigin, name, v1Id, fling, opts, step, mail } = ctx
  const call = (session: Session | null, method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}/api/sites/${name}/comments${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(session ? { authorization: `Bearer ${session.apiKey}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  const thread = (await fling(
    'comment',
    name,
    'The heading is too big',
    '--path',
    'docs/index.html'
  )) as CommentJson
  check(
    thread.path === '/docs/' && thread.versionId === v1Id && thread.parentId === null,
    `fling comment: ${JSON.stringify(thread)}`
  )
  step(`comment on ${name} /docs/ (on version ${v1Id})`)

  const edited = (await fling(
    'comment',
    name,
    'The heading is far too big',
    '--edit',
    thread.id
  )) as CommentJson
  check(
    edited.id === thread.id &&
      edited.body === 'The heading is far too big' &&
      edited.updatedAt !== undefined &&
      edited.canEdit === true,
    `fling comment --edit: ${JSON.stringify(edited)}`
  )
  step('the owner edits their comment (CLI): marked edited')

  const eyes = (await fling('react', name, thread.id, 'eyes')) as CommentJson
  const again = (await fling('react', name, thread.id, '👀')) as CommentJson
  check(
    JSON.stringify(eyes.reactions) ===
      JSON.stringify([{ emoji: '👀', count: 1, mine: true, by: [opts.session.email] }]) &&
      JSON.stringify(again.reactions) === JSON.stringify(eyes.reactions),
    `fling react: ${JSON.stringify(again.reactions)}`
  )
  const unknownReaction = await call(opts.session, 'PUT', `/${thread.id}/reactions/pizza`)
  check(unknownReaction.status === 400, `an unknown reaction: ${unknownReaction.status}`)
  step('the owner reacts 👀 (CLI), twice is once; an unknown emoji is a 400')

  const anonymous = await call(null, 'GET', '')
  check(anonymous.status === 401, `anonymous comments list: ${anonymous.status}`)

  // A thread pinned to text selected in the page keeps its area and quote.
  const anchor = { x: 10, y: 20, selector: 'h1', ex: 0, ey: 0, ew: 80, eh: 100, quote: 'Docs' }
  const pinned = await call(opts.session, 'POST', '', { body: 'Rename', path: '/docs/', anchor })
  check(pinned.status === 201, `comment pinned to text: ${pinned.status}`)
  const pinnedId = ((await pinned.json()) as CommentJson).id
  const reread = (await (await call(opts.session, 'GET', '?path=/docs/')).json()) as {
    comments: (CommentJson & { anchor: unknown })[]
  }
  const stored = reread.comments.find(c => c.id === pinnedId)?.anchor
  const sorted = (o: unknown) => JSON.stringify(Object.entries(o ?? {}).sort())
  check(sorted(stored) === sorted(anchor), `pinned anchor: ${JSON.stringify(stored)}`)
  const unpinned = await call(opts.session, 'DELETE', `/${pinnedId}`)
  check(unpinned.status === 204, `deleting the pinned comment: ${unpinned.status}`)
  step('a thread pinned to selected text keeps its quote and area')

  // The author moves and resizes a box they drew; nobody else may, and a move is no edit.
  const drawn = { x: 5, y: 5, docX: 40, docY: 60, docW: 120, docH: 80 }
  const boxed = await call(opts.session, 'POST', '', {
    body: 'This box',
    path: '/docs/',
    anchor: drawn,
  })
  check(boxed.status === 201, `comment pinned to a box: ${boxed.status}`)
  const boxedId = ((await boxed.json()) as CommentJson).id
  const movedTo = { ...drawn, docX: 90, docY: 140, docW: 60 }
  const moved = await call(opts.session, 'PATCH', `/${boxedId}`, { anchor: movedTo })
  const movedBody = (await moved.json()) as CommentJson & { anchor: unknown }
  check(
    moved.status === 200 &&
      sorted(movedBody.anchor) === sorted(movedTo) &&
      movedBody.updatedAt === undefined,
    `moving the pin: ${moved.status} ${JSON.stringify(movedBody)}`
  )
  if (opts.member) {
    const notTheirPin = await call(opts.member, 'PATCH', `/${boxedId}`, { anchor: drawn })
    check(notTheirPin.status === 403, `member moving the owner's pin: ${notTheirPin.status}`)
  }
  const unboxed = await call(opts.session, 'DELETE', `/${boxedId}`)
  check(unboxed.status === 204, `deleting the boxed comment: ${unboxed.status}`)
  step(
    `the owner moves and resizes their box (not marked edited)${opts.member ? '; the member may not move it' : ''}`
  )

  let replyId: string | null = null
  if (opts.member) {
    const listed = await call(opts.member, 'GET', '?path=/docs/')
    check(listed.status === 200, `member comments list: ${listed.status}`)
    const view = (await listed.json()) as {
      comments: CommentJson[]
      can: { create: boolean; resolve: boolean; deleteAny: boolean }
    }
    check(
      view.comments.length === 1 &&
        view.comments[0]?.id === thread.id &&
        !view.comments[0]?.canDelete &&
        !view.comments[0]?.canEdit,
      `member's view: ${JSON.stringify(view.comments)}`
    )
    check(
      view.can.create && view.can.resolve && !view.can.deleteAny,
      `member may: ${JSON.stringify(view.can)}`
    )
    const replied = await call(opts.member, 'POST', '', { body: 'Agreed', parentId: thread.id })
    check(replied.status === 201, `member reply: ${replied.status}`)
    const reply = (await replied.json()) as CommentJson
    replyId = reply.id
    check(
      reply.author.email === opts.member.email && reply.path === '/docs/',
      `member reply: ${JSON.stringify(reply)}`
    )
    const refused = await call(opts.member, 'DELETE', `/${thread.id}`)
    check(refused.status === 403, `member deleting the owner's comment: ${refused.status}`)
    const notTheirs = await call(opts.member, 'PATCH', `/${thread.id}`, { body: 'Mine now' })
    check(notTheirs.status === 403, `member editing the owner's comment: ${notTheirs.status}`)
    const ownReply = await call(opts.member, 'PATCH', `/${reply.id}`, { body: 'Agreed, too big' })
    check(ownReply.status === 200, `member editing their reply: ${ownReply.status}`)
    step(
      "member: reads, replies, edits their reply, may not edit or delete the owner's comment; anonymous: 401"
    )

    const reaction = `/${thread.id}/reactions/${encodeURIComponent('👀')}`
    const joined = await call(opts.member, 'PUT', reaction)
    const joinedBody = (await joined.json()) as CommentJson
    check(
      joined.status === 200 &&
        joinedBody.reactions?.[0]?.count === 2 &&
        joinedBody.reactions[0].mine &&
        joinedBody.reactions[0].by.includes(opts.member.email),
      `member reacts: ${joined.status} ${JSON.stringify(joinedBody.reactions)}`
    )
    const left = await call(opts.member, 'DELETE', reaction)
    const leftBody = (await left.json()) as CommentJson
    check(
      left.status === 200 && leftBody.reactions?.[0]?.count === 1 && !leftBody.reactions[0].mine,
      `member takes their reaction back: ${left.status} ${JSON.stringify(leftBody.reactions)}`
    )
    step("member: reacts 👀 beside the owner's, then takes it back")

    if (mail) {
      // A burst: the member's reply above and two threads of theirs fold into one email to the
      // owner; the owner's reply in the member's thread reaches the member. Neither hears of
      // their own comments, and the owner of a thread they replied in gets the reply only.
      const threads: string[] = []
      for (const body of ['The footer is cut off', 'Typo in the second paragraph']) {
        const made = await call(opts.member, 'POST', '', { body, path: '/docs/' })
        check(made.status === 201, `member starts a thread: ${made.status}`)
        threads.push(((await made.json()) as CommentJson).id)
      }
      const answered = await call(opts.session, 'POST', '', {
        body: 'Fixed',
        parentId: threads[0],
      })
      check(answered.status === 201, `owner replies in the member's thread: ${answered.status}`)
      oneEmail(
        await mail.take(opts.session),
        ['comment.reply', 'comment.created'],
        ctx.instance,
        'owner, after a reply and two threads'
      )
      oneEmail(await mail.take(opts.member), ['comment.reply'], ctx.instance, 'member')
      for (const id of threads) {
        const gone = await call(opts.session, 'DELETE', `/${id}`)
        check(gone.status === 204, `owner deletes the member's thread: ${gone.status}`)
      }
      step(
        "mail: a reply and two new threads → one email to the owner; a reply in the member's thread → one to the member; none to the actors"
      )
    }

    // Mentions: the member is one of the site's people (they replied) and can see it, so the
    // owner's mention reaches them; an address outside the email policy stays plain text.
    const outsider = 'outsider@fling-e2e.invalid'
    const people = await fetch(`${appOrigin}/api/sites/${name}/people`, {
      headers: { accept: 'application/json', authorization: `Bearer ${opts.member.apiKey}` },
    })
    check(people.status === 200, `member lists who to mention: ${people.status}`)
    const suggested = ((await people.json()) as { people: { email: string }[] }).people.map(
      p => p.email
    )
    check(
      suggested.includes(opts.member.email) &&
        suggested.includes(opts.session.email) &&
        !suggested.includes(outsider),
      `people to mention: ${JSON.stringify(suggested)}`
    )
    const mentioning = await call(opts.session, 'POST', '', {
      body: `@${opts.member.email} can you check the footer? (cc @${outsider})`,
      path: '/docs/',
    })
    check(mentioning.status === 201, `owner mentions the member: ${mentioning.status}`)
    const mention = (await mentioning.json()) as CommentJson & { mentionsIgnored?: string[] }
    check(
      JSON.stringify(mention.mentionsIgnored) === JSON.stringify([outsider]),
      `mentionsIgnored: ${JSON.stringify(mention.mentionsIgnored)}`
    )
    if (mail) {
      oneEmail(await mail.take(opts.member), ['comment.mention'], ctx.instance, 'mentioned member')
    }
    const unmentioned = await call(opts.session, 'DELETE', `/${mention.id}`)
    check(unmentioned.status === 204, `deleting the mention: ${unmentioned.status}`)
    step(
      `mentions: the member is suggested and${mail ? ' emailed' : ''} when mentioned; an outsider is ignored`
    )
  } else {
    step('anonymous: 401 (no second user, so no member checks)')
  }

  await fling('resolve', name, thread.id)
  const all = (await fling('comments', name, '--all')) as { comments: CommentJson[] }
  const resolved = all.comments.find(c => c.id === thread.id)
  check(resolved?.resolvedAt, `resolved thread: ${JSON.stringify(resolved)}`)
  check(
    all.comments.length === (replyId ? 2 : 1),
    `comments after the reply: ${all.comments.length}`
  )

  // The remote MCP connector has the tools on this instance too.
  const mcp = await fetch(`${appOrigin}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${opts.session.apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'fling_comments_list', arguments: { name, includeResolved: true } },
    }),
  })
  const listed = (
    (await mcp.json()) as {
      result?: { isError?: boolean; structuredContent?: { comments?: unknown[] } }
    }
  ).result
  check(
    listed && !listed.isError && listed.structuredContent?.comments?.length === all.comments.length,
    `MCP fling_comments_list: ${JSON.stringify(listed)}`
  )

  await fling('uncomment', name, thread.id, '--yes')
  const after = (await fling('comments', name, '--all')) as { comments: CommentJson[] }
  check(after.comments.length === 0, `after deleting the thread: ${JSON.stringify(after.comments)}`)
  step('resolved (CLI), listed (CLI and MCP), deleted with its reply (CLI)')
}

interface ResponseRowJson {
  id: string
  path: string
  formId: string
  author: string
  data: Record<string, unknown>
}

/** The forms config the forms step deploys: a page-kind label kept to its authors, and an issue. */
const E2E_FORMS = {
  title: 'Labels',
  forms: [
    {
      id: 'label',
      title: 'Label this interview',
      kind: 'page',
      paths: ['interview-*.html'],
      visibility: 'own',
      schema: {
        type: 'object',
        required: ['verdict'],
        properties: {
          verdict: {
            title: 'Verdict',
            oneOf: [
              { const: 'pass', title: 'Pass' },
              { const: 'fail', title: 'Fail' },
            ],
          },
          notes: { type: 'string', title: 'Notes' },
        },
      },
    },
    {
      id: 'issue',
      title: 'Flag an issue',
      kind: 'comment',
      schema: {
        type: 'object',
        required: ['severity'],
        properties: { severity: { title: 'Severity', enum: ['major', 'minor'] } },
      },
    },
  ],
}

async function formsStep(ctx: {
  appOrigin: string
  name: string
  nonce: string
  work: string
  levels: boolean
  fling: (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  mail: Mailbox | null
  instance: string
}) {
  const { appOrigin, name, nonce, fling, opts, step } = ctx
  const respond = (session: Session, body: unknown) =>
    fetch(`${appOrigin}/api/sites/${name}/comments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.apiKey}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  const responsesAs = async (session: Session, query = '') => {
    const res = await fetch(`${appOrigin}/api/sites/${name}/responses${query}`, {
      headers: { authorization: `Bearer ${session.apiKey}`, accept: 'application/json' },
    })
    check(res.status === 200, `GET responses as ${session.email}: ${res.status}`)
    return ((await res.json()) as { responses: ResponseRowJson[] }).responses
  }

  const dir = siteDir(ctx.work, 'forms', {
    'index.html': page('home', `forms home ${nonce}`),
    'interview-1.html': page('one', `interview one ${nonce}`),
    'interview-2.html': page('two', `interview two ${nonce}`),
    'fling.forms.json': `${JSON.stringify(E2E_FORMS, null, 2)}\n`,
  })
  const deployed = (await fling(
    'deploy',
    dir,
    '--name',
    name,
    ...(ctx.levels ? ['--access', 'public'] : ['--public'])
  )) as {
    status: string
    site: CliSite
    forms?: { title: string; forms: { id: string; pages: string[] | null }[] }
  }
  ctx.made.push(name)
  const labelPages = deployed.forms?.forms.find(f => f.id === 'label')?.pages
  check(
    deployed.status === 'live' &&
      deployed.forms?.title === E2E_FORMS.title &&
      labelPages?.length === 2 &&
      labelPages.every(p => p.includes('interview-')),
    `deploy with forms: ${JSON.stringify(deployed)}`
  )
  const siteUrl = deployed.site.url
  const v1 = deployed.site.currentVersionId
  check(v1, 'forms: no currentVersionId')
  const config = await get(`${siteUrl}fling.forms.json`)
  check(config.status === 404, `fling.forms.json served on the site: ${config.status}`)
  const shown = (await fling('forms', name)) as {
    versionId: string | null
    config: { title: string } | null
    forms: { id: string }[]
  }
  check(
    shown.versionId === v1 &&
      shown.config?.title === E2E_FORMS.title &&
      E2E_FORMS.forms.every(f => shown.forms.some(s => s.id === f.id)),
    `fling forms: ${JSON.stringify(shown)}`
  )
  step(`deployed ${name} with fling.forms.json: not served, and \`fling forms\` shows it`)

  // A page-kind response, answered twice: the same response, changed in place.
  const answer = (data: Record<string, unknown>) =>
    respond(opts.session, { path: '/interview-1.html', response: { formId: 'label', data } })
  const first = await answer({ verdict: 'pass' })
  check(first.status === 201, `page-kind response: ${first.status} ${await first.clone().text()}`)
  const created = (await first.json()) as CommentJson & { response?: { versionId: string } }
  const again = await answer({ verdict: 'fail', notes: `changed ${nonce}` })
  check(again.status === 201, `page-kind response again: ${again.status}`)
  const changed = (await again.json()) as CommentJson
  check(
    changed.id === created.id && created.response?.versionId === v1,
    `page-kind response answered twice: ${JSON.stringify(created)} then ${JSON.stringify(changed)}`
  )
  const rows = await responsesAs(opts.session, '?form=label')
  check(
    rows.length === 1 &&
      rows[0]?.data.verdict === 'fail' &&
      rows[0]?.data.notes === `changed ${nonce}`,
    `responses after answering twice: ${JSON.stringify(rows)}`
  )
  step('a page-kind response answered twice is one row, with the second answers')

  const bad = await answer({ verdict: 'maybe' })
  const badBody = (await bad.json()) as {
    error?: { code?: string; errors?: { field: string }[] }
  }
  check(
    bad.status === 400 &&
      badBody.error?.code === 'invalid_response' &&
      badBody.error.errors?.some(e => e.field === 'verdict'),
    `a response that doesn't fit: ${bad.status} ${JSON.stringify(badBody)}`
  )
  step('a response that does not fit the schema: 400 invalid_response, naming the field')

  // A comment-kind response: a thread pinned where the reviewer pointed.
  const anchor = { x: 12, y: 34, selector: 'h1', quote: 'forms home' }
  const issue = await respond(opts.session, {
    path: '/',
    anchor,
    response: { formId: 'issue', data: { severity: 'major' } },
  })
  check(
    issue.status === 201,
    `comment-kind response: ${issue.status} ${await issue.clone().text()}`
  )
  const thread = (await issue.json()) as CommentJson & {
    anchor: { quote?: string } | null
    response?: { formId: string }
  }
  check(
    thread.parentId === null &&
      thread.path === '/' &&
      thread.anchor?.quote === anchor.quote &&
      thread.response?.formId === 'issue',
    `comment-kind response: ${JSON.stringify(thread)}`
  )
  step('a comment-kind response is a thread pinned to its anchor')

  // `own` visibility: the member sees only their own label; the owner sees everyone's.
  const member = opts.member
  if (member) {
    const theirs = await respond(member, {
      path: '/interview-2.html',
      response: { formId: 'label', data: { verdict: 'pass' } },
    })
    check(theirs.status === 201, `member's response: ${theirs.status}`)
    const listed = await mcpTool(appOrigin, member, 'fling_responses_list', { name, form: 'label' })
    const seen = (listed?.structuredContent as { responses?: ResponseRowJson[] } | undefined)
      ?.responses
    check(
      !listed?.isError && seen?.length === 1 && seen[0]?.author === member.email,
      `the member's fling_responses_list on an own form: ${JSON.stringify(listed)}`
    )
    const all = await responsesAs(opts.session, '?form=label')
    check(
      all.length === 2 &&
        [opts.session.email, member.email].every(e => all.some(r => r.author === e)),
      `the owner's responses on an own form: ${JSON.stringify(all)}`
    )
    if (ctx.mail) {
      // The member's new response tells the owner, as a new thread does.
      oneEmail(
        await ctx.mail.take(opts.session),
        ['comment.created'],
        ctx.instance,
        "owner, after the member's response"
      )
      noEmail(await ctx.mail.take(member), 'the member who responded')
    }
    step("own form: the member sees only their response (MCP), the owner sees everyone's")
  } else {
    step('own form: no second user (skipped)')
  }

  // The export as CSV: the row's fields, then a column per answer in the schema's order.
  const csvFile = join(ctx.work, 'responses.csv')
  await fling('responses', name, '--format', 'csv', '-o', csvFile)
  const csv = readFileSync(csvFile, 'utf8').trim().split('\r\n')
  const columns = [
    'id',
    'path',
    'formId',
    'author',
    'createdAt',
    'updatedAt',
    'versionId',
    ...E2E_FORMS.forms.flatMap(f => Object.keys(f.schema.properties)),
  ]
  check(
    csv[0] === columns.join(',') && csv.length === 1 + (member ? 3 : 2),
    `fling responses --format csv: ${csv.join(' | ')}`
  )
  step(`fling responses --format csv: ${csv.length - 1} rows, columns ${columns.join(', ')}`)

  // Pulled, the config comes back as fling.forms.json; deployed again, the version keeps it.
  const pulledDir = join(ctx.work, 'forms-pulled')
  const pulled = (await fling('pull', name, pulledDir)) as { versionId: string; forms: boolean }
  const pulledForms = JSON.parse(readFileSync(join(pulledDir, 'fling.forms.json'), 'utf8')) as {
    title: string
    forms: { id: string }[]
  }
  check(
    pulled.versionId === v1 &&
      pulled.forms &&
      pulledForms.title === E2E_FORMS.title &&
      pulledForms.forms.length === E2E_FORMS.forms.length,
    `pull with forms: ${JSON.stringify(pulled)} ${JSON.stringify(pulledForms)}`
  )
  writeFileSync(join(pulledDir, 'index.html'), page('home', `forms home again ${nonce}`))
  const redeployed = (await fling('deploy', pulledDir)) as {
    status: string
    base?: string | null
    site: CliSite
    forms?: { title: string }
  }
  check(
    redeployed.status === 'live' &&
      redeployed.base === v1 &&
      redeployed.forms?.title === E2E_FORMS.title,
    `deploy of the pulled folder with forms: ${JSON.stringify(redeployed)}`
  )
  const after = (await fling('forms', name)) as { versionId: string | null; config: unknown }
  check(
    after.versionId === redeployed.site.currentVersionId && after.config !== null,
    `forms after the redeploy: ${JSON.stringify(after)}`
  )
  step(
    'pulled: fling.forms.json comes back; deployed again on the version pulled, it keeps its forms'
  )
}

/** A live room socket that keeps what it hears, for the scenario to wait on. */
interface LiveClient {
  heard: LiveServerMessage[]
  send(message: object): void
  /** the first message of `type` not taken yet, waiting for one (fails after a while) */
  next<K extends LiveServerMessage['type']>(
    type: K
  ): Promise<Extract<LiveServerMessage, { type: K }>>
  close(): void
}

async function liveClient(appOrigin: string, name: string, session: Session): Promise<LiveClient> {
  const res = await fetch(`${appOrigin}/api/sites/${name}/live`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.apiKey}`, accept: 'application/json' },
  })
  check(res.status === 200, `live ticket for ${session.email}: ${res.status}`)
  const { url, ticket } = (await res.json()) as { url: string; ticket: string }
  const ws = new WebSocket(`${url}?ticket=${encodeURIComponent(ticket)}`)
  const heard: LiveClient['heard'] = []
  let wake: () => void = () => {}
  ws.addEventListener('message', e => {
    heard.push(JSON.parse(String(e.data)))
    wake()
  })
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new ScenarioError(`live socket ${url} failed`)))
  })
  const taken = new Set<number>()
  return {
    heard,
    send: m => ws.send(JSON.stringify(m)),
    async next(type: LiveServerMessage['type']) {
      const deadline = Date.now() + 10_000
      for (;;) {
        const i = heard.findIndex((m, n) => !taken.has(n) && m.type === type)
        if (i >= 0) {
          taken.add(i)
          return heard[i] as never
        }
        check(
          Date.now() < deadline,
          `live: no ${type} for ${session.email}: ${JSON.stringify(heard)}`
        )
        await new Promise<void>(r => {
          wake = r
          setTimeout(r, 250)
        })
      }
    },
    close: () => ws.close(1000),
  }
}

async function liveStep(ctx: {
  appOrigin: string
  name: string
  opts: ScenarioOptions
  step: (line: string) => void
}) {
  const { appOrigin, name, opts, step } = ctx
  // Without a second user, the owner in two tabs: still two peers.
  const other = opts.member ?? opts.session
  const anonymous = await fetch(`${appOrigin}/api/sites/${name}/live`, { method: 'POST' })
  check(anonymous.status === 401, `anonymous live ticket: ${anonymous.status}`)

  const a = await liveClient(appOrigin, name, opts.session)
  const b = await liveClient(appOrigin, name, other)
  try {
    a.send({ type: 'hello' })
    const welcomeA = await a.next('welcome')
    const joined = await a.next('join')
    b.send({ type: 'hello' })
    const welcomeB = await b.next('welcome')
    check(
      joined.peer.id === welcomeB.you.id && welcomeB.peers.some(p => p.id === welcomeA.you.id),
      `live welcome/join: ${JSON.stringify({ welcomeA, joined, welcomeB })}`
    )

    const cursor = { type: 'cursor', path: '/docs/', hash: '', anchor: { x: 10, y: 20 } }
    a.send(cursor)
    a.send({ type: 'ping' })
    const seen = await b.next('cursor')
    check(
      seen.peerId === welcomeA.you.id && seen.path === '/docs/',
      `live cursor at the other peer: ${JSON.stringify(seen)}`
    )
    await a.next('pong')
    check(!a.heard.some(m => m.type === 'cursor'), 'live: a pointer came back to its sender')

    const added = await fetch(`${appOrigin}/api/sites/${name}/comments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.session.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ body: 'Live', path: '/' }),
    })
    check(added.status === 201, `live: adding a comment: ${added.status}`)
    const { id } = (await added.json()) as { id: string }
    await Promise.all([a.next('comments'), b.next('comments')])
    await fetch(`${appOrigin}/api/sites/${name}/comments/${id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${opts.session.apiKey}` },
    })

    a.close()
    const left = await b.next('leave')
    check(left.peerId === welcomeA.you.id, `live leave: ${JSON.stringify(left)}`)
    step('live room: welcome and join, a pointer reaches the other peer only, comments, leave')
  } finally {
    a.close()
    b.close()
  }
}

/** Replace a Cookie header's pairs with the ones a response set (an emptied one is dropped). */
function withCookies(cookie: string, res: Response): string {
  const jar = new Map(
    cookie
      .split(/;\s*/)
      .filter(Boolean)
      .map(p => [p.slice(0, p.indexOf('=')), p] as const)
  )
  for (const pair of cookiePairs(res)) {
    const key = pair.slice(0, pair.indexOf('='))
    if (pair.endsWith('=')) jar.delete(key)
    else jar.set(key, pair)
  }
  return [...jar.values()].join('; ')
}

interface CliAccess {
  restricted: boolean
  audience?: { emails: { email: string; known: boolean }[] }
  warnings: string[]
}

/**
 * A new site deployed with no `--access`: the instance's default (`defaultAccess`). Only its
 * owner: another member is refused (the API's 404, and at the site's address the sign-in hop and
 * the site pass's refusal), and the share link serves it all the same. Then the owner opens it to
 * every member, and the member sees it.
 */
async function defaultAccessStep(ctx: {
  appOrigin: string
  meta: InstanceMetadata
  name: string
  work: string
  nonce: string
  fling: (...args: string[]) => Promise<unknown>
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
}) {
  const { appOrigin, meta, name, fling, opts, step } = ctx
  const marker = `mine ${ctx.nonce}`
  const dir = siteDir(ctx.work, 'mine', { 'index.html': page('mine', marker) })
  const made = (await fling('deploy', dir, '--name', name)) as {
    site: CliSite
    access: string
    created?: boolean
  }
  const expected = defaultAccessOf(meta)
  check(
    made.created === true && made.access === expected && made.site.access === expected,
    `a new site's access: ${JSON.stringify(made)} (the instance's default is ${expected})`
  )
  const siteUrl = made.site.url
  step(`a new site with no --access gets the instance's default: ${expected}`)
  if (expected !== 'only_me') return
  // Only you is restricted: a member's site cookie (even the owner's) is not enough without a pass.
  if (opts.session.siteCookie) {
    const cookieOnly = await get(siteUrl, { cookie: opts.session.siteCookie })
    check(
      cookieOnly.status === 302,
      `only you, with a site cookie and no pass: ${cookieOnly.status}`
    )
  }

  const member = opts.member
  const asMember = (path: string) =>
    member
      ? fetch(`${appOrigin}${path}`, {
          headers: { authorization: `Bearer ${member.apiKey}`, accept: 'application/json' },
        })
      : null
  if (member) {
    const refused = await asMember(`/api/sites/${name}/comments`)
    check(refused?.status === 404, `a member reads an only-you site's comments: ${refused?.status}`)
    if (member.cookie) await refusedAt(siteUrl, appOrigin, member.cookie, 'a member')
    step('only you: another member gets 404s, and the site pass refuses them at its address')
  } else {
    step('only you: no second user, so the member checks are skipped')
  }

  const shared = (await fling('share', name)) as { shareUrl?: string }
  check(shared.shareUrl, `share: ${JSON.stringify(shared)}`)
  const viaShare = await get(shared.shareUrl)
  check(
    viaShare.status === 200 && viaShare.text.includes(marker),
    `share link on an only-you site: ${viaShare.status}`
  )
  step('the share link still serves a site only its owner sees')

  const opened = (await fling('access', name, '--members')) as { access?: string }
  check(opened.access === 'members', `fling access --members: ${JSON.stringify(opened)}`)
  if (member) {
    const reads = await asMember(`/api/sites/${name}/comments`)
    check(
      !meta.capabilities.comments || reads?.status === 200,
      `a member reads the comments once it is open to members: ${reads?.status}`
    )
    if (meta.capabilities.audiences) {
      const listed = (await sharedWith(appOrigin, member)).find(s => s.name === name)
      check(listed?.via.everyone === true, `a member's shared list: ${JSON.stringify(listed)}`)
    }
    if (member.siteCookie) {
      await eventually(
        'the member sees it',
        siteUrl,
        r => r.status === 200 && r.text.includes(marker),
        {
          timeoutMs: ctx.propagationMs,
          headers: { cookie: member.siteCookie },
        }
      )
    }
    step('opened to members: the member finds it in Shared with me, and sees it')
  } else {
    step('opened to members')
  }
}

async function audienceStep(ctx: {
  appOrigin: string
  name: string
  siteUrl: string
  shareUrl: string
  marker: string
  comments: boolean
  fling: (...args: string[]) => Promise<unknown>
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
  mail: Mailbox | null
  instance: string
}) {
  const { appOrigin, name, siteUrl, shareUrl, marker, fling, opts, step, mail } = ctx
  const viewer = opts.member
  const outsider = opts.outsider
  // An admin outside the audience reads the site anyway; one who owns it proves nothing.
  const admin = opts.admin && opts.admin.email !== opts.session.email ? opts.admin : undefined
  if (!viewer || (!outsider && !admin)) {
    step('audience: needs two more users (skipped)')
    return
  }
  const restricted = (await fling('access', name, '--add', viewer.email)) as CliAccess
  check(
    restricted.restricted && restricted.audience?.emails.some(e => e.email === viewer.email),
    `fling access --add: ${JSON.stringify(restricted)}`
  )
  check(
    restricted.warnings.some(w => /share link/i.test(w)),
    `fling access warns of the share link: ${JSON.stringify(restricted.warnings)}`
  )
  step(`restricted ${name} to ${viewer.email}`)
  if (mail) {
    oneEmail(await mail.take(viewer), ['site.shared'], ctx.instance, 'the address added')
    noEmail(await mail.take(opts.session), 'the owner who shared')
    step('mail: the address added gets site.shared; the owner who shared gets nothing')
  }

  // The API: the viewer takes part in the comments; the outsider finds no such site.
  const asUser = (session: Session, path: string) =>
    fetch(`${appOrigin}${path}`, {
      headers: { authorization: `Bearer ${session.apiKey}`, accept: 'application/json' },
    })
  if (outsider) {
    const outsiderSite = await asUser(outsider, `/api/sites/${name}`)
    check(outsiderSite.status === 404, `outsider GET /api/sites/${name}: ${outsiderSite.status}`)
    const outsiderComments = await asUser(outsider, `/api/sites/${name}/comments`)
    check(outsiderComments.status === 404, `outsider comments: ${outsiderComments.status}`)
  }
  if (admin) {
    const adminSite = await asUser(admin, `/api/sites/${name}`)
    const body = adminSite.ok ? ((await adminSite.json()) as { owner?: string }) : {}
    check(
      adminSite.status === 200 && body.owner === opts.session.email,
      `admin GET /api/sites/${name}: ${adminSite.status} ${JSON.stringify(body)}`
    )
  }
  if (ctx.comments) {
    const viewerComments = await asUser(viewer, `/api/sites/${name}/comments`)
    check(viewerComments.status === 200, `viewer comments: ${viewerComments.status}`)
  }
  step(
    `API: the viewer reads the comments${outsider ? '; the outsider gets 404s, as for a missing site' : ''}${admin ? '; an admin outside the audience reads it' : ''}`
  )

  // Shared with me: the viewer finds the site there, by address; the outsider and the owner
  // (`fling ls --shared`, whose own sites never show) don't.
  const viewerShared = await sharedWith(appOrigin, viewer)
  check(
    viewerShared.some(s => s.name === name && s.via.direct),
    `viewer GET /api/shared: ${JSON.stringify(viewerShared)}`
  )
  // Shared with me is what was shared with you: never every site an admin may open.
  for (const who of [outsider, admin]) {
    if (!who) continue
    const theirs = await sharedWith(appOrigin, who)
    check(
      !theirs.some(s => s.name === name),
      `${who.email} GET /api/shared lists ${name}: ${JSON.stringify(theirs)}`
    )
  }
  const ownerShared = (await fling('ls', '--shared')) as { sites: SharedListed[] }
  check(
    !ownerShared.sites.some(s => s.name === name),
    `owner fling ls --shared lists their own site: ${JSON.stringify(ownerShared)}`
  )
  step('shared with me: the viewer sees it; the outsider (or admin) and the owner do not')

  // The site host: a member cookie doesn't open it; the viewer gets in through sign-in and the
  // site pass, the outsider is answered as for a missing site, at the address they asked for.
  // Only with browser sessions.
  if (viewer.cookie && viewer.siteCookie && outsider?.cookie) {
    const loginPrefix = `${appOrigin}/auth/login?return=`
    const toSignIn = await eventually(
      'restricted site sends a member to sign in',
      siteUrl,
      r => r.status === 302 && (r.location ?? '').startsWith(loginPrefix),
      { timeoutMs: ctx.propagationMs, headers: { cookie: viewer.siteCookie } }
    )
    const signIn = toSignIn.location as string
    const hop = await get(signIn, { cookie: viewer.cookie })
    const passUrl = hop.location ?? ''
    check(
      hop.status === 302 && passUrl.startsWith(`${new URL(siteUrl).origin}/_fling-pass?t=`),
      `viewer sign-in hop: ${hop.status} → ${passUrl}`
    )
    const pass = await get(passUrl)
    const passCookie = pass.headers
      .getSetCookie()
      .map(c => c.split(';')[0] as string)
      .find(c => c.startsWith('fling_pass='))
    check(
      pass.status === 302 && pass.location === '/' && passCookie,
      `site pass: ${pass.status} → ${pass.location}, cookie ${passCookie ? 'set' : 'missing'}`
    )
    const viewed = await get(siteUrl, { cookie: passCookie })
    check(viewed.status === 200 && viewed.text.includes(marker), `viewer view: ${viewed.status}`)
    // Review mode frames the site: nothing on the way through the pass may forbid framing.
    for (const r of [pass, viewed]) {
      const csp = r.headers.get('content-security-policy') ?? ''
      check(
        !r.headers.get('x-frame-options') && !/frame-ancestors/i.test(csp),
        `site pass responses refuse framing: x-frame-options ${r.headers.get('x-frame-options')}, csp ${csp}`
      )
    }
    step('viewer: sign-in → site pass → served (frameable)')

    await refusedAt(siteUrl, appOrigin, outsider.cookie, 'outsider')
    step("outsider: the sites' 404 page at the site's address, as for a site that does not exist")
  } else {
    step('audience: no browser sessions, so the site host checks are skipped')
  }

  await connectedAppStep({ appOrigin, name, siteUrl, marker, viewer, outsider, step })

  const viaShare = await get(shareUrl)
  check(
    viaShare.status === 200 && viaShare.text.includes(marker),
    `share link on a restricted site: ${viaShare.status}`
  )
  step('the share link still serves the restricted site')
}

/** Connect an app by OAuth as `session`'s user, consenting in their browser: its access token. */
async function connectApp(appOrigin: string, session: Session): Promise<string> {
  const redirectUri = 'http://127.0.0.1:9/callback'
  const verifier = randomBytes(32).toString('base64url')
  const registered = await fetch(`${appOrigin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'e2e chat',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  })
  check(registered.status === 201, `connected app: register: ${registered.status}`)
  const { client_id: clientId } = (await registered.json()) as { client_id: string }
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'e2e',
    resource: `${appOrigin}/mcp`,
  })
  const cookie = session.cookie as string
  const asked = await get(`${appOrigin}/oauth/authorize?${query}`, { cookie })
  const request = new URL(asked.location ?? '', appOrigin).searchParams.get('request')
  check(request, `connected app: authorize: ${asked.status} → ${asked.location}`)
  const approved = await fetch(`${appOrigin}/api/oauth/requests/${request}/approve`, {
    method: 'POST',
    headers: { cookie, origin: appOrigin },
  })
  check(approved.status === 200, `connected app: approve: ${approved.status}`)
  const { redirectUrl } = (await approved.json()) as { redirectUrl: string }
  const exchanged = await fetch(`${appOrigin}/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: new URL(redirectUrl).searchParams.get('code') ?? '',
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: `${appOrigin}/mcp`,
    }),
  })
  check(exchanged.status === 200, `connected app: token: ${exchanged.status}`)
  return ((await exchanged.json()) as { access_token: string }).access_token
}

/**
 * An app the viewer of a restricted site connected: a card for its address, nothing for someone
 * the site is not shared with, no other route, and (EMBED_ORIGINS) the site and its review page in
 * a frame. Needs their browser sessions, to consent with.
 */
async function connectedAppStep(ctx: {
  appOrigin: string
  name: string
  siteUrl: string
  marker: string
  viewer: Session
  outsider: Session | undefined
  step: (line: string) => void
}) {
  const { appOrigin, name, siteUrl, marker, viewer, outsider, step } = ctx
  const { capabilities } = InstanceMetadataSchema.parse(
    await (await fetch(instanceMetadataUrl(appOrigin))).json()
  )
  if (capabilities.connectedApps !== true || !viewer.cookie) {
    step('connected apps: not on this instance, or no browser session to consent with (skipped)')
    return
  }
  const token = await connectApp(appOrigin, viewer)
  const ask = (bearer: string, method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const cardFor = async (bearer: string) => {
    const res = await ask(bearer, 'POST', '/api/cards', { urls: [siteUrl] })
    check(res.status === 200, `cards: ${res.status}`)
    return ((await res.json()) as { cards: ({ name: string } | null)[] }).cards[0]
  }
  check((await cardFor(token))?.name === name, 'cards: none for a site shared with the user')
  if (outsider) check((await cardFor(outsider.apiKey)) === null, 'cards: one for an outsider')
  const refused = await ask(token, 'GET', '/api/me')
  check(refused.status === 401, `connected app: GET /api/me answered ${refused.status}`)
  step('connected app: a card for whoever can open the site, and no other route')

  if (capabilities.embed !== true) {
    step('embedding: not on this instance (skipped)')
    return
  }
  /** Open an address as a frame would; its cookies are the frame's own. */
  const openFrame = async (mode: 'site' | 'review') => {
    const res = await ask(token, 'POST', '/api/embed', { site: name, mode })
    check(res.status === 201, `embed ${mode}: ${res.status} ${await res.clone().text()}`)
    const { url } = (await res.json()) as { url: string }
    const started = await get(url, { 'sec-fetch-dest': 'iframe' })
    const set = started.headers.getSetCookie().join('; ')
    check(
      started.status === 302 && /SameSite=None/.test(set) && /Partitioned/.test(set),
      `embed ${mode}: ${started.status}, cookie ${set.replace(/=[^;]+/, '=…')}`
    )
    const again = await get(url, { 'sec-fetch-dest': 'iframe' })
    check(again.status === 401, `embed ${mode}: its address worked twice (${again.status})`)
    return { cookie: set.split(';')[0] as string, to: started.location ?? '' }
  }
  const site = await openFrame('site')
  const pass = await get(site.to)
  const held = pass.headers.getSetCookie().find(c => c.startsWith('fling_pass='))
  check(held && /Partitioned/.test(held), `embed: the site pass is not a frame's: ${pass.status}`)
  const viewed = await get(siteUrl, { cookie: held.split(';')[0] as string })
  check(viewed.status === 200 && viewed.text.includes(marker), `embed: site: ${viewed.status}`)

  const review = await openFrame('review')
  check(review.to.endsWith(`/embed/review/${name}`), `embed: review page: ${review.to}`)
  const asFrame = { cookie: review.cookie }
  const me = await get(`${appOrigin}/api/me`, asFrame)
  check(me.status === 200 && me.text.includes(viewer.email), `embed: /api/me: ${me.status}`)
  const keys = await get(`${appOrigin}/api/keys`, asFrame)
  check(keys.status === 403, `embed: a frame read the user's keys (${keys.status})`)
  // Where this host serves the web app: that page may be framed, by the app named; no other may.
  for (const [path, framable] of [
    [`/embed/review/${name}`, true],
    [`/review/${name}`, false],
  ] as const) {
    const page = await get(`${appOrigin}${path}`)
    if (!(page.headers.get('content-type') ?? '').startsWith('text/html')) continue
    const csp = page.headers.get('content-security-policy') ?? ''
    check(
      page.headers.has('x-frame-options') !== framable &&
        csp.includes("frame-ancestors 'self' https://") === framable,
      `${path}: x-frame-options ${page.headers.get('x-frame-options')}, csp ${csp}`
    )
  }
  step('embedding: the site and its review page open in a frame, once per address, and only those')
}

/** The sign-in link in the latest `/dev/mail` message to `to`: its token, or null. */
async function mailedLink(appOrigin: string, to: string): Promise<string | null> {
  const res = await fetch(`${appOrigin}/dev/mail`, { headers: { accept: 'application/json' } })
  check(res.ok, `GET /dev/mail: ${res.status}`)
  const { messages } = (await res.json()) as { messages: { id: string; to: string }[] }
  const latest = messages.find(m => m.to === to)
  if (!latest) return null
  const html = await (await fetch(`${appOrigin}/dev/mail/${encodeURIComponent(latest.id)}`)).text()
  return html.match(/\/auth\/link\?t=([A-Za-z0-9_-]{43})/)?.[1] ?? null
}

/**
 * Sign in by an emailed link as a browser would: open it (which takes nothing), then the confirm
 * page's form POST. The session it starts, with no API key (a guest may not hold one).
 */
async function signInByLink(appOrigin: string, email: string, token: string): Promise<Session> {
  for (let i = 0; i < 2; i++) {
    const opened = await get(`${appOrigin}/auth/link?t=${token}`)
    check(
      opened.status === 302 && (opened.location ?? '').includes('/sign-in/link'),
      `GET the sign-in link: ${opened.status} → ${opened.location}`
    )
    check(opened.headers.getSetCookie().length === 0, 'opening the sign-in link set cookies')
  }
  const res = await fetch(`${appOrigin}/auth/link/verify`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: appOrigin },
    body: new URLSearchParams({ t: token }).toString(),
  })
  const cookies = cookiePairs(res)
  check(
    res.status === 303 && cookies.some(c => c.startsWith('fling_site=')),
    `POST /auth/link/verify: ${res.status} → ${res.headers.get('location')}`
  )
  return {
    email,
    apiKey: '',
    cookie: cookies.join('; '),
    siteCookie: cookies.find(c => c.startsWith('fling_site=')),
  }
}

async function invitationStep(ctx: {
  appOrigin: string
  nonce: string
  work: string
  fling: (...args: string[]) => Promise<unknown>
  flingAs: (session: Session) => (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  comments: boolean
  propagationMs: number
}) {
  const { appOrigin, nonce, work, fling, flingAs, made, opts, step } = ctx
  const admin = opts.admin as Session & { cookie: string }
  const guestEmail = 'guest@outside.test'
  const memberEmail = 'member@outside.test'
  const reviewName = `e2e-${nonce}-review`
  const teamName = `e2e-${nonce}-team`
  const memberSite = `e2e-${nonce}-invited`
  const as = (session: { cookie?: string }, method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        cookie: session.cookie ?? '',
        origin: appOrigin,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const drainNow = async () => {
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${appOrigin}/dev/notify/drain`, { method: 'POST' })
      check(res.ok, `POST /dev/notify/drain: ${res.status}`)
      if (((await res.json()) as { complete?: boolean }).complete) return
      await sleep(500)
    }
  }
  const marker = `review ${nonce}`
  const deployed = async (label: string, siteName: string, access: string) => {
    const dir = siteDir(work, label, { 'index.html': page(label, marker) })
    made.push(siteName)
    const out = (await fling('deploy', dir, '--name', siteName, '--access', access)) as {
      site: CliSite
    }
    check(out.site?.url, `deploy ${siteName}: ${JSON.stringify(out)}`)
    return out.site.url
  }
  const reviewUrl = await deployed('review', reviewName, 'members')
  const teamUrl = await deployed('team', teamName, 'members')

  // 1. The owner shares a site with an outsider: a guest invitation, and the share's email.
  const shared = (await fling('access', reviewName, '--add', guestEmail)) as CliAccess
  check(
    shared.restricted && shared.audience?.emails.some(e => e.email === guestEmail),
    `fling access --add ${guestEmail}: ${JSON.stringify(shared)}`
  )
  step(`shared ${reviewName} with ${guestEmail}, outside the email policy: invited as a guest`)

  // 2. The share's email carries a sign-in link; opening it takes nothing.
  await drainNow()
  const token = await mailedLink(appOrigin, guestEmail)
  check(token, `no sign-in link in the mail to ${guestEmail}`)
  // 3. The confirm page's POST signs them in.
  const guest = await signInByLink(appOrigin, guestEmail, token)
  const me = (await (await as(guest, 'GET', '/api/me')).json()) as { email?: string }
  check(me.email === guestEmail, `guest GET /api/me: ${JSON.stringify(me)}`)
  step("the share's email carries a sign-in link: opening it takes nothing, the form POST signs in")

  // 4. The guest sees the site through the site pass, and comments.
  const jar = {
    [new URL(appOrigin).host]: guest.cookie as string,
    [new URL(reviewUrl).host]: guest.siteCookie as string,
  }
  const viewed = await browse(reviewUrl, jar)
  check(
    viewed.status === 200 && viewed.text.includes(marker),
    `guest view of ${reviewName}: ${viewed.hops.join(' → ')} → ${viewed.status}`
  )
  if (ctx.comments) {
    const posted = await as(guest, 'POST', `/api/sites/${reviewName}/comments`, {
      body: 'Looks right to me',
      path: '/',
    })
    check(posted.status === 201, `guest comment: ${posted.status}`)
  }
  step(`guest: sign-in → site pass → served${ctx.comments ? ', and comments' : ''}`)

  // 5. Members-level sites answer them as missing ones; they deploy nothing, mint no keys, make no
  // groups.
  await refusedAt(teamUrl, appOrigin, guest.cookie as string, 'guest', guest.siteCookie)
  const nope = page('nope', 'nope')
  const deploy = await as(guest, 'POST', `/api/sites/e2e-${nonce}-nope/deploys`, {
    manifest: {
      files: [
        {
          path: 'index.html',
          sha256: createHash('sha256').update(nope).digest('hex'),
          size: Buffer.byteLength(nope),
          contentType: 'text/html; charset=utf-8',
        },
      ],
    },
  })
  check(deploy.status === 403, `guest deploy: ${deploy.status}`)
  const cli = await as(
    guest,
    'GET',
    `/auth/cli?redirect_uri=${encodeURIComponent('http://127.0.0.1:9/callback')}&hostname=e2e&state=e2e`
  )
  const cliTo = cli.headers.get('location') ?? ''
  check(
    !new URL(cliTo, appOrigin).searchParams.get('key'),
    `guest CLI login minted a key: ${cli.status} → ${cliTo}`
  )
  const group = await as(guest, 'POST', '/api/groups', { slug: `e2e-${nonce}-g`, name: 'Nope' })
  check(group.status === 403, `guest group create: ${group.status}`)
  step(`guest: ${teamName} (members only) is a missing site; no deploy, API key or group`)

  // 6. The admin revokes: the guest's next call is refused.
  const revoked = await as(
    admin,
    'DELETE',
    `/api/admin/invitations/${encodeURIComponent(guestEmail)}`
  )
  check(revoked.status === 200, `revoke ${guestEmail}: ${revoked.status}`)
  const after = await as(guest, 'GET', '/api/me')
  check(after.status === 401, `guest after revoking: ${after.status}`)
  step(`the admin revoked ${guestEmail}: their next API call is a 401`)

  // 7. The admin invites another outsider as a member, who signs in by link and deploys.
  const invited = await as(admin, 'POST', '/api/admin/invitations', { email: memberEmail })
  const invitedBody = (await invited.json()) as { sent?: boolean }
  check(invited.status === 201 && invitedBody.sent, `invite ${memberEmail}: ${invited.status}`)
  const memberToken = await mailedLink(appOrigin, memberEmail)
  check(memberToken, `no sign-in link in the invitation to ${memberEmail}`)
  const member = await signInByLink(appOrigin, memberEmail, memberToken)
  const minted = await as(
    member,
    'GET',
    `/auth/cli?redirect_uri=${encodeURIComponent('http://127.0.0.1:9/callback')}&hostname=e2e&state=e2e`
  )
  const apiKey = new URL(minted.headers.get('location') ?? '', appOrigin).searchParams.get('key')
  check(apiKey, `invited member CLI login: ${minted.status} → ${minted.headers.get('location')}`)
  const asMember = flingAs({ ...member, apiKey })
  try {
    const dir = siteDir(work, 'invited', { 'index.html': page('invited', `invited ${nonce}`) })
    const out = (await asMember('deploy', dir, '--name', memberSite, '--access', 'members')) as {
      status?: string
    }
    check(out.status === 'live', `invited member deploy: ${JSON.stringify(out)}`)
    step(
      `the admin invited ${memberEmail}: signed in by link, minted a key, deployed ${memberSite}`
    )

    // 8. Revoked, their `fling_site` stops opening members-level sites: the revocation list.
    const siteCookie = member.siteCookie as string
    const opened = await get(teamUrl, { cookie: siteCookie })
    check(opened.status === 200, `invited member view of ${teamName}: ${opened.status}`)
    const gone = await as(
      admin,
      'DELETE',
      `/api/admin/invitations/${encodeURIComponent(memberEmail)}`
    )
    check(gone.status === 200, `revoke ${memberEmail}: ${gone.status}`)
    await eventually(
      'a revoked member is sent to sign in',
      teamUrl,
      r => r.status === 302 && (r.location ?? '').startsWith(`${appOrigin}/auth/login?return=`),
      { timeoutMs: ctx.propagationMs, headers: { cookie: siteCookie } }
    )
    step(`the admin revoked ${memberEmail}: their site cookie now goes to sign in`)
  } finally {
    // 9. Clean up: their site, and the invitation (kept as revoked, for the record).
    await asMember('rm', memberSite, '--yes').catch(() => {})
    await as(admin, 'DELETE', `/api/admin/invitations/${encodeURIComponent(memberEmail)}`)
  }
}

interface SharedListed {
  name: string
  owner: string
  via: { direct: boolean; groups: string[]; everyone?: true }
}

/** The sites shared with `session` (GET /api/shared). */
async function sharedWith(appOrigin: string, session: Session): Promise<SharedListed[]> {
  const res = await fetch(`${appOrigin}/api/shared`, {
    headers: { authorization: `Bearer ${session.apiKey}`, accept: 'application/json' },
  })
  check(res.status === 200, `GET /api/shared: ${res.status}`)
  return ((await res.json()) as { sites: SharedListed[] }).sites
}

interface ApiGroup {
  slug: string
  owner: string
  size: number
  canManage: boolean
  members: { email: string }[]
}

/**
 * The member makes a group; the owner sees it and its members and names it in the site's audience,
 * but may not change it. The outsider, once the member adds them, gets in (the API, and the site
 * pass on a fresh sign-in hop); once taken out, they are refused again on the next hop (a pass
 * already held would last its 5 minutes). Deleting the group while it is the audience's only
 * entry leaves the site restricted to its owner. The group is deleted however the step ends.
 */
async function groupStep(ctx: {
  appOrigin: string
  name: string
  nonce: string
  siteUrl: string
  comments: boolean
  fling: (...args: string[]) => Promise<unknown>
  flingAs: (session: Session) => (...args: string[]) => Promise<unknown>
  opts: ScenarioOptions
  step: (line: string) => void
  mail: Mailbox | null
  instance: string
}) {
  const { appOrigin, name, siteUrl, fling, opts, step, mail } = ctx
  const owner = opts.session
  const maker = opts.member
  const joiner = opts.outsider ?? opts.admin
  // An admin reads the site whether or not the group names them: only the way in is checked.
  const joinerIsAdmin = !opts.outsider
  if (!maker || !joiner) {
    step('groups: needs two more users (skipped)')
    return
  }
  const as = (session: Session, method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${session.apiKey}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const slug = `e2e-${ctx.nonce}`
  const path = `/api/groups/${slug}`
  const made = await as(maker, 'POST', '/api/groups', { slug, name: `E2E ${ctx.nonce}` })
  check(made.status === 201, `member creates group ${slug}: ${made.status}`)
  try {
    // The owner sees it and who is in it, and may not change it.
    const seen = await as(owner, 'GET', path)
    const seenGroup = (await seen.json()) as ApiGroup
    check(
      seen.status === 200 && seenGroup.owner === maker.email && seenGroup.canManage === false,
      `owner GET ${path}: ${seen.status} ${JSON.stringify(seenGroup)}`
    )
    const listed = (await (await as(owner, 'GET', '/api/groups')).json()) as {
      groups: ApiGroup[]
    }
    check(
      listed.groups.some(g => g.slug === slug),
      `GET /api/groups lists ${slug}: ${JSON.stringify(listed.groups.map(g => g.slug))}`
    )
    const refusals = await Promise.all([
      as(owner, 'PATCH', path, { name: 'Taken over' }),
      as(owner, 'POST', `${path}/members`, { add: [owner.email] }),
      as(owner, 'DELETE', path),
    ])
    check(
      refusals.every(r => r.status === 403),
      `owner renames, changes members, deletes the member's group: ${refusals.map(r => r.status).join(', ')} (want 403s)`
    )
    step(`${maker.email} made group ${slug}; the owner sees it but gets 403 changing it`)

    const added = await as(maker, 'POST', `${path}/members`, { add: [joiner.email] })
    const addedGroup = (await added.json()) as ApiGroup
    check(
      added.status === 200 && addedGroup.members.some(m => m.email === joiner.email),
      `member adds ${joiner.email}: ${added.status} ${JSON.stringify(addedGroup)}`
    )
    if (mail) {
      oneEmail(await mail.take(joiner), ['group.member_added'], ctx.instance, 'the member added')
      noEmail(await mail.take(maker), "the group's owner who added them")
    }
    const access = (await fling('access', name, '--group', slug)) as {
      restricted: boolean
      audience?: { groups: { slug: string; size: number }[] }
    }
    check(
      access.restricted && access.audience?.groups.some(g => g.slug === slug && g.size === 1),
      `fling access --group: ${JSON.stringify(access)}`
    )
    const twins = (await fling('groups', 'list', '--members', joiner.email)) as {
      groups: { slug: string }[]
    }
    check(
      twins.groups.some(g => g.slug === slug),
      `fling groups --members ${joiner.email}: ${JSON.stringify(twins)}`
    )
    step(
      `${joiner.email} added to ${slug} (found by its members); the owner named ${slug} in ${name}'s audience`
    )
    if (mail) {
      oneEmail(await mail.take(joiner), ['site.shared_via_group'], ctx.instance, 'the group member')
      noEmail(await mail.take(owner), 'the owner who shared with the group')
      step(
        'mail: the member added gets group.member_added, then site.shared_via_group; the actors nothing'
      )
    }

    // In the group: the API lets them in, and a sign-in hop hands them a site pass.
    const site = () => as(joiner, 'GET', `/api/sites/${name}/comments`)
    const signIn = `${appOrigin}/auth/login?return=${encodeURIComponent(siteUrl)}`
    const origin = new URL(siteUrl).origin
    if (ctx.comments) {
      const inside = await site()
      check(inside.status === 200, `group member reads the comments: ${inside.status}`)
    }
    if (joiner.cookie) {
      const hop = await get(signIn, { cookie: joiner.cookie })
      check(
        hop.status === 302 && (hop.location ?? '').startsWith(`${origin}/_fling-pass?t=`),
        `group member sign-in hop: ${hop.status} → ${hop.location}`
      )
    }
    const joined = await sharedWith(appOrigin, joiner)
    check(
      joined.some(s => s.name === name && s.via.groups.includes(slug)),
      `group member GET /api/shared: ${JSON.stringify(joined)}`
    )
    step('through the group: the API, the sign-in hop (a site pass) and shared with me let them in')

    const removed = await as(maker, 'POST', `${path}/members`, { remove: [joiner.email] })
    check(removed.status === 200, `member removes ${joiner.email}: ${removed.status}`)
    if (ctx.comments && !joinerIsAdmin) {
      const outside = await site()
      check(outside.status === 404, `removed from the group, comments: ${outside.status}`)
    }
    if (joiner.cookie && !joinerIsAdmin) {
      await refusedAt(siteUrl, appOrigin, joiner.cookie, 'removed from the group')
    }
    const left = await sharedWith(appOrigin, joiner)
    check(
      !left.some(s => s.name === name),
      `removed from the group, GET /api/shared: ${JSON.stringify(left)}`
    )
    step(
      joinerIsAdmin
        ? 'out of the group: gone from shared with me (an admin still reads the site)'
        : 'out of the group: refused at once by the API, shared with me and the next sign-in hop'
    )

    // An opt-out holds: the joiner turns group emails off (read with the CLI, changed through
    // MCP), is added again, and hears nothing. Their choice goes back to the default after.
    const joinerCli = ctx.flingAs(joiner)
    if (mail) {
      const before = (await joinerCli('notifications')) as NotificationSettingsJson
      check(
        before.cells['group.member_added']?.email === 'on',
        `fling notifications: ${JSON.stringify(before)}`
      )
      const set = await mcpTool(appOrigin, joiner, 'fling_notifications_set', {
        cells: [{ event: 'group.member_added', channel: 'email', value: 'off' }],
      })
      const after = (await mcpTool(appOrigin, joiner, 'fling_notifications', {}))
        ?.structuredContent as NotificationSettingsJson | undefined
      check(
        !set?.isError && after?.cells['group.member_added']?.email === 'off',
        `MCP fling_notifications_set, then fling_notifications: ${JSON.stringify({ set, after })}`
      )
    }

    // Deleting the group while it is the audience's only entry never opens the site up: whoever
    // it let in is refused, and the site is its owner's alone.
    await as(maker, 'POST', `${path}/members`, { add: [joiner.email] })
    if (mail) {
      noEmail(await mail.take(joiner), 'opted out of group emails, added again')
      await joinerCli('notifications', 'set', 'group.member_added', 'email', 'default')
      const sent = (await joinerCli('notifications', 'sent')) as { sent: SentJson[] }
      check(
        sent.sent.some(m => m.eventKeys.includes('site.shared_via_group')),
        `fling notifications sent: ${JSON.stringify(sent)}`
      )
      step(
        'mail: settings read with the CLI and MCP; after an opt-out through MCP, nothing is sent (CLI sets it back)'
      )
    }
    const only = (await fling('access', name, '--remove', maker.email)) as {
      audience?: { emails: unknown[]; groups: unknown[] }
    }
    check(
      only.audience?.emails.length === 0 && only.audience.groups.length === 1,
      `the group alone in the audience: ${JSON.stringify(only.audience)}`
    )
    const deleted = await as(maker, 'DELETE', path)
    check(deleted.status === 204, `member deletes group ${slug}: ${deleted.status}`)
    const after = (await fling('access', name)) as {
      restricted: boolean
      audience?: { groups: { deleted?: boolean }[] }
    }
    check(
      after.restricted && after.audience?.groups.length === 1 && after.audience.groups[0]?.deleted,
      `after the group is deleted: ${JSON.stringify(after)}`
    )
    if (ctx.comments) {
      const refused = await site()
      check(refused.status === 404, `group deleted, its member reads comments: ${refused.status}`)
      const owned = await as(owner, 'GET', `/api/sites/${name}/comments`)
      check(owned.status === 200, `group deleted, the owner reads comments: ${owned.status}`)
    }
    const ownerSite = await as(owner, 'GET', `/api/sites/${name}`)
    check(ownerSite.status === 200, `group deleted, the owner GET /api/sites: ${ownerSite.status}`)
    if (joiner.cookie && owner.cookie) {
      await refusedAt(siteUrl, appOrigin, joiner.cookie, 'group deleted, its member')
      const ownerHop = await get(signIn, { cookie: owner.cookie })
      check(
        ownerHop.status === 302 && (ownerHop.location ?? '').startsWith(`${origin}/_fling-pass?t=`),
        `group deleted, the owner's sign-in hop: ${ownerHop.status} → ${ownerHop.location}`
      )
    }
    step(`group ${slug} deleted: the site stays restricted, to its owner only`)
  } finally {
    // However the step ended, the group goes (already gone: 404).
    const gone = await as(maker, 'DELETE', path)
    check([204, 404].includes(gone.status), `member deletes group ${slug}: ${gone.status}`)
  }
}

/**
 * Owners and publishers, through the CLI: the owner makes the member a publisher, who deploys,
 * finds the site in `fling ls` as its publisher, is refused its access, and rolls back; the owner
 * can't remove the last person owner; the member is made an owner and taken out again; a group's
 * member publishes through the group (with a third user). Mail where the dev drain is. Everything
 * is put back: the roles, the version served and the group.
 */
async function rolesStep(ctx: {
  appOrigin: string
  name: string
  nonce: string
  work: string
  groups: boolean
  fling: (...args: string[]) => Promise<unknown>
  flingAs: (session: Session) => (...args: string[]) => Promise<unknown>
  opts: ScenarioOptions
  step: (line: string) => void
  mail: Mailbox | null
  instance: string
}) {
  const { appOrigin, name, fling, opts, step, mail } = ctx
  const owner = opts.session
  const member = opts.member
  if (!member) {
    step('owners and publishers: needs a second user (skipped)')
    return
  }
  const asMember = ctx.flingAs(member)
  type Roles = {
    role?: string
    owners: { emails: { email: string }[]; groups: { slug: string }[] }
    publishers: { emails: { email: string }[]; groups: { slug: string }[] }
  }
  const emailsOf = (list: Roles['owners']) => list.emails.map(e => e.email)
  const refused = async (what: string, run: Promise<unknown>, want: RegExp) => {
    const err = await run.then(
      () => null,
      (e: Error) => e
    )
    check(err && want.test(err.message), `${what}: want a refusal matching ${want}, got ${err}`)
  }
  const servedBefore = ((await fling('info', name)) as { currentVersionId: string })
    .currentVersionId
  if (mail) {
    await mail.take(member)
    await mail.take(owner)
  }
  const groupSlug = `e2e-${ctx.nonce}-pub`
  const publisherByGroup = opts.outsider
  let groupMade = false
  try {
    // A publisher deploys, and lists the site as theirs to publish.
    const added = (await fling('publishers', name, '--add', member.email)) as Roles
    check(
      emailsOf(added.publishers).includes(member.email) && added.role === 'owner',
      `fling publishers --add: ${JSON.stringify(added)}`
    )
    if (mail) {
      oneEmail(await mail.take(member), ['site.publisher_added'], ctx.instance, 'the new publisher')
      noEmail(await mail.take(owner), 'the owner who added them')
    }
    const dir = siteDir(ctx.work, 'roles', {
      'index.html': page('roles', `published by the member ${ctx.nonce}`),
    })
    const deployed = (await asMember('deploy', dir, '--name', name)) as {
      status: string
      site: CliSite & { role?: string }
    }
    check(
      deployed.status === 'live' && deployed.site.role === 'publisher',
      `the publisher deploys: ${JSON.stringify(deployed)}`
    )
    const versions = (await asMember('versions', name)) as {
      versions: { id: string; publishedBy?: string }[]
    }
    check(
      versions.versions.find(v => v.id === deployed.site.currentVersionId)?.publishedBy ===
        member.email,
      `versions after the publisher's deploy: ${JSON.stringify(versions)}`
    )
    const listed = (await asMember('ls')) as { sites: { name: string; role?: string }[] }
    check(
      listed.sites.some(s => s.name === name && s.role === 'publisher'),
      `the publisher's fling ls: ${JSON.stringify(listed.sites)}`
    )
    step(`${member.email} is a publisher of ${name}: deploys it, and fling ls lists it as theirs`)

    await refused(
      "the publisher's fling access",
      asMember('access', name, '--members'),
      /No site named/
    )
    await refused(
      "the publisher's fling owners --add",
      asMember('owners', name, '--add', member.email),
      /No site named/
    )
    const rolled = (await asMember('rollback', name, servedBefore)) as CliSite
    check(
      rolled.currentVersionId === servedBefore,
      `the publisher rolls back: ${JSON.stringify(rolled)}`
    )
    step('the publisher may not change its access or owners, and rolls it back')

    await refused(
      'removing the last person owner',
      fling('owners', name, '--remove', owner.email),
      /at least one person as an owner/
    )
    const coOwned = (await fling('owners', name, '--add', member.email)) as Roles
    check(
      emailsOf(coOwned.owners).includes(member.email) &&
        !emailsOf(coOwned.publishers).includes(member.email),
      `fling owners --add (a publisher becomes an owner only): ${JSON.stringify(coOwned)}`
    )
    const asOwner = (await asMember('info', name)) as { role?: string; owners?: Roles['owners'] }
    check(asOwner.role === 'owner', `the co-owner's fling info: ${JSON.stringify(asOwner)}`)
    if (mail) {
      oneEmail(await mail.take(member), ['site.owner_added'], ctx.instance, 'the new owner')
    }
    const back = (await fling('owners', name, '--remove', member.email)) as Roles
    check(
      !emailsOf(back.owners).includes(member.email) && emailsOf(back.owners).includes(owner.email),
      `fling owners --remove: ${JSON.stringify(back)}`
    )
    const gone = (await asMember('ls')) as { sites: { name: string }[] }
    check(
      !gone.sites.some(s => s.name === name),
      `out of the owners, the member's fling ls: ${JSON.stringify(gone.sites)}`
    )
    step(
      `the last person owner stays (last_owner); ${member.email} made an owner${mail ? ' (told by email)' : ''}, then taken out`
    )

    // A group's member publishes through the group.
    if (ctx.groups && publisherByGroup) {
      const made = await fetch(`${appOrigin}/api/groups`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${owner.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          slug: groupSlug,
          name: `E2E publishers ${ctx.nonce}`,
          members: [publisherByGroup.email],
        }),
      })
      check(made.status === 201, `owner creates group ${groupSlug}: ${made.status}`)
      groupMade = true
      if (mail) await mail.take(publisherByGroup)
      await fling('publishers', name, '--group', groupSlug)
      if (mail) {
        oneEmail(
          await mail.take(publisherByGroup),
          ['site.publisher_added'],
          ctx.instance,
          'a publisher through a group'
        )
      }
      const viaGroup = (await ctx.flingAs(publisherByGroup)('deploy', dir, '--name', name)) as {
        status: string
        site: CliSite & { role?: string }
      }
      check(
        ['live', 'repointed'].includes(viaGroup.status) && viaGroup.site.role === 'publisher',
        `the group's member deploys: ${JSON.stringify(viaGroup)}`
      )
      step(`${publisherByGroup.email} publishes ${name} through the group ${groupSlug}`)
    } else {
      step(
        'owners and publishers: a publisher through a group needs groups and a third user (skipped)'
      )
    }
  } finally {
    // Put back what the step changed: the roles, the version served and the group.
    const reset = await fetch(`${appOrigin}/api/sites/${name}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${owner.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        owners: { emails: [owner.email], groups: [] },
        publishers: { emails: [], groups: [] },
      }),
    })
    check(reset.status === 200, `the owner resets the roles: ${reset.status}`)
    await fling('rollback', name, servedBefore)
    if (groupMade) {
      const res = await fetch(`${appOrigin}/api/groups/${groupSlug}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${owner.apiKey}` },
      })
      check([204, 404].includes(res.status), `owner deletes group ${groupSlug}: ${res.status}`)
    }
  }
}

/** A grey PNG of `width` × `height`: a stand-in for the thumbnail a browser draws. */
function greyPng(width: number, height: number): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'latin1')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 0, 0, 0, 0], 8)
  const rows = Buffer.alloc((width + 1) * height, 0x99)
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ])
  )
}

/**
 * Thumbnails over HTTP (a real browser draws them; here the PNG is made up): the owner keeps one
 * of the current version, the site reports it, its publisher replaces it and reads it back, someone
 * the site leaves out is refused (404) until its audience names them, and a thumbnail of a version
 * that is no longer current is a 409.
 */
async function thumbnailStep(ctx: {
  appOrigin: string
  name: string
  work: string
  nonce: string
  levels: boolean
  roles: boolean
  audiences: boolean
  fling: (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
}) {
  const { appOrigin, name, fling, step } = ctx
  const thumbnail = (session: Session, method: 'GET' | 'PUT', version?: string) =>
    fetch(
      `${appOrigin}/api/sites/${name}/thumbnail${version ? `?version=${version}` : ''}`,
      method === 'PUT'
        ? {
            method,
            headers: { authorization: `Bearer ${session.apiKey}`, 'content-type': 'image/png' },
            body: greyPng(480, 300),
          }
        : { headers: { authorization: `Bearer ${session.apiKey}` } }
    )
  const dir = siteDir(ctx.work, 'thumb', { 'index.html': page('thumb', `thumb ${ctx.nonce}`) })
  const first = (await fling(
    'deploy',
    dir,
    '--name',
    name,
    ...(ctx.levels ? ['--access', 'only_me'] : [])
  )) as { site: CliSite }
  ctx.made.push(name)
  const v1 = first.site.currentVersionId
  check(v1, `thumbnails: no current version for ${name}`)

  const put = await thumbnail(ctx.opts.session, 'PUT', v1)
  const putBody = await put.text()
  check(put.status === 200, `thumbnail PUT as the owner: ${put.status} ${putBody}`)
  const kept = JSON.parse(putBody) as { versionId: string; updatedAt: string }
  const site = (await (
    await fetch(`${appOrigin}/api/sites/${name}`, {
      headers: { authorization: `Bearer ${ctx.opts.session.apiKey}` },
    })
  ).json()) as { thumbnail?: { versionId: string; updatedAt: string } }
  check(
    kept.versionId === v1 && site.thumbnail?.updatedAt === kept.updatedAt,
    `thumbnail: kept ${JSON.stringify(kept)}, the site says ${JSON.stringify(site.thumbnail)}`
  )
  const own = await thumbnail(ctx.opts.session, 'GET')
  check(
    own.status === 200 && own.headers.get('content-type') === 'image/png',
    `thumbnail GET as the owner: ${own.status} ${own.headers.get('content-type')}`
  )
  step(`the owner kept a thumbnail of ${name}'s current version`)

  const { member, outsider } = ctx.opts
  if (ctx.roles && member) {
    await fling('publishers', name, '--add', member.email)
    const asPublisher = await thumbnail(member, 'PUT', v1)
    check(asPublisher.status === 200, `thumbnail PUT as a publisher: ${asPublisher.status}`)
    const read = await thumbnail(member, 'GET')
    check(read.status === 200, `thumbnail GET as a publisher: ${read.status}`)
    step('its publisher replaced the thumbnail and read it back')
  } else {
    step('thumbnails: no second user or no site roles, so the publisher checks are skipped')
  }

  if (outsider && ctx.levels && ctx.audiences) {
    const refused = await thumbnail(outsider, 'GET')
    check(refused.status === 404, `thumbnail GET by someone left out: ${refused.status}`)
    const notTheirs = await thumbnail(outsider, 'PUT', v1)
    check(notTheirs.status === 404, `thumbnail PUT by someone left out: ${notTheirs.status}`)
    await fling('access', name, '--add', outsider.email)
    const viewer = await thumbnail(outsider, 'GET')
    check(viewer.status === 200, `thumbnail GET by the audience: ${viewer.status}`)
    step('someone the site leaves out gets a 404; once in its audience, they read the thumbnail')
  } else {
    step('thumbnails: no outsider, so the refusal checks are skipped')
  }

  const v2Dir = siteDir(ctx.work, 'thumb-v2', {
    'index.html': page('thumb', `thumb v2 ${ctx.nonce}`),
  })
  await fling('deploy', v2Dir, '--name', name)
  const stale = await thumbnail(ctx.opts.session, 'PUT', v1)
  check(stale.status === 409, `thumbnail of a version no longer current: ${stale.status}`)
  step('a thumbnail of a version that is no longer current is a 409')
}

/**
 * A public site of its own (removed with the others at the end), with a copy of `/30-10-26/` of
 * its own: the member, made a publisher, publishes `/30-10-26/` (or the owner does, without a
 * second user), which makes it a Path. The folder serves the Path's page, hiding the site's copy,
 * while `/` and the other files are the site's first version, still current.
 */
async function pathPublishStep(ctx: {
  name: string
  nonce: string
  work: string
  levels: boolean
  roles: boolean
  paths: boolean
  markdown: boolean
  fling: (...args: string[]) => Promise<unknown>
  flingAs: (session: Session) => (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
}) {
  const { name, nonce, fling, step } = ctx
  const base = siteDir(ctx.work, 'path-base', {
    'index.html': page('changelog', `changelog ${nonce}`),
    'notes.html': page('notes', `notes ${nonce}`),
    '30-10-26/index.html': page('draft', `draft week ${nonce}`),
  })
  const first = (await fling(
    'deploy',
    base,
    '--name',
    name,
    ...(ctx.levels ? ['--access', 'public'] : ['--public'])
  )) as { status: string; site: CliSite }
  ctx.made.push(name)
  check(first.status === 'live', `path publish base: ${JSON.stringify(first)}`)
  const siteUrl = first.site.url
  const v1 = first.site.currentVersionId
  check(v1, 'path publish base: no currentVersionId')
  const member = ctx.roles ? ctx.opts.member : undefined
  if (member) await fling('publishers', name, '--add', member.email)
  const publisher = member ?? ctx.opts.session
  const asPublisher = member ? ctx.flingAs(member) : fling

  const week = siteDir(ctx.work, 'path-week', {
    'index.html': page('week', `week ${nonce}`),
    'chart.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  })
  const published = (await asPublisher('deploy', week, '--name', name, '--path', '30-10-26')) as {
    status: string
    path?: string
    url?: string
    site: CliSite
  }
  check(
    published.status === 'live' &&
      published.path === '30-10-26' &&
      published.url === `${siteUrl}30-10-26/` &&
      published.site.currentVersionId === v1,
    `path publish: ${JSON.stringify(published)}`
  )
  await eventually(
    "the folder serves the Path's page",
    `${siteUrl}30-10-26/`,
    r => r.text.includes(`week ${nonce}`),
    { timeoutMs: ctx.propagationMs }
  )
  const notes = await get(`${siteUrl}notes.html`)
  const chart = await get(`${siteUrl}30-10-26/chart.svg`)
  await eventually(
    '/ is still the site’s own',
    siteUrl,
    r => r.text.includes(`changelog ${nonce}`),
    {
      timeoutMs: ctx.propagationMs,
    }
  )
  check(
    notes.text.includes(`notes ${nonce}`) && chart.status === 200,
    `after the path publish: notes.html ${notes.status}, chart.svg ${chart.status}`
  )
  step(
    `${publisher.email} published the Path /30-10-26/ of ${name}: it hides the site's copy, and the site's version is as it was`
  )
  if (!ctx.paths) {
    step('Paths: list, rollback, home page listing and delete not on this instance (skipped)')
    return
  }
  await pathsLifecycle({ ...ctx, siteUrl, firstWeek: published as { versionId?: string } })
}

interface CliPathList {
  paths: { folder: string; title: string; currentVersionId: string | null }[]
}

/**
 * Paths after the first one: a second Path (Markdown, where the Fling renders it), rollback of one
 * Path alone, `fling paths`, the site's home page listing them through a Paths block (and keeping
 * up as Paths come and go), and deleting a Path.
 */
async function pathsLifecycle(
  ctx: Parameters<typeof pathPublishStep>[0] & {
    siteUrl: string
    firstWeek: { versionId?: string }
  }
) {
  const { name, nonce, fling, step, siteUrl } = ctx
  const wait = { timeoutMs: ctx.propagationMs }
  const weekV1 = ctx.firstWeek.versionId
  check(weekV1, `the Path publish gave no versionId: ${JSON.stringify(ctx.firstWeek)}`)

  // A second Path: Markdown served rendered as the folder's home page, its source with ?raw=1.
  const plan = siteDir(
    ctx.work,
    'path-plan',
    ctx.markdown
      ? { 'index.md': `# Plan ${nonce}\n\n- [x] **ship** it\n` }
      : { 'index.html': page(`Plan ${nonce}`, `plan ${nonce}`) }
  )
  const second = (await fling('deploy', plan, '--name', name, '--path', 'PAY-2')) as {
    status: string
    hints?: { code: string }[]
  }
  check(second.status === 'live', `the second Path: ${JSON.stringify(second)}`)
  check(
    second.hints?.some(h => h.code === 'paths_index_missing'),
    `a second Path under a home page without a Paths block hints paths_index_missing: ${JSON.stringify(second.hints)}`
  )
  if (ctx.markdown) {
    await eventually(
      '/PAY-2/ serves the rendered Markdown',
      `${siteUrl}PAY-2/`,
      r =>
        r.status === 200 &&
        /<h1[^>]*>Plan /.test(r.text) &&
        r.text.includes('<strong>ship</strong>'),
      wait
    )
    const raw = await get(`${siteUrl}PAY-2/index.md?raw=1`)
    check(
      raw.status === 200 && raw.text.startsWith(`# Plan ${nonce}`),
      `?raw=1 gives the Markdown source: ${raw.status} ${raw.text.slice(0, 80)}`
    )
    step(
      '/PAY-2/ is a Path of Markdown: served rendered (GitHub-flavoured), the source with ?raw=1'
    )
  } else {
    await eventually(
      '/PAY-2/ serves its page',
      `${siteUrl}PAY-2/`,
      r => r.text.includes(`plan ${nonce}`),
      wait
    )
  }

  // Roll one Path back alone: the other Path and the site's own pages stay.
  const weekDir = siteDir(ctx.work, 'path-week-2', {
    'index.html': page('week', `week two ${nonce}`),
  })
  await fling('deploy', weekDir, '--name', name, '--path', '30-10-26')
  await eventually(
    '/30-10-26/ serves its second version',
    `${siteUrl}30-10-26/`,
    r => r.text.includes(`week two ${nonce}`),
    wait
  )
  const versions = (await fling('versions', name, '--path', '30-10-26')) as {
    currentVersionId: string
    versions: { id: string }[]
  }
  check(
    versions.versions.length === 2 && versions.currentVersionId !== weekV1,
    `the Path's own versions: ${JSON.stringify(versions)}`
  )
  await fling('rollback', name, weekV1, '--path', '30-10-26')
  await eventually(
    '/30-10-26/ serves its first version again',
    `${siteUrl}30-10-26/`,
    r => r.text.includes(`week ${nonce}`) && !r.text.includes(`week two ${nonce}`),
    wait
  )
  const other = await get(`${siteUrl}PAY-2/`)
  const root = await get(siteUrl)
  check(
    other.status === 200 && root.text.includes(`changelog ${nonce}`),
    `rolling back /30-10-26/ left the rest: /PAY-2/ ${other.status}, / ${root.status}`
  )
  step(
    'rolled /30-10-26/ back to its first version alone: /PAY-2/ and the site’s own pages unchanged'
  )

  const listed = (await fling('paths', name)) as CliPathList
  const folders = listed.paths.map(p => p.folder).sort()
  check(
    JSON.stringify(folders) === JSON.stringify(['30-10-26', 'PAY-2']),
    `fling paths: ${JSON.stringify(listed)}`
  )
  step(`fling paths ${name}: /30-10-26/ and /PAY-2/`)

  // The site's own home page with a Paths block lists the Paths, and keeps up as they change.
  const home = siteDir(ctx.work, 'path-home', {
    'index.html': `<!doctype html><html><head><title>Home</title></head><body><h1>home ${nonce}</h1>\n<!-- fling:paths -->\n</body></html>\n`,
    'notes.html': page('notes', `notes ${nonce}`),
  })
  await fling('deploy', home, '--name', name)
  const lists = (r: Fetched, folder: string) =>
    r.text.includes(`home ${nonce}`) && r.text.includes(`data-folder="${folder}"`)
  await eventually(
    'the home page lists both Paths',
    siteUrl,
    r => lists(r, '30-10-26') && lists(r, 'PAY-2'),
    wait
  )
  const third = siteDir(ctx.work, 'path-third', { 'index.html': page('third', `third ${nonce}`) })
  await fling('deploy', third, '--name', name, '--path', 'PAY-3')
  await eventually('the home page lists the third Path', siteUrl, r => lists(r, 'PAY-3'), wait)
  const data = await eventually(
    '/_fling-paths.json lists the three Paths',
    `${siteUrl}_fling-paths.json`,
    r => r.status === 200 && r.text.includes('"PAY-3"'),
    wait
  )
  check(
    ['30-10-26', 'PAY-2', 'PAY-3'].every(f => data.text.includes(`"${f}"`)),
    `/_fling-paths.json: ${data.text.slice(0, 300)}`
  )
  step(
    'the site’s index.html with <!-- fling:paths --> lists its Paths, and the third one once published'
  )

  // Deleting a Path: its folder 404s and the listing drops it.
  await fling('paths', 'delete', name, 'PAY-3', '--yes')
  await eventually('/PAY-3/ is gone', `${siteUrl}PAY-3/`, r => r.status === 404, wait)
  await eventually(
    'the home page drops the deleted Path',
    siteUrl,
    r => lists(r, 'PAY-2') && !lists(r, 'PAY-3'),
    wait
  )
  step('deleted /PAY-3/: it 404s and the home page no longer lists it')
}

async function pullStep(ctx: {
  appOrigin: string
  name: string
  nonce: string
  work: string
  levels: boolean
  fling: (...args: string[]) => Promise<unknown>
  flingAs: (session: Session) => (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
}) {
  const { name, nonce, fling, step } = ctx
  const original = siteDir(ctx.work, 'pull-original', {
    'index.html': page('pull', `pulled home ${nonce}`),
    'about.html': page('about', `about ${nonce}`),
    'old.html': page('old', `old ${nonce}`),
  })
  const first = (await fling(
    'deploy',
    original,
    '--name',
    name,
    ...(ctx.levels ? ['--access', 'public'] : ['--public'])
  )) as { status: string; site: CliSite }
  ctx.made.push(name)
  check(first.status === 'live', `pull: first deploy: ${JSON.stringify(first)}`)
  const siteUrl = first.site.url
  const v1 = first.site.currentVersionId
  check(v1, 'pull: no currentVersionId')

  type Pulled = { versionId: string; fileCount: number }
  const member = ctx.opts.member
  if (member) {
    const memberDir = join(ctx.work, 'pull-member')
    const pulled = (await ctx.flingAs(member)('pull', name, memberDir)) as Pulled
    check(
      pulled.versionId === v1 && pulled.fileCount === 3,
      `member pull: ${JSON.stringify(pulled)}`
    )
    writeFileSync(join(memberDir, 'index.html'), page('member', `member edit ${nonce}`))
    const refused = await ctx
      .flingAs(member)('deploy', memberDir)
      .then(
        () => false,
        () => true
      )
    check(refused, 'a member who may only view the site deployed their pulled folder')
    step(`${member.email} pulled ${name}, which they may view, but may not deploy it`)
  } else {
    step('pull as a viewer: no member session (skipped)')
  }

  const mine = join(ctx.work, 'pull-mine')
  const stale = join(ctx.work, 'pull-stale')
  for (const dir of [mine, stale]) {
    const pulled = (await fling('pull', name, dir)) as Pulled
    check(
      pulled.versionId === v1 && pulled.fileCount === 3,
      `owner pull: ${JSON.stringify(pulled)}`
    )
  }
  writeFileSync(join(mine, 'index.html'), page('pull', `edited home ${nonce}`))
  rmSync(join(mine, 'old.html'))
  const deployed = (await fling('deploy', mine)) as {
    status: string
    base?: string | null
    changes?: { changed: string[]; added: string[]; removed: string[] }
    site: CliSite
  }
  check(
    deployed.status === 'live' &&
      deployed.base === v1 &&
      deployed.changes?.changed.join() === 'index.html' &&
      deployed.changes.added.length === 0 &&
      deployed.changes.removed.join() === 'old.html',
    `deploy of the pulled folder: ${JSON.stringify(deployed)}`
  )
  const v2 = deployed.site.currentVersionId
  const versions = (await fling('versions', name)) as { versions: { id: string; base?: string }[] }
  check(
    versions.versions.find(v => v.id === v2)?.base === v1,
    `versions after the deploy of the pulled folder: ${JSON.stringify(versions)}`
  )
  await eventually(
    'the edited page is served',
    siteUrl,
    r => r.text.includes(`edited home ${nonce}`),
    {
      timeoutMs: ctx.propagationMs,
    }
  )
  await eventually('the deleted page is gone', `${siteUrl}old.html`, r => r.status === 404, {
    timeoutMs: ctx.propagationMs,
  })
  const about = await get(`${siteUrl}about.html`)
  check(about.text.includes(`about ${nonce}`), `about.html after the deploy: ${about.status}`)
  step(
    `deploying the pulled folder published on ${v1}: index.html changed, old.html removed, about.html kept`
  )

  writeFileSync(join(stale, 'about.html'), page('about', `stale about ${nonce}`))
  const refusal = await fling('deploy', stale).then(
    () => null,
    (error: Error) => error.message
  )
  check(
    refusal?.includes('changed since you pulled'),
    `a deploy of a folder pulled before someone published: ${refusal ?? 'it published'}`
  )
  step('a folder pulled before someone else published is refused, not deployed over their work')

  const read = await mcpTool(ctx.appOrigin, ctx.opts.session, 'fling_read_files', { name })
  const readData = read?.structuredContent as
    | { versionId?: string; files?: { path: string; content?: string }[] }
    | undefined
  check(
    !read?.isError &&
      readData?.versionId === v2 &&
      readData?.files
        ?.find(f => f.path === 'index.html')
        ?.content?.includes(`edited home ${nonce}`),
    `MCP fling_read_files: ${JSON.stringify(read)}`
  )
  const published = await mcpTool(ctx.appOrigin, ctx.opts.session, 'fling_publish', {
    name,
    base: v2,
    files: [{ path: 'about.html', content: page('about', `mcp about ${nonce}`) }],
  })
  check(!published?.isError, `MCP fling_publish on a base: ${JSON.stringify(published)}`)
  await eventually(
    'the page published on the base is served',
    `${siteUrl}about.html`,
    r => r.text.includes(`mcp about ${nonce}`),
    { timeoutMs: ctx.propagationMs }
  )
  const home = await get(siteUrl)
  check(
    home.text.includes(`edited home ${nonce}`),
    `the home page after the MCP publish: ${home.status}`
  )
  step('remote MCP: fling_read_files reads the site, fling_publish on its version changes one file')
}

/** A block a suggestion changes, and what the server cleaned it to. */
interface Suggested {
  id: string
  file: string
  chain: Chain
  kind: Kind
  after: string
}

/** `source` with each suggestion's block replaced by its `after`, every other byte as it was. */
function splicedByHand(source: string, list: Suggested[]): string {
  const ranges = list.map(s => {
    const r = range(source, s.chain, s.kind)
    check(r, `no block ${chainKey(s.chain)} in the file`)
    return { ...r, after: s.after }
  })
  let out = source
  for (const r of ranges.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, r.start) + r.after + out.slice(r.end)
  }
  return out
}

/**
 * Suggested edits (`suggestEdits`): an html site with paragraphs, a list and tables; the publish
 * says nobody can suggest yet (`suggestions_off`), and the member is refused while that holds.
 * Once the owner names them (`fling suggestions … people --email`), the member suggests a text
 * block, a paragraph made a list and a table row, is refused on a block they hashed wrong (409
 * `stale`), and has scripts and handlers cleaned out. The owner lists them (CLI and remote MCP),
 * rejects one, pulls the rest spliced in (every other byte as published) and deploys the folder:
 * the version credits what it took and what was rejected, by the member. A suggestion whose block
 * the owner changes meanwhile is stale and left out of the next pull. Last, Publish accepted takes
 * one in on its base, which the live room announces and the site then serves.
 */
async function suggestStep(ctx: {
  appOrigin: string
  name: string
  nonce: string
  work: string
  levels: boolean
  live: boolean
  fling: (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
}) {
  const { appOrigin, name, nonce, fling, step, opts } = ctx
  const member = opts.member
  if (!member) {
    step('suggestions: no member session to suggest (skipped)')
    return
  }
  const as =
    (session: Session) =>
    (method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(`${appOrigin}/api/sites/${name}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${session.apiKey}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
  const owner = as(opts.session)
  const b = as(member)
  const doc = (title: string, body: string) =>
    `<!doctype html>\n<html>\n<head><title>${title}</title></head>\n<body>\n<main>\n${body}\n</main>\n</body>\n</html>\n`
  const dir = siteDir(ctx.work, 'suggest-original', {
    'index.html': doc(
      'suggest',
      [
        `  <h1>Suggest ${nonce}</h1>`,
        '  <p>The first paragraph, as  the author   spaced it.</p>',
        '  <p>Second paragraph: tea, milk, sugar.</p>',
        '  <ul>\n    <li>Apple</li>\n    <li>Pear</li>\n  </ul>',
        '  <table>\n    <tbody>\n      <tr><td>Kettle</td><td>1</td></tr>\n    </tbody>\n  </table>',
      ].join('\n')
    ),
    'notes/index.html': doc(
      'notes',
      [
        '  <h1>Notes</h1>',
        '  <table>\n    <thead><tr><th>Item</th><th>Qty</th></tr></thead>\n    <tbody>\n      <tr><td>Tea</td><td>1</td></tr>\n    </tbody>\n  </table>',
      ].join('\n')
    ),
  })
  const first = (await fling(
    'deploy',
    dir,
    '--name',
    name,
    ...(ctx.levels ? ['--access', 'public'] : ['--public'])
  )) as { status: string; site: CliSite; hints?: { code: string; url?: string }[] }
  ctx.made.push(name)
  check(first.status === 'live', `suggest: first deploy: ${JSON.stringify(first)}`)
  check(
    first.hints?.some(h => h.code === 'suggestions_off' && h.url === first.site.url),
    `suggest: the publish of an html site nobody can suggest to has no suggestions_off hint: ${JSON.stringify(first.hints)}`
  )
  const siteUrl = first.site.url
  const v1 = first.site.currentVersionId
  check(v1, 'suggest: no currentVersionId')
  step(`deployed ${name}, an html site: the publish hints that nobody can suggest edits yet`)

  /** The live version's html files, as published (remote MCP's fling_read_files). */
  const sources = async (versionId: string) => {
    const read = await mcpTool(appOrigin, opts.session, 'fling_read_files', { name })
    const data = read?.structuredContent as
      | { versionId?: string; files?: { path: string; content?: string }[] }
      | undefined
    check(data?.versionId === versionId, `suggest: fling_read_files: ${JSON.stringify(read)}`)
    const file = (path: string) => {
      const content = data.files?.find(f => f.path === path)?.content
      check(content !== undefined, `suggest: fling_read_files has no ${path}`)
      return content
    }
    return { index: file('index.html'), notes: file('notes/index.html') }
  }
  /** A suggestion's request body for the block `chain` names in `source`. */
  const request = async (
    file: string,
    source: string,
    chain: Chain,
    kind: Kind,
    after: string,
    versionId: string,
    table = false
  ) => {
    const before = blockInFile(source, chain, kind)
    check(before !== null, `suggest: no block ${chainKey(chain)} in ${file}`)
    return { file, chain, kind, table, beforeHash: await hash(before), after, versionId }
  }
  type Made = Suggested & { by: string; status: string; afterText: string }
  const suggest = async (body: Awaited<ReturnType<typeof request>>): Promise<Made> => {
    const res = await b('POST', '/suggestions', body)
    const made = (await res.json()) as Made
    check(
      res.status === 201,
      `suggest: ${member.email} suggesting: ${res.status} ${JSON.stringify(made)}`
    )
    check(
      made.by === member.email && made.status === 'open',
      `suggest: made ${JSON.stringify(made)}`
    )
    return made
  }
  type List = {
    versionId: string | null
    can: { suggest: boolean; take: boolean }
    blocked?: string
    suggestions: Made[]
  }
  const listAs = async (who: typeof owner) => {
    const res = await who('GET', '/suggestions')
    check(res.status === 200, `suggest: GET suggestions: ${res.status}`)
    return (await res.json()) as List
  }

  let src = await sources(v1)
  const p1: Chain = [
    ['main', 1],
    ['p', 1],
  ]
  const p2: Chain = [
    ['main', 1],
    ['p', 2],
  ]
  const ul: Chain = [
    ['main', 1],
    ['ul', 1],
  ]
  const h1: Chain = [
    ['main', 1],
    ['h1', 1],
  ]
  const table: Chain = [
    ['main', 1],
    ['table', 1],
  ]

  // While off: the member can't suggest, and is told why.
  const offList = await listAs(b)
  check(
    !offList.can.suggest && offList.blocked === 'off' && offList.suggestions.length === 0,
    `suggest: the member's list while off: ${JSON.stringify(offList)}`
  )
  const offTry = await b(
    'POST',
    '/suggestions',
    await request('index.html', src.index, p1, 'inner', `Off ${nonce}`, v1)
  )
  await offTry.arrayBuffer()
  check(offTry.status === 404, `suggest: a suggestion while off: ${offTry.status}`)
  step(`${member.email} can't suggest while nobody may (blocked: off, a suggestion is a 404)`)

  const set = (await fling('suggestions', name, 'people', '--email', member.email)) as {
    suggest?: { level: string; emails?: { email: string }[] }
  }
  check(
    set.suggest?.level === 'people' && set.suggest.emails?.some(e => e.email === member.email),
    `suggest: fling suggestions people: ${JSON.stringify(set)}`
  )
  const onList = await listAs(b)
  check(
    onList.can.suggest && !onList.can.take && !onList.blocked && onList.versionId === v1,
    `suggest: the member's list once named: ${JSON.stringify(onList)}`
  )
  step(`fling suggestions ${name} people --email ${member.email}: they can suggest now`)

  // The member suggests: a text block, a paragraph made a list, a table row on another page.
  const text = await suggest(
    await request(
      'index.html',
      src.index,
      p1,
      'inner',
      `The first paragraph, <strong>suggested ${nonce}</strong>.`,
      v1
    )
  )
  const list = await suggest(
    await request(
      'index.html',
      src.index,
      p2,
      'outer',
      `<ul><li>tea ${nonce}</li><li>milk</li><li>sugar</li></ul>`,
      v1
    )
  )
  const row = await suggest(
    await request(
      'notes/index.html',
      src.notes,
      table,
      'inner',
      `<thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody><tr><td>Tea</td><td>1</td></tr><tr><td>Milk ${nonce}</td><td>2</td></tr></tbody>`,
      v1,
      true
    )
  )
  check(
    list.after.startsWith('<ul>') && row.after.includes(`Milk ${nonce}`),
    `suggest: the list and the row as made: ${JSON.stringify({ list, row })}`
  )
  const wrong = await b('POST', '/suggestions', {
    ...(await request('index.html', src.index, h1, 'inner', `Wrong ${nonce}`, v1)),
    beforeHash: '0'.repeat(64),
  })
  const wrongBody = (await wrong.json()) as { error?: { code?: string } }
  check(
    wrong.status === 409 && wrongBody.error?.code === 'stale',
    `suggest: a suggestion on a block hashed wrong: ${wrong.status} ${JSON.stringify(wrongBody)}`
  )
  const dirty = await suggest(
    await request(
      'index.html',
      src.index,
      ul,
      'inner',
      `<li onclick="alert(1)">Apple ${nonce}</li><li>Pear</li><script>alert(2)</script>`,
      v1
    )
  )
  check(
    dirty.after.includes(`Apple ${nonce}`) && !/onclick|<script|alert/i.test(dirty.after),
    `suggest: a suggestion with a script and a handler, as kept: ${dirty.after}`
  )
  step(
    `${member.email} suggested a text block, a paragraph made a list and a table row (notes/); a wrong hash is 409 stale, scripts and handlers are cleaned out`
  )

  // The owner lists them (CLI and remote MCP) and rejects one.
  const made = [text, list, row, dirty]
  const cliList = (await fling('suggestions', name)) as List
  check(
    cliList.can.take &&
      made.every(m => cliList.suggestions.find(s => s.id === m.id)?.status === 'open'),
    `suggest: fling suggestions --json: ${JSON.stringify(cliList)}`
  )
  const mcpList = await mcpTool(appOrigin, opts.session, 'fling_suggestions_list', { name })
  const mcpListed = JSON.stringify(mcpList)
  check(
    !mcpList?.isError && made.every(m => mcpListed.includes(m.id)),
    `suggest: MCP fling_suggestions_list: ${mcpListed}`
  )
  const rejected = await mcpTool(appOrigin, opts.session, 'fling_suggestion_reject', {
    name,
    id: dirty.id,
  })
  check(!rejected?.isError, `suggest: MCP fling_suggestion_reject: ${JSON.stringify(rejected)}`)
  const afterReject = await listAs(owner)
  check(
    afterReject.suggestions.find(s => s.id === dirty.id)?.status === 'rejected' &&
      [text, list, row].every(
        m => afterReject.suggestions.find(s => s.id === m.id)?.status === 'open'
      ),
    `suggest: the list after a rejection: ${JSON.stringify(afterReject)}`
  )
  step('the owner lists the suggestions (CLI and remote MCP) and rejects one (MCP)')

  // Taken in by pull and deploy: the pulled files have them spliced, nothing else changed.
  type Pulled = {
    versionId: string
    suggestions?: { took: { id: string }[]; stale: string[] }
  }
  const pullDir = join(ctx.work, 'suggest-pull')
  const pulled = (await fling('pull', name, pullDir)) as Pulled
  const tookIds = pulled.suggestions?.took.map(s => s.id).sort()
  check(
    pulled.versionId === v1 &&
      tookIds?.join() === [text.id, list.id, row.id].sort().join() &&
      pulled.suggestions?.stale.length === 0,
    `suggest: the owner's pull: ${JSON.stringify(pulled)}`
  )
  const pulledIndex = readFileSync(join(pullDir, 'index.html'), 'utf8')
  const pulledNotes = readFileSync(join(pullDir, 'notes/index.html'), 'utf8')
  check(
    pulledIndex === splicedByHand(src.index, [text, list]),
    `suggest: the pulled index.html is not the published one with the suggestions spliced:\n${pulledIndex}`
  )
  check(
    pulledNotes === splicedByHand(src.notes, [row]),
    `suggest: the pulled notes/index.html is not the published one with the row spliced:\n${pulledNotes}`
  )
  const deployed = (await fling('deploy', pullDir)) as {
    status: string
    base?: string | null
    site: CliSite
  }
  const v2 = deployed.site.currentVersionId
  check(
    deployed.status === 'live' && deployed.base === v1 && v2 && v2 !== v1,
    `suggest: deploy of the pulled folder: ${JSON.stringify(deployed)}`
  )
  await eventually(
    'the suggestions taken in are served',
    siteUrl,
    r => r.text.includes(`suggested ${nonce}`) && r.text.includes(`tea ${nonce}`),
    { timeoutMs: ctx.propagationMs }
  )
  const creditRes = await owner('GET', `/versions/${v2}/suggestions`)
  const credit = (await creditRes.json()) as {
    took: { id: string; by: string }[]
    rejected: { id: string; by: string }[]
  }
  check(
    creditRes.status === 200 &&
      credit.took
        .map(c => c.id)
        .sort()
        .join() === [text.id, list.id, row.id].sort().join() &&
      credit.rejected.map(c => c.id).join() === dirty.id &&
      [...credit.took, ...credit.rejected].every(c => c.by === member.email),
    `suggest: the version's credit: ${creditRes.status} ${JSON.stringify(credit)}`
  )
  const versions = (await fling('versions', name)) as {
    versions: { id: string; suggestions?: { took: number; rejected: number; by: string[] } }[]
  }
  const counts = versions.versions.find(v => v.id === v2)?.suggestions
  check(
    counts?.took === 3 && counts.rejected === 1 && counts.by.join() === member.email,
    `suggest: fling versions: ${JSON.stringify(versions)}`
  )
  const cleared = await listAs(owner)
  check(
    made.every(m => !cleared.suggestions.some(s => s.id === m.id)),
    `suggest: the list after the version took them in: ${JSON.stringify(cleared)}`
  )
  step(
    'fling pull splices the open suggestions in (every other byte as published); fling deploy takes them in, credited to the member, 1 rejected'
  )

  // Stale: the owner changes a block the member suggested on; the next pull leaves it out.
  src = await sources(v2)
  const onH1 = await suggest(
    await request('index.html', src.index, h1, 'inner', `Heading by the member ${nonce}`, v2)
  )
  const plain = join(ctx.work, 'suggest-plain')
  const plainPull = (await fling('pull', name, plain, '--no-suggestions')) as Pulled
  check(
    plainPull.versionId === v2 && !plainPull.suggestions,
    `suggest: pull --no-suggestions: ${JSON.stringify(plainPull)}`
  )
  const plainIndex = readFileSync(join(plain, 'index.html'), 'utf8')
  check(plainIndex === src.index, 'suggest: pull --no-suggestions changed index.html')
  writeFileSync(
    join(plain, 'index.html'),
    plainIndex.replace(`Suggest ${nonce}`, `Owner heading ${nonce}`)
  )
  const third = (await fling('deploy', plain)) as { status: string; site: CliSite }
  const v3 = third.site.currentVersionId
  check(third.status === 'live' && v3, `suggest: the owner's deploy: ${JSON.stringify(third)}`)
  const staleList = (await fling('suggestions', name)) as List
  check(
    staleList.suggestions.find(s => s.id === onH1.id)?.status === 'stale',
    `suggest: a suggestion whose block changed: ${JSON.stringify(staleList)}`
  )
  const laterDir = join(ctx.work, 'suggest-later')
  const later = (await fling('pull', name, laterDir)) as Pulled
  const laterIndex = readFileSync(join(laterDir, 'index.html'), 'utf8')
  check(
    later.versionId === v3 &&
      later.suggestions?.stale.includes(onH1.id) &&
      !later.suggestions.took.some(s => s.id === onH1.id) &&
      laterIndex.includes(`Owner heading ${nonce}`) &&
      !laterIndex.includes(`Heading by the member ${nonce}`),
    `suggest: a pull after the block changed: ${JSON.stringify(later)}`
  )
  step('a suggestion on a block the owner then changed lists as stale, and a pull leaves it out')

  // Publish accepted: the review page's route, on the version reviewed; the live room hears it.
  src = await sources(v3)
  const room = ctx.live ? await liveClient(appOrigin, name, opts.session) : null
  const peer = ctx.live ? await liveClient(appOrigin, name, member) : null
  try {
    if (room && peer) {
      room.send({ type: 'hello' })
      await room.next('welcome')
      peer.send({ type: 'hello' })
      const welcome = await peer.next('welcome')
      check(
        welcome.you.suggest === true,
        `suggest: the member's live ticket: ${JSON.stringify(welcome)}`
      )
      // Suggesting with others: the room passes on the block the member is in and their caret.
      const block = chainKey(p1)
      peer.send({ type: 'editing', path: '/', file: 'index.html', block })
      peer.send({ type: 'caret', caret: { block, start: 2, end: 5 } })
      const editing = await room.next('editing')
      const caret = await room.next('caret')
      check(
        editing.from === welcome.you.id &&
          editing.block === block &&
          caret.from === welcome.you.id &&
          'start' in caret.caret &&
          caret.caret.start === 2,
        `suggest: the member's editing and caret at the owner: ${JSON.stringify({ editing, caret })}`
      )
    }
    const reviewed = await suggest(
      await request('index.html', src.index, p1, 'inner', `Published from review ${nonce}`, v3)
    )
    if (room) await room.next('suggestions')
    const before = await get(siteUrl)
    check(
      before.status === 200 && !before.text.includes(`Published from review ${nonce}`),
      'suggest: the site served a suggestion before anyone took it in'
    )
    const pubRes = await owner('POST', '/suggestions/publish', { ids: [reviewed.id], base: v3 })
    const pub = (await pubRes.json()) as { versionId: string; took: string[]; stale: string[] }
    check(
      pubRes.status === 200 && pub.took.join() === reviewed.id && pub.versionId !== v3,
      `suggest: Publish accepted: ${pubRes.status} ${JSON.stringify(pub)}`
    )
    if (room) await room.next('suggestions')
    await eventually(
      'the suggestion published from review is served',
      siteUrl,
      r => r.text.includes(`Published from review ${nonce}`),
      { timeoutMs: ctx.propagationMs }
    )
    const pubCredit = (await (
      await owner('GET', `/versions/${pub.versionId}/suggestions`)
    ).json()) as { took: { id: string; by: string }[] }
    check(
      pubCredit.took.some(c => c.id === reviewed.id && c.by === member.email),
      `suggest: the credit of the version published from review: ${JSON.stringify(pubCredit)}`
    )
  } finally {
    room?.close()
    peer?.close()
  }
  step(
    `Publish accepted takes a suggestion in on its base; the site serves it only then${ctx.live ? "; the live room passes on the member's editing and caret, and hears each change" : ''}`
  )
}

/** One POST a webhook receiver got: the Standard Webhooks headers and the raw body. */
interface Received {
  id: string
  timestamp: string
  signature: string
  body: string
}

/** A receiver on this machine, for the webhook step: what it got, its URL, and stop. */
async function webhookReceiver(): Promise<{
  url: string
  got: Received[]
  close: () => Promise<void>
}> {
  const got: Received[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => {
      const header = (n: string) => String(req.headers[n] ?? '')
      got.push({
        id: header('webhook-id'),
        timestamp: header('webhook-timestamp'),
        signature: header('webhook-signature'),
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(204).end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/hook`,
    got,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

/** Whether a Standard Webhooks signature header holds `v1,<sig>` for this message and secret. */
function signedBy(secret: string, m: Received): boolean {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const expected = createHmac('sha256', key)
    .update(`${m.id}.${m.timestamp}.${m.body}`)
    .digest('base64')
  return m.signature.split(' ').some(s => s === `v1,${expected}`)
}

interface WebhookMessage {
  id: string
  type: string
  path: string | null
  page: string | null
  site: { name: string }
  data: Record<string, unknown>
}

/**
 * Webhooks: the owner adds one for a site through the API, pointing at a receiver on this machine,
 * and is answered with the settings page for its secret, never the secret; the secret is revealed
 * only to their browser session (an API key gets 403 session_required). Then a Path goes live, a
 * form response is made on its page and, where suggested edits are on, a suggestion on it is taken
 * in with Publish accepted. The dev drain delivers: each message is signed to the Standard
 * Webhooks spec with that secret, under its own id, and `version.live`, `response.created` and
 * `suggestion.taken` name the Path in `path` and a page without a leading or trailing `/`. The
 * webhook is removed at the end.
 */
async function webhooksStep(ctx: {
  appOrigin: string
  name: string
  nonce: string
  work: string
  levels: boolean
  suggestions: boolean
  fling: (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
}) {
  const { appOrigin, name, nonce, fling, opts, step } = ctx
  const folder = `PAY-${nonce}`
  const owner = (method: string, path: string, body?: unknown, browser = false) =>
    fetch(`${appOrigin}/api/sites/${name}${path}`, {
      method,
      headers: {
        ...(browser
          ? { cookie: opts.session.cookie ?? '' }
          : { authorization: `Bearer ${opts.session.apiKey}` }),
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const forms = {
    title: 'Checks',
    forms: [
      {
        id: 'check',
        title: 'Check this page',
        kind: 'page',
        schema: {
          type: 'object',
          required: ['verdict'],
          properties: { verdict: { enum: ['pass', 'fail'] } },
        },
      },
    ],
  }
  const site = siteDir(ctx.work, 'hook-site', {
    'index.html': page('hooks', `hooks ${nonce}`),
    'fling.forms.json': `${JSON.stringify(forms, null, 2)}\n`,
  })
  const deployed = (await fling(
    'deploy',
    site,
    '--name',
    name,
    ...(ctx.levels ? ['--access', 'public'] : ['--public'])
  )) as { status: string; site: CliSite }
  ctx.made.push(name)
  check(deployed.status === 'live', `webhooks: deploy: ${JSON.stringify(deployed)}`)

  const receiver = await webhookReceiver()
  let hookId: string | null = null
  try {
    const addRes = await owner('POST', '/webhooks', { url: receiver.url, events: '*' })
    const added = (await addRes.json()) as { id: string; secretUrl?: string; active: boolean }
    check(
      addRes.status === 201 &&
        added.active &&
        added.secretUrl === `${appOrigin}/sites/${name}/settings#webhook-${added.id}` &&
        !JSON.stringify(added).includes('whsec_'),
      `webhooks: add: ${addRes.status} ${JSON.stringify(added)}`
    )
    hookId = added.id
    const byKey = await owner('GET', `/webhooks/${hookId}/secret`)
    const byKeyBody = (await byKey.json()) as { error?: { code?: string } }
    check(
      byKey.status === 403 && byKeyBody.error?.code === 'session_required',
      `webhooks: the secret by API key: ${byKey.status} ${JSON.stringify(byKeyBody)}`
    )
    const revealed = await owner('GET', `/webhooks/${hookId}/secret`, undefined, true)
    const { secret } = (await revealed.json()) as { secret: string }
    check(
      revealed.status === 200 && /^whsec_/.test(secret),
      `webhooks: the secret by browser session: ${revealed.status}`
    )
    step(
      `added a webhook to ${name}: the answer links its settings page, the secret only in the browser`
    )

    // A Path goes live; a form response on its page; a suggestion there taken in.
    const pathDoc = `<!doctype html>\n<html>\n<head><title>${folder}</title></head>\n<body>\n<main>\n  <p>Ticket ${folder}, as filed.</p>\n</main>\n</body>\n</html>\n`
    const pathDir = siteDir(ctx.work, 'hook-path', { 'index.html': pathDoc })
    const published = (await fling('deploy', pathDir, '--name', name, '--path', folder)) as {
      status: string
      path?: string
    }
    check(
      published.status === 'live' && published.path === folder,
      `webhooks: Path publish: ${JSON.stringify(published)}`
    )
    const respond = await owner('POST', '/comments', {
      path: `/${folder}/`,
      response: { formId: 'check', data: { verdict: 'pass' } },
    })
    check(respond.status === 201, `webhooks: response: ${respond.status} ${await respond.text()}`)
    const expected = ['version.live', 'response.created']
    if (ctx.suggestions) {
      await fling('suggestions', name, 'everyone')
      const listed = (await (await owner('GET', `/suggestions?path=${folder}`)).json()) as {
        versionId: string | null
      }
      check(listed.versionId, `webhooks: the Path's suggestions: ${JSON.stringify(listed)}`)
      const chain: Chain = [
        ['main', 1],
        ['p', 1],
      ]
      const before = blockInFile(pathDoc, chain, 'inner')
      check(before !== null, 'webhooks: no paragraph in the Path page')
      const made = await owner('POST', '/suggestions', {
        file: `${folder}/index.html`,
        chain,
        kind: 'inner',
        table: false,
        beforeHash: await hash(before),
        after: `Ticket ${folder}, resolved.`,
        versionId: listed.versionId,
      })
      const suggestion = (await made.json()) as { id: string }
      check(made.status === 201, `webhooks: suggest: ${made.status} ${JSON.stringify(suggestion)}`)
      const took = await owner('POST', '/suggestions/publish', {
        ids: [suggestion.id],
        base: listed.versionId,
      })
      check(took.status === 200, `webhooks: Publish accepted: ${took.status} ${await took.text()}`)
      expected.push('suggestion.taken')
    }

    // The dev drain delivers what is due; a delivery can land on the next one.
    const messages = () =>
      receiver.got.map(m => ({ raw: m, message: JSON.parse(m.body) as WebhookMessage }))
    const missing = () => expected.filter(t => !messages().some(m => m.message.type === t))
    for (let i = 0; i < 10 && missing().length > 0; i++) {
      const res = await fetch(`${appOrigin}/dev/notify/drain`, { method: 'POST' })
      const drained = (await res.json()) as { webhooks?: unknown }
      check(res.ok && drained.webhooks, `webhooks: the dev drain: ${res.status}`)
      if (missing().length > 0) await sleep(500)
    }
    check(
      missing().length === 0,
      `webhooks: never delivered ${missing().join(', ')}; got ${receiver.got.map(m => m.body).join(' | ')}`
    )
    for (const { raw, message } of messages()) {
      check(
        raw.id === message.id && /^\d+$/.test(raw.timestamp) && signedBy(secret, raw),
        `webhooks: ${message.type} is not signed with the webhook's secret: ${JSON.stringify(raw)}`
      )
      check(
        message.site.name === name && (message.page === null || !/^\/|\/$/.test(message.page)),
        `webhooks: ${message.type}'s site or page: ${raw.body}`
      )
    }
    for (const type of expected) {
      const onPath = messages().filter(m => m.message.type === type && m.message.path === folder)
      check(
        onPath.length > 0,
        `webhooks: no ${type} naming the Path ${folder}: ${receiver.got.map(m => m.body).join(' | ')}`
      )
      if (type !== 'version.live') {
        check(
          onPath.every(m => m.message.page === folder),
          `webhooks: ${type}'s page is not ${folder}: ${onPath.map(m => m.raw.body).join(' | ')}`
        )
      }
    }
    step(
      `the dev drain delivered ${expected.join(', ')}, each signed (Standard Webhooks), naming the Path ${folder} and its page`
    )
  } finally {
    if (hookId) {
      const removed = await owner('DELETE', `/webhooks/${hookId}`)
      await removed.arrayBuffer()
    }
    await receiver.close()
  }
}

async function adminStep(ctx: {
  appOrigin: string
  name: string
  opts: ScenarioOptions
  step: (line: string) => void
}) {
  const { appOrigin, name, opts, step } = ctx
  const admin = opts.admin as Session
  const owner = opts.session.email
  /** As the admin's browser (cookie, with the app's Origin) or their API key. */
  const call = (
    how: { cookie: string } | { key: string },
    method: string,
    path: string,
    body?: unknown
  ) =>
    fetch(`${appOrigin}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        ...('cookie' in how
          ? { cookie: how.cookie, origin: appOrigin }
          : { authorization: `Bearer ${how.key}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const listed = async (how: { cookie: string } | { key: string }) => {
    const res = await call(how, 'GET', `/api/admin/users?q=${encodeURIComponent(owner)}`)
    check(res.status === 200, `admin users list: ${res.status}`)
    const body = (await res.json()) as { users: { email: string }[] }
    check(
      body.users.some(u => u.email === owner),
      `users list: ${JSON.stringify(body.users)}`
    )
  }
  /**
   * Every site's listing, a page at a time by name: the owner's site found by its name's prefix,
   * and among the sites the owner owns or publishes.
   */
  const allSites = async (how: { cookie: string } | { key: string }) => {
    type Page = { sites: { name: string; owner: string }[]; cursor: string | null }
    const page = async (query: string) => {
      const res = await call(how, 'GET', `/api/admin/sites?${query}`)
      check(res.status === 200, `admin sites list ?${query}: ${res.status}`)
      return (await res.json()) as Page
    }
    const byPrefix = await page(`q=${encodeURIComponent(name)}&limit=100`)
    const row = byPrefix.sites.find(s => s.name === name)
    check(
      row?.owner === owner && byPrefix.sites.every(s => s.name.startsWith(name)),
      `sites list ?q=${name}: ${JSON.stringify(byPrefix.sites.map(s => s.name))}`
    )
    const first = await page('limit=1')
    check(
      first.sites.length === 1 && first.cursor !== null,
      `sites list ?limit=1: ${first.sites.length} sites, cursor ${first.cursor}`
    )
    const next = await page(`limit=1&after=${encodeURIComponent(first.cursor ?? '')}`)
    check(
      (next.sites[0]?.name ?? '') > (first.sites[0]?.name ?? ''),
      `sites list after ${first.sites[0]?.name}: ${JSON.stringify(next.sites)}`
    )
    let after = ''
    let found = false
    for (let pages = 0; !found && pages < 50; pages++) {
      const held = await page(
        `owner=${encodeURIComponent(owner)}&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`
      )
      found = held.sites.some(s => s.name === name)
      if (!held.cursor) break
      after = held.cursor
    }
    check(found, `sites list ?owner=${owner} leaves out ${name}`)
  }

  /** The instance's settings: the env keys with their values, the secrets by name only. */
  const settings = async (how: { cookie: string } | { key: string }) => {
    const res = await call(how, 'GET', '/api/admin/settings')
    check(res.status === 200, `admin settings: ${res.status}`)
    const body = (await res.json()) as {
      settings: { key: string; value: unknown }[]
      secrets: Record<string, unknown>[]
    }
    check(
      body.settings.some(s => s.key === 'SITES_DOMAIN' && typeof s.value === 'string'),
      `settings: ${body.settings.length} keys, no SITES_DOMAIN`
    )
    const session = body.secrets.find(s => s.name === 'SESSION_SECRET')
    check(
      session?.set === true &&
        body.secrets.every(s => Object.keys(s).sort().join() === 'group,name,set'),
      `settings' secrets: ${JSON.stringify(body.secrets.map(s => Object.keys(s)))}`
    )
  }

  // Not admins: nothing there. Where one account signs in for both roles there is no non-admin to
  // ask.
  if (admin.email !== owner) {
    const refused = await call({ key: opts.session.apiKey }, 'GET', '/api/admin/users')
    check(refused.status === 404, `a non-admin listing users: ${refused.status}`)
    const noSites = await call({ key: opts.session.apiKey }, 'GET', '/api/admin/sites')
    check(noSites.status === 404, `a non-admin listing every site: ${noSites.status}`)
    const noSettings = await call({ key: opts.session.apiKey }, 'GET', '/api/admin/settings')
    check(noSettings.status === 404, `a non-admin reading the settings: ${noSettings.status}`)
  }

  await listed({ key: admin.apiKey })
  await allSites({ key: admin.apiKey })
  await settings({ key: admin.apiKey })
  // Admin → Usage: every site's counts, and view counting's switch where views are counted. Only
  // read here: the switch reaches every site, so the scenario never sets it; a key may not anyway.
  const usage = await call({ key: admin.apiKey }, 'GET', '/api/admin/usage')
  check(usage.status === 200, `admin usage: ${usage.status}`)
  const usageBody = (await usage.json()) as { viewCounts: boolean; counting?: { on: unknown } }
  check(
    !usageBody.viewCounts || typeof usageBody.counting?.on === 'boolean',
    `admin usage's view counting: ${JSON.stringify(usageBody.counting)}`
  )
  const switchByKey = await call({ key: admin.apiKey }, 'PUT', '/api/admin/usage/view-counting', {
    on: usageBody.counting?.on ?? true,
  })
  check(switchByKey.status === 404, `view counting set with an API key: ${switchByKey.status}`)
  const viaKey = await call({ key: admin.apiKey }, 'POST', '/api/admin/impersonate', {
    email: owner,
  })
  check(viaKey.status === 403, `impersonating with an API key: ${viaKey.status}`)
  // Someone else's site: the key reads it and changes nothing; changes need the browser session.
  const othersSite = admin.email !== owner
  let spa = false
  if (othersSite) {
    const read = await call({ key: admin.apiKey }, 'GET', `/api/sites/${name}`)
    const detail = read.ok ? ((await read.json()) as { owner?: string; spa?: boolean }) : {}
    check(
      read.status === 200 && detail.owner === owner,
      `admin key GET /api/sites/${name}: ${read.status} ${JSON.stringify(detail)}`
    )
    spa = detail.spa === true
    const change = await call({ key: admin.apiKey }, 'PATCH', `/api/sites/${name}`, { spa })
    check(change.status === 404, `admin key PATCH /api/sites/${name}: ${change.status}`)
  }
  if (!admin.cookie) {
    step(
      `admin (API key): lists users (${owner} included), every site a page at a time (${name} by its name and by its owner) the settings (secrets by name only) and Admin → Usage (view counting read, not set with a key)${othersSite ? `; reads ${name} but may not change it` : ''}; may not impersonate with a key`
    )
    return
  }
  const own = { cookie: admin.cookie }
  await listed(own)
  await allSites(own)
  await settings(own)

  const started = await call(own, 'POST', '/api/admin/impersonate', { email: owner })
  check(started.status === 200, `impersonate ${owner}: ${started.status} ${await started.text()}`)
  const as = { cookie: withCookies(admin.cookie, started) }
  const me = (await (await call(as, 'GET', '/api/me')).json()) as {
    email?: string
    impersonator?: string
  }
  check(
    me.email === owner && me.impersonator === admin.email,
    `/api/me while impersonating: ${JSON.stringify(me)}`
  )
  const sites = (await (await call(as, 'GET', '/api/sites')).json()) as {
    sites?: { name: string }[]
  }
  check(
    sites.sites?.some(s => s.name === name),
    `the owner's sites, impersonated: ${JSON.stringify(sites)}`
  )

  // No API key for them (`fling login`'s browser half).
  const cli = await call(
    as,
    'GET',
    `/auth/cli?redirect_uri=${encodeURIComponent('http://127.0.0.1:9/callback')}&hostname=e2e&state=e2e`
  )
  const back = new URL(cli.headers.get('location') ?? 'http://invalid/')
  check(
    back.searchParams.get('error') === 'impersonating' && !back.searchParams.get('key'),
    `fling login while impersonating: ${cli.status} ${cli.headers.get('location')}`
  )

  const stopped = await call(as, 'POST', '/api/admin/impersonate/stop')
  check(stopped.status === 200, `stop impersonating: ${stopped.status}`)
  const after = { cookie: withCookies(as.cookie, stopped) }
  const self = (await (await call(after, 'GET', '/api/me')).json()) as {
    email?: string
    admin?: boolean
    impersonator?: string
  }
  check(
    self.email === admin.email && self.admin === true && !self.impersonator,
    `/api/me after stopping: ${JSON.stringify(self)}`
  )
  const audit = (await (await call(after, 'GET', '/api/admin/audit')).json()) as {
    entries: { action: string; actor: string; target: string }[]
  }
  const [latest, before] = audit.entries
  check(
    latest?.action === 'impersonation.stop' &&
      before?.action === 'impersonation.start' &&
      [latest, before].every(e => e.actor === admin.email && e.target === owner),
    `audit: ${JSON.stringify(audit.entries.slice(0, 2))}`
  )
  if (othersSite) {
    // The same setting again: a change to the owner's site, on the record, that alters nothing.
    const changed = await call(after, 'PATCH', `/api/sites/${name}`, { spa })
    check(changed.status === 200, `admin session PATCH /api/sites/${name}: ${changed.status}`)
    const logged = (await (await call(after, 'GET', '/api/admin/audit')).json()) as {
      entries: { action: string; actor: string; target: string; owner?: string; change?: string }[]
    }
    const [entry] = logged.entries
    check(
      entry?.action === 'site.change' &&
        entry.change === 'site.settings' &&
        entry.actor === admin.email &&
        entry.target === name &&
        entry.owner === owner,
      `audit after an admin's change: ${JSON.stringify(logged.entries.slice(0, 1))}`
    )
  }
  step(
    `admin: lists users, every site (${name} included) and the settings; impersonates ${owner}, sees ${name}, is refused an API key, stops (audited)${othersSite ? `; changes ${name} from the browser (audited)` : ''}`
  )
}

interface CliLogLine {
  kind: 'request' | 'output'
  method?: string
  path?: string
  status?: number
  viewer?: string | null
  versionId: string
  text?: string
}

/** A viewer id: `v_` and 13 base32 characters. */
const VIEWER_ID_RE = /^v_[a-z2-7]{13}$/

/**
 * One of examples/site-servers, copied to `dest` as a person would have it: without its
 * node_modules or local secrets. `deps` are linked from the workspace's own install (the example's
 * package.json asks for the same majors), so the CLI under test bundles them with no npm install
 * and no registry.
 */
function exampleCopy(example: string, dest: string, deps: string[] = []): string {
  const src = join(REPO, 'examples', 'site-servers', example)
  cpSync(src, dest, {
    recursive: true,
    filter: from => !/(^|\/)(node_modules|\.env(\.local)?)$/.test(from.slice(src.length)),
  })
  if (deps.length) mkdirSync(join(dest, 'node_modules'), { recursive: true })
  for (const dep of deps) {
    const installed = [
      join(REPO, 'apps', 'api', 'node_modules', dep),
      join(REPO, 'packages', 'shared', 'node_modules', dep),
    ].find(p => existsSync(p))
    check(installed, `${dep} is not installed in the workspace (pnpm install)`)
    symlinkSync(realpathSync(installed), join(dest, 'node_modules', dep), 'dir')
  }
  return dest
}

/**
 * The e2e's site data server: documents by id, upload and download links, and, where the runtime
 * gives it a token (FLING_DATA_TOKEN: the Node runtimes, AWS), a call to the site-data route with
 * another site's id on its own token's signature, which must be refused.
 */
const DATA_SERVER = `import { db, files } from '${SERVER_HELPER_MODULE}'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const failed = err => json({ error: err.code ?? 'error', message: err.message }, err.status ?? 500)

export default {
  async fetch(request) {
    const url = new URL(request.url)
    const path = url.pathname
    try {
      if (path === '/api/health') return json({ ok: true })
      const notes = db.collection('notes')
      if (path === '/api/notes' && request.method === 'POST') {
        const { text, tag } = await request.json()
        const id = await db.id()
        return json(await notes.put(id, { text, tag }))
      }
      const tag = url.searchParams.get('tag')
      if (path === '/api/notes' && tag) return json(await notes.list({ where: { tag }, limit: 50 }))
      if (path === '/api/notes') return json(await notes.list({ limit: 50 }))
      if (path === '/api/indexes') return json(await db.usage())
      if (path === '/api/watch') {
        const field = url.searchParams.get('field')
        return json(await notes.watch(field ? { where: { [field]: url.searchParams.get('value') } } : {}))
      }
      if (path.startsWith('/api/notes/')) return json({ note: await notes.get(path.slice(11)) })
      if (path === '/api/upload') {
        const { key, size, type } = await request.json()
        return json(await files.uploadUrl(key, { size, type }))
      }
      if (path === '/api/download') return json(await files.downloadUrl(url.searchParams.get('key')))
      if (path === '/api/way') {
        const token = process.env.FLING_DATA_TOKEN
        return json(token ? { way: 'token', site: token.slice(0, token.lastIndexOf('.')) } : { way: 'binding' })
      }
      if (path === '/api/forge') {
        const { site, id } = await request.json()
        const token = process.env.FLING_DATA_TOKEN
        const forged = site + token.slice(token.lastIndexOf('.'))
        const res = await fetch(process.env.FLING_DATA_URL + '/get', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + forged, 'content-type': 'application/json' },
          body: JSON.stringify({ collection: 'notes', id }),
        })
        return json({ status: res.status, body: await res.text() })
      }
      return json({ error: 'No such endpoint' }, 404)
    } catch (err) {
      return failed(err)
    }
  },
}
`

/**
 * Site data and site files (the `siteData` and `siteFiles` capabilities): a server writes notes
 * and lists them by id; it hands out a link the scenario uploads a file to, then a link it
 * downloads the file back from. A second site's server, the same code, finds none of the first's
 * notes and, where servers hold a token, a token for the first site forged from its own is
 * refused. Where the instance has live rooms (`siteRealtime`), a page's socket from the server's
 * watch hears a note written through the server; elsewhere the watch is refused (`realtime_off`).
 */
async function siteDataStep(ctx: {
  appOrigin: string
  nonce: string
  work: string
  fling: (...args: string[]) => Promise<unknown>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
  realtime: boolean
}) {
  const { nonce, work, fling, made, opts, step, propagationMs } = ctx
  const viewer = opts.member?.siteCookie ? opts.member : opts.session
  const cookie: Record<string, string> = viewer.siteCookie ? { cookie: viewer.siteCookie } : {}

  const publish = async (label: string, config: Record<string, unknown> = {}) => {
    const name = `e2e-${nonce}-${label}`
    const dir = siteDir(work, label, {
      'index.html': page(label, `${label} ${nonce}`),
      'fling.json': JSON.stringify({ server: 'server.mjs', health: '/api/health', ...config }),
      'server.mjs': DATA_SERVER,
    })
    const again = made.includes(name)
    if (!again) made.push(name)
    const out = (await fling('deploy', dir, '--name', name, '--access', 'members')) as {
      status: string
      site: CliSite
      indexes?: { added: { collection: string; fields: string[] }[] }
    }
    // Published again with only fling.json changed, the files are the live version's.
    check(
      out.status === 'live' || (again && out.status === 'unchanged'),
      `deploy ${name}: ${JSON.stringify(out)}`
    )
    const base = viewer.siteCookie
      ? out.site.url
      : ((await fling('share', name)) as CliSite).shareUrl
    check(base, `no address for ${name}`)
    await eventually(`${name}'s server answers`, `${base}api/health`, r => r.status === 200, {
      timeoutMs: propagationMs,
      headers: cookie,
    })
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path.replace(/^\//, '')}`, {
        method,
        headers: {
          ...cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      let parsed: unknown = null
      try {
        parsed = JSON.parse(text)
      } catch {
        // not JSON
      }
      return { status: res.status, text, json: parsed as Record<string, unknown> | null }
    }
    return { name, call, indexes: out.indexes }
  }

  const first = await publish('data-a')
  const written: string[] = []
  for (const text of ['one', 'two', 'three']) {
    const tag = text === 'two' ? 'b' : 'a'
    const res = await first.call('POST', '/api/notes', { text: `${text} ${nonce}`, tag })
    const id = res.json?.id
    check(
      res.status === 200 && typeof id === 'string',
      `POST /api/notes: ${res.status} ${res.text}`
    )
    written.push(id)
  }
  const listed = await first.call('GET', '/api/notes')
  const ids = ((listed.json?.items as { id: string }[] | undefined) ?? []).map(n => n.id)
  check(
    listed.status === 200 && JSON.stringify(ids) === JSON.stringify(written),
    `GET /api/notes (by id, in the order written): ${listed.text}`
  )
  const one = await first.call('GET', `/api/notes/${written[1]}`)
  check(
    (one.json?.note as { text?: string } | null)?.text === `two ${nonce}`,
    `GET /api/notes/<id>: ${one.text}`
  )
  step(`site data: ${first.name}'s server wrote 3 notes and lists them by id, in order`)

  await siteIndexStep({ ...ctx, publish, written })
  await siteRealtimeStep({ ...ctx, call: first.call })

  const content = `site file ${nonce}\n`
  const bytes = new TextEncoder().encode(content)
  const key = `uploads/${nonce}.txt`
  const link = await first.call('POST', '/api/upload', {
    key,
    size: bytes.byteLength,
    type: 'text/plain',
  })
  const upload = link.json as { url?: string; headers?: Record<string, string> } | null
  check(link.status === 200 && upload?.url, `POST /api/upload: ${link.status} ${link.text}`)
  const put = await fetch(upload.url, {
    method: 'PUT',
    headers: upload.headers ?? {},
    body: bytes,
  })
  check(put.ok, `PUT to the upload link: ${put.status} ${await put.text()}`)
  const download = await first.call('GET', `/api/download?key=${encodeURIComponent(key)}`)
  const downloadUrl = (download.json as { url?: string } | null)?.url
  check(download.status === 200 && downloadUrl, `GET /api/download: ${download.text}`)
  const fetched = await fetch(downloadUrl)
  const got = await fetched.text()
  check(fetched.ok && got === content, `GET the download link: ${fetched.status} ${got}`)
  step('site files: an upload link took the file, a download link gave it back')

  const second = await publish('data-b')
  const peek = await second.call('GET', `/api/notes/${written[0]}`)
  const none = await second.call('GET', '/api/notes')
  check(
    peek.status === 200 &&
      peek.json?.note === null &&
      ((none.json?.items as unknown[] | undefined) ?? []).length === 0,
    `${second.name} sees ${first.name}'s notes: ${peek.text} ${none.text}`
  )
  const way = await first.call('GET', '/api/way')
  if (way.json?.way === 'token') {
    const forged = await second.call('POST', '/api/forge', { site: way.json.site, id: written[0] })
    const answer = forged.json as { status?: number; body?: string } | null
    check(
      answer?.status === 401 && !(answer.body ?? '').includes(nonce),
      `a token for ${first.name} forged by ${second.name}'s server: ${forged.text}`
    )
    step(
      `isolation: ${second.name} reads none of ${first.name}'s notes; a token for it forged from its own is refused (401)`
    )
  } else {
    step(
      `isolation: ${second.name} reads none of ${first.name}'s notes (its binding is bound to its own site)`
    )
  }

  await siteDataOwnerStep({ ...ctx, first: first.name, second, written, key })
}

/**
 * The owner's side of site data (part of siteDataStep), through `fling data`: the first site's
 * summary counts its notes and file, a note reads back, its export imports into the second site
 * (whose server then lists the notes), and clearing the second leaves it empty.
 */
async function siteDataOwnerStep(ctx: {
  work: string
  nonce: string
  fling: (...args: string[]) => Promise<unknown>
  step: (line: string) => void
  first: string
  second: {
    name: string
    call: (
      method: string,
      path: string
    ) => Promise<{ text: string; json: Record<string, unknown> | null }>
  }
  written: string[]
  key: string
}) {
  const { fling, step, first, second, written } = ctx
  const summary = (await fling('data', first)) as {
    data: { collections: { name: string; documents: number }[] }
    files: { files: number; bytes: number }
  }
  const notes = summary.data.collections.find(c => c.name === 'notes')
  check(
    (notes?.documents ?? 0) >= written.length && summary.files.bytes > 0,
    `fling data ${first}: ${JSON.stringify(summary)}`
  )
  const doc = (await fling('data', first, 'get', 'notes', written[1] as string)) as {
    text?: string
  }
  check(doc.text === `two ${ctx.nonce}`, `fling data ${first} get notes: ${JSON.stringify(doc)}`)
  step(`fling data: ${first}'s owner sees its notes and file, and reads a note`)

  const zip = join(ctx.work, `${first}-data.zip`)
  await fling('data', first, 'export', '--out', zip)
  await fling('data', second.name, 'import', zip)
  const listed = await second.call('GET', '/api/notes')
  const ids = ((listed.json?.items as { id: string }[] | undefined) ?? []).map(n => n.id)
  check(
    written.every(id => ids.includes(id)),
    `${second.name} after importing ${first}'s export: ${listed.text}`
  )
  const file = (await fling('data', second.name, 'files')) as { items: { key: string }[] }
  check(
    file.items.some(f => f.key === ctx.key),
    `fling data ${second.name} files: ${JSON.stringify(file)}`
  )
  await fling('data', second.name, 'clear', '--yes')
  const empty = await second.call('GET', '/api/notes')
  check(
    ((empty.json?.items as unknown[] | undefined) ?? []).length === 0,
    `${second.name} after fling data clear: ${empty.text}`
  )
  step(
    `fling data: ${first}'s export imported into ${second.name}, whose server lists the notes; clear --yes emptied it`
  )
}

/**
 * Site data's change pings (part of siteDataStep): with `siteRealtime`, the server's watch on its
 * notes opens a socket as a page would, which hears the note the server writes next (its id and
 * `put`, never its text), and a watch on a field no index starts with is refused (`watch_index`).
 * Without it, the watch is refused with `realtime_off`.
 */
async function siteRealtimeStep(ctx: {
  nonce: string
  realtime: boolean
  step: (line: string) => void
  call: (
    method: string,
    path: string,
    body?: unknown
  ) => Promise<{ status: number; text: string; json: Record<string, unknown> | null }>
}) {
  const { call, nonce, step } = ctx
  const watch = await call('GET', '/api/watch')
  if (!ctx.realtime) {
    check(
      watch.status === 403 && watch.json?.error === 'realtime_off',
      `a watch without live rooms: ${watch.status} ${watch.text}`
    )
    step('site data realtime: no live rooms here, so a watch is refused (realtime_off)')
    return
  }
  const url = watch.json?.url
  check(watch.status === 200 && typeof url === 'string', `GET /api/watch: ${watch.text}`)
  const unindexed = await call('GET', '/api/watch?field=text&value=x')
  check(
    unindexed.status === 400 && unindexed.json?.error === 'watch_index',
    `a watch on a field no index starts with: ${unindexed.status} ${unindexed.text}`
  )
  const ws = new WebSocket(url)
  const heard: { type?: string; collection?: string; id?: string; op?: string }[] = []
  ws.addEventListener('message', e => void heard.push(JSON.parse(String(e.data))))
  try {
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve())
      ws.addEventListener('error', () => reject(new ScenarioError('the watch socket failed')))
    })
    // Whatever a page sends on its watch is ignored.
    ws.send(JSON.stringify({ type: 'hello' }))
    const written = await call('POST', '/api/notes', { text: `pinged ${nonce}`, tag: 'a' })
    const id = written.json?.id
    check(written.status === 200 && typeof id === 'string', `POST /api/notes: ${written.text}`)
    const deadline = Date.now() + 10_000
    while (!heard.some(m => m.id === id)) {
      check(Date.now() < deadline, `no ping for note ${id}: ${JSON.stringify(heard)}`)
      await new Promise(r => setTimeout(r, 50))
    }
    const ping = heard.find(m => m.id === id)
    check(
      JSON.stringify(ping) ===
        JSON.stringify({ type: 'change', collection: 'notes', id, op: 'put' }),
      `the ping for note ${id}: ${JSON.stringify(heard)}`
    )
    check(
      !JSON.stringify(heard).includes(nonce) && heard.every(m => m.type === 'change'),
      `the watch heard more than pings: ${JSON.stringify(heard)}`
    )
    step(
      'site data realtime: a watch socket heard { change, notes, id, put } after a write, nothing else; a watch on an unindexed field is refused (watch_index)'
    )
  } finally {
    ws.close(1000)
  }
}

/**
 * A site data index (part of siteDataStep): the site published again with `fling.json` declaring
 * one, which the deploy's result shows added; where the runtime has `/dev/maintain` (its index
 * grace short, SITE_DATA_INDEX_GRACE_SECONDS), the tick builds it and the server lists by it.
 */
async function siteIndexStep(ctx: {
  appOrigin: string
  step: (line: string) => void
  propagationMs: number
  written: string[]
  publish: (
    label: string,
    config?: Record<string, unknown>
  ) => Promise<{
    name: string
    call: (
      method: string,
      path: string,
      body?: unknown
    ) => Promise<{ status: number; text: string; json: Record<string, unknown> | null }>
    indexes?: { added: { collection: string; fields: string[] }[] }
  }>
}) {
  const { appOrigin, step, written } = ctx
  const again = await ctx.publish('data-a', { indexes: { notes: ['tag'] } })
  check(
    again.indexes?.added.some(i => i.collection === 'notes' && i.fields.join() === 'tag') === true,
    `deploy declaring notes(tag): ${JSON.stringify(again.indexes)}`
  )
  step(`site data: ${again.name} published with an index on notes(tag), added and building`)
  const tick = async () => {
    const res = await fetch(`${appOrigin}/dev/maintain`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    })
    const json = (res.headers.get('content-type') ?? '').includes('application/json')
    await res.arrayBuffer()
    return res.status === 200 && json
  }
  const deadline = Date.now() + Math.max(30_000, ctx.propagationMs)
  let state: string | undefined
  for (;;) {
    if (!(await tick())) {
      step('site data: no /dev/maintain to run the tick here (index build skipped)')
      return
    }
    const usage = await again.call('GET', '/api/indexes')
    const notes = (
      usage.json?.collections as { name: string; indexes: { state: string }[] }[] | undefined
    )?.find(c => c.name === 'notes')
    state = notes?.indexes[0]?.state
    if (state === 'ready') break
    check(Date.now() < deadline, `notes(tag) never built: ${usage.text}`)
    await new Promise(r => setTimeout(r, 500))
  }
  const byTag = await again.call('GET', '/api/notes?tag=a')
  const ids = ((byTag.json?.items as { id: string }[] | undefined) ?? []).map(n => n.id)
  check(
    byTag.status === 200 && JSON.stringify(ids) === JSON.stringify([written[0], written[2]]),
    `GET /api/notes?tag=a (by the index): ${byTag.text}`
  )
  step('site data: the maintenance tick built notes(tag), and the server lists by it')
}

/**
 * Site servers (the `servers` capability): the workshop-quote example (Hono and zod, bundled by
 * the CLI) waits for its site secret on its first publish and goes live once `fling secrets set
 * --from` sets it; its `/api/*` answers a member with their viewer (an id, the email), validates,
 * refuses a cross-origin write, keeps its bundle and build inputs unserved, sends anonymous
 * visitors to sign in and, restricted, answers an outsider as a missing site; its own 404 arrives
 * as JSON; `fling logs` has the request line with the viewer id, never the email. A plain
 * node:http server publishes and answers with another viewer id for the same person; rolled back
 * to a version without a server, `/api/*` is a plain path again. Over the remote MCP, the
 * dependency-free template publishes as it is. Calls the example's Slack route only without a
 * viewer (a 401 through the share link): the example's health check takes only a hooks.slack.com
 * address, so nothing local can stand in for Slack.
 */
async function serversStep(ctx: {
  appOrigin: string
  nonce: string
  work: string
  meta: InstanceMetadata
  fling: (...args: string[]) => Promise<unknown>
  flingTry: (...args: string[]) => Promise<{ ok: boolean; json: unknown; output: string }>
  made: string[]
  opts: ScenarioOptions
  step: (line: string) => void
  propagationMs: number
}) {
  const { appOrigin, nonce, work, fling, flingTry, made, opts, step, propagationMs } = ctx
  const quoteName = `e2e-${nonce}-quote`
  const nodeName = `e2e-${nonce}-node`
  const owner = opts.session
  // The viewer: a member who isn't the site's owner, where there is one. A browser's `fling_site`
  // is how a request reaches a members-only site's server with a viewer; without one (a session
  // signed in by key), the server is called through the share link, with no viewer.
  const viewer = opts.member?.siteCookie ? opts.member : owner
  const withViewer = viewer.siteCookie !== undefined
  const egress = ctx.meta.capabilities.serversEgress === true ? 'open' : 'none'

  // The first publish: the files upload, the version waits for SLACK_WEBHOOK_URL.
  const quoteDir = exampleCopy('workshop-quote', join(work, 'workshop-quote'), ['hono', 'zod'])
  const webhook = `https://hooks.slack.com/services/T00000000/B00000000/e2e${nonce}`
  writeFileSync(join(quoteDir, '.env'), `SLACK_WEBHOOK_URL=${webhook}\nNOT_DECLARED=e2e\n`)
  made.push(quoteName)
  const waiting = await flingTry('deploy', quoteDir, '--name', quoteName, '--access', 'members')
  const refusal = (waiting.json as { error?: { code?: string; secrets?: string[] } } | null)?.error
  check(
    !waiting.ok &&
      refusal?.code === 'secrets_missing' &&
      refusal.secrets?.includes('SLACK_WEBHOOK_URL'),
    `first deploy of ${quoteName}: ${waiting.ok ? 'live' : waiting.output}`
  )
  const listed = (await fling('secrets', 'ls', quoteName)) as { secrets: { name: string }[] }
  check(listed.secrets.length === 0, `fling secrets ls before: ${JSON.stringify(listed)}`)
  step(`deployed ${quoteName} (hono, zod bundled): the version waits for SLACK_WEBHOOK_URL`)

  // Setting it from the folder's .env (that name only) puts the waiting version live.
  const set = (await fling(
    'secrets',
    'set',
    quoteName,
    'SLACK_WEBHOOK_URL',
    '--from',
    join(quoteDir, '.env')
  )) as {
    secrets: { name: string; deployed?: { versionId: string; url?: string; error?: string } }[]
  }
  const deployed = set.secrets[0]?.deployed
  check(deployed?.url && !deployed.error, `fling secrets set --from .env: ${JSON.stringify(set)}`)
  const after = (await fling('secrets', 'ls', quoteName)) as {
    secrets: { name: string }[]
    missing: string[]
  }
  check(
    after.missing.length === 0 && after.secrets.map(s => s.name).join() === 'SLACK_WEBHOOK_URL',
    `fling secrets ls after (only the name asked for is set): ${JSON.stringify(after)}`
  )
  const siteUrl = deployed.url
  const shared = (await fling('share', quoteName)) as { shareUrl?: string }
  check(shared.shareUrl, `share ${quoteName}: ${JSON.stringify(shared)}`)
  const base = withViewer ? siteUrl : shared.shareUrl
  const cookie: Record<string, string> = withViewer ? { cookie: viewer.siteCookie as string } : {}
  const health = await eventually(
    'the waiting version went live',
    `${base}api/health`,
    r => r.status === 200,
    { timeoutMs: propagationMs, headers: cookie }
  )
  check(JSON.parse(health.text).ok === true, `GET /api/health: ${health.text}`)
  step(`fling secrets set --from .env: version ${deployed.versionId} is live, /api/health 200`)

  const call = async (
    method: string,
    path: string,
    opts2: { body?: unknown; headers?: Record<string, string>; at?: string } = {}
  ) => {
    const res = await fetch(`${opts2.at ?? base}${path.replace(/^\//, '')}`, {
      method,
      redirect: 'manual',
      headers: {
        ...cookie,
        ...(opts2.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...opts2.headers,
      },
      body: opts2.body === undefined ? undefined : JSON.stringify(opts2.body),
    })
    const text = await res.text()
    let json: unknown = null
    try {
      json = JSON.parse(text)
    } catch {
      // not JSON
    }
    return { status: res.status, headers: res.headers, text, json }
  }

  // Who is calling: the viewer, with a forged header from the browser ignored.
  const me = await call('GET', '/api/me', {
    headers: { 'x-fling-viewer': JSON.stringify({ id: 'v_forged', email: 'forged@example.test' }) },
  })
  const meBody = me.json as { id?: string; email?: string | null; guest?: boolean } | null
  let viewerId: string | null = null
  if (withViewer) {
    check(
      me.status === 200 &&
        VIEWER_ID_RE.test(meBody?.id ?? '') &&
        meBody?.email === viewer.email &&
        meBody.guest === false,
      `GET /api/me as ${viewer.email}: ${me.status} ${me.text}`
    )
    viewerId = meBody.id as string
  } else {
    check(me.status === 200 && meBody?.email === null, `GET /api/me via the share link: ${me.text}`)
  }
  const cache = me.headers.get('cache-control') ?? ''
  check(cache.includes('private') && cache.includes('no-store'), `/api/me cache-control: ${cache}`)
  step(
    withViewer
      ? `GET /api/me as ${viewer.email}: viewer id ${viewerId}, the email, not a guest; a forged x-fling-viewer is ignored; private, no-store`
      : 'GET /api/me through the share link: no viewer (no browser session); private, no-store'
  )

  // The page's own call (same origin), a curl-like one (no origin), and the validation's 400.
  const origin = new URL(base).origin
  const quote = await call('POST', '/api/quote', {
    body: { people: 12, days: 2, format: 'onsite' },
    headers: { origin, 'sec-fetch-site': 'same-origin' },
  })
  check(
    quote.status === 200 && (quote.json as { total?: number } | null)?.total === 11546,
    `POST /api/quote: ${quote.status} ${quote.text}`
  )
  const invalid = await call('POST', '/api/quote', {
    body: { people: 0, days: 2, format: 'remote' },
  })
  check(
    invalid.status === 400 &&
      typeof (invalid.json as { error?: unknown } | null)?.error === 'string',
    `POST /api/quote, people 0: ${invalid.status} ${invalid.text}`
  )
  // Another site's page posting as the visitor: refused before the server.
  const otherSite = origin.replace(/\/\/[^.]+\./, `//e2e-${nonce}-elsewhere.`)
  const crossed = await call('POST', '/api/quote', {
    body: { people: 12, days: 2, format: 'onsite' },
    headers: { origin: otherSite, 'sec-fetch-site': 'same-site' },
  })
  check(
    crossed.status === 403 && crossed.text.includes('cross_origin'),
    `cross-origin POST /api/quote: ${crossed.status} ${crossed.text}`
  )
  step(
    'POST /api/quote: 200 with the price (same origin and no origin), 400 invalid, 403 cross-origin'
  )

  // The server's own 404 arrives as it sent it; the bundle and the build inputs are never served.
  const nope = await call('GET', '/api/nope')
  check(
    nope.status === 404 &&
      (nope.headers.get('content-type') ?? '').includes('application/json') &&
      (nope.json as { error?: string } | null)?.error === 'No such endpoint',
    `GET /api/nope: ${nope.status} ${nope.headers.get('content-type')} ${nope.text.slice(0, 200)}`
  )
  for (const path of [
    '/_fling/server.mjs',
    '/_fling%2Fserver.mjs',
    '/%5Ffling/server.mjs',
    '/server.ts',
    '/fling.json',
    '/package.json',
    '/.env',
  ]) {
    const res = await call('GET', path)
    check(res.status === 404 && !res.text.includes(webhook), `GET ${path}: ${res.status}`)
  }
  const home = await call('GET', '/')
  check(home.status === 200 && home.text.includes('<'), `GET / (the static page): ${home.status}`)
  step(
    "the server's 404 is its JSON; /_fling/server.mjs (however spelled), server.ts, fling.json, package.json, .env 404"
  )

  // Without a viewer (the share link) the server still runs; its Slack route wants one.
  const viaShare = await call('GET', '/api/me', { at: shared.shareUrl, headers: {} })
  check(
    viaShare.status === 200 && (viaShare.json as { email?: unknown } | null)?.email === null,
    `GET /api/me via the share link: ${viaShare.status} ${viaShare.text}`
  )
  const unsigned = await call('POST', '/api/request', {
    at: shared.shareUrl,
    body: { people: 12, days: 2, format: 'onsite' },
  })
  check(unsigned.status === 401, `POST /api/request via the share link: ${unsigned.status}`)
  step(
    `share link: the server runs with no viewer (/api/request 401 before any Slack call; outbound network ${egress})`
  )

  // Anonymous: sent to sign in, as for a page.
  const loginPrefix = `${appOrigin}/auth/login?return=`
  const anon = await get(`${siteUrl}api/me`)
  check(
    anon.status === 302 && (anon.location ?? '').startsWith(loginPrefix),
    `anonymous GET /api/me: ${anon.status} → ${anon.location}`
  )
  step('anonymous GET /api/me on a members-only site: 302 to sign in')

  // Restricted to the viewer: they reach the server through the site pass, with the same viewer
  // id; an outsider is answered as for a missing site. Only with browser sessions.
  const outsider = opts.outsider
  if (
    ctx.meta.capabilities.audiences === true &&
    viewer !== owner &&
    viewer.cookie &&
    outsider?.cookie
  ) {
    await fling('access', quoteName, '--add', viewer.email)
    await eventually(
      'restricted: the members cookie is not enough',
      `${siteUrl}api/me`,
      r => r.status === 302,
      { timeoutMs: propagationMs, headers: cookie }
    )
    const jar: Record<string, string> = {
      [new URL(appOrigin).host]: viewer.cookie,
      [new URL(siteUrl).host]: viewer.siteCookie as string,
    }
    const passed = await browse(`${siteUrl}api/me`, jar)
    const passedBody = JSON.parse(passed.status === 200 ? passed.text : '{}') as { id?: string }
    check(
      passed.status === 200 && passedBody.id === viewerId,
      `restricted GET /api/me through the site pass: ${passed.status} ${passed.text.slice(0, 200)}`
    )
    await refusedAt(`${siteUrl}api/me`, appOrigin, outsider.cookie, 'outsider at /api/me')
    step(
      "restricted: the viewer's site pass reaches the server (same viewer id); an outsider gets the sites' 404"
    )
  } else {
    step('restricted /api/*: needs a member and an outsider with browser sessions (skipped)')
  }

  // The log: the request line names the viewer by id, and no line names them by email.
  const logsMs = Math.max(propagationMs, 15_000)
  const start = Date.now()
  let lines: CliLogLine[] = []
  for (;;) {
    lines = ((await fling('logs', quoteName, '--since', '1h')) as { lines: CliLogLine[] }).lines
    const found = lines.some(
      l =>
        l.kind === 'request' &&
        l.method === 'GET' &&
        l.path === '/api/me' &&
        l.status === 200 &&
        l.viewer === viewerId &&
        l.versionId === deployed.versionId
    )
    if (found) break
    check(
      Date.now() - start < logsMs,
      `fling logs ${quoteName}: no GET /api/me 200 line with viewer ${viewerId}: ${JSON.stringify(lines.slice(-10))}`
    )
    await sleep(1000)
  }
  check(
    !JSON.stringify(lines).includes(viewer.email),
    `fling logs ${quoteName} names ${viewer.email}`
  )
  step(`fling logs: GET /api/me 200 with viewer ${viewerId ?? 'none'}, no email in the log`)

  // A site whose first version has no server: /api/* is its files.
  const plain = siteDir(work, 'node-plain', {
    'index.html': page('plain', `plain ${nonce}`),
    'api/status.json': `{"static":"${nonce}"}\n`,
  })
  made.push(nodeName)
  const v1 = (await fling('deploy', plain, '--name', nodeName, '--access', 'members')) as {
    status: string
    site: CliSite
  }
  check(
    v1.status === 'live' && v1.site.currentVersionId,
    `deploy ${nodeName}: ${JSON.stringify(v1)}`
  )
  const nodeUrl = withViewer ? v1.site.url : ((await fling('share', nodeName)) as CliSite).shareUrl
  check(nodeUrl, `share ${nodeName}`)

  // The plain node:http example, as it is: no package.json, nothing to install.
  const nodeDir = exampleCopy('node-http', join(work, 'node-http'))
  const v2 = (await fling('deploy', nodeDir, '--name', nodeName)) as {
    status: string
    site: CliSite
  }
  check(v2.status === 'live', `deploy node-http to ${nodeName}: ${JSON.stringify(v2)}`)
  const nodeMe = await eventually(
    'the node:http server answers',
    `${nodeUrl}api/me`,
    r => r.status === 200 && (r.headers.get('content-type') ?? '').includes('application/json'),
    { timeoutMs: propagationMs, headers: cookie }
  )
  const nodeViewer = JSON.parse(nodeMe.text) as { id?: string; email?: string | null }
  check(
    withViewer
      ? nodeViewer.email === viewer.email &&
          VIEWER_ID_RE.test(nodeViewer.id ?? '') &&
          nodeViewer.id !== viewerId
      : nodeViewer.email === null,
    `GET ${nodeUrl}api/me: ${nodeMe.text}`
  )
  const nodeNope = await get(`${nodeUrl}api/nope`, cookie)
  check(
    nodeNope.status === 404 && nodeNope.text.includes('No such endpoint'),
    `node:http GET /api/nope: ${nodeNope.status} ${nodeNope.text.slice(0, 200)}`
  )
  step(
    withViewer
      ? `node:http server on ${nodeName}: /api/me is the same person with another viewer id (${nodeViewer.id})`
      : `node:http server on ${nodeName}: /api/me answers (no viewer through the share link)`
  )

  // Rolled back to the version without a server: /api/* is a plain path again.
  await fling('rollback', nodeName, v1.site.currentVersionId as string)
  await eventually(
    'rolled back: /api/status.json is the static file',
    `${nodeUrl}api/status.json`,
    r => r.status === 200 && r.text.includes(`"static":"${nonce}"`),
    { timeoutMs: propagationMs, headers: cookie }
  )
  // A missing file there is the sites' 404 page, not the server's JSON.
  const gone = await get(`${nodeUrl}api/me.json`, cookie)
  check(
    gone.status === 404 &&
      (gone.headers.get('content-type') ?? '').startsWith('text/html') &&
      !gone.text.includes('No such endpoint'),
    `/api/me.json after rollback: ${gone.status} ${gone.headers.get('content-type')}`
  )
  const posted = await call('POST', '/api/me', { at: nodeUrl })
  check(posted.status === 405, `POST /api/me after rollback: ${posted.status}`)
  step('rolled back to a version without a server: /api/* is files (200, the 404 page, POST 405)')

  // The remote MCP: the dependency-free template publishes as it is.
  const mcpName = `e2e-${nonce}-mcp-server`
  const template = await mcpTool(appOrigin, owner, 'fling_server_template', {})
  const files = (template?.structuredContent as { files?: { path: string; content: string }[] })
    ?.files
  check(
    !template?.isError && files !== undefined && files.some(f => f.path === '_fling/server.mjs'),
    `fling_server_template: ${JSON.stringify(template).slice(0, 300)}`
  )
  made.push(mcpName)
  const published = await mcpTool(appOrigin, owner, 'fling_publish', {
    name: mcpName,
    access: 'members',
    files: [{ path: 'index.html', content: page('mcp server', `mcp server ${nonce}`) }, ...files],
  })
  const mcpUrl = (published?.structuredContent as { url?: string } | undefined)?.url
  check(
    !published?.isError && mcpUrl,
    `fling_publish with the template: ${JSON.stringify(published)}`
  )
  // Where the Fling has site data, the template is the todo list that keeps its data; elsewhere,
  // the clock.
  const dataTemplate = files.some(f => f.content.includes("db.collection('todos')"))
  if (withViewer && dataTemplate) {
    await eventually('the template server answers', `${mcpUrl}api/health`, r => r.status === 200, {
      timeoutMs: propagationMs,
      headers: cookie,
    })
    const title = `todo ${nonce}`
    const added = await fetch(`${mcpUrl}api/todos`, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title }),
    })
    check(added.status === 201, `template POST /api/todos: ${added.status} ${await added.text()}`)
    const listed = await get(`${mcpUrl}api/todos`, cookie)
    const todos = JSON.parse(listed.text) as { title?: string }[]
    check(
      Array.isArray(todos) && todos.some(t => t.title === title),
      `template GET /api/todos: ${listed.text}`
    )
    step(
      `remote MCP: fling_server_template (site data) → fling_publish ${mcpName}; a todo written and listed`
    )
  } else if (withViewer) {
    const time = await eventually(
      'the template server answers',
      `${mcpUrl}api/time?zone=Europe/London`,
      r => r.status === 200,
      { timeoutMs: propagationMs, headers: cookie }
    )
    const body = JSON.parse(time.text) as { zone?: string; time?: string }
    check(
      body.zone === 'Europe/London' && /^\d\d:\d\d$/.test(body.time ?? ''),
      `GET /api/time: ${time.text}`
    )
    const mcpMe = await get(`${mcpUrl}api/me`, cookie)
    check(JSON.parse(mcpMe.text).email === viewer.email, `template GET /api/me: ${mcpMe.text}`)
    step(
      `remote MCP: fling_server_template → fling_publish ${mcpName}; /api/time and /api/me answer`
    )
  } else {
    step(
      `remote MCP: fling_server_template → fling_publish ${mcpName} (no browser session, not called)`
    )
  }
}

/**
 * Soft delete (`recoverableDeletes`): the owner deletes a site with a Path and a comment, it goes
 * down and its name is free for anyone; an admin lists what is kept and, from their browser
 * session only, restores it under a new name with its Path and comment, and a Path deleted on its
 * own. It leaves nothing: the sites it made are deleted and every record they leave purged (with
 * the admin's session; without one the records are left, and logged).
 */
async function softDeleteStep(ctx: {
  appOrigin: string
  nonce: string
  work: string
  levels: boolean
  paths: boolean
  comments: boolean
  fling: (...args: string[]) => Promise<unknown>
  flingTry: (...args: string[]) => Promise<{ ok: boolean; json: unknown; output: string }>
  opts: ScenarioOptions
  step: (line: string) => void
  log: (line: string) => void
  propagationMs: number
}) {
  const { appOrigin, nonce, fling, flingTry, opts, step } = ctx
  const wait = { timeoutMs: ctx.propagationMs }
  const gone = `e2e-${nonce}-gone`
  const back = `e2e-${nonce}-back`
  const folder = 'notes'
  const access = ctx.levels ? ['--access', 'public'] : ['--public']
  const admin = opts.admin
  const session = admin?.cookie ? { cookie: admin.cookie } : undefined
  /** As the admin's browser (cookie, with the app's Origin) or their API key. */
  const asAdmin = (how: 'cookie' | 'key', method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        ...(how === 'cookie'
          ? { cookie: session?.cookie ?? '', origin: appOrigin }
          : { authorization: `Bearer ${admin?.apiKey ?? ''}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  /** `fling admin deleted <name>` as the admin: an API key is enough to list. */
  const deletedAs = async (siteName: string): Promise<DeletedJson[]> => {
    if (!admin) return []
    const listed = (await runCli(['admin', 'deleted', siteName], {
      serverUrl: appOrigin,
      apiKey: admin.apiKey,
      configDir: join(ctx.work, 'cli-admin-deleted'),
    })) as { deleted: DeletedJson[] }
    return listed.deleted
  }
  /** Live sites the step made, deleted at the end whatever happens. */
  const live = new Set<string>()
  const removed: string[] = []
  let finished = false

  try {
    // 1. A site with a Path and a comment.
    const dir = siteDir(ctx.work, 'gone', {
      'index.html': page('gone', `gone ${nonce}`),
      'about.html': page('about', `about gone ${nonce}`),
    })
    const deployed = (await fling('deploy', dir, '--name', gone, ...access)) as { site: CliSite }
    live.add(gone)
    const goneUrl = deployed.site.url
    if (ctx.paths) {
      const notes = siteDir(ctx.work, 'gone-notes', {
        'index.html': page('notes', `notes gone ${nonce}`),
      })
      await fling('deploy', notes, '--name', gone, '--path', folder)
      await eventually(
        `/${folder}/ of ${gone} serves its Path`,
        `${goneUrl}${folder}/`,
        r => r.status === 200 && r.text.includes(`notes gone ${nonce}`),
        wait
      )
    }
    const comment = ctx.comments
      ? ((await fling('comment', gone, `kept ${nonce}`)) as CommentJson)
      : undefined
    step(
      `soft delete: published ${gone}${ctx.paths ? ` with the Path /${folder}/` : ''}${comment ? ' and a comment' : ''}`
    )

    // 2. Deleted with the CLI: it 404s, and the CLI says an admin can recover it.
    const rm = await flingTry('rm', gone, '--yes')
    check(rm.ok, `fling rm ${gone}: ${rm.output}`)
    live.delete(gone)
    check(
      (rm.json as { recoverable?: boolean } | null)?.recoverable === true &&
        rm.output.includes(deletedText(true, gone)),
      `fling rm ${gone} does not say it is recoverable: ${JSON.stringify(rm.json)} ${rm.output}`
    )
    await eventually(`${gone} is gone`, goneUrl, r => r.status === 404, wait)
    if (ctx.paths) {
      await eventually(
        `/${folder}/ of ${gone} is gone`,
        `${goneUrl}${folder}/`,
        r => r.status === 404,
        wait
      )
    }
    step(`fling rm ${gone}: it 404s, and the CLI says "${deletedText(true, gone)}"`)

    // 3. The admin lists it, with its Path.
    let kept: DeletedJson | undefined
    if (admin) {
      const listed = await deletedAs(gone)
      kept = listed.find(d => d.kind === 'site' && d.name === gone)
      check(
        kept &&
          kept.owner === opts.session.email &&
          kept.deletedBy === opts.session.email &&
          listed.every(d => d.name === gone) &&
          (!ctx.paths || kept.paths?.some(p => p.folder === folder)),
        `fling admin deleted ${gone}: ${JSON.stringify(listed)}`
      )
      step(
        `fling admin deleted ${gone} (admin's API key): it is kept${ctx.paths ? `, with /${folder}/` : ''}, deleted by its owner`
      )
    } else {
      step('soft delete: no admin, so the listing is skipped')
    }

    // 4. The name is free: anyone may claim it for a new site.
    const named = await fetch(`${appOrigin}/api/names/${gone}`, {
      headers: { authorization: `Bearer ${opts.session.apiKey}`, accept: 'application/json' },
    })
    const nameCheck = (await named.json()) as { status?: string }
    check(
      named.status === 200 && nameCheck.status === 'available',
      `the name ${gone} after its delete: ${named.status} ${JSON.stringify(nameCheck)}`
    )
    const claimDir = siteDir(ctx.work, 'gone-claim', {
      'index.html': page('claim', `claim ${nonce}`),
    })
    const claimed = (await fling('deploy', claimDir, '--name', gone, ...access)) as {
      created?: boolean
      site: CliSite
    }
    live.add(gone)
    check(claimed.created === true, `claiming ${gone} again: ${JSON.stringify(claimed)}`)
    await eventually(
      `${gone} serves the new site`,
      claimed.site.url,
      r => r.status === 200 && r.text.includes(`claim ${nonce}`),
      wait
    )
    step(`the name ${gone} is free once deleted: a new site claims it`)

    if (!kept || !session) {
      step(
        'soft delete: no admin browser session, so restoring is skipped (the deleted records are left)'
      )
      finished = true
      return
    }

    // 5. Restoring is the admin's browser session's alone; the name taken, it needs a new one.
    const byKey = await asAdmin('key', 'POST', `/api/admin/deleted/${kept.siteId}/restore`, {
      name: back,
    })
    const byKeyBody = (await byKey.json().catch(() => ({}))) as { error?: { code?: string } }
    check(
      byKey.status === 403 && byKeyBody.error?.code === 'session_required',
      `restore with an API key: ${byKey.status} ${JSON.stringify(byKeyBody)}`
    )
    const taken = await asAdmin('cookie', 'POST', `/api/admin/deleted/${kept.siteId}/restore`, {})
    const takenBody = (await taken.json().catch(() => ({}))) as { error?: { code?: string } }
    check(
      taken.status === 409 && takenBody.error?.code === 'name_taken',
      `restore under its own name, which a live site holds: ${taken.status} ${JSON.stringify(takenBody)}`
    )
    const restoring = await asAdmin('cookie', 'POST', `/api/admin/deleted/${kept.siteId}/restore`, {
      name: back,
    })
    const restored = (await restoring.json().catch(() => ({}))) as RestoreResult
    if (restoring.status === 200) live.add(back)
    check(
      restoring.status === 200 &&
        restored.name === back &&
        (!ctx.paths || restored.paths?.includes(folder)),
      `restore ${kept.siteId} as ${back}: ${restoring.status} ${JSON.stringify(restored)}`
    )
    await eventually(
      `${back} serves what ${gone} held`,
      restored.url,
      r => r.status === 200 && r.text.includes(`gone ${nonce}`),
      wait
    )
    if (ctx.paths) {
      await eventually(
        `/${folder}/ of ${back} serves its Path`,
        `${restored.url}${folder}/`,
        r => r.status === 200 && r.text.includes(`notes gone ${nonce}`),
        wait
      )
    }
    if (comment) {
      const thread = (await fling('comments', back, '--all')) as { comments: CommentJson[] }
      check(
        thread.comments.some(c => c.id === comment.id),
        `${back}'s comments after the restore: ${JSON.stringify(thread.comments)}`
      )
    }
    const after = await deletedAs(gone)
    check(
      !after.some(d => d.siteId === kept.siteId),
      `${kept.siteId} is still listed as deleted once restored: ${JSON.stringify(after)}`
    )
    step(
      `restore: an API key is refused (session_required), its own name taken is a 409; the admin's session restores it as ${back}${ctx.paths ? `, its Path` : ''}${comment ? ' and its comment' : ''} with it`
    )

    // 6. A Path deleted on its own, and restored.
    if (ctx.paths) {
      const pathGone = await flingTry('paths', 'delete', back, folder, '--yes')
      check(
        pathGone.ok && (pathGone.json as { recoverable?: boolean } | null)?.recoverable === true,
        `fling paths delete ${back} ${folder}: ${pathGone.output}`
      )
      await eventually(
        `/${folder}/ of ${back} is gone`,
        `${restored.url}${folder}/`,
        r => r.status === 404,
        wait
      )
      const listed = await deletedAs(back)
      const keptPath = listed.find(d => d.kind === 'path' && d.folder === folder)
      check(keptPath?.pathId, `fling admin deleted ${back}: ${JSON.stringify(listed)}`)
      const pathBack = await asAdmin(
        'cookie',
        'POST',
        `/api/admin/deleted/${keptPath.siteId}/paths/${keptPath.pathId}/restore`
      )
      const pathResult = (await pathBack.json().catch(() => ({}))) as RestoreResult
      check(
        pathBack.status === 200 && pathResult.folder === folder,
        `restore /${folder}/ of ${back}: ${pathBack.status} ${JSON.stringify(pathResult)}`
      )
      await eventually(
        `/${folder}/ of ${back} serves again`,
        `${restored.url}${folder}/`,
        r => r.status === 200 && r.text.includes(`notes gone ${nonce}`),
        wait
      )
      step(
        `fling paths delete ${back} ${folder}: it 404s, is listed as a Path kept, and the admin's session restores it`
      )
    }
    finished = true
  } finally {
    // 7. Delete what is live, then purge every record left by either name. After a failure this
    // only tidies up, so the failure is what is reported.
    for (const site of live) {
      await fling('rm', site, '--yes')
        .then(() => removed.push(site))
        .catch(err => ctx.log(`  ! could not remove ${site}: ${err}`))
    }
    if (admin && session) {
      const purged: string[] = []
      for (const siteName of [gone, back]) {
        const records = await deletedAs(siteName).catch(err => {
          ctx.log(`  ! could not list deleted ${siteName}: ${err}`)
          return [] as DeletedJson[]
        })
        for (const d of records) {
          const path =
            d.kind === 'path'
              ? `/api/admin/deleted/${d.siteId}/paths/${d.pathId}`
              : `/api/admin/deleted/${d.siteId}`
          const res = await asAdmin('cookie', 'DELETE', path)
          if (res.status === 204)
            purged.push(d.kind === 'path' ? `${d.folder}/ of ${d.name}` : d.name)
          else ctx.log(`  ! could not purge ${path}: ${res.status} ${await res.text()}`)
        }
      }
      if (finished) {
        const left = [...(await deletedAs(gone)), ...(await deletedAs(back))]
        check(left.length === 0, `deleted records left after the purge: ${JSON.stringify(left)}`)
        step(
          `soft delete: removed ${removed.join(', ')}, purged ${purged.join(', ')}: nothing kept`
        )
      }
    } else {
      ctx.log(
        `  ! soft delete: no admin browser session to purge with, so the deleted records of ${gone} are left`
      )
    }
  }
}

/**
 * The archive policy, on an instance with it (`archivePolicy`), an admin's browser session and
 * the dev clock (`POST /dev/clock`, local runs only). The clock is the runtime's, only goes
 * forward and expires sessions as it goes, so this runs after every other step has cleaned up:
 * the only live sites are its own, an idle one and a kept one. Days come from the instance's
 * settings. In dry run, past ARCHIVE_INACTIVE_DAYS, the preview lists the idle site and nothing
 * is done or sent; turned live (the admin's session only), its owner is warned, then it is
 * archived (it stops serving) and, where it deletes what it archived, warned again and deleted
 * (soft: listed as deleted by the policy), then purged past PURGE_DELETED_DAYS. The kept site is
 * left alone throughout. Then back to dry run, and the kept site is deleted and purged.
 */
async function archivePolicyStep(ctx: {
  appOrigin: string
  nonce: string
  opts: ScenarioOptions
  step: (line: string) => void
  log: (line: string) => void
  propagationMs: number
}) {
  const { appOrigin, nonce, opts, step } = ctx
  const wait = { timeoutMs: ctx.propagationMs }
  const meta = InstanceMetadataSchema.parse(
    await (await fetch(instanceMetadataUrl(appOrigin))).json()
  )
  const admin = opts.admin
  if (meta.capabilities.archivePolicy !== true || !admin?.cookie) {
    step('archive policy: not on this instance, or no admin browser session (skipped)')
    return
  }
  const clockRes = await fetch(`${appOrigin}/dev/clock`, {
    headers: { accept: 'application/json' },
  })
  if (
    clockRes.status !== 200 ||
    !(clockRes.headers.get('content-type') ?? '').includes('application/json')
  ) {
    await clockRes.arrayBuffer()
    step('archive policy: no dev clock to move on here (skipped)')
    return
  }
  const startedAt = ((await clockRes.json()) as { now: string }).now

  const idle = `e2e-${nonce}-idle`
  const kept = `e2e-${nonce}-kept`
  const work = mkdtempSync(join(tmpdir(), 'fling-e2e-archive-'))
  const fling = (...args: string[]) =>
    runCli(args, {
      serverUrl: appOrigin,
      apiKey: opts.session.apiKey,
      configDir: join(work, 'cli'),
    })
  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${opts.session.apiKey}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const mail = meta.capabilities.email === true ? await devMailbox(appOrigin, [opts.session]) : null
  // The admin's browser session, signed in again whenever the clock has moved past its expiry.
  let adminCookie = admin.cookie
  const signInAdmin = async () => {
    adminCookie = (await devSession(appOrigin, admin.email)).join('; ')
  }
  const asAdmin = (how: 'cookie' | 'key', method: string, path: string, body?: unknown) =>
    fetch(`${appOrigin}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        ...(how === 'cookie'
          ? { cookie: adminCookie, origin: appOrigin }
          : { authorization: `Bearer ${admin.apiKey}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const status = async (): Promise<ArchivePolicyStatus> => {
    const res = await asAdmin('key', 'GET', '/api/admin/archive-policy')
    check(
      res.status === 200,
      `GET /api/admin/archive-policy: ${res.status} ${await res.clone().text()}`
    )
    return ArchivePolicyStatusSchema.parse(await res.json())
  }
  const setLive = async (live: boolean) => {
    const res = await asAdmin('cookie', 'PUT', '/api/admin/archive-policy', { live })
    const body = (await res.json().catch(() => ({}))) as { live?: boolean }
    check(
      res.status === 200 && body.live === live,
      `PUT archive-policy ${live}: ${res.status} ${JSON.stringify(body)}`
    )
  }
  /**
   * Move the clock on by `days`, and sign the admin in again as of then. The outbox moves with the
   * clock (what was queued is sent first), so what the policy sends next goes with the mailbox's
   * drain.
   */
  const advance = async (days: number) => {
    const res = await fetch(`${appOrigin}/dev/clock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ days }),
    })
    check(res.status === 200, `POST /dev/clock ${days}: ${res.status} ${await res.clone().text()}`)
    await res.arrayBuffer()
    await signInAdmin()
  }
  const maintain = async (): Promise<PolicyCountsJson> => {
    const res = await fetch(`${appOrigin}/dev/maintain`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    })
    check(res.status === 200, `POST /dev/maintain: ${res.status} ${await res.clone().text()}`)
    const result = (await res.json()) as { policy?: PolicyCountsJson }
    check(result.policy, `POST /dev/maintain: no policy counts in ${JSON.stringify(result)}`)
    return result.policy
  }
  const detail = async (siteName: string) => {
    const res = await api('GET', `/api/sites/${siteName}`)
    check(
      res.status === 200,
      `GET /api/sites/${siteName}: ${res.status} ${await res.clone().text()}`
    )
    return SiteDetailSchema.parse(await res.json())
  }
  const deletedOf = async (siteName: string) => {
    const res = await asAdmin(
      'key',
      'GET',
      `/api/admin/deleted?name=${encodeURIComponent(siteName)}`
    )
    check(res.status === 200, `GET /api/admin/deleted?name=${siteName}: ${res.status}`)
    return DeletedSitesSchema.parse(await res.json()).deleted.filter(d => d.name === siteName)
  }
  const live = new Set<string>()
  let finished = false

  try {
    const before = await status()
    const { inactiveDays, warnDays, deleteArchivedDays, purgeDeletedDays } = before.settings
    check(
      before.on && !before.live && inactiveDays > warnDays && warnDays > 0,
      `archive policy before the step: ${JSON.stringify({ ...before, preview: undefined, recent: undefined })}`
    )

    // 1. Two sites, one kept.
    const urls: Record<string, string> = {}
    for (const siteName of [idle, kept]) {
      const dir = siteDir(work, siteName, { 'index.html': page(siteName, `${siteName} ${nonce}`) })
      const deployed = (await fling('deploy', dir, '--name', siteName, '--access', 'public')) as {
        site: CliSite
      }
      live.add(siteName)
      urls[siteName] = deployed.site.url
    }
    const keep = await api('PUT', `/api/sites/${kept}/keep`, { keep: true })
    const keepBody = (await keep.json().catch(() => ({}))) as { keep?: boolean }
    check(
      keep.status === 200 && keepBody.keep === true,
      `PUT keep ${kept}: ${keep.status} ${JSON.stringify(keepBody)}`
    )
    check((await detail(kept)).keep === true, `${kept} is not kept once its owner keeps it`)
    // Maintenance sees the counting now, which the policy measures from.
    await maintain()
    const counting = await status()
    check(
      counting.countingSince !== null &&
        (!counting.paused || counting.paused.reason === 'counting_too_short'),
      `view counting before the clock moves: ${JSON.stringify({ paused: counting.paused, countingSince: counting.countingSince })}`
    )
    step(
      `archive policy (${inactiveDays} days, warned ${warnDays} before): published ${idle} and ${kept}, its owner keeps ${kept}; ${counting.paused ? `paused (${counting.paused.reason}) until ${counting.paused.until}` : 'counting'}`
    )

    // 2. Dry run, past ARCHIVE_INACTIVE_DAYS: the preview lists the idle site, nothing is done.
    await advance(inactiveDays + 1)
    const dry = await maintain()
    check(
      dry.warned === 0 &&
        dry.archived === 0 &&
        dry.deleted === 0 &&
        dry.purged === 0 &&
        dry.wouldAct >= 1,
      `dry run maintenance: ${JSON.stringify(dry)}`
    )
    const preview = await status()
    check(
      preview.paused === null &&
        preview.preview.sites.some(
          s => s.name === idle && s.action === 'warn_archive' && s.owner === opts.session.email
        ) &&
        !preview.preview.sites.some(s => s.name === kept),
      `dry run preview: ${JSON.stringify({ paused: preview.paused, sites: preview.preview.sites })}`
    )
    const idleDry = await detail(idle)
    check(
      !idleDry.archived && idleDry.archiveDue === undefined,
      `${idle} in dry run: ${JSON.stringify(idleDry)}`
    )
    await eventually(
      `${idle} still serves in dry run`,
      urls[idle] as string,
      r => r.status === 200,
      wait
    )
    if (mail) noEmail(await mail.take(opts.session), 'owner in dry run')
    step(
      `dry run, ${inactiveDays + 1} days on: the preview would warn ${idle} (not ${kept}); nothing archived${mail ? ', no email' : ''}`
    )

    // 3. Live (the admin's browser session only): the owner is warned, the site still serves.
    const byKey = await asAdmin('key', 'PUT', '/api/admin/archive-policy', { live: true })
    const byKeyBody = (await byKey.json().catch(() => ({}))) as { error?: { code?: string } }
    check(
      byKey.status === 403 && byKeyBody.error?.code === 'session_required',
      `PUT archive-policy with an API key: ${byKey.status} ${JSON.stringify(byKeyBody)}`
    )
    await setLive(true)
    const warned = await maintain()
    check(
      warned.warned >= 1 && warned.archived === 0,
      `live maintenance: ${JSON.stringify(warned)}`
    )
    const idleWarned = await detail(idle)
    check(
      !idleWarned.archived &&
        idleWarned.archiveDue?.action === 'archive' &&
        idleWarned.archiveDue.warned,
      `${idle} once warned: ${JSON.stringify({ archived: idleWarned.archived, archiveDue: idleWarned.archiveDue })}`
    )
    check((await detail(kept)).archiveDue === undefined, `${kept} is kept, yet due for the policy`)
    await eventually(
      `${idle} still serves once warned`,
      urls[idle] as string,
      r => r.status === 200,
      wait
    )
    if (mail) oneEmail(await mail.take(opts.session), ['site.archive_due'], meta.name, 'owner')
    step(
      `live (an API key is refused, session_required): ${idle}'s owner is warned${mail ? ' (site.archive_due)' : ''}, archiveDue ${idleWarned.archiveDue.at}; it still serves`
    )

    // 4. Past the warning: the idle site is archived by the policy and stops serving.
    await advance(warnDays + 1)
    const archived = await maintain()
    check(archived.archived >= 1, `maintenance past the warning: ${JSON.stringify(archived)}`)
    const idleArchived = await detail(idle)
    check(
      idleArchived.archived && idleArchived.archivedBy === 'policy',
      `${idle} past its warning: ${JSON.stringify({ archived: idleArchived.archived, archivedBy: idleArchived.archivedBy })}`
    )
    const keptLater = await detail(kept)
    check(!keptLater.archived && keptLater.keep === true, `${kept}: ${JSON.stringify(keptLater)}`)
    await eventually(
      `${idle} stops serving once archived`,
      urls[idle] as string,
      r => r.status === 404,
      wait
    )
    await eventually(`${kept} still serves`, urls[kept] as string, r => r.status === 200, wait)
    const afterArchive = await status()
    check(
      afterArchive.recent.some(a => a.action === 'site.archive' && a.target === idle),
      `recent actions after the archive: ${JSON.stringify(afterArchive.recent)}`
    )
    step(
      `${warnDays + 1} days on: ${idle} archived by the policy (it 404s, listed in its recent actions); ${kept} untouched`
    )

    // 5. Deleting what it archived: warned again, then deleted (soft: kept for an admin).
    if (deleteArchivedDays > 0 && afterArchive.mail) {
      await advance(deleteArchivedDays - warnDays + 1)
      const deleteWarned = await maintain()
      check(
        deleteWarned.warned >= 1 && deleteWarned.deleted === 0,
        `maintenance before the delete: ${JSON.stringify(deleteWarned)}`
      )
      const due = await detail(idle)
      check(
        due.archiveDue?.action === 'delete' && due.archiveDue.warned,
        `${idle} warned of its delete: ${JSON.stringify(due.archiveDue)}`
      )
      if (mail) oneEmail(await mail.take(opts.session), ['site.delete_due'], meta.name, 'owner')
      await advance(warnDays + 1)
      const deleted = await maintain()
      check(deleted.deleted >= 1, `maintenance past the delete warning: ${JSON.stringify(deleted)}`)
      const gone = await api('GET', `/api/sites/${idle}`)
      await gone.arrayBuffer()
      check(
        gone.status === 404,
        `GET /api/sites/${idle} once the policy deleted it: ${gone.status}`
      )
      live.delete(idle)
      if (afterArchive.siteDelete === 'soft') {
        const records = await deletedOf(idle)
        check(
          records.length === 1 &&
            records[0]?.kind === 'site' &&
            records[0].deletedBy === ARCHIVE_POLICY_ACTOR &&
            records[0].owner === opts.session.email,
          `Admin → Deleted for ${idle}: ${JSON.stringify(records)}`
        )
      }
      step(
        `${idle}'s owner warned of its delete${mail ? ' (site.delete_due)' : ''}, then it is deleted by the policy${afterArchive.siteDelete === 'soft' ? ' and listed in Admin → Deleted' : ''}`
      )

      // 6. Past PURGE_DELETED_DAYS, its record is purged.
      if (purgeDeletedDays > 0 && afterArchive.siteDelete === 'soft') {
        await advance(purgeDeletedDays + 1)
        const purged = await maintain()
        check(purged.purged >= 1, `maintenance past the purge: ${JSON.stringify(purged)}`)
        const left = await deletedOf(idle)
        check(left.length === 0, `${idle} is still kept after its purge: ${JSON.stringify(left)}`)
        const afterPurge = await status()
        check(
          afterPurge.recent.some(a => a.action === 'site.delete' && a.target === idle) &&
            afterPurge.recent.some(a => a.action === 'site.purge' && a.target === idle),
          `recent actions after the purge: ${JSON.stringify(afterPurge.recent)}`
        )
        step(
          `${purgeDeletedDays + 1} days on: ${idle} purged by the policy, gone from Admin → Deleted`
        )
      } else {
        step('archive policy: no purging, or deletes are not kept (purge skipped)')
      }
    } else {
      step(
        'archive policy: it deletes nothing here (DELETE_ARCHIVED_DAYS off, or no mail; skipped)'
      )
    }
    check((await detail(kept)).keep === true, `${kept} is no longer kept`)
    finished = true
  } finally {
    // 7. Back to dry run; delete what is left and purge its records. After a failure this only
    // tidies up, so the failure is what is reported.
    await signInAdmin().catch(err => ctx.log(`  ! could not sign the admin in again: ${err}`))
    await setLive(false).catch(err =>
      ctx.log(`  ! could not switch the archive policy back to dry run: ${err}`)
    )
    for (const site of live) {
      await fling('rm', site, '--yes').catch(err => ctx.log(`  ! could not remove ${site}: ${err}`))
    }
    const purged: string[] = []
    for (const siteName of [idle, kept]) {
      const records = await deletedOf(siteName).catch(err => {
        ctx.log(`  ! could not list deleted ${siteName}: ${err}`)
        return []
      })
      for (const d of records) {
        const res = await asAdmin('cookie', 'DELETE', `/api/admin/deleted/${d.siteId}`)
        if (res.status === 204) purged.push(d.name)
        else ctx.log(`  ! could not purge ${d.name}: ${res.status} ${await res.text()}`)
      }
    }
    rmSync(work, { recursive: true, force: true })
    if (finished) {
      const after = await status()
      const left = [...(await deletedOf(idle)), ...(await deletedOf(kept))]
      check(!after.live, 'the archive policy is still live after the step')
      check(left.length === 0, `deleted records left after the purge: ${JSON.stringify(left)}`)
      const clock = (await (await fetch(`${appOrigin}/dev/clock`)).json()) as { now: string }
      step(
        `back to dry run; removed ${[...live].join(', ')}, purged ${purged.join(', ')}: nothing kept (the clock went from ${startedAt} to ${clock.now})`
      )
    }
  }
}

interface PolicyCountsJson {
  warned: number
  archived: number
  deleted: number
  purged: number
  wouldAct: number
}

interface DeletedJson {
  kind: 'site' | 'path'
  siteId: string
  name: string
  folder?: string
  pathId?: string
  owner: string
  deletedBy: string
  paths?: { folder: string; pathId: string }[]
}

export { ScenarioError }
