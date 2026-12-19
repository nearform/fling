// Types for the CLI package's `/server` export (SERVER_HELPER_MODULE), the helpers a site server
// imports: who is calling, the version's own files, its site secrets, and its site data (`db`) and
// site files (`files`). Self-contained, because it ships in the npm package
// (dist/server.d.ts) without the workspace's packages; tests/server-helper.test.ts checks it
// against FlingServerHelpers in @fling/shared, the contract every platform's implementation keeps.
//
// The implementation in the package is the Node one (dist/helper.mjs), for `fling dev` and tests.
// A deployed bundle keeps the import as it is, and the platform that runs it resolves it to its own.

/** Who is calling: from the visitor's sign-in, never from the browser. */
export interface Viewer {
  /** the viewer id: the same for one person on one site, different on every other site */
  id: string
  email: string
  /** invited from outside the organisation, as a reviewer */
  guest: boolean
}

/** A Node request (IncomingMessage) or anything else with Node-style headers. */
export interface NodeRequestLike {
  headers: Record<string, string | string[] | undefined>
}

/**
 * Who is calling, from a fetch Request or a Node IncomingMessage; null on a public site, through a
 * share link, or with no one signed in.
 */
export declare function viewer(request: Request | NodeRequestLike): Viewer | null

/**
 * One of this version's published files, as a Response: 404 for a file it doesn't have, a
 * dotfile, anything under `_fling/` or outside the version.
 */
export declare function file(path: string): Promise<Response>

/** A site secret (`process.env.NAME`); throws, naming it, when it isn't set. */
export declare function secret(name: string): string

// --- Site data and site files (where the Fling offers them: the siteData and siteFiles
// capabilities). Each call goes to Fling; what it returns is what Fling's core returns.

/** A call Fling refused, with its code (`conflict`, `quota_exceeded`, `declare_index`, `busy`, …). */
export declare class FlingDataError extends Error {
  /** the HTTP status Fling answered with (503 `site_data_unavailable`: no site data here) */
  readonly status: number
  readonly code: string
  /** anything else Fling said about it */
  readonly details?: Record<string, unknown>
}

/** A document as it is read: your fields, its id, its revision and when it was written. */
export type SiteDocument = {
  id: string
  _rev: string
  _updated: string
  /** when it expires, if it was written with `expiresIn` */
  _expires?: string
  [field: string]: unknown
}

/** A value an index orders by. */
export type IndexValue = string | number | boolean | null

/** A condition on one field: equality, a range, or a string prefix. */
export type FieldCondition =
  | IndexValue
  | {
      eq?: IndexValue
      gt?: IndexValue
      gte?: IndexValue
      lt?: IndexValue
      lte?: IndexValue
      prefix?: string
    }

export interface ListOptions {
  /** by the index on these fields; with none, by reading the collection (up to 1,000 documents, 16 MB) */
  where?: Record<string, FieldCondition>
  /** by the index's values (or ids), then by id; default `asc` */
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: string
}

export interface ListPage {
  items: SiteDocument[]
  /** set when more may follow: pass it back for the next page (a page ends early at 4 MB) */
  cursor?: string
}

/** A value of an update that adds to a number (a missing field counts as 0). */
export type Increment = { inc: number }

export type BatchOp =
  | {
      put: [collection: string, id: string, doc: Record<string, unknown>]
      ifAbsent?: boolean
      rev?: string
      expiresIn?: number
    }
  | { update: [collection: string, id: string, patch: Record<string, unknown>]; rev?: string }
  | { delete: [collection: string, id: string]; rev?: string }

export interface IndexInfo {
  fields: string[]
  state: 'building' | 'ready' | 'dropping'
  since?: string
}

export interface SiteDataUsage {
  bytes: number
  quotaBytes: number
  collections: { name: string; docs: number; bytes: number; indexes: IndexInfo[] }[]
}

export interface Collection {
  readonly name: string
  get(id: string): Promise<SiteDocument | null>
  /** creates or replaces it; with `rev`, only if nobody wrote it since */
  put(
    id: string,
    doc: Record<string, unknown>,
    options?: { expiresIn?: number; rev?: string }
  ): Promise<SiteDocument>
  /** creates it; a FlingDataError `conflict` if the id is taken */
  create(
    id: string,
    doc: Record<string, unknown>,
    options?: { expiresIn?: number }
  ): Promise<SiteDocument>
  /** merges top-level fields (`undefined` removes one, `{ inc: n }` adds); `not_found` if none */
  update(
    id: string,
    patch: Record<string, unknown>,
    options?: { rev?: string }
  ): Promise<SiteDocument>
  /** whether there was one */
  delete(id: string, options?: { rev?: string }): Promise<boolean>
  list(options?: ListOptions): Promise<ListPage>
  /**
   * Where a page hears this collection change (the siteRealtime capability): open a WebSocket on
   * `url` before `expires`. Each message is `{ type: 'change', collection, id, op }` (op: put,
   * update or delete), never the document: fetch it again through your server. With `where`, only
   * one value of a field a built index starts with (`{ state: 'live' }`); anything else is a
   * FlingDataError `watch_index`, and a Fling without live rooms answers `realtime_off`.
   */
  watch(options?: { where?: Record<string, IndexValue | { eq: IndexValue }> }): Promise<Watch>
}

/** Where a page opens its watch's socket, and until when the URL admits one (ISO 8601). */
export interface Watch {
  url: string
  expires: string
}

export interface Db {
  collection(name: string): Collection
  get(collection: string, id: string): Promise<SiteDocument | null>
  /** all or nothing, at most 25 items counting index entries; each document as written (null: deleted) */
  batch(ops: BatchOp[]): Promise<(SiteDocument | null)[]>
  /** a new id that sorts after every one made before it */
  id(): Promise<string>
  usage(): Promise<SiteDataUsage>
}

export interface SiteFileInfo {
  size: number
  type: string
  /** when it was last written (ISO 8601), where the store says */
  updated?: string
}

/** A link a browser uploads one file with: a PUT to `url` with exactly `headers`. */
export interface UploadLink {
  url: string
  method: 'PUT'
  headers: Record<string, string>
  expires: string
}

export interface DownloadLink {
  url: string
  expires: string
}

export interface SiteFilesPage {
  items: { key: string; size: number; updated: string }[]
  cursor?: string
}

export interface SiteFilesUsage {
  bytes: number
  files: number
  quotaBytes: number
  fileBytes: number
}

export interface Files {
  /** a link for one upload of exactly this size and type, good for 15 minutes */
  uploadUrl(key: string, options: { size: number; type: string }): Promise<UploadLink>
  /** a link for one download, 5 minutes unless asked (at most 3600 s); null when there is no file */
  downloadUrl(key: string, options?: { expiresIn?: number }): Promise<DownloadLink | null>
  /** writes it from the server (at most the server's request body limit) */
  put(
    key: string,
    body: string | Uint8Array | ArrayBuffer | Blob,
    options?: { type?: string }
  ): Promise<SiteFileInfo>
  get(key: string): Promise<(SiteFileInfo & { body: Uint8Array }) | null>
  head(key: string): Promise<SiteFileInfo | null>
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<SiteFilesPage>
  delete(key: string): Promise<void>
  usage(): Promise<SiteFilesUsage>
}

/** The site's data: collections of JSON documents, kept by Fling for this site. */
export declare const db: Db
/** The site's files, beside the site and never part of a version. */
export declare const files: Files

declare const helpers: {
  viewer: typeof viewer
  file: typeof file
  secret: typeof secret
  db: Db
  files: Files
}
export default helpers
