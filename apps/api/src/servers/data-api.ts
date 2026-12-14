/**
 * A site's data and files for its owners and the instance's admins (decision G): the owner API on
 * the app host, which `fling data`, both MCP servers' fling_data and the site page's Data tab use.
 * The site's server reaches the same data through data-route.ts; this is the other way in, over
 * the same store (site-data/) and files (site-files.ts), never a second copy of their rules.
 *
 *   GET    /api/sites/:name/data                              the summary (SiteDataSummarySchema)
 *   GET    /api/sites/:name/data/collections/:c?where=&order=&limit=&cursor=   a page of documents
 *   GET    /api/sites/:name/data/collections/:c/:id           one document
 *   PUT    /api/sites/:name/data/collections/:c/:id?rev=      the body is the document: replace it
 *   DELETE /api/sites/:name/data/collections/:c/:id           { deleted }
 *   GET    /api/sites/:name/data/files?prefix=&limit=&cursor= a page of files
 *   GET    /api/sites/:name/data/files/link?key=              a download link, 5 minutes
 *   POST   /api/sites/:name/data/files/upload  { key, size, type }  an upload link, as a server's
 *   DELETE /api/sites/:name/data/files?key=
 *   GET    /api/sites/:name/data/export                       the zip (site-data-archive.ts), streamed
 *   POST   /api/sites/:name/data/import  { documents }        documents of an export, a page at a time
 *   DELETE /api/sites/:name/data?confirm=<site name>          everything, a batch at a time: { done }
 *
 * Reading is `data.read` (owners, admins with any credential); changing is `data.write` (owners,
 * admins from their browser session). Policy decides through `requireSiteAs`, so a refusal is a
 * 404 like a missing site; an admin's change is audited there (SITE_CHANGES), and an admin's read,
 * which only an admin could make, here. All of it is 404 where site data is off
 * (`serverDataOn`). An archived site's data is read-only (409 `site_archived`).
 *
 * The import has no zip of its own: the client reads the export and sends its documents a page at
 * a time (SITE_DATA_IMPORT_MAX) and each file through an upload link, so no request is larger than
 * any platform takes. The export streams; a platform that buffers responses caps its size.
 *
 * Owners' writes go through the same store as the server's, so they keep the indexes, count
 * against the quotas and ping the pages watching (realtime), as a server's would.
 */
import {
  SITE_DATA_PAGE_DEFAULT,
  SITE_DATA_PAGE_MAX,
  type SiteDataClearResponse,
  type SiteDataDocument,
  type SiteDataDocumentsPage,
  type SiteDataImportDocument,
  type SiteDataSummary,
  type SiteFileLink,
  type SiteFilesPage,
  type SiteFileUploadLink,
  type SiteFileUploadRequest,
} from '@fling/shared'
import { writeSiteDataArchive } from '@fling/shared/site-data-archive'
import { ApiError, badRequest, notFound } from '../lib/errors.ts'
import { auditAdmin, requireSiteAs } from '../sites.ts'
import type { SiteRecord, User } from '../store/types.ts'
import { encodeCursor } from '../table/types.ts'
import type { Deps } from '../types.ts'
import { serverDataOn, siteRealtimeOn } from './data-route.ts'
import {
  type FieldCondition,
  type IndexValue,
  reconcileIndexes,
  type SiteData,
  siteDataOf,
} from './site-data/index.ts'
import { type SiteFiles, siteFilesOf } from './site-files.ts'

/** The most bytes of documents one page answers with, so every platform can carry it. */
const PAGE_MAX_BYTES = 4 * 1024 * 1024
/** How long one clear request deletes for before it answers `done: false`. */
const CLEAR_BUDGET_MS = 15_000
/** How many documents of an import are written at once. */
const IMPORT_CONCURRENCY = 8

interface DataSite {
  site: SiteRecord
  data: SiteData
  files: SiteFiles
  /** the change pings of this request's writes: awaited before it answers */
  pings: Promise<void>[]
}

/** The site, if site data is on and the user may `action` it; else 404. */
async function dataSite(
  deps: Deps,
  user: User,
  name: string,
  action: 'data.read' | 'data.write'
): Promise<DataSite> {
  const table = deps.serverData?.table
  if (!table || !serverDataOn(deps)) throw notFound("This Fling's site servers have no site data")
  const { site, actor } = await requireSiteAs(deps, user, name, action)
  if (action === 'data.read') await auditAdmin(deps, actor, site, action)
  if (action === 'data.write' && site.archived) {
    throw new ApiError(409, 'site_archived', 'The site is archived: its data is read-only')
  }
  const pings: Promise<void>[] = []
  return {
    site,
    data: siteDataOf(deps, table, site, { pings: p => void pings.push(p) }),
    files: siteFilesOf(deps, table, deps.blobs, site),
    pings,
  }
}

const settled = async (d: DataSite) => {
  if (d.pings.length) await Promise.all(d.pings)
}

export async function dataSummary(deps: Deps, user: User, name: string): Promise<SiteDataSummary> {
  const d = await dataSite(deps, user, name, 'data.read')
  const [data, files] = await Promise.all([d.data.usage(), d.files.usage()])
  return {
    name: d.site.name,
    data: {
      bytes: data.bytes,
      quotaBytes: data.quotaBytes,
      collections: data.collections.map(c => ({
        name: c.name,
        documents: c.docs,
        bytes: c.bytes,
        indexes: c.indexes,
      })),
    },
    files: {
      files: files.files,
      bytes: files.bytes,
      quotaBytes: files.quotaBytes,
      fileBytes: files.fileBytes,
    },
    realtime: siteRealtimeOn(deps),
  }
}

export interface DocumentsQuery {
  /** field → value, each an equality */
  where?: Record<string, IndexValue>
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: string
}

/**
 * A page of a collection's documents: by id, or by `where` as a server's list answers it (a
 * declared index, or a read of a small collection). A page by id stops short of PAGE_MAX_BYTES.
 */
export async function listDocuments(
  deps: Deps,
  user: User,
  name: string,
  collection: string,
  query: DocumentsQuery
): Promise<SiteDataDocumentsPage> {
  const limit = query.limit ?? SITE_DATA_PAGE_DEFAULT
  if (!Number.isInteger(limit) || limit < 1 || limit > SITE_DATA_PAGE_MAX) {
    throw badRequest(`limit is 1 to ${SITE_DATA_PAGE_MAX}`, 'invalid_limit')
  }
  const d = await dataSite(deps, user, name, 'data.read')
  const where = query.where && Object.keys(query.where).length ? query.where : undefined
  const page = await d.data.list(collection, {
    limit,
    ...(where ? { where: where as Record<string, FieldCondition> } : {}),
    ...(query.order ? { order: query.order } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
  })
  if (!where) {
    let bytes = 0
    for (let i = 0; i < page.items.length; i++) {
      bytes += JSON.stringify(page.items[i]).length
      if (bytes > PAGE_MAX_BYTES && i > 0) {
        const items = page.items.slice(0, i)
        return {
          items: items as SiteDataDocument[],
          cursor: encodeCursor((items.at(-1) as SiteDataDocument).id),
        }
      }
    }
  }
  return { items: page.items as SiteDataDocument[], cursor: page.cursor ?? null }
}

export async function getDocument(
  deps: Deps,
  user: User,
  name: string,
  collection: string,
  id: string
): Promise<SiteDataDocument> {
  const d = await dataSite(deps, user, name, 'data.read')
  const doc = await d.data.get(collection, id)
  if (!doc) throw new ApiError(404, 'no_document', `No document ${id} in ${collection}`)
  return doc as SiteDataDocument
}

/** Replaces the document with `body` (creating it); with `rev`, only if nobody wrote it since. */
export async function putDocument(
  deps: Deps,
  user: User,
  name: string,
  collection: string,
  id: string,
  body: unknown,
  opts: { rev?: string } = {}
): Promise<SiteDataDocument> {
  const d = await dataSite(deps, user, name, 'data.write')
  const doc = await d.data
    .collection(collection)
    .put(id, body as Record<string, unknown>, opts.rev ? { rev: opts.rev } : {})
  await settled(d)
  return doc as SiteDataDocument
}

export async function deleteDocument(
  deps: Deps,
  user: User,
  name: string,
  collection: string,
  id: string
): Promise<{ deleted: boolean }> {
  const d = await dataSite(deps, user, name, 'data.write')
  const deleted = await d.data.collection(collection).delete(id)
  await settled(d)
  return { deleted }
}

export async function listFiles(
  deps: Deps,
  user: User,
  name: string,
  query: { prefix?: string; limit?: number; cursor?: string }
): Promise<SiteFilesPage> {
  const d = await dataSite(deps, user, name, 'data.read')
  const page = await d.files.list({
    limit: query.limit ?? SITE_DATA_PAGE_MAX,
    ...(query.prefix ? { prefix: query.prefix } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
  })
  return { items: page.items, cursor: page.cursor ?? null }
}

export async function fileLink(
  deps: Deps,
  user: User,
  name: string,
  key: string
): Promise<SiteFileLink> {
  const d = await dataSite(deps, user, name, 'data.read')
  const link = await d.files.downloadUrl(key)
  if (!link) throw new ApiError(404, 'no_file', `No file ${key}`)
  return { key, ...link }
}

export async function deleteFile(deps: Deps, user: User, name: string, key: string) {
  const d = await dataSite(deps, user, name, 'data.write')
  await d.files.delete(key)
}

export async function fileUploadLink(
  deps: Deps,
  user: User,
  name: string,
  req: SiteFileUploadRequest
): Promise<SiteFileUploadLink> {
  const d = await dataSite(deps, user, name, 'data.write')
  return d.files.uploadUrl(req.key, { size: req.size, type: req.type })
}

/** Writes an export's documents, each replacing any with its id. */
export async function importDocuments(
  deps: Deps,
  user: User,
  name: string,
  documents: SiteDataImportDocument[]
): Promise<{ imported: number }> {
  const d = await dataSite(deps, user, name, 'data.write')
  let next = 0
  const worker = async () => {
    while (next < documents.length) {
      const doc = documents[next++] as SiteDataImportDocument
      await d.data
        .collection(doc.collection)
        .put(doc.id, doc.doc, doc.expiresIn ? { expiresIn: doc.expiresIn } : {})
    }
  }
  await Promise.all(Array.from({ length: IMPORT_CONCURRENCY }, worker))
  await settled(d)
  return { imported: documents.length }
}

/**
 * Deletes every document and file, a batch at a time for up to CLEAR_BUDGET_MS: `done: false`
 * says to ask again. `confirm` must be the site's name. Once done, the live version's indexes are
 * declared again, so the server's lists by them work as before.
 */
export async function clearData(
  deps: Deps,
  user: User,
  name: string,
  confirm: string | undefined
): Promise<SiteDataClearResponse> {
  if (confirm !== name) {
    throw badRequest(
      `Deleting all of a site's data and files is confirmed with its name: confirm=${name}`,
      'confirm_required'
    )
  }
  const d = await dataSite(deps, user, name, 'data.write')
  const started = Date.now()
  for (;;) {
    const [data, files] = await Promise.all([
      d.data.deleteAll({ limit: 500 }),
      d.files.deleteAll({ limit: 500 }),
    ])
    if (data.done && files.done) break
    if (Date.now() - started > CLEAR_BUDGET_MS) return { done: false }
  }
  if (d.site.currentVersionId) {
    const version = await deps.store.getVersion(d.site, d.site.currentVersionId)
    const declared = version?.server?.indexes
    if (declared) await reconcileIndexes(d.data, declared, { drop: false })
  }
  return { done: true }
}

/** The export's file name: `<site>-data-<yyyy-mm-dd>.zip`. */
export const exportFileName = (site: string, now: Date) =>
  `${site}-data-${now.toISOString().slice(0, 10)}.zip`

/** Everything, as the zip of site-data-archive.ts, made as it is read. */
export async function exportData(
  deps: Deps,
  user: User,
  name: string
): Promise<{ site: string; stream: ReadableStream<Uint8Array> }> {
  const d = await dataSite(deps, user, name, 'data.read')
  const usage = await d.data.usage()
  const stream = writeSiteDataArchive({
    site: d.site.name,
    collections: usage.collections.map(c => c.name),
    now: () => deps.clock.now(),
    async *documents(collection) {
      let cursor: string | undefined
      do {
        const page = await d.data.list(collection, { limit: 500, ...(cursor ? { cursor } : {}) })
        yield page.items as SiteDataDocument[]
        cursor = page.cursor
      } while (cursor)
    },
    async *files() {
      let cursor: string | undefined
      do {
        const page = await d.files.list({ limit: 500, ...(cursor ? { cursor } : {}) })
        for (const item of page.items) {
          yield {
            key: item.key,
            read: async () => {
              const file = await d.files.get(item.key)
              return file ? { bytes: file.body, type: file.type } : null
            },
          }
        }
        cursor = page.cursor
      } while (cursor)
    },
  })
  return { site: d.site.name, stream }
}
