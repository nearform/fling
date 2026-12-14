/**
 * Site files: the objects a site's server keeps beside its site data, written once over the Blobs
 * and Table ports and bound to one site id (`SiteFiles`). The caller names keys inside the site,
 * never a store key: every object is under `site-data/<siteId>/`, outside every version, so it is
 * never served as a page, never part of a version and never carried by pull or publish.
 *
 * Browsers reach a file only through links the site's server makes. `uploadUrl` is a presigned
 * PUT for one body of exactly the declared size and type, good for 15 minutes; `downloadUrl` a
 * presigned GET, 5 minutes unless asked (at most an hour), served inline only for images (but
 * SVG), audio, video and PDF, and otherwise as an attachment, with the file's type, so an uploaded
 * page can't run on the store's origin. The server itself reads and writes through `put`, `get`,
 * `head`, `list` and `delete`.
 *
 * Usage, in the instance's Table beside site data's:
 *
 * | Item | pk | sk |
 * |---|---|---|
 * | usage | `su#<siteId>` | `files` (`bytes`, `files`) |
 * | file | `su#<siteId>` | `f#<SHA-256 of the key>` (`key`, `bytes`, `type`, `rev`) |
 * | upload in flight | `su#<siteId>` | `fp#<settle at>#<random>` (`key`, `bytes`, `type`) |
 *
 * The usage counts each file item's bytes and each upload in flight's. Making an upload link
 * reserves the declared size (an upload item, added to the usage); once the link has expired and
 * its grace passed (`settleAt`), `settle` releases the reservation and sets the file item to the
 * object's real size, or deletes it if there is none. A server's own `put` and `delete`, and a
 * `head` that finds the store and the file item apart, settle the file item at once. Each
 * settlement writes the file item conditional on the `rev` it read and releases the upload item
 * `ifExists` in one transact, then adds the difference to the usage, so racing settlements count
 * a change once. A link for a key that has a file reserves its full size, so an overwrite counts
 * twice until it settles: the quota errs towards refusing.
 *
 * Quotas: a file over `fileBytes` (`SITE_FILE_BYTES`, or an admin's raise) is 413 `too_large`;
 * a link or a put that would take the usage over `quotaBytes` (`SITE_FILES_BYTES`, or an admin's
 * raise) is 413 `quota_exceeded`, after settling what is due. Reads never fail for quota. Like
 * site data's, the quota is soft by the writes in flight.
 */
import { createHash } from 'node:crypto'
import { isStorableText } from '@fling/shared'
import { type Blobs, UPLOAD_URL_TTL_SECONDS } from '../blobs/types.ts'
import { ApiError, badRequest } from '../lib/errors.ts'
import { newId } from '../lib/ids.ts'
import { queueSiteWork } from '../maintenance.ts'
import type { SiteRecord } from '../store/types.ts'
import {
  ConditionFailed,
  fieldEquals,
  ifAbsent,
  ifExists,
  type Table,
  type TableItem,
  TRANSACT_MAX,
  type TransactOp,
} from '../table/types.ts'
import type { Deps } from '../types.ts'

/** The longest key, in characters. */
export const FILE_KEY_MAX_LENGTH = 512
/** How long an upload link takes a body. */
export const UPLOAD_LINK_SECONDS = UPLOAD_URL_TTL_SECONDS
/** A download link's life when none is asked for, and the longest one. */
export const DOWNLOAD_LINK_SECONDS = 300
export const DOWNLOAD_LINK_MAX_SECONDS = 3600
/**
 * How long after an upload link expires its reservation is settled: an upload that started just
 * before the link expired has this long to finish.
 */
export const SETTLE_GRACE_SECONDS = 15 * 60
/** A list's page size when none is asked for, and the largest one. */
export const FILES_LIST_DEFAULT_LIMIT = 100
export const FILES_LIST_MAX_LIMIT = 1000

/** Where a site's files are in the instance's Blobs. */
export const siteFilesPrefix = (siteId: string) => `site-data/${siteId}/`

/** How often a settlement that lost a race reads again. */
const MAX_ATTEMPTS = 10

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i

const OCTETS = 'application/octet-stream'

export interface SiteFileInfo {
  size: number
  type: string
  /** when it was last written (ISO 8601), where the store says */
  updated?: string
}

export interface SiteFileListItem {
  /** the key inside the site */
  key: string
  size: number
  updated: string
}

export interface SiteFilesPage {
  items: SiteFileListItem[]
  /** set when more may follow: pass it back for the next page */
  cursor?: string
}

/** A link a browser uploads one file with: a PUT to `url` with exactly `headers`. */
export interface UploadLink {
  url: string
  method: 'PUT'
  headers: Record<string, string>
  /** when the link stops taking a body (ISO 8601) */
  expires: string
}

export interface DownloadLink {
  url: string
  /** ISO 8601 */
  expires: string
}

export interface SiteFilesUsage {
  /** the bytes counted: every file's, and every upload in flight's declared size */
  bytes: number
  files: number
  quotaBytes: number
  fileBytes: number
}

/** A resumable step of work: `done`, or call again. */
export interface FilesStep {
  done: boolean
  /** when the next upload falls due to settle, if one is waiting */
  next?: string
}

export interface SiteFilesOptions {
  siteId: string
  /** the most bytes of files the site may keep (`SITE_FILES_BYTES`, or an admin's raise) */
  quotaBytes: number
  /** the largest one file may be (`SITE_FILE_BYTES`, or an admin's raise) */
  fileBytes: number
  now?: () => Date
  /** Told that an upload link's reservation falls due to settle at `at` (the maintenance tick). */
  onWork?: (at: Date) => Promise<void>
}

interface FileItem extends TableItem {
  key: string
  bytes: number
  type: string
  rev: string
}

interface PendingItem extends TableItem {
  key: string
  bytes: number
  type: string
}

const tooLarge = (message: string, code = 'too_large') => new ApiError(413, code, message)

/** Checks a key: 1–512 characters, no empty, `.` or `..` segment (so no leading `/`), no NUL. */
export function checkFileKey(key: unknown): string {
  if (
    typeof key !== 'string' ||
    key.length < 1 ||
    key.length > FILE_KEY_MAX_LENGTH ||
    key.includes('\0') ||
    !isStorableText(key) ||
    key.split('/').some(s => s === '' || s === '.' || s === '..')
  ) {
    throw badRequest(
      `A file's key is 1 to ${FILE_KEY_MAX_LENGTH} characters, with no NUL, no leading or doubled /, and no . or .. segment`,
      'invalid_key'
    )
  }
  return key
}

/** Checks a list's prefix: a key's start, so as a key but it may be empty or end in `/`. */
function checkPrefix(prefix: unknown): string {
  if (prefix === undefined || prefix === '') return ''
  if (typeof prefix !== 'string') throw badRequest('A prefix is a string', 'invalid_key')
  checkFileKey(prefix.endsWith('/') ? prefix.slice(0, -1) : prefix)
  return prefix
}

/** Checks a media type (`type/subtype`, no parameters), lower-cased. */
export function checkFileType(type: unknown): string {
  if (typeof type !== 'string' || !MIME.test(type)) {
    throw badRequest('A file type is a media type such as image/png', 'invalid_type')
  }
  return type.toLowerCase()
}

/** Whether a file of this type is shown in the browser rather than downloaded. */
export function servedInline(type: string): boolean {
  const t = type.toLowerCase()
  if (t === 'image/svg+xml') return false
  return (
    t.startsWith('image/') ||
    t.startsWith('audio/') ||
    t.startsWith('video/') ||
    t === 'application/pdf'
  )
}

/** The Content-Disposition a download is served with: inline, or an attachment named for the key. */
export function dispositionOf(key: string, type: string): string {
  if (servedInline(type)) return 'inline'
  const name = key.slice(key.lastIndexOf('/') + 1)
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

const hashOf = (key: string) => createHash('sha256').update(key).digest('base64url')

function checkSize(size: unknown): number {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw badRequest("A file's size is a whole number of bytes", 'invalid_size')
  }
  return size
}

export class SiteFiles {
  private readonly now: () => Date
  private readonly prefix: string
  private readonly usagePk: string

  constructor(
    private readonly table: Table,
    private readonly blobs: Blobs,
    private readonly opts: SiteFilesOptions
  ) {
    this.now = opts.now ?? (() => new Date())
    this.prefix = siteFilesPrefix(opts.siteId)
    this.usagePk = `su#${opts.siteId}`
  }

  private objectKey(key: string) {
    return `${this.prefix}${key}`
  }

  private fileSk(key: string) {
    return `f#${hashOf(key)}`
  }

  /**
   * A link for one upload of exactly `size` bytes of `type` to `key`, good for 15 minutes. Its
   * size is reserved now and settled once the link has expired (`settle`).
   */
  async uploadUrl(key: string, opts: { size: number; type: string }): Promise<UploadLink> {
    checkFileKey(key)
    const size = checkSize(opts.size)
    const type = checkFileType(opts.type)
    this.checkFileSize(size)
    await this.ensureRoom(size)
    const now = this.now()
    const settleAt = new Date(now.getTime() + (UPLOAD_LINK_SECONDS + SETTLE_GRACE_SECONDS) * 1000)
    await this.table.put({
      pk: this.usagePk,
      sk: `fp#${settleAt.toISOString()}#${newId()}`,
      key,
      bytes: size,
      type,
    } satisfies PendingItem)
    await this.addUsage(size, 0)
    await this.opts.onWork?.(settleAt)
    const signed = await this.blobs.presignSizedPut(this.objectKey(key), {
      size,
      contentType: type,
      expiresIn: UPLOAD_LINK_SECONDS,
    })
    return {
      url: signed.url,
      method: 'PUT',
      headers: signed.headers,
      expires: new Date(now.getTime() + UPLOAD_LINK_SECONDS * 1000).toISOString(),
    }
  }

  /**
   * A link for one download of `key`, good for `expiresIn` seconds (default 300, at most 3600),
   * or null when there is no such file.
   */
  async downloadUrl(key: string, opts: { expiresIn?: number } = {}): Promise<DownloadLink | null> {
    checkFileKey(key)
    const expiresIn = opts.expiresIn ?? DOWNLOAD_LINK_SECONDS
    if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > DOWNLOAD_LINK_MAX_SECONDS) {
      throw badRequest(
        `expiresIn is a whole number of seconds, 1 to ${DOWNLOAD_LINK_MAX_SECONDS}`,
        'invalid_expiry'
      )
    }
    // The file item answers without a call to the store; an upload not yet settled has none.
    const item = (await this.table.get(this.usagePk, this.fileSk(key))) as FileItem | null
    let type = item?.type
    if (!item) {
      const real = await this.blobs.head(this.objectKey(key))
      if (!real) return null
      type = real.contentType
    }
    const served = type ?? OCTETS
    const url = await this.blobs.presignGet(this.objectKey(key), {
      expiresIn,
      contentType: served,
      contentDisposition: dispositionOf(key, served),
    })
    return { url, expires: new Date(this.now().getTime() + expiresIn * 1000).toISOString() }
  }

  /** Writes `key` from the server itself, replacing any file there. */
  async put(key: string, body: Uint8Array, opts: { type?: string } = {}): Promise<SiteFileInfo> {
    checkFileKey(key)
    const type = checkFileType(opts.type ?? OCTETS)
    this.checkFileSize(body.byteLength)
    const item = (await this.table.get(this.usagePk, this.fileSk(key))) as FileItem | null
    await this.ensureRoom(body.byteLength - (item?.bytes ?? 0))
    await this.blobs.put(this.objectKey(key), body, { contentType: type })
    await this.reconcile(key, { type })
    return { size: body.byteLength, type }
  }

  /** The file's bytes and type, or null. */
  async get(key: string): Promise<(SiteFileInfo & { body: Uint8Array }) | null> {
    checkFileKey(key)
    const [body, info] = await Promise.all([this.blobs.get(this.objectKey(key)), this.head(key)])
    if (!body) return null
    return { ...(info ?? { type: OCTETS }), size: body.byteLength, body }
  }

  /** The file's size, type and last write, or null; settles its usage if that is behind. */
  async head(key: string): Promise<SiteFileInfo | null> {
    checkFileKey(key)
    const [real, item] = await Promise.all([
      this.blobs.head(this.objectKey(key)),
      this.table.get(this.usagePk, this.fileSk(key)) as Promise<FileItem | null>,
    ])
    if ((real?.size ?? null) !== (item?.bytes ?? null)) await this.reconcile(key)
    if (!real) return null
    return {
      size: real.size,
      type: real.contentType ?? item?.type ?? OCTETS,
      ...(real.updated ? { updated: real.updated } : {}),
    }
  }

  /** The files whose keys start with `prefix`, in key order, a page at a time. */
  async list(
    opts: { prefix?: string; cursor?: string; limit?: number } = {}
  ): Promise<SiteFilesPage> {
    const prefix = checkPrefix(opts.prefix)
    const limit = opts.limit ?? FILES_LIST_DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > FILES_LIST_MAX_LIMIT) {
      throw badRequest(`limit is 1 to ${FILES_LIST_MAX_LIMIT}`, 'invalid_limit')
    }
    const page = await this.blobs.list(`${this.prefix}${prefix}`, {
      limit,
      ...(opts.cursor ? { cursor: opts.cursor } : {}),
    })
    const items = page.items.map(i => ({
      key: i.key.slice(this.prefix.length),
      size: i.size,
      updated: i.updated,
    }))
    return page.cursor ? { items, cursor: page.cursor } : { items }
  }

  /** Deletes `key`; a missing file is fine. */
  async delete(key: string): Promise<void> {
    checkFileKey(key)
    await this.blobs.delete(this.objectKey(key))
    await this.reconcile(key)
  }

  /** The bytes and files counted against the site's quotas. */
  async usage(): Promise<SiteFilesUsage> {
    const item = await this.table.get(this.usagePk, 'files')
    return {
      bytes: Math.max(0, Number(item?.bytes ?? 0)),
      files: Math.max(0, Number(item?.files ?? 0)),
      quotaBytes: this.opts.quotaBytes,
      fileBytes: this.opts.fileBytes,
    }
  }

  /**
   * Settles up to `limit` uploads whose links have expired (and grace passed): releases each
   * reservation and counts the object's real size instead. Done once none is due; call again
   * later for the rest.
   */
  async settle(opts: { limit?: number } = {}): Promise<FilesStep> {
    const limit = opts.limit ?? 100
    const now = this.now().toISOString()
    const page = await this.table.query(this.usagePk, { skPrefix: 'fp#', limit })
    for (const item of page.items as PendingItem[]) {
      const at = item.sk.slice('fp#'.length, item.sk.lastIndexOf('#'))
      if (at > now) return { done: true, next: at }
      await this.reconcile(item.key, { release: item })
    }
    return { done: !page.cursor }
  }

  /**
   * Deletes up to `limit` of the site's files and their usage items, for a site being purged.
   * Resumable: call again until it is done.
   */
  async deleteAll(opts: { limit?: number } = {}): Promise<FilesStep> {
    const limit = opts.limit ?? 500
    const page = await this.blobs.list(this.prefix, { limit })
    for (let i = 0; i < page.items.length; i += 32) {
      await Promise.all(page.items.slice(i, i + 32).map(o => this.blobs.delete(o.key)))
    }
    if (page.cursor) return { done: false }
    const budget = { left: limit }
    for (const skPrefix of ['f#', 'fp#']) {
      if (!(await this.drain(skPrefix, budget))) return { done: false }
    }
    await this.table.delete(this.usagePk, 'files')
    return { done: true }
  }

  private checkFileSize(size: number) {
    if (size > this.opts.fileBytes) {
      throw tooLarge(
        `A file is at most ${formatBytes(this.opts.fileBytes)} on this site (this one is ${formatBytes(size)})`
      )
    }
  }

  /** Throws 413 `quota_exceeded` unless `adding` more bytes fit, after settling what is due. */
  private async ensureRoom(adding: number) {
    if (adding <= 0) return
    const fits = async () => (await this.usage()).bytes + adding <= this.opts.quotaBytes
    if (await fits()) return
    await this.settle()
    if (await fits()) return
    throw tooLarge(
      `This site's files would be over its ${formatBytes(this.opts.quotaBytes)} quota`,
      'quota_exceeded'
    )
  }

  /**
   * Sets the file item of `key` to the object's real size (deleting it when there is none) and,
   * with `release`, releases that upload's reservation, in one transact; then adds the
   * difference to the usage. `type` is what was just written, for a store that keeps none.
   */
  private async reconcile(key: string, opts: { release?: PendingItem; type?: string } = {}) {
    let release = opts.release
    for (let attempt = 0; ; attempt++) {
      const [item, pending, real] = await Promise.all([
        this.table.get(this.usagePk, this.fileSk(key)) as Promise<FileItem | null>,
        release ? this.table.get(release.pk, release.sk) : Promise.resolve(null),
        this.blobs.head(this.objectKey(key)),
      ])
      if (release && !pending) release = undefined
      const ops: TransactOp[] = []
      if (release) ops.push({ delete: { pk: release.pk, sk: release.sk }, cond: ifExists })
      const type = real?.contentType ?? opts.type ?? release?.type ?? item?.type ?? OCTETS
      const cond = item ? fieldEquals('rev', item.rev) : ifAbsent
      if (real && (real.size !== item?.bytes || type !== item?.type)) {
        const next: FileItem = {
          pk: this.usagePk,
          sk: this.fileSk(key),
          key,
          bytes: real.size,
          type,
          rev: newId(),
        }
        ops.push({ put: next, cond })
      } else if (!real && item) {
        ops.push({ delete: { pk: item.pk, sk: item.sk }, cond })
      }
      if (ops.length === 0) return
      try {
        await this.table.transact(ops)
      } catch (err) {
        if (err instanceof ConditionFailed && attempt < MAX_ATTEMPTS) continue
        throw err
      }
      await this.addUsage(
        (real?.size ?? 0) - (item?.bytes ?? 0) - (release?.bytes ?? 0),
        (real ? 1 : 0) - (item ? 1 : 0)
      )
      return
    }
  }

  /** Adds to the usage item, making it if it isn't there. */
  private async addUsage(bytes: number, files: number) {
    if (bytes === 0 && files === 0) return
    const add = { bytes, files }
    try {
      await this.table.update(this.usagePk, 'files', { add })
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
      await this.table
        .put({ pk: this.usagePk, sk: 'files', bytes: 0, files: 0 }, ifAbsent)
        .catch(e => {
          if (!(e instanceof ConditionFailed)) throw e
        })
      await this.table.update(this.usagePk, 'files', { add })
    }
  }

  /** Deletes the usage items under a prefix within the budget; whether none are left. */
  private async drain(skPrefix: string, budget: { left: number }): Promise<boolean> {
    for (;;) {
      const page = await this.table.query(this.usagePk, {
        skPrefix,
        limit: Math.max(1, Math.min(budget.left, 100)),
      })
      if (page.items.length === 0) return true
      if (budget.left <= 0) return false
      budget.left -= page.items.length
      for (let i = 0; i < page.items.length; i += TRANSACT_MAX) {
        await this.table.transact(
          page.items
            .slice(i, i + TRANSACT_MAX)
            .map(item => ({ delete: { pk: this.usagePk, sk: item.sk } }))
        )
      }
    }
  }
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${Math.round((n / 1024 ** 3) * 10) / 10} GB`
  if (n >= 1024 * 1024) return `${Math.round((n / 1024 / 1024) * 10) / 10} MB`
  if (n >= 1024) return `${Math.round((n / 1024) * 10) / 10} KB`
  return `${n} bytes`
}

/** The most bytes of files a site may keep: an admin's raise, or `SITE_FILES_BYTES`. */
export function filesQuotaOf(deps: Pick<Deps, 'config'>, site: Pick<SiteRecord, 'server'>): number {
  return site.server?.filesBytes ?? deps.config.servers.filesBytes
}

/** The largest file a site may keep: an admin's raise, or `SITE_FILE_BYTES`. */
export function fileQuotaOf(deps: Pick<Deps, 'config'>, site: Pick<SiteRecord, 'server'>): number {
  return site.server?.fileBytes ?? deps.config.servers.fileBytes
}

/**
 * A site's files in `blobs`, counted in `table`, with the site's quotas and the instance's clock,
 * its maintenance queued for each upload's settling (servers/data-work.ts).
 */
export function siteFilesOf(
  deps: Deps,
  table: Table,
  blobs: Blobs,
  site: Pick<SiteRecord, 'id' | 'name' | 'server'>
): SiteFiles {
  return new SiteFiles(table, blobs, {
    siteId: site.id,
    quotaBytes: filesQuotaOf(deps, site),
    fileBytes: fileQuotaOf(deps, site),
    now: () => deps.clock.now(),
    onWork: at => queueSiteWork(deps, site, at, { round: true }),
  })
}
