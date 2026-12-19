/**
 * Site data: a site server's document store, written once over the Table port and bound to one
 * site id (`siteData`). The caller names collections and ids, never a key: every pk is built here,
 * so one site can't reach another's items.
 *
 * Items (all in the instance's Table):
 *
 * | Item | pk | sk |
 * |---|---|---|
 * | document | `sd#<siteId>#<collection>` | `<id>` |
 * | index entry | `sx#<siteId>#<collection>#<index>` | `<encoded values>#<id>` |
 * | collection | `su#<siteId>` | `data#<collection>` |
 * | expiring document's size | `su#<siteId>` | `x#<collection>#<id>` |
 * | the maintenance tick's progress | `su#<siteId>` | `work` |
 *
 * A document item keeps the author's JSON object in `d`, its revision `_rev` (random, new on every
 * write), `_updated` and its size in bytes (the UTF-8 of `d` as JSON, at most DOCUMENT_MAX_BYTES).
 * An index entry names its document's id and the `_rev` it was written for. The collection item
 * is the collection's usage (`bytes`, `docs`) and its indexes (`indexes`, changed on `iv`). An
 * index's name is its fields joined by `,`.
 *
 * Writes contend per document only. A write reads the documents it changes and the collections'
 * items (for their indexes, with no condition), then writes each document with its index entries
 * in one `transact`, conditional on the `_rev` it read (or `ifAbsent`); a write that lost a race to
 * the same document reads again and retries. The author's own conditions (`create`, a `rev`) are
 * judged on what was read each time, so they fail as 409 `conflict`. After the transact, the
 * collections' usage takes the change in bytes with an unconditioned `add`.
 *
 * Expiry is the Table's: a document with `expiresIn`, and its index entries, carry `expiresAt`
 * and read as gone from that instant. Its size is kept in a size item that does not expire (with
 * the expiry as `until`), so the next write of that id, or `sweepExpired`, takes it off the usage.
 *
 * Quota: a write that adds bytes fails with 413 `quota_exceeded` when the site's documents would
 * be over `quotaBytes`, summed over its collections as read before the write. Reads never fail for
 * quota. The quota is soft by the writes in flight: racing writes may each pass it.
 *
 * Indexes: a write keeps the indexes it read. `declareIndex` marks a new one building `since` now;
 * every write that read the index set before that has finished INDEX_GRACE_MS later, and every
 * later write keeps the index itself, so `backfillIndex` waits out the grace and then writes the
 * entries of the documents already there, and marks the index ready. Until then a list on it reads
 * the collection if that is small enough, and otherwise answers 409 `index_building`. `dropIndex`
 * works in reverse: writes stop keeping it at once, and `purgeIndex` deletes its entries once the
 * grace has passed, then forgets it. A backfill racing a write can leave an entry that no longer
 * fits its document: a list by index drops any entry whose document is gone or whose values no
 * longer give the entry's key, and deletes it afterwards. A list on fields with no index reads the
 * whole collection, up to `scanMax` documents (SCAN_MAX) and `scanMaxBytes` of them
 * (SCAN_MAX_BYTES), and past that fails with 400 `declare_index`.
 *
 * Reads: a list reads the table a batch at a time (READ_BATCH), and a page ends early, with a
 * cursor, once its documents reach `readMaxBytes` (READ_MAX_BYTES), so one call holds a few
 * megabytes at most however large its documents are.
 *
 * Change pings (`onChange`): after a write commits, the caller hears each document's id and
 * operation with the values its first indexed fields had before and after (what a watch names,
 * servers/site-data/realtime.ts); after the sweep takes an expired document's size off, a delete
 * with no values (the document is gone by then).
 *
 * The maintenance tick's work (`maintain`): backfilling building indexes, purging dropped ones and
 * sweeping expired documents' sizes, within a budget of items, resuming where the last run
 * stopped (the `work` item keeps the cursors). What makes work for it says when (`onWork`): an
 * index declared or dropped (once its grace ends), a document written with an expiry (once it
 * expires).
 */
import {
  isIndexField,
  isStorableText,
  SITE_DATA_INDEX_FIELD_MAX_LENGTH,
  SITE_DATA_INDEX_FIELDS_MAX,
  SITE_DATA_NAME_MAX_LENGTH,
} from '@fling/shared'
import { ApiError, badRequest, conflict, notFound } from '../../lib/errors.ts'
import { newId, newSortableId } from '../../lib/ids.ts'
import {
  ConditionFailed,
  compareSk,
  decodeCursor,
  encodeCursor,
  fieldEquals,
  ifAbsent,
  ifExists,
  type Key,
  type Table,
  type TableItem,
  TRANSACT_MAX,
  type TransactOp,
} from '../../table/types.ts'
import {
  encodeValue,
  escapeString,
  HIGH,
  type IndexValue,
  isIndexValue,
  tagOf,
} from './encoding.ts'

export type { IndexValue }

/** The largest document: its JSON, in bytes of UTF-8. */
export const DOCUMENT_MAX_BYTES = 64 * 1024
/** The longest collection name or document id, in characters. */
export const NAME_MAX_LENGTH = SITE_DATA_NAME_MAX_LENGTH
/** The longest field name an index may name, in characters. */
export const INDEX_FIELD_MAX_LENGTH = SITE_DATA_INDEX_FIELD_MAX_LENGTH
/** The most fields one index may have. */
export const INDEX_FIELDS_MAX = SITE_DATA_INDEX_FIELDS_MAX
/** The most bytes of an index entry's encoded values (keeps every key within what backends take). */
export const INDEX_VALUE_MAX_BYTES = 400
/** The most documents a list with no index reads. */
export const SCAN_MAX = 1000
/** The most bytes of documents a list with no index reads. */
export const SCAN_MAX_BYTES = 16 * 1024 * 1024
/** A list's page size when none is asked for, and the largest one. */
export const LIST_DEFAULT_LIMIT = 100
export const LIST_MAX_LIMIT = 1000
/** A page stops, with a cursor, once its documents reach this many bytes. */
export const READ_MAX_BYTES = 4 * 1024 * 1024
/** How many items a list asks the table for at once, so it holds little more than its page. */
const READ_BATCH = 100
/** The longest `expiresIn`, in seconds (ten years). */
export const EXPIRES_IN_MAX = 10 * 365 * 24 * 3600

/**
 * How long after an index is declared or dropped every write that read the index set before has
 * finished: the longest a site server's request runs on any platform (AWS: 120 s), with a margin.
 */
export const INDEX_GRACE_MS = 150_000

/**
 * How often a write that lost a race to the same document reads again before it answers 429
 * `busy`: enough for a few dozen writes to one document at once.
 */
const MAX_ATTEMPTS = 30

/** Fields Fling adds to a document as it is read; dropped from a document being written. */
const OWN_FIELDS = new Set(['id', '_rev', '_updated', '_expires'])

/** A document as it is read: the author's fields, its id, revision and when it was written. */
export type SiteDocument = {
  id: string
  _rev: string
  _updated: string
  /** when it expires, if it was written with `expiresIn` */
  _expires?: string
  [field: string]: unknown
}

/** An index's state: being backfilled, answering lists, or having its entries deleted. */
export type IndexState = 'building' | 'ready' | 'dropping'

export interface IndexInfo {
  fields: string[]
  state: IndexState
  /** when it was declared (building) or dropped (dropping) */
  since?: string
}

/** A condition on one field in a list's `where`: equality, a range, or a string prefix. */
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
  /**
   * Field conditions, answered by the index on those fields: equality on all but its last field
   * used, and equality, a range or a prefix on that one. With no such index, by reading the whole
   * collection (SCAN_MAX).
   */
  where?: Record<string, FieldCondition>
  /** Any test; reads the whole collection (SCAN_MAX). */
  filter?: (doc: SiteDocument) => boolean
  /** by the index's values (or ids), then by id; default `asc` */
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: string
}

export interface ListPage {
  items: SiteDocument[]
  /** set when more may follow: pass it back for the next page */
  cursor?: string
}

/** A patch's value that adds to a numeric field (a missing one counts as 0). */
export type Increment = { inc: number }

export type BatchOp =
  | {
      put: [collection: string, id: string, doc: Record<string, unknown>]
      /** only if there is no document with this id (`create`) */
      ifAbsent?: boolean
      /** only if the document's `_rev` is this */
      rev?: string
      /** seconds until it expires */
      expiresIn?: number
    }
  | {
      update: [collection: string, id: string, patch: Record<string, unknown>]
      rev?: string
    }
  | { delete: [collection: string, id: string]; rev?: string }

export interface CollectionUsage {
  name: string
  docs: number
  bytes: number
  indexes: IndexInfo[]
}

export interface SiteDataUsage {
  bytes: number
  quotaBytes: number
  collections: CollectionUsage[]
}

export interface SiteDataOptions {
  siteId: string
  /** the most bytes of documents the site may keep (`SITE_DATA_BYTES`, or an admin's raise) */
  quotaBytes: number
  now?: () => Date
  /** how long a backfill or purge waits after the index changed (INDEX_GRACE_MS) */
  indexGraceMs?: number
  /** the most documents a list with no index reads (SCAN_MAX) */
  scanMax?: number
  /** the most bytes of documents a list with no index reads (SCAN_MAX_BYTES) */
  scanMaxBytes?: number
  /** the bytes of documents after which a page ends (READ_MAX_BYTES) */
  readMaxBytes?: number
  /**
   * Told that the maintenance tick has work for the site from `at`: an index's grace ends
   * (`index`), or a document expires (`expiry`). Never fails a write: errors are the caller's.
   */
  onWork?: (at: Date, why: 'index' | 'expiry') => Promise<void>
  /** Told what a committed write changed (see DataChange). Its errors are logged, never thrown. */
  onChange?: (changes: DataChange[]) => void
}

/**
 * One document a committed write changed: `put` (a create too), `update` or `delete` (an expiry
 * too), with the value of each index's first field the document had before or has now, once per
 * field and value.
 */
export interface DataChange {
  collection: string
  id: string
  op: 'put' | 'update' | 'delete'
  indexed: { field: string; value: IndexValue }[]
}

/** A resumable step of work: `done`, or call again (with `cursor` where one is returned). */
export interface Step {
  done: boolean
  cursor?: string
  /** not before this time: the index's grace has not passed yet */
  notBefore?: string
}

/** What one `maintain` did, and what is left. */
export interface MaintainOutcome {
  /** false: the budget ran out with work left, so run it again soon */
  done: boolean
  /** when work next falls due (an index's grace, a document's expiry), if any is coming */
  next?: string
  /** indexes whose entries were all deleted and which are forgotten now */
  purged: { collection: string; fields: string[] }[]
}

const tooLarge = (message: string, code = 'too_large') => new ApiError(413, code, message)

interface DocItem extends TableItem {
  d: Record<string, unknown>
  _rev: string
  _updated: string
  size: number
}

interface CollectionItem extends TableItem {
  bytes: number
  docs: number
  /** changes with every change of `indexes` */
  iv?: number
  indexes?: Record<string, IndexInfo>
}

interface EntryItem extends TableItem {
  id: string
  rev?: string
}

interface SizeItem extends TableItem {
  bytes: number
  /** when the document expires */
  until?: string
}

/** The maintenance tick's progress through the site's data (`maintain`). */
interface WorkItem extends TableItem {
  /** a building index's backfill cursor, by `<collection>#<index>#<since>` */
  backfill?: Record<string, string>
  /** the expiry sweep's cursor, and the earliest expiry to come it has seen so far */
  sweep?: { cursor: string; next?: string }
}

const earlier = (a: string | undefined, b: string | undefined) =>
  a === undefined ? b : b === undefined ? a : a < b ? a : b

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isIncrement = (v: unknown): v is Increment =>
  isObject(v) && Object.keys(v).length === 1 && typeof v.inc === 'number'

const bytesOf = (d: unknown) => Buffer.byteLength(JSON.stringify(d), 'utf8')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A pause before another try: random, growing with the attempt, at most 200 ms. */
const backoff = (attempt: number) => sleep(Math.random() * Math.min(200, 5 * 2 ** attempt))

/** Checks a collection name or a document id: 1–128 characters, no `#`, storable. */
export function checkName(kind: 'collection' | 'id', name: unknown): string {
  if (
    typeof name !== 'string' ||
    name.length < 1 ||
    name.length > NAME_MAX_LENGTH ||
    name.includes('#') ||
    !isStorableText(name)
  ) {
    throw badRequest(
      `A ${kind === 'id' ? 'document id' : 'collection name'} is 1 to ${NAME_MAX_LENGTH} characters, with no # and no NUL or invalid Unicode`,
      'invalid_name'
    )
  }
  return name
}

function checkField(field: string): void {
  if (field.startsWith('_')) {
    throw badRequest(`Field names starting with _ are Fling's: rename ${field}`, 'reserved_field')
  }
}

/** Checks an index's fields: 1–3 distinct names of 1–64 characters, no `_` first, `#` or `,`. */
export function checkIndexFields(fields: readonly string[]): string[] {
  const ok =
    Array.isArray(fields) &&
    fields.length >= 1 &&
    fields.length <= INDEX_FIELDS_MAX &&
    new Set(fields).size === fields.length &&
    fields.every(f => typeof f === 'string' && isIndexField(f))
  if (!ok) {
    throw badRequest(
      `An index names 1 to ${INDEX_FIELDS_MAX} different fields, each 1 to ${INDEX_FIELD_MAX_LENGTH} characters, not starting with _ and with no # or ,`,
      'invalid_index'
    )
  }
  return [...fields]
}

/** The author's object as it is kept: JSON, Fling's own fields dropped, none starting with `_`. */
function cleanDocument(doc: unknown): Record<string, unknown> {
  if (!isObject(doc)) throw badRequest('A document is a JSON object', 'invalid_document')
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(doc)) {
    if (OWN_FIELDS.has(k)) continue
    checkField(k)
    out[k] = v
  }
  try {
    return JSON.parse(JSON.stringify(out)) as Record<string, unknown>
  } catch {
    throw badRequest('A document must be JSON', 'invalid_document')
  }
}

function applyPatch(current: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (!isObject(patch)) throw badRequest('An update is a JSON object', 'invalid_document')
  const next = { ...current }
  for (const [k, v] of Object.entries(patch)) {
    if (OWN_FIELDS.has(k)) continue
    checkField(k)
    if (v === undefined) delete next[k]
    else if (isIncrement(v)) {
      const was = next[k] ?? 0
      if (typeof was !== 'number') {
        throw badRequest(`${k} is not a number, so it can't be incremented`, 'not_a_number')
      }
      next[k] = was + v.inc
    } else next[k] = v
  }
  return cleanDocument(next)
}

function toDocument(item: DocItem): SiteDocument {
  const doc: SiteDocument = { ...item.d, id: item.sk, _rev: item._rev, _updated: item._updated }
  if (item.expiresAt) doc._expires = item.expiresAt
  return doc
}

const indexName = (fields: readonly string[]) => fields.join(',')

/**
 * An index entry's sort key for a document, or null when the document isn't in the index (a
 * field missing, or not a value an index holds). With `strict`, values too long to index throw
 * 400 `index_value_too_long`; otherwise the document is left out.
 */
function entrySk(
  fields: readonly string[],
  d: Record<string, unknown>,
  id: string,
  strict: boolean
): string | null {
  let encoded = ''
  for (const f of fields) {
    const v = d[f]
    if (!isIndexValue(v)) return null
    encoded += encodeValue(v)
  }
  if (Buffer.byteLength(encoded, 'utf8') > INDEX_VALUE_MAX_BYTES) {
    if (!strict) return null
    throw badRequest(
      `The values of ${fields.join(', ')} are too long to index (at most ${INDEX_VALUE_MAX_BYTES} bytes)`,
      'index_value_too_long'
    )
  }
  return `${encoded}#${id}`
}

/** Compares two values of one type in the order an index keeps them. */
function compareValues(a: IndexValue, b: IndexValue): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'string' && typeof b === 'string') return compareSk(a, b)
  return compareSk(encodeValue(a), encodeValue(b))
}

type Normalised =
  | { kind: 'eq'; value: IndexValue }
  | { kind: 'prefix'; prefix: string }
  | { kind: 'range'; gt?: IndexValue; gte?: IndexValue; lt?: IndexValue; lte?: IndexValue }

function normalise(field: string, c: FieldCondition): Normalised {
  const invalid = () =>
    badRequest(
      `where.${field} is a value (string, number, boolean or null), or one of eq, gt, gte, lt, lte or prefix`,
      'invalid_where'
    )
  if (!isObject(c)) {
    if (!isIndexValue(c)) throw invalid()
    return { kind: 'eq', value: c }
  }
  const keys = Object.keys(c).filter(k => c[k as keyof typeof c] !== undefined)
  if (keys.length === 0 || keys.some(k => !['eq', 'gt', 'gte', 'lt', 'lte', 'prefix'].includes(k)))
    throw invalid()
  if (keys.includes('eq')) {
    if (keys.length > 1 || !isIndexValue(c.eq)) throw invalid()
    return { kind: 'eq', value: c.eq as IndexValue }
  }
  if (keys.includes('prefix')) {
    if (keys.length > 1 || typeof c.prefix !== 'string' || !isStorableText(c.prefix))
      throw invalid()
    return { kind: 'prefix', prefix: c.prefix }
  }
  if ((c.gt !== undefined && c.gte !== undefined) || (c.lt !== undefined && c.lte !== undefined))
    throw invalid()
  const bounds = [c.gt, c.gte, c.lt, c.lte].filter(b => b !== undefined)
  if (!bounds.every(isIndexValue)) throw invalid()
  if (new Set(bounds.map(b => tagOf(b as IndexValue))).size !== 1) {
    throw badRequest(`where.${field}'s bounds must be values of one type`, 'invalid_where')
  }
  return { kind: 'range', gt: c.gt, gte: c.gte, lt: c.lt, lte: c.lte }
}

function holds(v: unknown, c: Normalised): boolean {
  if (c.kind === 'eq') return v === c.value
  if (c.kind === 'prefix') return typeof v === 'string' && v.startsWith(c.prefix)
  if (!isIndexValue(v)) return false
  const bound = (c.gt ?? c.gte ?? c.lt ?? c.lte) as IndexValue
  if (tagOf(v) !== tagOf(bound)) return false
  if (c.gt !== undefined && !(compareValues(v, c.gt) > 0)) return false
  if (c.gte !== undefined && !(compareValues(v, c.gte) >= 0)) return false
  if (c.lt !== undefined && !(compareValues(v, c.lt) < 0)) return false
  if (c.lte !== undefined && !(compareValues(v, c.lte) <= 0)) return false
  return true
}

/** One document to write, as the batch engine plans it. */
interface Plan {
  kind: 'put' | 'update' | 'delete'
  collection: string
  id: string
  value?: Record<string, unknown>
  ifAbsent?: boolean
  rev?: string
  expiresIn?: number
}

function planOf(op: BatchOp): Plan {
  if ('put' in op) {
    const [collection, id, value] = op.put
    if (op.expiresIn !== undefined) {
      if (!Number.isInteger(op.expiresIn) || op.expiresIn < 1 || op.expiresIn > EXPIRES_IN_MAX) {
        throw badRequest(
          `expiresIn is a whole number of seconds, 1 to ${EXPIRES_IN_MAX}`,
          'invalid_expiry'
        )
      }
    }
    return {
      kind: 'put',
      collection: checkName('collection', collection),
      id: checkName('id', id),
      value,
      ifAbsent: op.ifAbsent,
      rev: op.rev,
      expiresIn: op.expiresIn,
    }
  }
  if ('update' in op) {
    const [collection, id, value] = op.update
    return {
      kind: 'update',
      collection: checkName('collection', collection),
      id: checkName('id', id),
      value,
      rev: op.rev,
    }
  }
  const [collection, id] = op.delete
  return {
    kind: 'delete',
    collection: checkName('collection', collection),
    id: checkName('id', id),
    rev: op.rev,
  }
}

/** One collection of a site's data. */
export class Collection {
  constructor(
    private readonly data: SiteData,
    readonly name: string
  ) {}

  /** The document, or null. */
  get(id: string): Promise<SiteDocument | null> {
    return this.data.get(this.name, id)
  }

  /** Creates or replaces the document. With `rev`, only if nobody wrote it since. */
  async put(
    id: string,
    doc: Record<string, unknown>,
    opts: { expiresIn?: number; rev?: string } = {}
  ): Promise<SiteDocument> {
    const [out] = await this.data.batch([{ put: [this.name, id, doc], ...opts }])
    return out as SiteDocument
  }

  /** Creates the document; 409 `conflict` if the id is taken. */
  async create(
    id: string,
    doc: Record<string, unknown>,
    opts: { expiresIn?: number } = {}
  ): Promise<SiteDocument> {
    const [out] = await this.data.batch([{ put: [this.name, id, doc], ifAbsent: true, ...opts }])
    return out as SiteDocument
  }

  /**
   * Merges `patch` into the document's top-level fields (`undefined` removes one, `{ inc: n }`
   * adds to a number). 404 `not_found` if there is none; with `rev`, 409 `conflict` if somebody
   * wrote it since.
   */
  async update(
    id: string,
    patch: Record<string, unknown>,
    opts: { rev?: string } = {}
  ): Promise<SiteDocument> {
    const [out] = await this.data.batch([{ update: [this.name, id, patch], ...opts }])
    return out as SiteDocument
  }

  /** Deletes the document; whether there was one. With `rev`, only if nobody wrote it since. */
  async delete(id: string, opts: { rev?: string } = {}): Promise<boolean> {
    const before = await this.data.get(this.name, id)
    await this.data.batch([{ delete: [this.name, id], ...opts }])
    return before !== null
  }

  /** A page of documents: by id, by an index (`where`), or by reading them all (`filter`). */
  list(opts: ListOptions = {}): Promise<ListPage> {
    return this.data.list(this.name, opts)
  }
}

/** One site's data. */
export class SiteData {
  private readonly now: () => Date
  private readonly graceMs: number
  private readonly scanMax: number
  private readonly scanMaxBytes: number
  private readonly readMaxBytes: number

  constructor(
    private readonly table: Table,
    private readonly opts: SiteDataOptions
  ) {
    if (!opts.siteId || opts.siteId.includes('#') || !isStorableText(opts.siteId)) {
      throw new Error('site data needs a site id')
    }
    this.now = opts.now ?? (() => new Date())
    this.graceMs = opts.indexGraceMs ?? INDEX_GRACE_MS
    this.scanMax = opts.scanMax ?? SCAN_MAX
    this.scanMaxBytes = opts.scanMaxBytes ?? SCAN_MAX_BYTES
    this.readMaxBytes = opts.readMaxBytes ?? READ_MAX_BYTES
  }

  private get usagePk() {
    return `su#${this.opts.siteId}`
  }
  private docPk(collection: string) {
    return `sd#${this.opts.siteId}#${collection}`
  }
  private entryPk(collection: string, index: string) {
    return `sx#${this.opts.siteId}#${collection}#${index}`
  }
  private sizeKey(collection: string, id: string): Key {
    return { pk: this.usagePk, sk: `x#${collection}#${id}` }
  }
  private collectionKey(collection: string): Key {
    return { pk: this.usagePk, sk: `data#${collection}` }
  }

  collection(name: string): Collection {
    return new Collection(this, checkName('collection', name))
  }

  /** A new id that sorts after every one made before it (time first, then random). */
  id(): string {
    return newSortableId(this.now())
  }

  async get(collection: string, id: string): Promise<SiteDocument | null> {
    checkName('collection', collection)
    checkName('id', id)
    const item = (await this.table.get(this.docPk(collection), id)) as DocItem | null
    return item ? toDocument(item) : null
  }

  private async collectionItem(collection: string): Promise<CollectionItem | null> {
    const k = this.collectionKey(collection)
    return (await this.table.get(k.pk, k.sk)) as CollectionItem | null
  }

  /** The site's collections: their documents, bytes and indexes. */
  async usage(): Promise<SiteDataUsage> {
    const items = await this.collectionItems()
    const collections = items.map(c => ({
      name: c.sk.slice('data#'.length),
      docs: c.docs,
      bytes: c.bytes,
      indexes: Object.values(c.indexes ?? {}),
    }))
    return {
      bytes: collections.reduce((sum, c) => sum + c.bytes, 0),
      quotaBytes: this.opts.quotaBytes,
      collections,
    }
  }

  /** The indexes a collection has, with their state. */
  async indexes(collection: string): Promise<IndexInfo[]> {
    checkName('collection', collection)
    return Object.values((await this.collectionItem(collection))?.indexes ?? {})
  }

  private async collectionItems(): Promise<CollectionItem[]> {
    return (await this.table.query(this.usagePk, { skPrefix: 'data#' })).items as CollectionItem[]
  }

  /**
   * Writes all of `ops` or none: at most TRANSACT_MAX items in all, counting index entries
   * (400 `batch_too_large`), each document at most once. Returns each document as written (null
   * for a delete).
   */
  async batch(ops: BatchOp[]): Promise<(SiteDocument | null)[]> {
    if (!Array.isArray(ops) || ops.length === 0) {
      throw badRequest('A batch has at least one write', 'invalid_batch')
    }
    if (ops.length > TRANSACT_MAX) throw this.batchTooLarge(ops.length)
    const plans = ops.map(planOf)
    const keys = new Set(plans.map(p => `${p.collection}#${p.id}`))
    if (keys.size !== plans.length) {
      throw badRequest('A batch writes each document at most once', 'invalid_batch')
    }
    for (let attempt = 1; ; attempt++) {
      const write = await this.prepare(plans)
      try {
        if (write.ops.length > 0) await this.table.transact(write.ops)
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
        if (attempt >= MAX_ATTEMPTS) {
          throw new ApiError(429, 'busy', 'Too many writes to this document at once: try again')
        }
        await backoff(attempt)
        continue
      }
      this.changed(write.changes)
      await Promise.all(
        [...write.usage].map(([collection, change]) => this.addUsage(collection, change))
      )
      const expires = write.results.reduce<string | undefined>(
        (at, doc) => earlier(at, doc?._expires),
        undefined
      )
      if (expires) await this.opts.onWork?.(new Date(expires), 'expiry')
      return write.results
    }
  }

  /** Tells `onChange`, which may never fail a write. */
  private changed(changes: DataChange[]) {
    if (!this.opts.onChange || changes.length === 0) return
    try {
      this.opts.onChange(changes)
    } catch (err) {
      console.error(
        JSON.stringify({ level: 'warn', msg: 'site data onChange failed', error: String(err) })
      )
    }
  }

  private batchTooLarge(count: number) {
    return badRequest(
      `A batch writes at most ${TRANSACT_MAX} items, counting each document's index entries; this one needs ${count}. Split it.`,
      'batch_too_large'
    )
  }

  /**
   * Reads what a batch changes and judges it: the transact that writes it (each document
   * conditional on what was read), the documents as they will be, and each collection's change
   * in usage.
   */
  private async prepare(plans: Plan[]): Promise<{
    ops: TransactOp[]
    results: (SiteDocument | null)[]
    usage: Map<string, { bytes: number; docs: number }>
    changes: DataChange[]
  }> {
    const now = this.now()
    const nowIso = now.toISOString()
    const [collections, current] = await Promise.all([
      this.collectionItems(),
      this.table.getMany(
        plans.flatMap(p => [
          { pk: this.docPk(p.collection), sk: p.id },
          this.sizeKey(p.collection, p.id),
        ])
      ),
    ])
    const byName = new Map(collections.map(c => [c.sk.slice('data#'.length), c]))
    const usage = new Map<string, { bytes: number; docs: number }>()
    const ops: TransactOp[] = []
    const results: (SiteDocument | null)[] = []
    const changes: DataChange[] = []
    let added = 0

    plans.forEach((p, i) => {
      const old = current[i * 2] as DocItem | null
      const size = current[i * 2 + 1] as SizeItem | null
      const docKey = { pk: this.docPk(p.collection), sk: p.id }
      if (p.ifAbsent && old) {
        throw conflict(`${p.collection}/${p.id} exists already`)
      }
      if (p.rev !== undefined && old?._rev !== p.rev) {
        throw conflict(
          old
            ? `${p.collection}/${p.id} changed since revision ${p.rev}: read it again`
            : `${p.collection}/${p.id} is gone`
        )
      }
      if (p.kind === 'update' && !old) throw notFound(`No document ${p.collection}/${p.id}`)

      let next: DocItem | null = null
      if (p.kind === 'put') {
        const d = cleanDocument(p.value)
        next = { ...docKey, d, _rev: newId(), _updated: nowIso, size: bytesOf(d) }
        if (p.expiresIn !== undefined) {
          next.expiresAt = new Date(now.getTime() + p.expiresIn * 1000).toISOString()
        }
      } else if (p.kind === 'update' && old) {
        const d = applyPatch(old.d, p.value)
        next = { ...docKey, d, _rev: newId(), _updated: nowIso, size: bytesOf(d) }
        if (old.expiresAt) next.expiresAt = old.expiresAt
      }
      if (next && next.size > DOCUMENT_MAX_BYTES) {
        throw tooLarge(
          `A document is at most ${DOCUMENT_MAX_BYTES / 1024} KB of JSON; ${p.collection}/${p.id} would be ${Math.ceil(next.size / 1024)} KB`
        )
      }
      results.push(next ? toDocument(next) : null)
      if (!old && !next && !size) return

      // An expired document's size, kept past its expiry, comes off the usage now.
      const oldBytes = old ? old.size : (size?.bytes ?? 0)
      const change = usage.get(p.collection) ?? { bytes: 0, docs: 0 }
      change.bytes += (next?.size ?? 0) - oldBytes
      change.docs += (next ? 1 : 0) - (old || size ? 1 : 0)
      usage.set(p.collection, change)
      added += (next?.size ?? 0) - oldBytes

      if (next) ops.push({ put: next, cond: old ? fieldEquals('_rev', old._rev) : ifAbsent })
      else if (old) ops.push({ delete: docKey, cond: fieldEquals('_rev', old._rev) })

      const indexes = byName.get(p.collection)?.indexes ?? {}
      changes.push({
        collection: p.collection,
        id: p.id,
        op: next ? (p.kind === 'update' ? 'update' : 'put') : 'delete',
        indexed: indexedValues(Object.values(indexes), [old?.d, next?.d]),
      })
      for (const [name, info] of Object.entries(indexes)) {
        if (info.state === 'dropping') continue
        const pk = this.entryPk(p.collection, name)
        const was = old ? entrySk(info.fields, old.d, p.id, false) : null
        const sk = next ? entrySk(info.fields, next.d, p.id, true) : null
        if (was && was !== sk) ops.push({ delete: { pk, sk: was } })
        // Written even when unchanged: it names the new revision, and a building index may not
        // have it yet.
        if (sk && next) {
          ops.push({ put: { pk, sk, id: p.id, rev: next._rev, expiresAt: next.expiresAt } })
        }
      }

      const sizeKey = this.sizeKey(p.collection, p.id)
      if (next?.expiresAt) {
        ops.push({ put: { ...sizeKey, bytes: next.size, until: next.expiresAt } })
      } else if (size) ops.push({ delete: sizeKey, cond: ifExists })
    })

    if (added > 0) {
      const total = collections.reduce((sum, c) => sum + (c.bytes ?? 0), 0) + added
      if (total > this.opts.quotaBytes) {
        throw tooLarge(
          `This site's data would be over its quota of ${formatBytes(this.opts.quotaBytes)}: delete some documents, or ask an admin to raise it`,
          'quota_exceeded'
        )
      }
    }
    if (ops.length > TRANSACT_MAX) throw this.batchTooLarge(ops.length)
    return { ops, results, usage, changes }
  }

  /** Adds a write's change to a collection's usage, making its item if it has none. */
  private async addUsage(collection: string, change: { bytes: number; docs: number }) {
    if (change.bytes === 0 && change.docs === 0) return
    const k = this.collectionKey(collection)
    for (let attempt = 1; ; attempt++) {
      try {
        await this.table.update(k.pk, k.sk, { add: change })
        return
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
      }
      try {
        await this.table.put({ ...k, ...change, iv: 0 }, ifAbsent)
        return
      } catch (err) {
        if (!(err instanceof ConditionFailed) || attempt >= MAX_ATTEMPTS) throw err
      }
    }
  }

  /** A page of a collection's documents (see ListOptions). */
  async list(collection: string, opts: ListOptions = {}): Promise<ListPage> {
    checkName('collection', collection)
    const limit = opts.limit ?? LIST_DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
      throw badRequest(`limit is 1 to ${LIST_MAX_LIMIT}`, 'invalid_limit')
    }
    const reverse = opts.order === 'desc'
    const where = Object.entries(opts.where ?? {})
      .filter(([, c]) => c !== undefined)
      .map(([field, c]) => [field, normalise(field, c)] as const)

    if (where.length === 0 && !opts.filter) {
      const items: SiteDocument[] = []
      let bytes = 0
      let next = opts.cursor
      for (;;) {
        const page = await this.table.query(this.docPk(collection), {
          limit: Math.min(limit - items.length, READ_BATCH),
          cursor: next,
          reverse,
        })
        const batch = page.items as DocItem[]
        for (const [n, item] of batch.entries()) {
          items.push(toDocument(item))
          bytes += item.size
          if (items.length >= limit || bytes >= this.readMaxBytes) {
            const more = n < batch.length - 1 || page.cursor !== undefined
            return more ? { items, cursor: encodeCursor(item.sk) } : { items }
          }
        }
        if (!page.cursor || batch.length === 0) return { items }
        next = page.cursor
      }
    }

    const matches = (doc: SiteDocument) =>
      where.every(([f, c]) => holds(doc[f], c)) && (!opts.filter || opts.filter(doc))
    const fields = where.map(([f]) => f)

    if (!opts.filter) {
      const indexes = (await this.collectionItem(collection))?.indexes ?? {}
      const chosen = chooseIndex(indexes, where)
      if (chosen?.info.state === 'building') {
        // A small collection answers by reading it all; a large one waits for its index.
        return this.readAll(collection, matches, limit, reverse, opts.cursor, () =>
          conflict(
            `The index on ${chosen.info.fields.join(', ')} of ${collection} is still being built: try again in a few minutes`,
            'index_building'
          )
        )
      }
      if (chosen) {
        return this.listByIndex(collection, chosen, where, matches, limit, reverse, opts.cursor)
      }
    }
    return this.readAll(collection, matches, limit, reverse, opts.cursor, () => {
      const what = fields.length ? fields.join(', ') : 'the fields you filter by'
      return badRequest(
        `${collection} has more than ${this.scanMax} documents or ${this.scanMaxBytes / 1024 / 1024} MB of them, so a list by ${what} needs an index: declare one in fling.json ("indexes": { "${collection}": [${fields.map(f => JSON.stringify(f)).join(', ') || '"<field>"'}] })`,
        'declare_index'
      )
    })
  }

  private async listByIndex(
    collection: string,
    chosen: { name: string; info: IndexInfo; used: number },
    where: (readonly [string, Normalised])[],
    matches: (doc: SiteDocument) => boolean,
    limit: number,
    reverse: boolean,
    cursor: string | undefined
  ): Promise<ListPage> {
    const conds = new Map(where)
    const fields = chosen.info.fields.slice(0, chosen.used)
    const last = conds.get(fields[fields.length - 1] as string) as Normalised
    let prefix = ''
    for (const f of last.kind === 'eq' ? fields : fields.slice(0, -1)) {
      prefix += encodeValue((conds.get(f) as { value: IndexValue }).value)
    }
    let skPrefix = prefix
    let start: string | undefined
    let stop: ((sk: string) => boolean) | undefined
    if (last.kind === 'prefix') skPrefix = prefix + tagOf('') + escapeString(last.prefix)
    if (last.kind === 'range') {
      const bound = (last.gt ?? last.gte ?? last.lt ?? last.lte) as IndexValue
      skPrefix = prefix + tagOf(bound)
      const at = (v: IndexValue) => prefix + encodeValue(v)
      const past = (v: IndexValue) => at(v) + HIGH
      const lower =
        last.gt !== undefined ? past(last.gt) : last.gte !== undefined ? at(last.gte) : undefined
      const upper =
        last.lt !== undefined ? at(last.lt) : last.lte !== undefined ? past(last.lte) : undefined
      if (!reverse) {
        start = lower
        if (upper !== undefined) {
          const u = upper
          stop = sk => compareSk(sk, u) >= 0
        }
      } else {
        start = upper
        if (lower !== undefined) {
          const l = lower
          stop = sk => compareSk(sk, l) <= 0
        }
      }
    }
    const pk = this.entryPk(collection, chosen.name)
    const items: SiteDocument[] = []
    const stale: EntryItem[] = []
    let next = cursor ?? (start === undefined ? undefined : encodeCursor(start))
    let read = 0
    let bytes = 0
    let resume: string | undefined
    pages: for (;;) {
      const page = await this.table.query(pk, {
        skPrefix,
        limit: Math.min(limit - read, READ_BATCH),
        reverse,
        cursor: next,
      })
      const entries: EntryItem[] = []
      let ended = !page.cursor
      for (const e of page.items as EntryItem[]) {
        if (stop?.(e.sk)) {
          ended = true
          break
        }
        entries.push(e)
      }
      const docs = (await this.table.getMany(
        entries.map(e => ({ pk: this.docPk(collection), sk: e.id }))
      )) as (DocItem | null)[]
      for (const [n, e] of entries.entries()) {
        const doc = docs[n]
        read++
        if (!doc || entrySk(chosen.info.fields, doc.d, doc.sk, false) !== e.sk) stale.push(e)
        else {
          bytes += doc.size
          const item = toDocument(doc)
          if (matches(item)) items.push(item)
        }
        if (read >= limit || bytes >= this.readMaxBytes) {
          if (n < entries.length - 1 || !ended) resume = encodeCursor(e.sk)
          break pages
        }
      }
      if (ended || entries.length === 0) break
      next = page.cursor
    }
    if (stale.length) void this.deleteStale(pk, stale)
    return resume ? { items, cursor: resume } : { items }
  }

  /**
   * Deletes entries that no longer fit their documents, each only while it names the revision it
   * was read with (a write meanwhile may have put it back). Best effort: a list never waits on it.
   */
  private async deleteStale(pk: string, stale: EntryItem[]): Promise<void> {
    await Promise.allSettled(stale.map(e => this.table.delete(pk, e.sk, fieldEquals('rev', e.rev))))
  }

  /**
   * A list with no index (or one still building): the whole collection, if it has at most
   * `scanMax` documents and `scanMaxBytes` of them, and otherwise the error `tooMany` makes. It is
   * read a batch at a time, keeping only the page's documents.
   */
  private async readAll(
    collection: string,
    matches: (doc: SiteDocument) => boolean,
    limit: number,
    reverse: boolean,
    cursor: string | undefined,
    tooMany: () => ApiError
  ): Promise<ListPage> {
    const after = cursor === undefined ? undefined : decodeCursor(cursor)
    const items: SiteDocument[] = []
    let count = 0
    let total = 0
    let bytes = 0
    let full = false
    let next: string | undefined
    do {
      const page = await this.table.query(this.docPk(collection), {
        limit: READ_BATCH,
        cursor: next,
        reverse,
      })
      for (const item of page.items as DocItem[]) {
        count++
        total += item.size
        if (count > this.scanMax || total > this.scanMaxBytes) throw tooMany()
        // Past a full page, only counting on, to the cap.
        if (full) continue
        if (after !== undefined && (reverse ? -1 : 1) * compareSk(item.sk, after) <= 0) continue
        const doc = toDocument(item)
        if (!matches(doc)) continue
        if (items.length >= limit || bytes >= this.readMaxBytes) {
          full = true
          continue
        }
        items.push(doc)
        bytes += item.size
      }
      next = page.items.length ? page.cursor : undefined
    } while (next)
    const last = items[items.length - 1]
    return full && last ? { items, cursor: encodeCursor(last.id) } : { items }
  }

  /**
   * Changes a collection's indexes: `change` edits a copy and says whether it changed anything.
   * Conditional on `iv` alone, so writes adding to the usage meanwhile don't get in the way.
   */
  private async changeIndexes(
    collection: string,
    change: (indexes: Record<string, IndexInfo>) => boolean
  ): Promise<Record<string, IndexInfo>> {
    const k = this.collectionKey(collection)
    for (let attempt = 1; ; attempt++) {
      const existing = await this.collectionItem(collection)
      const indexes = { ...existing?.indexes }
      if (!change(indexes)) return indexes
      try {
        if (existing) {
          await this.table.update(
            k.pk,
            k.sk,
            { set: { indexes, iv: (existing.iv ?? 0) + 1 } },
            fieldEquals('iv', existing.iv)
          )
        } else {
          await this.table.put({ ...k, bytes: 0, docs: 0, iv: 1, indexes }, ifAbsent)
        }
        return indexes
      } catch (err) {
        if (!(err instanceof ConditionFailed) || attempt >= MAX_ATTEMPTS) throw err
        await backoff(attempt)
      }
    }
  }

  /** When an index's grace ends (INDEX_GRACE_MS after `since`), if it hasn't yet. */
  private graceEnds(info: IndexInfo): string | undefined {
    if (!info.since) return undefined
    const ends = Date.parse(info.since) + this.graceMs
    return ends > this.now().getTime() ? new Date(ends).toISOString() : undefined
  }

  /** When an index's grace ends: INDEX_GRACE_MS after `since`, or now. */
  private graceEndsAt(info: IndexInfo): Date {
    return new Date(info.since ? Date.parse(info.since) + this.graceMs : this.now().getTime())
  }

  /**
   * Declares an index on a collection, building from now until `backfillIndex` has been through
   * the collection. Declaring one it has already is a no-op; one still being dropped is 409
   * `index_dropping`.
   */
  async declareIndex(collection: string, fields: readonly string[]): Promise<IndexInfo> {
    checkName('collection', collection)
    const f = checkIndexFields(fields)
    const name = indexName(f)
    let declared = false
    const indexes = await this.changeIndexes(collection, all => {
      const had = all[name]
      if (had?.state === 'dropping') {
        throw conflict(
          `The index on ${f.join(', ')} of ${collection} is still being removed: declare it again once it has gone`,
          'index_dropping'
        )
      }
      if (had) return false
      all[name] = { fields: f, state: 'building', since: this.now().toISOString() }
      declared = true
      return true
    })
    const info = indexes[name] as IndexInfo
    if (declared) await this.opts.onWork?.(this.graceEndsAt(info), 'index')
    return info
  }

  /**
   * Writes a building index's entries for one page of the collection's documents (`limit`), and
   * marks the index ready after the last. Resumable: call again with the cursor it returns, or
   * after `notBefore` while its grace hasn't passed. A write racing it can leave an entry that no
   * longer fits its document, which a list skips and deletes.
   */
  async backfillIndex(
    collection: string,
    fields: readonly string[],
    opts: { cursor?: string; limit?: number } = {}
  ): Promise<Step> {
    checkName('collection', collection)
    const name = indexName(checkIndexFields(fields))
    const info = (await this.collectionItem(collection))?.indexes?.[name]
    if (!info || info.state !== 'building') return { done: true }
    const notBefore = this.graceEnds(info)
    if (notBefore) return { done: false, cursor: opts.cursor, notBefore }
    const page = await this.table.query(this.docPk(collection), {
      limit: opts.limit ?? 100,
      cursor: opts.cursor,
    })
    const pk = this.entryPk(collection, name)
    const puts: TransactOp[] = []
    for (const doc of page.items as DocItem[]) {
      const sk = entrySk(info.fields, doc.d, doc.sk, false)
      if (sk) puts.push({ put: { pk, sk, id: doc.sk, rev: doc._rev, expiresAt: doc.expiresAt } })
    }
    for (let i = 0; i < puts.length; i += TRANSACT_MAX) {
      await this.table.transact(puts.slice(i, i + TRANSACT_MAX))
    }
    if (page.cursor) return { done: false, cursor: page.cursor }
    await this.changeIndexes(collection, all => {
      const had = all[name]
      if (had?.state !== 'building') return false
      all[name] = { fields: had.fields, state: 'ready' }
      return true
    })
    return { done: true }
  }

  /**
   * Stops an index answering and being kept, from now; `purgeIndex` deletes its entries once
   * its grace has passed.
   */
  async dropIndex(collection: string, fields: readonly string[]): Promise<void> {
    checkName('collection', collection)
    const name = indexName(checkIndexFields(fields))
    let dropped: IndexInfo | undefined
    await this.changeIndexes(collection, all => {
      const had = all[name]
      if (!had || had.state === 'dropping') return false
      dropped = { fields: had.fields, state: 'dropping', since: this.now().toISOString() }
      all[name] = dropped
      return true
    })
    if (dropped) await this.opts.onWork?.(this.graceEndsAt(dropped), 'index')
  }

  /**
   * Deletes up to `limit` of a dropped index's entries once its grace has passed (`notBefore`
   * until then), and forgets the index once none are left. Resumable: call again until it is done.
   */
  purgeIndex(
    collection: string,
    fields: readonly string[],
    opts: { limit?: number } = {}
  ): Promise<Step> {
    return this.purgeWithin(collection, fields, { left: opts.limit ?? 500 })
  }

  /** `purgeIndex`, taking what it deletes off `budget`. */
  private async purgeWithin(
    collection: string,
    fields: readonly string[],
    budget: { left: number }
  ): Promise<Step> {
    checkName('collection', collection)
    const name = indexName(checkIndexFields(fields))
    const info = (await this.collectionItem(collection))?.indexes?.[name]
    if (!info || info.state !== 'dropping') return { done: true }
    const notBefore = this.graceEnds(info)
    if (notBefore) return { done: false, notBefore }
    const pk = this.entryPk(collection, name)
    if (!(await this.drain(pk, undefined, budget))) return { done: false }
    await this.changeIndexes(collection, all => {
      if (all[name]?.state !== 'dropping') return false
      delete all[name]
      return true
    })
    return { done: true }
  }

  /**
   * Takes the sizes of documents that have expired off the usage, reading up to `limit` size
   * items. Resumable: call again with the cursor it returns. `next`: the earliest expiry still to
   * come among the items it read.
   */
  async sweepExpired(
    opts: { cursor?: string; limit?: number } = {}
  ): Promise<Step & { next?: string }> {
    const now = this.now().toISOString()
    const page = await this.table.query(this.usagePk, {
      skPrefix: 'x#',
      limit: opts.limit ?? 100,
      cursor: opts.cursor,
    })
    let next: string | undefined
    for (const item of page.items as SizeItem[]) {
      if (item.until !== undefined && item.until > now) {
        next = earlier(next, item.until)
        continue
      }
      const [, collection, id] = item.sk.split('#') as [string, string, string]
      await this.settleExpired(collection, id, item)
    }
    return {
      done: !page.cursor,
      ...(page.cursor ? { cursor: page.cursor } : {}),
      ...(next ? { next } : {}),
    }
  }

  /**
   * One expired document's size off the usage, unless a write of the id since owns its size
   * item: deleted only while it is as read (a write deletes or rewrites it), so the usage takes it
   * once.
   */
  private async settleExpired(collection: string, id: string, size: SizeItem) {
    if (await this.table.get(this.docPk(collection), id)) return
    try {
      await this.table.delete(
        size.pk,
        size.sk,
        size.until === undefined ? ifExists : fieldEquals('until', size.until)
      )
    } catch (err) {
      if (err instanceof ConditionFailed) return
      throw err
    }
    await this.addUsage(collection, { bytes: -size.bytes, docs: -1 })
    this.changed([{ collection, id, op: 'delete', indexed: [] }])
  }

  /**
   * The maintenance tick's work for the site's data, touching at most about `limit` items:
   * backfills building indexes whose grace has passed, purges dropped ones, and sweeps expired
   * documents' sizes off the usage. Each resumes where the last run stopped (the `work` item).
   */
  async maintain(opts: { limit?: number } = {}): Promise<MaintainOutcome> {
    const budget = { left: opts.limit ?? 2000 }
    const workKey = { pk: this.usagePk, sk: 'work' }
    const work = (await this.table.get(workKey.pk, workKey.sk)) as WorkItem | null
    const backfill: Record<string, string> = {}
    let sweep = work?.sweep
    const purged: MaintainOutcome['purged'] = []
    let next: string | undefined
    let done = true
    const page = (n: number) => Math.max(1, Math.min(100, n))

    for (const c of await this.collectionItems()) {
      const collection = c.sk.slice('data#'.length)
      for (const [name, info] of Object.entries(c.indexes ?? {})) {
        if (info.state === 'ready') continue
        if (budget.left <= 0) {
          done = false
          const kept = work?.backfill?.[`${collection}#${name}#${info.since}`]
          if (kept) backfill[`${collection}#${name}#${info.since}`] = kept
          continue
        }
        if (info.state === 'building') {
          const key = `${collection}#${name}#${info.since}`
          let cursor = work?.backfill?.[key]
          for (;;) {
            const limit = page(budget.left)
            const step = await this.backfillIndex(collection, info.fields, { cursor, limit })
            if (step.notBefore) {
              next = earlier(next, step.notBefore)
              break
            }
            budget.left -= limit
            if (step.done) {
              cursor = undefined
              break
            }
            cursor = step.cursor
            if (budget.left <= 0) {
              done = false
              break
            }
          }
          if (cursor) backfill[key] = cursor
        } else {
          const step = await this.purgeWithin(collection, info.fields, budget)
          if (step.notBefore) next = earlier(next, step.notBefore)
          else if (step.done) purged.push({ collection, fields: info.fields })
          else done = false
        }
      }
    }

    for (;;) {
      if (budget.left <= 0) {
        done = false
        break
      }
      const limit = page(budget.left)
      const step = await this.sweepExpired({ cursor: sweep?.cursor, limit })
      budget.left -= limit
      const seen = earlier(sweep?.next, step.next)
      if (step.done) {
        next = earlier(next, seen)
        sweep = undefined
        break
      }
      sweep = { cursor: step.cursor as string, ...(seen ? { next: seen } : {}) }
    }

    const state: WorkItem = {
      ...workKey,
      ...(Object.keys(backfill).length ? { backfill } : {}),
      ...(sweep ? { sweep } : {}),
    }
    if (state.backfill || state.sweep) await this.table.put(state)
    else if (work) await this.table.delete(workKey.pk, workKey.sk)
    return { done, ...(next ? { next } : {}), purged }
  }

  /**
   * Deletes up to `limit` of the site's data items (documents, index entries, collections and
   * sizes), for a site being purged. Resumable: call again until it is done.
   */
  async deleteAll(opts: { limit?: number } = {}): Promise<Step> {
    const budget = { left: opts.limit ?? 500 }
    for (const c of await this.collectionItems()) {
      const collection = c.sk.slice('data#'.length)
      for (const name of Object.keys(c.indexes ?? {})) {
        if (!(await this.drain(this.entryPk(collection, name), undefined, budget))) {
          return { done: false }
        }
      }
      if (!(await this.drain(this.docPk(collection), undefined, budget))) return { done: false }
      await this.table.delete(c.pk, c.sk)
    }
    if (!(await this.drain(this.usagePk, 'x#', budget))) return { done: false }
    await this.table.delete(this.usagePk, 'work')
    return { done: true }
  }

  /** Deletes a partition's items (with a prefix) within the budget; whether none are left. */
  private async drain(
    pk: string,
    skPrefix: string | undefined,
    budget: { left: number }
  ): Promise<boolean> {
    for (;;) {
      if (budget.left <= 0) {
        return (await this.table.query(pk, { skPrefix, limit: 1 })).items.length === 0
      }
      const page = await this.table.query(pk, { skPrefix, limit: Math.min(budget.left, 100) })
      if (page.items.length === 0) return true
      budget.left -= page.items.length
      for (let i = 0; i < page.items.length; i += TRANSACT_MAX) {
        await this.table.transact(
          page.items.slice(i, i + TRANSACT_MAX).map(item => ({ delete: { pk, sk: item.sk } }))
        )
      }
    }
  }
}

/**
 * The value of each index's first field in each of `docs`, once per field and value: what a watch
 * on that field names. Indexes being dropped are left out.
 */
function indexedValues(
  indexes: IndexInfo[],
  docs: (Record<string, unknown> | undefined)[]
): DataChange['indexed'] {
  const out: DataChange['indexed'] = []
  const seen = new Set<string>()
  for (const info of indexes) {
    const field = info.fields[0]
    if (info.state === 'dropping' || field === undefined) continue
    for (const d of docs) {
      const value = d?.[field]
      if (!isIndexValue(value)) continue
      const key = `${field}\u0000${encodeValue(value)}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ field, value })
    }
  }
  return out
}

/**
 * The index a list's `where` uses: one whose first fields are exactly the fields named, with
 * equality on all but the last of them; the one with fewest fields when several are.
 */
function chooseIndex(
  indexes: Record<string, IndexInfo>,
  where: (readonly [string, Normalised])[]
): { name: string; info: IndexInfo; used: number } | undefined {
  const named = new Map(where)
  const used = where.length
  let best: { name: string; info: IndexInfo; used: number } | undefined
  for (const [name, info] of Object.entries(indexes)) {
    if (info.state === 'dropping' || info.fields.length < used) continue
    const head = info.fields.slice(0, used)
    if (!head.every(f => named.has(f))) continue
    if (!head.slice(0, -1).every(f => named.get(f)?.kind === 'eq')) continue
    if (!best || info.fields.length < best.info.fields.length) best = { name, info, used }
  }
  return best
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round((n / 1024 / 1024) * 10) / 10} MB`
  if (n >= 1024) return `${Math.round((n / 1024) * 10) / 10} KB`
  return `${n} bytes`
}

/** A site's data, bound to its id. */
export const siteData = (table: Table, opts: SiteDataOptions) => new SiteData(table, opts)
