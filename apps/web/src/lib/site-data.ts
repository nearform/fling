/**
 * What the site page's Data tab shows of a site's data and files (`siteData`, `siteFiles`), worked
 * out apart from React: who is offered the tab, a document as `key: value` fields (never JSON
 * unless asked for), which of its values are indexed or name a file, the usage meters, and the
 * export, import and clear, each a loop over the owner API's pages (servers/data-api.ts in the
 * API) so no request is larger than every platform takes.
 *
 * The export is the zip `fling data export` writes (@fling/shared/site-data-archive), made in the
 * browser from pages of documents and each file's download link, not the API's streamed export,
 * which a platform that buffers responses caps. A file whose link this page can't read (its
 * storage answers CORS only for the sites' pages) is left out, and the export says how many.
 */
import {
  type InstanceMetadata,
  SITE_DATA_IMPORT_MAX,
  type SiteDataCollection,
  type SiteDataDocument,
  type SiteDataImportDocument,
  type SiteDetail,
  type SiteFileItem,
} from '@fling/shared'
import {
  importDocumentOf,
  readSiteDataArchive,
  writeSiteDataArchive,
} from '@fling/shared/site-data-archive'

/**
 * Whether the site page offers the Data tab: the instance keeps site data or site files, and the
 * API says the viewer may read them (`siteData`, from `data.read`: owners and admins).
 */
export const dataTabShown = (
  site: Pick<SiteDetail, 'siteData'>,
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean =>
  site.siteData !== undefined &&
  (instance?.capabilities.siteData === true || instance?.capabilities.siteFiles === true)

/** The fields every document carries that aren't its author's. */
const OWN = new Set(['id', '_rev', '_updated', '_expires'])

/** A document's own fields, in the order it has them: what the author wrote, without its id. */
export const documentFields = (doc: SiteDataDocument): [string, unknown][] =>
  Object.entries(doc).filter(([name]) => !OWN.has(name))

/** A value as one line of text: a string as it is, anything else as compact JSON. */
export function valueText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return ''
  return JSON.stringify(value)
}

/** How many fields a row of the documents table shows before "+N more". */
export const PREVIEW_FIELDS = 3

/** A document as a row of the table shows it: its first fields as `name: value`, and how many more. */
export function fieldsPreview(
  doc: SiteDataDocument,
  shown = PREVIEW_FIELDS
): { fields: { name: string; text: string }[]; more: number } {
  const all = documentFields(doc)
  return {
    fields: all.slice(0, shown).map(([name, value]) => ({ name, text: valueText(value) })),
    more: Math.max(0, all.length - shown),
  }
}

/** The fields a collection's indexes are on, ready or building: each gets a chip in the card. */
export function indexedFieldsOf(collection: SiteDataCollection | undefined): Set<string> {
  return new Set(
    (collection?.indexes ?? []).filter(i => i.state !== 'dropping').flatMap(i => i.fields)
  )
}

/** The longest a file key is (SiteFileUploadRequestSchema). */
const KEY_MAX = 512
/** The most values of one document checked against the files. */
const KEY_CANDIDATES_MAX = 20

/** The document's string values that could be a file's key, to check against the files. */
export function fileKeyCandidates(doc: SiteDataDocument): string[] {
  const keys = new Set<string>()
  for (const [, value] of documentFields(doc)) {
    if (typeof value !== 'string' || value === '' || value.length > KEY_MAX) continue
    if (/\s/.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) continue
    keys.add(value)
    if (keys.size >= KEY_CANDIDATES_MAX) break
  }
  return [...keys]
}

export type DocumentMode = 'fields' | 'json'

export interface FieldRow {
  name: string
  text: string
  /** a collection index is on the field */
  indexed: boolean
  /** the value is the key of a file the site has: the card links to it */
  fileKey: string | null
}

/** The open document as the card shows it: a list of fields, or the JSON once chosen. */
export type DocumentView = { mode: 'fields'; rows: FieldRow[] } | { mode: 'json'; text: string }

export function documentView(
  doc: SiteDataDocument,
  mode: DocumentMode,
  known: { indexed: ReadonlySet<string>; files: ReadonlySet<string> }
): DocumentView {
  if (mode === 'json') return { mode, text: JSON.stringify(doc, null, 2) }
  return {
    mode,
    rows: documentFields(doc).map(([name, value]) => ({
      name,
      text: valueText(value),
      indexed: known.indexed.has(name),
      fileKey: typeof value === 'string' && known.files.has(value) ? value : null,
    })),
  }
}

/** A long id as the table shows it, its start and end: `01JF3K…Q8`. */
export const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-2)}` : id)

/** How full a meter is, as a whole percent from 0 to 100; a sliver for anything stored. */
export function meterPercent(bytes: number, quota: number): number {
  if (bytes <= 0 || quota <= 0) return 0
  return Math.min(100, Math.max(1, Math.round((bytes / quota) * 100)))
}

/** A file's type as the table says it, from its key. */
export function fileTypeOf(key: string): string {
  const at = key.lastIndexOf('.')
  return at > key.lastIndexOf('/') && at < key.length - 1 ? key.slice(at + 1).toLowerCase() : ''
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** The site name typed to clear its data matches it. */
export const clearConfirmed = (typed: string, name: string) => typed.trim() === name

/**
 * Clears everything: the API deletes a batch at a time and answers `done: false` until nothing is
 * left, so ask until it is done. Returns how many requests it took.
 */
export async function clearAll(
  clear: () => Promise<{ done: boolean }>,
  onRound?: (round: number) => void
): Promise<number> {
  for (let round = 1; ; round++) {
    const res = await clear()
    onRound?.(round)
    if (res.done) return round
  }
}

/** What an import file holds: its documents, ready to send, and what was left out. */
export interface ImportPlan {
  documents: SiteDataImportDocument[]
  files: { key: string; type: string; bytes: Uint8Array }[]
  /** documents left out because they had expired */
  expired: number
}

/** Why an import file can't be read; the message is said to the user as is. */
export class ImportError extends Error {
  override name = 'ImportError'
}

/** The collection a `.jsonl` file imports into by default: its name, without `.jsonl`. */
export function collectionOfFile(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.jsonl?$/i, '')
  try {
    return decodeURIComponent(base)
  } catch {
    return base
  }
}

/**
 * A JSON lines file's documents for `collection`: one document a line, as an export writes them
 * (an `id`, its fields, and `_rev`, `_updated`, `_expires` as read, which the import sets again).
 */
export function planJsonl(text: string, collection: string, now = new Date()): ImportPlan {
  const documents: SiteDataImportDocument[] = []
  let expired = 0
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return
    let doc: SiteDataDocument
    try {
      doc = JSON.parse(line) as SiteDataDocument
    } catch {
      throw new ImportError(`Line ${i + 1} is not JSON`)
    }
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      throw new ImportError(`Line ${i + 1} is not a document`)
    }
    if (typeof doc.id !== 'string' || doc.id === '') {
      throw new ImportError(`Line ${i + 1} has no id`)
    }
    const planned = importDocumentOf(collection, doc, now)
    if (planned) documents.push(planned)
    else expired++
  })
  return { documents, files: [], expired }
}

/** An export's zip (Export everything, `fling data export`): every collection and file in it. */
export function planZip(bytes: Uint8Array, now = new Date()): ImportPlan {
  let archive: ReturnType<typeof readSiteDataArchive>
  try {
    archive = readSiteDataArchive(bytes)
  } catch (error) {
    throw new ImportError((error as Error).message)
  }
  const documents: SiteDataImportDocument[] = []
  let expired = 0
  for (const c of archive.collections) {
    for (const d of c.documents) {
      const planned = importDocumentOf(c.name, d, now)
      if (planned) documents.push(planned)
      else expired++
    }
  }
  return { documents, files: archive.files, expired }
}

export interface ImportProgress {
  done: number
  total: number
}

export interface ImportOutcome {
  documents: number
  files: number
  /** files this page could not upload (their storage refused it), so left out */
  filesSkipped: number
  expired: number
}

/** What an import did, in a sentence. */
export function importOutcomeText(o: ImportOutcome): string {
  const parts = [`Imported ${plural(o.documents, 'document')}`]
  if (o.files) parts.push(plural(o.files, 'file'))
  let text = parts.join(' and ')
  if (o.expired) text += `, leaving out ${plural(o.expired, 'expired document')}`
  text += '.'
  if (o.filesSkipped) {
    text += ` ${plural(o.filesSkipped, 'file')} could not be uploaded from this page: fling data import takes them.`
  }
  return text
}

/** How an import reaches the site: the owner API's import and upload links, and a PUT. */
export interface ImportSink {
  importDocuments(documents: SiteDataImportDocument[]): Promise<unknown>
  uploadLink(file: {
    key: string
    size: number
    type: string
  }): Promise<{ url: string; headers: Record<string, string> }>
  put: typeof fetch
}

/**
 * Writes a plan's documents in batches of SITE_DATA_IMPORT_MAX, then its files one at a time
 * through upload links. A file the storage won't take from this page (a network failure, as a
 * refused CORS preflight is) stops the files there: the rest are counted as skipped.
 */
export async function runImport(
  plan: ImportPlan,
  sink: ImportSink,
  onProgress?: (p: ImportProgress) => void
): Promise<ImportOutcome> {
  const total = plan.documents.length + plan.files.length
  let done = 0
  for (let i = 0; i < plan.documents.length; i += SITE_DATA_IMPORT_MAX) {
    const batch = plan.documents.slice(i, i + SITE_DATA_IMPORT_MAX)
    await sink.importDocuments(batch)
    done += batch.length
    onProgress?.({ done, total })
  }
  let files = 0
  for (const f of plan.files) {
    const link = await sink.uploadLink({ key: f.key, size: f.bytes.byteLength, type: f.type })
    let res: Response
    try {
      res = await sink.put(link.url, {
        method: 'PUT',
        headers: link.headers,
        body: f.bytes as unknown as BodyInit,
      })
    } catch {
      break
    }
    if (!res.ok) throw new ImportError(`Could not upload ${f.key} (HTTP ${res.status})`)
    files++
    onProgress?.({ done: ++done, total })
  }
  return {
    documents: plan.documents.length,
    files,
    filesSkipped: plan.files.length - files,
    expired: plan.expired,
  }
}

/** How an export reads the site: pages of documents and files, and each file's link. */
export interface ExportSource {
  site: string
  collections: string[]
  documents(
    collection: string,
    cursor?: string
  ): Promise<{ items: SiteDataDocument[]; cursor: string | null }>
  files(cursor?: string): Promise<{ items: SiteFileItem[]; cursor: string | null }>
  fileLink(key: string): Promise<{ url: string }>
  fetch: typeof fetch
}

/**
 * The export as one zip (site-data-archive.ts) and how many files it left out: every collection
 * a page at a time, then each file through its download link. A file this page can't download
 * (a network failure: its storage answers CORS only for the sites' pages) stops the files there.
 */
export async function exportAll(
  source: ExportSource,
  onProgress?: (text: string) => void
): Promise<{ zip: Blob; files: number; filesSkipped: number }> {
  let files = 0
  let filesSkipped = 0
  let unreachable = false
  const stream = writeSiteDataArchive({
    site: source.site,
    collections: source.collections,
    async *documents(collection) {
      let cursor: string | undefined
      let read = 0
      do {
        const page = await source.documents(collection, cursor)
        read += page.items.length
        onProgress?.(`${collection}: ${read} documents`)
        yield page.items
        cursor = page.cursor ?? undefined
      } while (cursor)
    },
    async *files() {
      let cursor: string | undefined
      do {
        const page = await source.files(cursor)
        for (const item of page.items) {
          yield {
            key: item.key,
            read: async () => {
              if (unreachable) {
                filesSkipped++
                return null
              }
              const link = await source.fileLink(item.key)
              let res: Response
              try {
                res = await source.fetch(link.url)
              } catch {
                unreachable = true
                filesSkipped++
                return null
              }
              if (res.status === 404) return null
              if (!res.ok) throw new Error(`Could not download ${item.key} (HTTP ${res.status})`)
              files++
              onProgress?.(`files: ${files}`)
              const type = (res.headers.get('content-type') ?? 'application/octet-stream').split(
                ';'
              )[0] as string
              return { bytes: new Uint8Array(await res.arrayBuffer()), type }
            },
          }
        }
        cursor = page.cursor ?? undefined
      } while (cursor)
    },
  })
  const zip = await new Response(stream).blob()
  return { zip: new Blob([zip], { type: 'application/zip' }), files, filesSkipped }
}

/** A collection's documents as JSON lines, every page of it (Export collection). */
export async function exportCollection(
  read: (cursor?: string) => Promise<{ items: SiteDataDocument[]; cursor: string | null }>
): Promise<string> {
  const lines: string[] = []
  let cursor: string | undefined
  do {
    const page = await read(cursor)
    for (const doc of page.items) lines.push(JSON.stringify(doc))
    cursor = page.cursor ?? undefined
  } while (cursor)
  return lines.length ? `${lines.join('\n')}\n` : ''
}

/** The export's file name, as the API names it: `<site>-data-<yyyy-mm-dd>.zip`. */
export const exportFileName = (site: string, now = new Date()) =>
  `${site}-data-${now.toISOString().slice(0, 10)}.zip`

/** The page size the tab reads documents and files in. */
export const DATA_PAGE = 10
