// Types of data-client.mjs for the core's own code and tests; the CLI package ships its own,
// self-contained copy (apps/cli/src/server/index.d.ts), checked against these.
import type { SiteDataWatch } from '@fling/shared'
import type {
  BatchOp,
  IndexValue,
  ListOptions,
  ListPage,
  SiteDataUsage,
  SiteDocument,
} from '../site-data/index.ts'
import type {
  DownloadLink,
  SiteFileInfo,
  SiteFilesPage,
  SiteFilesUsage,
  UploadLink,
} from '../site-files.ts'

export declare class FlingDataError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>)
}

/** One operation sent: its JSON (or bytes), with the query of a `files.put`. */
export interface DataCallInit {
  body: string | Uint8Array | ArrayBuffer | Blob
  contentType: string
  query?: string
}

export type DataTransport = () => ((op: string, init: DataCallInit) => Promise<Response>) | null

export interface DataCollection {
  readonly name: string
  get(id: string): Promise<SiteDocument | null>
  put(
    id: string,
    doc: Record<string, unknown>,
    options?: { expiresIn?: number; rev?: string }
  ): Promise<SiteDocument>
  create(
    id: string,
    doc: Record<string, unknown>,
    options?: { expiresIn?: number }
  ): Promise<SiteDocument>
  update(id: string, patch: Record<string, unknown>, options?: { rev?: string }): Promise<SiteDocument>
  delete(id: string, options?: { rev?: string }): Promise<boolean>
  list(options?: Omit<ListOptions, 'filter'>): Promise<ListPage>
  watch(options?: { where?: Record<string, IndexValue | { eq: IndexValue }> }): Promise<SiteDataWatch>
}

export interface Db {
  collection(name: string): DataCollection
  get(collection: string, id: string): Promise<SiteDocument | null>
  batch(ops: BatchOp[]): Promise<(SiteDocument | null)[]>
  id(): Promise<string>
  usage(): Promise<SiteDataUsage>
}

export interface Files {
  uploadUrl(key: string, options: { size: number; type: string }): Promise<UploadLink>
  downloadUrl(key: string, options?: { expiresIn?: number }): Promise<DownloadLink | null>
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

export declare function dataClient(transport: DataTransport): { db: Db; files: Files }
