/**
 * Blob storage port (the sites bucket). Implementations: `fs.ts` (dev/tests) here, S3 in
 * platforms/s3, R2 in platforms/cloudflare, Cloud Storage in platforms/gcp and Blob Storage in
 * platforms/azure. `packages/conformance/src/blobs.ts` holds them to the same behaviour.
 */
export interface PresignedPut {
  url: string
  /** headers the client must send with the PUT — they are part of the signature */
  headers: Record<string, string>
}

/** What a presigned PUT is bound to. */
export interface PresignPutOptions {
  contentType: string
  cacheControl: string
  /** the body's SHA-256, hex: always given */
  sha256: string
  /** the body's MD5, base64, when the client sent it (older clients send none) */
  md5?: string
  /** seconds (default 900) */
  expiresIn?: number
}

/** What a size-bound presigned PUT is bound to: one body of exactly this size and type. */
export interface PresignSizedPutOptions {
  /** the body's length in bytes */
  size: number
  contentType: string
  /** seconds (default 900) */
  expiresIn?: number
}

/** How a presigned GET's response is served, over what the object was stored with. */
export interface PresignGetOptions {
  /** seconds (default 900) */
  expiresIn?: number
  /** the response's Content-Disposition (default: the store's; `attachment` on a core route) */
  contentDisposition?: string
  /** the response's Content-Type (default: the object's) */
  contentType?: string
}

/** One object a listing found. */
export interface BlobListItem {
  key: string
  size: number
  /** when it was last written (ISO 8601) */
  updated: string
}

export interface BlobListPage {
  /** in key order */
  items: BlobListItem[]
  /** set when more may follow: pass it back for the next page */
  cursor?: string
}

/** An object's size, and its stored Content-Type and last write where the store keeps them. */
export interface BlobHead {
  size: number
  contentType?: string
  /** ISO 8601 */
  updated?: string
}

export interface Blobs {
  /**
   * The digest presigned uploads are bound to (default `sha256`). With `md5`, nothing ties an
   * upload to the manifest's SHA-256, which the version id and kept-file reuse trust, and an MD5
   * collision could replace a file after it was checked while its URL is still good. So uploads
   * go to a staging key (`stagedObjectKey`), and publication copies each file into the version,
   * which no presigned URL can write, before it checks the copy's SHA-256 and scans it.
   */
  readonly uploadDigest?: 'sha256' | 'md5'
  /**
   * A PUT URL for exactly one body: the object whose digest was signed. Any other bytes are
   * rejected, so the URL can never replace what was published with something else. The store
   * binds whichever digest it checks: the SHA-256 (S3, R2, the core's signed routes) or the MD5
   * (`Content-MD5`: GCS, Azure Blob, S3-compatible stores). A store that checks only an MD5,
   * asked without one, signs one of the host's upload routes instead (host-uploads.ts), where the
   * host checks the SHA-256 itself. The client sends exactly the headers returned.
   */
  presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut>
  /**
   * A PUT URL for one body of exactly `size` bytes and `contentType`, with no digest: how a
   * browser uploads a site file it has not hashed. Each store binds what it can: S3 and
   * S3-compatible stores sign Content-Length and Content-Type, Cloud Storage signs
   * `x-goog-content-length-range` and Content-Type, and a store that can bind neither (Azure SAS)
   * signs the host's upload route (host-uploads.ts), which checks both itself. The core's signed
   * routes (FsBlobs, R2Blobs) check them too. The client sends exactly the headers returned; a
   * browser sets Content-Length from the body.
   */
  presignSizedPut(key: string, opts: PresignSizedPutOptions): Promise<PresignedPut>
  /**
   * A GET URL for one object, good for `expiresIn` seconds (default 900): how a pull hands out a
   * version's files, and a site server a site file, without their bytes passing through the API.
   * Fetching it after it expires, or with the URL changed, is refused. `contentDisposition` and
   * `contentType` are signed into the URL and override how the response is served.
   */
  presignGet(key: string, opts?: PresignGetOptions): Promise<string>
  /** null when the object doesn't exist */
  head(key: string): Promise<BlobHead | null>
  /**
   * The objects whose keys start with `prefix`, in key order, a page of at most `limit` (default
   * 1000) at a time. The cursor is the store's own: pass back only one this method returned.
   */
  list(prefix: string, opts?: { cursor?: string; limit?: number }): Promise<BlobListPage>
  /** Server-side write (remote MCP publishes; chunked-upload staging). */
  put(
    key: string,
    body: Uint8Array,
    opts?: { contentType?: string; cacheControl?: string }
  ): Promise<void>
  /** null when the object doesn't exist */
  get(key: string): Promise<Uint8Array | null>
  putJson(key: string, value: unknown): Promise<void>
  getJson<T>(key: string): Promise<T | null>
  /**
   * Server-side copy of one object, keeping its content type and cache-control: a publish on a
   * base carries the base's files it keeps forward into the new version this way. Throws when `from` is
   * missing; overwrites `to`.
   */
  copy(from: string, to: string): Promise<void>
  /** Delete one object; a missing object is not an error. */
  delete(key: string): Promise<void>
  /** Delete every object under a `dir/` prefix. Throws unless the prefix ends in `/`. */
  deletePrefix(prefix: string): Promise<void>
}

/** Upload URLs from publication's stage() live this long; the CLI uploads straight away. */
export const UPLOAD_URL_TTL_SECONDS = 15 * 60

/**
 * Where an upload to a store bound by MD5 lands (`uploadDigest: 'md5'`): under the site prefix and
 * outside every version, so the edge never serves it. Publication copies the bytes into the
 * version and checks them there; a presigned URL never names the version's own keys on such a store.
 */
export const stagedObjectKey = (siteId: string, versionId: string, path: string) =>
  `sites/${siteId}/_staged/${versionId}/${path}`
export const stagedPrefix = (siteId: string, versionId: string) =>
  `sites/${siteId}/_staged/${versionId}/`

/** Where a pending version's manifest is kept (under the site prefix, never routed by the edge). */
export const manifestKey = (siteId: string, versionId: string) =>
  `sites/${siteId}/_manifests/${versionId}.json`

/**
 * A version's forms config (`fling.forms.json`, forms.ts in @fling/shared), beside its manifest:
 * under the site prefix and outside every version, so the edge never serves it.
 */
export const formsKey = (siteId: string, versionId: string) =>
  `sites/${siteId}/_forms/${versionId}.json`

/**
 * The suggested edits a version took in and those rejected since the version before
 * (suggestions.ts), beside its manifest: under the prefix of the version's storage id (the site's,
 * or a Path's) and outside every version, so the edge never serves it and it lasts as long as the
 * version's other files.
 */
export const suggestionsCreditKey = (storageId: string, versionId: string) =>
  `sites/${storageId}/_suggestions/${versionId}.json`

/**
 * A site's thumbnail (a PNG of its home page; `SiteRecord.thumbnail`): under the site prefix, so
 * deleting the site deletes it, and outside every version, so the edge never serves it.
 */
export const thumbnailKey = (siteId: string) => `sites/${siteId}/_thumbnail.png`

/** Staging area for chunked MCP uploads (never routed by the edge; deleted on finish). */
export const uploadPrefix = (uploadId: string) => `uploads/${uploadId}/`

/**
 * A deleted site's (or Path's) recovery file (deletion.ts): what a restore reads, beside the files
 * a soft delete kept. Outside every version, so the edge never serves it.
 */
export const deletedKey = (storageId: string) => `sites/${storageId}/deleted.json`
