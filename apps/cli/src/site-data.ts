/**
 * A site's data and files from the CLI and the local MCP (the `siteData` capability): the owner
 * API's client (servers/data-api.ts in apps/api), and the same operations on `fling dev`'s own
 * store (dev-data.ts), behind one `DataStore` so `fling data` reads and writes either, and an
 * export of one imports into the other.
 *
 * The export is made here, not by the API's streamed export: documents a page at a time and each
 * file through its download link, into the zip of @fling/shared/site-data-archive, so it works on
 * every platform whatever the size of its responses. The import reads that zip and sends its
 * documents a page at a time (SITE_DATA_IMPORT_MAX) and each file through an upload link.
 *
 * Without the capability, or for a site the user can't read the data of, the API answers 404,
 * which reads here as who may.
 */
import {
  SITE_DATA_IMPORT_MAX,
  SITE_DATA_PAGE_MAX,
  type SiteDataClearResponse,
  SiteDataClearResponseSchema,
  type SiteDataDocument,
  SiteDataDocumentSchema,
  type SiteDataDocumentsPage,
  SiteDataDocumentsPageSchema,
  type SiteDataImportDocument,
  SiteDataImportResponseSchema,
  type SiteDataSummary,
  SiteDataSummarySchema,
  SiteFileLinkSchema,
  type SiteFilesPage,
  SiteFilesPageSchema,
  SiteFileUploadLinkSchema,
} from '@fling/shared'
import {
  importDocumentOf,
  readSiteDataArchive,
  writeSiteDataArchive,
} from '@fling/shared/site-data-archive'
import { type ApiClient, CliApiError, type FetchLike, putUpload } from './api.ts'
import type { DevData } from './dev-data.ts'
import { CliError } from './errors.ts'

export type WhereValue = string | number | boolean | null

export interface DocumentsQuery {
  where?: Record<string, WhereValue>
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: string
}

/** A site's data and files: a site on a Fling, or `fling dev`'s. */
export interface DataStore {
  /** what the messages call it: the site's name, or "fling dev's data in <dir>" */
  label: string
  summary(): Promise<SiteDataSummary>
  documents(collection: string, query: DocumentsQuery): Promise<SiteDataDocumentsPage>
  get(collection: string, id: string): Promise<SiteDataDocument | null>
  put(collection: string, id: string, doc: Record<string, unknown>): Promise<SiteDataDocument>
  delete(collection: string, id: string): Promise<boolean>
  files(query: { prefix?: string; limit?: number; cursor?: string }): Promise<SiteFilesPage>
  readFile(key: string): Promise<{ bytes: Uint8Array; type: string } | null>
  importDocuments(documents: SiteDataImportDocument[]): Promise<void>
  writeFile(key: string, bytes: Uint8Array, type: string): Promise<void>
  /** Deletes every document and file (once `confirm` is the site's name, on a Fling). */
  clear(confirm: string): Promise<void>
}

const sitePath = (site: string) => `/api/sites/${encodeURIComponent(site)}/data`

/** A 404 from the data routes: the site, or the user's right to its data; others pass through. */
async function dataCall<T>(instanceName: string, site: string, call: () => Promise<T>) {
  try {
    return await call()
  } catch (error) {
    if (error instanceof CliApiError && error.status === 404 && error.code === 'not_found') {
      throw new CliError(`No site "${site}" whose data you can read on ${instanceName}`, {
        hint: "A site's data is for its owners and this Fling's admins, on a Fling with site data (its servers' `db` and `files`). Check the name (`fling ls`).",
      })
    }
    throw error
  }
}

/** `?where=f=v&where=…` for the owner API (parseWhere reads each back). */
function whereQuery(where: Record<string, WhereValue> | undefined): string {
  const parts = Object.entries(where ?? {}).map(([field, value]) => {
    const text =
      typeof value === 'string' && !/^".*"$/.test(value) && !looksJson(value)
        ? value
        : JSON.stringify(value)
    return `where=${encodeURIComponent(`${field}=${text}`)}`
  })
  return parts.length ? `?${parts.join('&')}` : ''
}

/** A string that parseWhere would read as JSON, so it is sent quoted. */
const looksJson = (s: string) => /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)$/.test(s)

export function getDataSummary(client: ApiClient, site: string, instanceName = 'this Fling') {
  return dataCall(instanceName, site, () =>
    client.request('GET', sitePath(site), { schema: SiteDataSummarySchema })
  )
}

/** The data store of a site on a Fling, through the owner API. */
export function remoteDataStore(
  client: ApiClient,
  site: string,
  opts: { instanceName?: string; fetch?: FetchLike } = {}
): DataStore {
  const name = opts.instanceName ?? 'this Fling'
  const call = <T>(fn: () => Promise<T>) => dataCall(name, site, fn)
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init))
  const docPath = (collection: string, id: string) =>
    `${sitePath(site)}/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`
  return {
    label: site,
    summary: () => getDataSummary(client, site, name),
    documents: (collection, q) =>
      call(() =>
        client.request(
          'GET',
          `${sitePath(site)}/collections/${encodeURIComponent(collection)}${whereQuery(q.where)}`,
          {
            schema: SiteDataDocumentsPageSchema,
            query: { order: q.order, limit: q.limit, cursor: q.cursor },
          }
        )
      ),
    async get(collection, id) {
      try {
        return await call(() =>
          client.request('GET', docPath(collection, id), { schema: SiteDataDocumentSchema })
        )
      } catch (error) {
        if (error instanceof CliApiError && error.code === 'no_document') return null
        throw error
      }
    },
    put: (collection, id, doc) =>
      call(() =>
        client.request('PUT', docPath(collection, id), {
          schema: SiteDataDocumentSchema,
          body: doc,
        })
      ),
    async delete(collection, id) {
      const res = await call(() =>
        client.request<{ deleted: boolean }>('DELETE', docPath(collection, id))
      )
      return res.deleted
    },
    files: q =>
      call(() =>
        client.request('GET', `${sitePath(site)}/files`, {
          schema: SiteFilesPageSchema,
          query: { prefix: q.prefix, limit: q.limit, cursor: q.cursor },
        })
      ),
    async readFile(key) {
      let link: { url: string }
      try {
        link = await call(() =>
          client.request('GET', `${sitePath(site)}/files/link`, {
            schema: SiteFileLinkSchema,
            query: { key },
          })
        )
      } catch (error) {
        if (error instanceof CliApiError && error.code === 'no_file') return null
        throw error
      }
      const res = await doFetch(link.url)
      if (res.status === 404) return null
      if (!res.ok) throw new CliError(`Could not download ${key} (HTTP ${res.status})`)
      const type = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]
      return { bytes: new Uint8Array(await res.arrayBuffer()), type: type as string }
    },
    async importDocuments(documents) {
      for (let i = 0; i < documents.length; i += SITE_DATA_IMPORT_MAX) {
        await call(() =>
          client.request('POST', `${sitePath(site)}/import`, {
            schema: SiteDataImportResponseSchema,
            body: { documents: documents.slice(i, i + SITE_DATA_IMPORT_MAX) },
          })
        )
      }
    },
    async writeFile(key, bytes, type) {
      const link = await call(() =>
        client.request('POST', `${sitePath(site)}/files/upload`, {
          schema: SiteFileUploadLinkSchema,
          body: { key, size: bytes.byteLength, type },
        })
      )
      await putUpload(doFetch, link.url, link.headers, bytes)
    },
    async clear(confirm) {
      for (;;) {
        const res: SiteDataClearResponse = await call(() =>
          client.request('DELETE', sitePath(site), {
            schema: SiteDataClearResponseSchema,
            query: { confirm },
          })
        )
        if (res.done) return
      }
    },
  }
}

/** `fling dev`'s data store in a folder (dev-data.ts). */
export function devDataStore(dev: DevData, label: string): DataStore {
  return {
    label,
    summary: () => dev.summary(),
    async documents(collection, q) {
      const page = await dev.data().list(collection, {
        ...(q.where && Object.keys(q.where).length ? { where: q.where } : {}),
        ...(q.order ? { order: q.order } : {}),
        limit: q.limit ?? SITE_DATA_PAGE_MAX,
        ...(q.cursor ? { cursor: q.cursor } : {}),
      })
      return { items: page.items as SiteDataDocument[], cursor: page.cursor ?? null }
    },
    get: async (collection, id) =>
      (await dev.data().get(collection, id)) as SiteDataDocument | null,
    put: async (collection, id, doc) =>
      (await dev.data().collection(collection).put(id, doc)) as SiteDataDocument,
    delete: (collection, id) => dev.data().collection(collection).delete(id),
    async files(q) {
      const page = await dev.files().list({
        ...(q.prefix ? { prefix: q.prefix } : {}),
        limit: q.limit ?? SITE_DATA_PAGE_MAX,
        ...(q.cursor ? { cursor: q.cursor } : {}),
      })
      return { items: page.items, cursor: page.cursor ?? null }
    },
    async readFile(key) {
      const file = await dev.files().get(key)
      return file ? { bytes: file.body, type: file.type } : null
    },
    async importDocuments(documents) {
      const data = dev.data()
      for (const d of documents) {
        await data
          .collection(d.collection)
          .put(d.id, d.doc, d.expiresIn ? { expiresIn: d.expiresIn } : {})
      }
    },
    async writeFile(key, bytes, type) {
      await dev.files().put(key, bytes, { type })
    },
    async clear() {
      for (;;) {
        const [d, f] = await Promise.all([dev.data().deleteAll(), dev.files().deleteAll()])
        if (d.done && f.done) return
      }
    },
  }
}

/** The zip of a store's data and files, made as it is read (site-data-archive.ts). */
export async function exportStore(
  store: DataStore,
  site: string
): Promise<ReadableStream<Uint8Array>> {
  const summary = await store.summary()
  return writeSiteDataArchive({
    site,
    collections: summary.data.collections.map(c => c.name),
    async *documents(collection) {
      let cursor: string | undefined
      do {
        const page = await store.documents(collection, {
          limit: SITE_DATA_PAGE_MAX,
          ...(cursor ? { cursor } : {}),
        })
        yield page.items
        cursor = page.cursor ?? undefined
      } while (cursor)
    },
    async *files() {
      let cursor: string | undefined
      do {
        const page = await store.files({ limit: SITE_DATA_PAGE_MAX, ...(cursor ? { cursor } : {}) })
        for (const item of page.items) yield { key: item.key, read: () => store.readFile(item.key) }
        cursor = page.cursor ?? undefined
      } while (cursor)
    },
  })
}

export interface ImportOutcome {
  documents: number
  files: number
  /** documents left out because they had expired */
  expired: number
}

/** Loads an export into a store: every document under its id, every file under its key. */
export async function importIntoStore(
  store: DataStore,
  zip: Uint8Array,
  onProgress?: (done: number, total: number) => void
): Promise<ImportOutcome> {
  const archive = readSiteDataArchive(zip)
  const now = new Date()
  const documents: SiteDataImportDocument[] = []
  let expired = 0
  for (const c of archive.collections) {
    for (const d of c.documents) {
      const doc = importDocumentOf(c.name, d, now)
      if (doc) documents.push(doc)
      else expired++
    }
  }
  const total = documents.length + archive.files.length
  for (let i = 0; i < documents.length; i += SITE_DATA_IMPORT_MAX) {
    await store.importDocuments(documents.slice(i, i + SITE_DATA_IMPORT_MAX))
    onProgress?.(Math.min(i + SITE_DATA_IMPORT_MAX, documents.length), total)
  }
  let done = documents.length
  for (const f of archive.files) {
    await store.writeFile(f.key, f.bytes, f.type)
    onProgress?.(++done, total)
  }
  return { documents: documents.length, files: archive.files.length, expired }
}
