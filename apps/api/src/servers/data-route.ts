/**
 * The one way a site's server reaches its site data and site files (site-data/, site-files.ts):
 * `handleSiteData`, a request already bound to one site, answered once for every platform. Each
 * platform decides only how a server's call gets here and how the site is known
 * (`Deps.serverData`):
 *
 * - over HTTP, `POST SITE_DATA_PATH/<op>` on the app host (`siteDataRoute`), with
 *   `Authorization: Bearer <FLING_DATA_TOKEN>`: the site's id and an HMAC of it and the site's
 *   token generation under SITE_DATA_KEY (`siteDataToken`), given to the server as its environment
 *   with `FLING_DATA_URL` (AWS with egress open, the Node runtimes). The generation moves on each
 *   time a server version goes live and each time the site's owners or publishers change (a
 *   group's member leaving included), and the live server is given the new token, so whoever read
 *   a token before then can't use it after;
 * - Cloudflare's `SiteData` entrypoint, handed to the server's isolate as `env.FLING_DATA` with the site
 *   in its props, which the isolate can't forge: no token.
 *
 * The protocol: `POST <base>/<op>` with the arguments as a JSON object; the answer is
 * `{ result }`, or the core's `{ error: { code, message } }` with its status. Two operations carry
 * bytes: `files.put` takes the file as the body (`?key=&type=`), and `files.get` answers with the
 * file itself (`x-fling-file: 1`, its type, and `x-fling-file-updated`) or `{ result: null }`. The operations are
 * those of `SiteData`, `Collection` and `SiteFiles` a server needs (OPS); declaring, backfilling
 * and dropping indexes, sweeps and deleting everything are the instance's, never a server's.
 *
 * `watch` answers a watch on a collection's changes (site-data/realtime.ts): a socket URL for the
 * page, good for a short while. The change pings a write makes are never awaited by the call: each
 * goes to the caller's `later` (Cloudflare's `waitUntil`), else the way's (`ServerDataWay.later`:
 * AWS waits for them, since Lambda freezes once it answers), else runs on its own (a process that
 * outlives the answer).
 *
 * Refused before any work: the site gone or deleted (404), archived, its server stopped by an
 * admin, or its live version without a server (403). A site's calls are counted in a one-second
 * window per handling process: at most DATA_CALLS_PER_INVOKE times the requests per second its
 * server is allowed (`SERVER_RPS`, or an admin's raise), so a server looping over its data is
 * answered 429 `too_many_calls`. Each call writes a request line to the site's server log where
 * the platform takes lines from Fling (`method` DATA, `path` the collection or `files`, and the
 * operation; never a document or a file), and nothing else of it.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { bodyUpTo } from '../lib/body.ts'
import { ApiError, errorRef, logUnexpected } from '../lib/errors.ts'
import type { SiteRecord } from '../store/types.ts'
import type { Deps } from '../types.ts'
import { limitsOf, serversOn } from './index.ts'
import type { BatchOp, ListOptions, SiteData } from './site-data/index.ts'
import { realtimeOn, siteDataOf, watchOf } from './site-data/index.ts'
import { type SiteFiles, siteFilesOf } from './site-files.ts'

/** The route on the app host a server calls over HTTP: `POST SITE_DATA_PATH/<op>`. */
export const SITE_DATA_PATH = '/api/_site-data'
/** The environment a server finds the route and its token in. */
export const DATA_URL_ENV = 'FLING_DATA_URL'
export const DATA_TOKEN_ENV = 'FLING_DATA_TOKEN'
/** The header a `files.get` answer that is the file itself carries. */
export const FILE_HEADER = 'x-fling-file'
/** How many data calls one invoke may make, on average over a second of the site's requests. */
export const DATA_CALLS_PER_INVOKE = 50

const TOKEN_LABEL = 'fling:site-data:v1'

type Handler = (
  ctx: {
    data: () => SiteData
    files: () => SiteFiles
    request: Request
    site: SiteRecord
    deps: Deps
  },
  args: Record<string, unknown>
) => Promise<unknown>

const str = (v: unknown) => v as string
const opts = <T>(v: unknown) => (v ?? {}) as T

/** Every operation a server may call, by name: what the core returns is the result. */
const HANDLERS: Record<string, Handler> = {
  get: ({ data }, a) => data().get(str(a.collection), str(a.id)),
  put: ({ data }, a) =>
    data()
      .collection(str(a.collection))
      .put(str(a.id), a.doc as Record<string, unknown>, opts(a.options)),
  create: ({ data }, a) =>
    data()
      .collection(str(a.collection))
      .create(str(a.id), a.doc as Record<string, unknown>, opts(a.options)),
  update: ({ data }, a) =>
    data()
      .collection(str(a.collection))
      .update(str(a.id), a.patch as Record<string, unknown>, opts(a.options)),
  delete: ({ data }, a) => data().collection(str(a.collection)).delete(str(a.id), opts(a.options)),
  list: ({ data }, a) => {
    // `filter` is a function: it never crosses the wire.
    const { filter: _filter, ...rest } = opts<ListOptions>(a.options)
    return data().list(str(a.collection), rest)
  },
  batch: ({ data }, a) => data().batch(a.ops as BatchOp[]),
  id: async ({ data }) => data().id(),
  watch: ({ data, deps, site }, a) =>
    watchOf(deps, data(), site.id, siteRealtimeOn(deps), str(a.collection), opts(a.options)),
  usage: ({ data }) => data().usage(),
  'files.uploadUrl': ({ files }, a) =>
    files().uploadUrl(str(a.key), opts<{ size: number; type: string }>(a.options)),
  'files.downloadUrl': ({ files }, a) => files().downloadUrl(str(a.key), opts(a.options)),
  'files.head': ({ files }, a) => files().head(str(a.key)),
  'files.list': ({ files }, a) => files().list(opts(a.options)),
  'files.delete': async ({ files }, a) => {
    await files().delete(str(a.key))
    return null
  },
  'files.usage': ({ files }) => files().usage(),
}

/** The handlers by name, in a Map: a name every object inherits (`constructor`) is no operation. */
const OPS = new Map(Object.entries(HANDLERS))

/** The operations that take or give bytes rather than JSON. */
const RAW_OPS = new Set(['files.put', 'files.get'])

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })

const failure = (status: number, code: string, message: string, extra?: object) =>
  json({ error: { code, message, ...extra } }, status)

/** The generation of a site's data token (`SiteServerState.dataGen`): absent is 0. */
export const dataGenOf = (site: Pick<SiteRecord, 'server'>) => site.server?.dataGen ?? 0

/**
 * A server's token for its site: `<siteId>.<gen>.<mac>`, the HMAC under SITE_DATA_KEY of the site
 * id and the generation `gen` (`dataGenOf`), so a token stops working once the site's generation
 * moves on. Generation 0 is `<siteId>.<mac>`, the HMAC of the site id alone: the token of a server
 * that went live before tokens had a generation, until its site's first change.
 */
export function siteDataToken(key: string, siteId: string, gen = 0): string {
  const signed = gen === 0 ? `${TOKEN_LABEL}\n${siteId}` : `${TOKEN_LABEL}\n${siteId}\n${gen}`
  const mac = createHmac('sha256', key).update(signed).digest('base64url')
  return gen === 0 ? `${siteId}.${mac}` : `${siteId}.${gen}.${mac}`
}

/**
 * The site and generation a token was made for, or null when it isn't one of this key's. Whether
 * the generation is still the site's is `siteFor`'s to check.
 */
export function siteOfToken(key: string, token: string): { siteId: string; gen: number } | null {
  const parts = token.split('.')
  if (parts.length !== 2 && parts.length !== 3) return null
  const siteId = parts[0] as string
  if (!siteId) return null
  let gen = 0
  if (parts.length === 3) {
    if (!/^[1-9]\d{0,8}$/.test(parts[1] as string)) return null
    gen = Number(parts[1])
  }
  const want = Buffer.from(siteDataToken(key, siteId, gen))
  const got = Buffer.from(token)
  return want.length === got.length && timingSafeEqual(want, got) ? { siteId, gen } : null
}

/**
 * The site's data token moves to its next generation (see `siteDataToken`): on the site as it is
 * about to be saved. The live server, if any, needs its environment again (`reconfigureLive`).
 */
export function renewDataToken(site: SiteRecord) {
  if (site.server) site.server = { ...site.server, dataGen: dataGenOf(site) + 1 }
}

/**
 * Site servers have a way to their site data and files here: servers are on, the platform gave
 * one, and, over HTTP, SITE_DATA_KEY is set to sign the tokens. The `siteData` and `siteFiles`
 * capabilities.
 */
export function serverDataOn(deps: Deps): boolean {
  if (!serversOn(deps) || !deps.serverData) return false
  return deps.serverData.origin === undefined || deps.config.secrets.siteDataKey !== undefined
}

/**
 * A site's pages may watch its data (site-data/realtime.ts): site data is on and the instance has
 * live rooms. The `siteRealtime` capability.
 */
export function siteRealtimeOn(deps: Deps): boolean {
  return realtimeOn(deps, serverDataOn(deps))
}

/**
 * Servers here are given a site data token: site data is on, over HTTP. Where it is through a
 * binding (Cloudflare), there is no token, and its generation changes nothing.
 */
export function dataTokensOn(deps: Deps): boolean {
  return serverDataOn(deps) && deps.serverData?.origin !== undefined
}

/**
 * The environment a site's server is given to reach its data over HTTP (`ServerOptions.env`):
 * the route and its token for the generation `gen`. Empty where the platform hands it a binding, or there is no way in.
 */
export function serverDataEnv(deps: Deps, siteId: string, gen = 0): Record<string, string> {
  const way = deps.serverData
  const key = deps.config.secrets.siteDataKey
  if (!dataTokensOn(deps) || way?.origin === undefined || !key) return {}
  return {
    [DATA_URL_ENV]: `${way.origin.replace(/\/+$/, '')}${SITE_DATA_PATH}`,
    [DATA_TOKEN_ENV]: siteDataToken(key, siteId, gen),
  }
}

/** One-second windows of calls per site, per handling process. */
const windows = new WeakMap<object, Map<string, { second: number; calls: number }>>()

function admitted(deps: Deps, site: SiteRecord): boolean {
  const owner = deps.serverData as object
  let counts = windows.get(owner)
  if (!counts) {
    counts = new Map()
    windows.set(owner, counts)
  }
  const second = Math.floor(Date.now() / 1000)
  const w = counts.get(site.id)
  if (!w || w.second !== second) {
    // Old windows go as new ones open, so the map holds only the sites calling this second.
    if (counts.size > 10_000) {
      for (const [id, old] of counts) if (old.second !== second) counts.delete(id)
    }
    counts.set(site.id, { second, calls: 1 })
    return true
  }
  w.calls++
  return w.calls <= DATA_CALLS_PER_INVOKE * Math.max(1, limitsOf(deps, site).rps)
}

/**
 * The site, if its server may call: else the refusal. `gen`, a token's generation, must still be
 * the site's (401 as for a forged token: the token is no longer one the site's server was given).
 */
async function siteFor(deps: Deps, siteId: string, gen?: number): Promise<SiteRecord | Response> {
  const site = await deps.store.getSiteById(siteId)
  if (!site) return failure(404, 'not_found', 'No such site')
  if (gen !== undefined && gen !== dataGenOf(site)) {
    return failure(401, 'unauthenticated', 'Not a site data token')
  }
  if (site.archived) {
    return failure(403, 'site_archived', 'The site is archived: its data is read-only to admins')
  }
  if (site.server?.stopped) {
    return failure(403, 'server_stopped', "An admin stopped the site's server")
  }
  if (!site.server?.live || !site.currentVersionId) {
    return failure(403, 'no_server', "The site's live version has no server")
  }
  return site
}

const argsOf = async (request: Request): Promise<Record<string, unknown> | null> => {
  const text = await request.text()
  if (!text) return {}
  try {
    const v = JSON.parse(text) as unknown
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * A server's call for `siteId`, already known to be that site's (a token checked, or the
 * entrypoint's props): `POST …/<op>`, the last segment of the path. `gen`, over HTTP: the token's
 * generation, which must still be the site's. The binding way has none: its props are made for
 * the server's isolate and never leave it.
 */
export async function handleSiteData(
  deps: Deps,
  siteId: string,
  request: Request,
  opts: { later?: (work: Promise<unknown>) => unknown; gen?: number } = {}
): Promise<Response> {
  const way = deps.serverData
  if (!way || !serverDataOn(deps)) {
    return failure(404, 'not_found', "This Fling's site servers have no site data")
  }
  if (request.method !== 'POST') return failure(405, 'method_not_allowed', 'POST only')
  const url = new URL(request.url)
  const op = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1))
  const handler = OPS.get(op)
  if (!handler && !RAW_OPS.has(op)) return failure(404, 'unknown_operation', `No operation ${op}`)

  const found = await siteFor(deps, siteId, opts.gen)
  if (found instanceof Response) return found
  const site = found
  if (!admitted(deps, site)) {
    return failure(
      429,
      'too_many_calls',
      `Too many site data calls: at most ${DATA_CALLS_PER_INVOKE} per request to the server`
    )
  }

  const started = performance.now()
  const pings: Promise<void>[] = []
  let res: Response
  let what = op.startsWith('files.') ? 'files' : ''
  try {
    let data: SiteData | undefined
    let files: SiteFiles | undefined
    const ctx = {
      data: () => (data ??= siteDataOf(deps, way.table, site, { pings: p => void pings.push(p) })),
      files: () => (files ??= siteFilesOf(deps, way.table, deps.blobs, site)),
      request,
      site,
      deps,
    }
    if (op === 'files.put') {
      res = await putFile(deps, ctx.files(), site, request, url)
      what = 'files'
    } else if (op === 'files.get') {
      const args = await argsOf(request)
      if (!args) throw new ApiError(400, 'bad_request', 'The arguments are a JSON object')
      res = await getFile(ctx.files(), args)
    } else {
      const args = await argsOf(request)
      if (!args) throw new ApiError(400, 'bad_request', 'The arguments are a JSON object')
      if (typeof args.collection === 'string') what = args.collection
      res = json({ result: (await (handler as Handler)(ctx, args)) ?? null })
    }
  } catch (err) {
    if (err instanceof ApiError) {
      res = failure(err.status, err.code, err.message, err.extra)
    } else {
      const ref = errorRef()
      logUnexpected(ref, { msg: 'site data call failed', site: site.id, op }, err)
      res = failure(500, 'internal', `Site data failed. Reference: ${ref}`, { ref })
    }
  }
  await logCall(deps, site, op, what, res.status, performance.now() - started)
  if (pings.length > 0) {
    const later = opts.later ?? way.later
    const work = Promise.all(pings)
    if (later) await later(work)
  }
  return res
}

async function putFile(
  deps: Deps,
  files: SiteFiles,
  site: SiteRecord,
  request: Request,
  url: URL
): Promise<Response> {
  const key = url.searchParams.get('key') ?? ''
  const type = url.searchParams.get('type') ?? undefined
  const max = limitsOf(deps, site).bodyBytes
  const body = await bodyUpTo(request, max)
  if (!body) {
    throw new ApiError(
      413,
      'too_large',
      `A file written by the server is at most its request limit (${max} bytes): use files.uploadUrl for larger ones`
    )
  }
  return json({ result: await files.put(key, body, type ? { type } : {}) })
}

async function getFile(files: SiteFiles, args: Record<string, unknown>): Promise<Response> {
  const file = await files.get(str(args.key))
  if (!file) return json({ result: null })
  return new Response(file.body as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': file.type,
      'content-length': String(file.size),
      'cache-control': 'no-store',
      [FILE_HEADER]: '1',
      ...(file.updated ? { 'x-fling-file-updated': file.updated } : {}),
    },
  })
}

/** The call's line in the site's server log, where the platform takes lines from Fling. */
async function logCall(
  deps: Deps,
  site: SiteRecord,
  op: string,
  what: string,
  status: number,
  ms: number
) {
  const line = {
    at: deps.clock.now().toISOString(),
    versionId: site.currentVersionId ?? '',
    kind: 'request' as const,
    method: 'DATA',
    path: what ? `${what} ${op.replace(/^files\./, '')}` : op,
    status,
    ms: Math.round(ms),
    viewer: null,
  }
  await deps.serverLogs?.append?.(site.id, [line]).catch(() => {})
}

/**
 * The HTTP way in (`POST SITE_DATA_PATH/<op>`): the token names the site and its generation, and
 * must be one SITE_DATA_KEY signed for the site's current generation. A missing, forged or
 * outdated one is 401, the same for every site.
 */
export async function siteDataRoute(deps: Deps, request: Request): Promise<Response> {
  const key = deps.config.secrets.siteDataKey
  if (!key || deps.serverData?.origin === undefined || !serverDataOn(deps)) {
    return failure(404, 'not_found', 'Not found')
  }
  const auth = request.headers.get('authorization') ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : ''
  const signed = token ? siteOfToken(key, token) : null
  if (!signed) return failure(401, 'unauthenticated', 'Not a site data token')
  return handleSiteData(deps, signed.siteId, request, { gen: signed.gen })
}
