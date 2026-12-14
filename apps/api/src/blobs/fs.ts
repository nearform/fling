/**
 * Filesystem storage for dev and tests: objects are files under `root` (`.fling-dev/` at the repo
 * root in dev). Presigned PUTs point at the API's own `PUT /dev-upload/<key>?exp=&sig=` route,
 * which calls `acceptUpload`, and presigned GETs at `GET /dev-download/<key>?exp=&sig=`, which
 * calls `serveDownload`: the scheme in `signed-url.ts` (shared with R2Blobs), with an upload's
 * SHA-256 checked like S3 checks `x-amz-checksum-sha256`, or a sized upload's length
 * (`acceptSizedUpload`). An object's Content-Type, when it was written with one, is kept beside it
 * under `.types/` (TYPES_DIR) at the root, which no listing shows; `head` gives it, and `copy` and
 * the deletes carry it along. A list's order is the keys' code-unit order, which matches the stores'
 * byte order for the ASCII keys tests use.
 */
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  type SignedDownloadRequest,
  type SignedSizedUploadRequest,
  type SignedUploadRequest,
  signDownload,
  signSizedUpload,
  signUpload,
  verifyDownload,
  verifySizedUpload,
  verifyUpload,
} from './signed-url.ts'
import type {
  BlobListItem,
  BlobListPage,
  Blobs,
  PresignedPut,
  PresignGetOptions,
  PresignPutOptions,
  PresignSizedPutOptions,
} from './types.ts'

/** Where the objects' Content-Types are kept, under the root: never a key Fling writes. */
const TYPES_DIR = '.types'

/** Where the app mounts FsBlobs' signed upload and download routes. */
export const FS_UPLOAD_ROUTE = '/dev-upload'
export const FS_DOWNLOAD_ROUTE = '/dev-download'

export class FsBlobs implements Blobs {
  readonly root: string

  constructor(
    root: string,
    /** origin the API is reachable on, e.g. http://localhost:47101 */
    private baseUrl: string,
    private secret: string,
    private now: () => number = Date.now
  ) {
    this.root = resolve(root)
  }

  /** Resolve a key inside root; throws on traversal. */
  pathFor(key: string): string {
    const full = resolve(this.root, key)
    if (full !== this.root && !full.startsWith(this.root + sep)) throw new Error('bad key')
    return full
  }

  /** Where an object's Content-Type is kept. */
  private typePath(key: string) {
    return this.pathFor(`${TYPES_DIR}/${key}`)
  }

  /** Writes the object and its Content-Type (none: forgets any it had). */
  private async write(key: string, body: Uint8Array | string, contentType?: string) {
    const file = this.pathFor(key)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, body)
    if (contentType) {
      await mkdir(dirname(this.typePath(key)), { recursive: true })
      await writeFile(this.typePath(key), contentType)
    } else {
      await rm(this.typePath(key), { force: true })
    }
  }

  private signer(route: string) {
    return { secret: this.secret, baseUrl: this.baseUrl, route, now: this.now }
  }

  async presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut> {
    return signUpload(this.signer(FS_UPLOAD_ROUTE), key, opts)
  }

  async presignSizedPut(key: string, opts: PresignSizedPutOptions): Promise<PresignedPut> {
    return signSizedUpload(this.signer(FS_UPLOAD_ROUTE), key, opts)
  }

  async presignGet(key: string, opts: PresignGetOptions = {}): Promise<string> {
    return signDownload(this.signer(FS_DOWNLOAD_ROUTE), key, opts)
  }

  /** Whether a sized upload's URL and headers are as signed (checked before its body is read). */
  verifiesSizedUpload(input: SignedSizedUploadRequest): boolean {
    return verifySizedUpload({ secret: this.secret, now: this.now }, input)
  }

  /** Verify a sized upload and store it. Returns false if the signature/expiry/length is bad. */
  async acceptSizedUpload(input: SignedSizedUploadRequest & { body: Uint8Array }) {
    if (!this.verifiesSizedUpload(input) || input.body.byteLength !== input.size) return false
    await this.write(input.key, input.body, input.contentType)
    return true
  }

  /** Verify a dev download and read the object: null when the signature is bad or it is missing. */
  async serveDownload(input: SignedDownloadRequest): Promise<Uint8Array | null> {
    if (!verifyDownload({ secret: this.secret, now: this.now }, input)) return null
    return this.get(input.key)
  }

  /** Whether an upload's URL and headers are as signed (checked before its body is read). */
  verifiesUpload(input: SignedUploadRequest): boolean {
    return verifyUpload({ secret: this.secret, now: this.now }, input)
  }

  /** Verify a dev upload and store it. Returns false if the signature/expiry/checksum is bad. */
  async acceptUpload(input: SignedUploadRequest & { body: Uint8Array }): Promise<boolean> {
    if (!this.verifiesUpload(input)) return false
    if (createHash('sha256').update(input.body).digest('base64') !== input.checksum) return false
    await this.write(input.key, input.body, input.contentType)
    return true
  }

  async head(key: string) {
    try {
      const s = await stat(this.pathFor(key))
      if (!s.isFile()) return null
      const contentType = await readFile(this.typePath(key), 'utf8').catch(() => undefined)
      return {
        size: s.size,
        updated: s.mtime.toISOString(),
        ...(contentType ? { contentType } : {}),
      }
    } catch {
      return null
    }
  }

  /** Walks the directory the prefix names; the cursor is the last key returned. */
  async list(
    prefix: string,
    opts: { cursor?: string; limit?: number } = {}
  ): Promise<BlobListPage> {
    const limit = opts.limit ?? 1000
    const base = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : ''
    const found: BlobListItem[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[]
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        const key = relative(this.root, full).split(sep).join('/')
        if (key === TYPES_DIR) continue
        if (entry.isDirectory()) {
          if (`${key}/`.startsWith(prefix) || prefix.startsWith(`${key}/`)) await walk(full)
        } else if (entry.isFile() && key.startsWith(prefix)) {
          if (opts.cursor !== undefined && key <= opts.cursor) continue
          const s = await stat(full)
          found.push({ key, size: s.size, updated: s.mtime.toISOString() })
        }
      }
    }
    await walk(this.pathFor(base.replace(/\/+$/, '') || '.'))
    found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    const items = found.slice(0, limit)
    const last = items[items.length - 1]
    return found.length > limit && last ? { items, cursor: last.key } : { items }
  }

  async put(key: string, body: Uint8Array, opts: { contentType?: string } = {}) {
    await this.write(key, body, opts.contentType)
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.pathFor(key)))
    } catch {
      return null
    }
  }

  async putJson(key: string, value: unknown) {
    await this.write(key, JSON.stringify(value), 'application/json')
  }

  async getJson<T>(key: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(this.pathFor(key), 'utf8')) as T
    } catch {
      return null
    }
  }

  /** Copies the object and its Content-Type (the dev sites server derives a type from the name). */
  async copy(from: string, to: string) {
    const file = this.pathFor(to)
    await mkdir(dirname(file), { recursive: true })
    await copyFile(this.pathFor(from), file)
    const type = await readFile(this.typePath(from), 'utf8').catch(() => undefined)
    if (type) {
      await mkdir(dirname(this.typePath(to)), { recursive: true })
      await writeFile(this.typePath(to), type)
    } else {
      await rm(this.typePath(to), { force: true })
    }
  }

  async delete(key: string) {
    await rm(this.pathFor(key), { force: true })
    await rm(this.typePath(key), { force: true })
  }

  async deletePrefix(prefix: string) {
    // As strict as S3Blobs, so a file key passed here fails in tests rather than in production.
    if (!prefix.endsWith('/')) throw new Error('deletePrefix needs a `dir/` prefix')
    const dir = this.pathFor(prefix.replace(/\/+$/, ''))
    if (dir === this.root) throw new Error('refusing to delete storage root')
    await rm(join(dir), { recursive: true, force: true })
    await rm(this.typePath(prefix.replace(/\/+$/, '')), { recursive: true, force: true })
  }
}
