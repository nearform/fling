/**
 * Site data and site files for `fling dev`: the core's own handler (data-route.ts in apps/api) over
 * the file-backed Table and the filesystem Blobs, in `.fling/` in the served folder, so a server
 * run locally keeps its data the way it will on a Fling:
 *
 *   .fling/data/table.json   the documents, index entries and usage (the core's FileTable)
 *   .fling/files/            the files, under the store's own keys
 *
 * `.fling/` is a dotfile, so a deploy never publishes it, and the dev server's watcher ignores it.
 * The dev server mounts the handler and the files' signed links under `/_fling/` on its own
 * origin, which the sites' routing never gives a site's server or files: the server reaches its
 * data over HTTP with the token, as on the Node runtimes, and a page uploads and downloads through
 * links that point at the dev server.
 *
 * Indexes come from `fling.json` and are built at once: no grace period, since one process writes.
 * There is no tick: expired documents read as gone, and an upload counts as soon as it lands. Realtime is off: `fling dev` has no live
 * rooms, and a watch answers `realtime_off`.
 *
 * `fling data export --from-dev` and `fling data import --to-dev` open the same store
 * (`openDevData` without an origin); the table is read when it opens, so an import is refused
 * while `fling dev` runs in that folder (`.fling/dev.json` names its process).
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FS_DOWNLOAD_ROUTE, FS_UPLOAD_ROUTE, FsBlobs } from '@fling/api/blobs/fs'
import { downloadHeaders, downloadOf, sizedUploadOf } from '@fling/api/blobs/signed-url'
import { loadBaseConfig } from '@fling/api/config'
import { bodyUpTo } from '@fling/api/lib/body'
import { noLiveHub } from '@fling/api/live'
import { handleSiteData, SITE_DATA_PATH, serverDataEnv } from '@fling/api/servers/data-route'
import { reconcileIndexes, siteDataOf } from '@fling/api/servers/site-data'
import { SiteFiles, siteFilesOf } from '@fling/api/servers/site-files'
import type { ServerLogs } from '@fling/api/servers/types'
import { FileTable } from '@fling/api/table/file'
import type { Deps } from '@fling/api/types'
import { normaliseIndexes, type SiteDataIndexes, type SiteDataSummary } from '@fling/shared'

/** The folder of a dev site's data and files, in the served folder. */
export const DEV_DATA_DIR = '.fling'
/** What `fling dev` says about itself while it runs, for the data commands. */
const DEV_LOCK = 'dev.json'
/** Where the dev server mounts the data handler and the files' links. */
export const DEV_DATA_PREFIX = '/_fling'
/** The dev site's id: its data's keys. */
export const DEV_SITE_ID = 'dev'

export interface DevData {
  /** `.fling/` in the folder */
  root: string
  deps: Deps
  /** The site's data and files, for the commands. */
  data(): ReturnType<typeof siteDataOf>
  files(): ReturnType<typeof siteFilesOf>
  /** The environment the site's server reaches its data with (FLING_DATA_URL, its token). */
  env(): Record<string, string>
  /** A request under DEV_DATA_PREFIX: the data handler or a file's link; null for any other. */
  handle(request: Request): Promise<Response | null>
  /** Makes the site's indexes `fling.json`'s and builds them at once. */
  reconcile(indexes: SiteDataIndexes | undefined): Promise<void>
  summary(): Promise<SiteDataSummary>
}

/** The dev site as the handler sees it: live, with a server, never archived or stopped. */
function devSite(name: string) {
  return {
    id: DEV_SITE_ID,
    email: 'dev@localhost',
    name,
    visibility: 'public' as const,
    spa: false,
    archived: false,
    currentVersionId: 'dev',
    shareToken: null,
    audience: { emails: [], groups: [] },
    owners: { emails: [], groups: [] },
    publishers: { emails: [], groups: [] },
    server: { live: true as const },
  }
}

/**
 * The dev store of `dir`. With `origin` (the dev server's), the handler and links are served
 * there; without, it is only read and written by the commands.
 */
export function openDevData(
  dir: string,
  opts: {
    name: string
    /** the dev server's origin as the browser has it: the files' links point there */
    origin?: string
    /** as the site's server reaches it (default: `origin`) */
    serverOrigin?: string
    logs?: ServerLogs
  } = { name: 'site' }
): DevData {
  const root = join(dir, DEV_DATA_DIR)
  const origin = opts.origin ?? 'http://localhost'
  const base = `${origin}${DEV_DATA_PREFIX}`
  const serverBase = `${opts.serverOrigin ?? origin}${DEV_DATA_PREFIX}`
  const secret = randomBytes(32).toString('base64url')
  const table = new FileTable(join(root, 'data', 'table.json'))
  const blobs = new FsBlobs(join(root, 'files'), base, secret)
  const config = {
    ...loadBaseConfig({
      APP_ORIGIN: origin,
      SERVERS: 'members',
      SERVERS_EGRESS: 'open',
      SITE_DATA_INDEX_GRACE_SECONDS: '0',
    }),
    secrets: {
      sessionSecret: secret,
      siteHmacKey: secret,
      siteDataKey: randomBytes(32).toString('base64url'),
    },
  }
  const site = devSite(opts.name)
  const deps = {
    config,
    clock: { now: () => new Date() },
    blobs,
    live: noLiveHub,
    // Never asked to run anything: what turns site servers on for the handler.
    servers: {},
    serverData: { table, origin: serverBase },
    ...(opts.logs ? { serverLogs: opts.logs } : {}),
    store: {
      getSiteById: async (id: string) => (id === DEV_SITE_ID ? site : null),
      // No tick in dev: work is done as it is needed (see the header).
      queueMaintenance: async () => {},
    },
  } as unknown as Deps
  const data = () => siteDataOf(deps, table, site)
  const files = () => siteFilesOf(deps, table, blobs, site)
  /**
   * Settles every upload link's reservation now, as the tick does once a link has expired: in dev
   * an upload counts as soon as it lands. A link not yet used is released too, and its file is
   * counted when the server looks at it.
   */
  const settleUploads = () =>
    new SiteFiles(table, blobs, {
      siteId: DEV_SITE_ID,
      quotaBytes: config.servers.filesBytes,
      fileBytes: config.servers.fileBytes,
      now: () => new Date(Date.now() + 365 * 24 * 3600 * 1000),
    }).settle({ limit: 1000 })

  async function handleLink(request: Request, path: string): Promise<Response | null> {
    const url = new URL(request.url)
    url.pathname = path
    // The link as the core's routes read it (its URL and type), without taking the body.
    const inner = new Request(url, { headers: request.headers })
    if (path.startsWith(`${FS_UPLOAD_ROUTE}/`) && request.method === 'PUT') {
      const sized = sizedUploadOf(inner, FS_UPLOAD_ROUTE)
      if (!sized || !blobs.verifiesSizedUpload(sized)) {
        return Response.json(
          { error: { code: 'forbidden', message: 'Bad signature' } },
          { status: 403 }
        )
      }
      const body = await bodyUpTo(request, sized.size)
      if (!body || !(await blobs.acceptSizedUpload({ ...sized, body }))) {
        return Response.json(
          { error: { code: 'bad_request', message: 'Not the size signed' } },
          { status: body ? 400 : 413 }
        )
      }
      await settleUploads()
      return new Response(null, { status: 200 })
    }
    if (path.startsWith(`${FS_DOWNLOAD_ROUTE}/`) && request.method === 'GET') {
      const signed = downloadOf(inner, FS_DOWNLOAD_ROUTE)
      const body = signed ? await blobs.serveDownload(signed) : null
      if (!signed || !body) {
        return Response.json(
          { error: { code: 'forbidden', message: 'Bad signature, or no such file' } },
          { status: 403 }
        )
      }
      return new Response(body as Uint8Array<ArrayBuffer>, {
        headers: downloadHeaders(signed, body.byteLength),
      })
    }
    return null
  }

  return {
    root,
    deps,
    data,
    files,
    env: () => serverDataEnv(deps, DEV_SITE_ID),
    async handle(request) {
      const path = new URL(request.url).pathname
      if (!path.startsWith(`${DEV_DATA_PREFIX}/`)) return null
      const rest = path.slice(DEV_DATA_PREFIX.length)
      if (rest.startsWith(`${SITE_DATA_PATH}/`)) {
        const auth = request.headers.get('authorization') ?? ''
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
        if (token !== serverDataEnv(deps, DEV_SITE_ID).FLING_DATA_TOKEN) {
          return Response.json(
            { error: { code: 'unauthenticated', message: 'Not a site data token' } },
            { status: 401 }
          )
        }
        return handleSiteData(deps, DEV_SITE_ID, request)
      }
      return handleLink(request, rest)
    },
    async reconcile(indexes) {
      const d = data()
      await reconcileIndexes(d, normaliseIndexes(indexes))
      // Built (or purged) at once: no grace, and one process writes.
      for (let run = 0; run < 1000; run++) {
        if ((await d.maintain({ limit: 5000 })).done) break
      }
    },
    async summary() {
      const [d, f] = await Promise.all([data().usage(), files().usage()])
      return {
        name: site.name,
        data: {
          bytes: d.bytes,
          quotaBytes: d.quotaBytes,
          collections: d.collections.map(c => ({
            name: c.name,
            documents: c.docs,
            bytes: c.bytes,
            indexes: c.indexes,
          })),
        },
        files: { files: f.files, bytes: f.bytes, quotaBytes: f.quotaBytes, fileBytes: f.fileBytes },
        realtime: false,
      }
    },
  }
}

/** Empties the dev store of `dir` (`fling dev --reset-data`). */
export async function resetDevData(dir: string): Promise<void> {
  const root = join(dir, DEV_DATA_DIR)
  await rm(join(root, 'data'), { recursive: true, force: true })
  await rm(join(root, 'files'), { recursive: true, force: true })
}

/** Says that `fling dev` runs in `dir` (its process and URL), until `release`. */
export async function claimDevData(dir: string, url: string): Promise<() => Promise<void>> {
  const file = join(dir, DEV_DATA_DIR, DEV_LOCK)
  await mkdir(join(dir, DEV_DATA_DIR), { recursive: true })
  await writeFile(file, JSON.stringify({ pid: process.pid, url }))
  return () => rm(file, { force: true })
}

/** The URL of the `fling dev` running in `dir`, if one is. */
export async function runningDev(dir: string): Promise<string | null> {
  try {
    const lock = JSON.parse(await readFile(join(dir, DEV_DATA_DIR, DEV_LOCK), 'utf8')) as {
      pid: number
      url: string
    }
    if (lock.pid === process.pid) return lock.url
    process.kill(lock.pid, 0)
    return lock.url
  } catch {
    return null
  }
}
