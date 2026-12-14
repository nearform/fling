/**
 * A site's data and files as one zip: what `fling data export` writes and the owner API's export
 * streams, and what `fling data import` reads. The same layout everywhere:
 *
 *   fling-data.json            { format, version, site, exported, collections, files }: each
 *                              collection's count, and each file's key and type
 *   data/<collection>.jsonl    one document a line, as read (id, _rev, _updated, _expires…)
 *   files/<key>                each file's bytes
 *
 * A collection's file name is its name URI-encoded, so any name makes one safe entry. An import
 * writes each document again under its id (its revision and time are the import's) and each file
 * under its key; a document whose `_expires` has passed is left out.
 *
 * Imported as `@fling/shared/site-data-archive`, not from the package index, so only what reads
 * or writes these zips bundles fflate.
 */
import { unzipSync, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import type { SiteDataDocument, SiteDataImportDocument } from './site-data.ts'

export const ARCHIVE_MANIFEST = 'fling-data.json'
export const ARCHIVE_FORMAT = 'fling-site-data'
export const ARCHIVE_VERSION = 1

export interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT
  version: number
  site: string
  /** when it was written (ISO 8601) */
  exported: string
  collections: { name: string; documents: number }[]
  files: { key: string; type: string }[]
}

/** What a zip is written from: each collection's documents a page at a time, then each file. */
export interface ArchiveSource {
  site: string
  collections: string[]
  documents(collection: string): AsyncIterable<SiteDataDocument[]>
  /** each file's key and a way to read it (null: it went meanwhile, and is left out) */
  files(): AsyncIterable<{
    key: string
    read: () => Promise<{ bytes: Uint8Array; type: string } | null>
  }>
  now?: () => Date
}

/** Why a zip can't be read as a site's data; the message is said to the user as is. */
export class ArchiveError extends Error {
  override name = 'ArchiveError'
}

export const collectionEntry = (name: string) => `data/${encodeURIComponent(name)}.jsonl`
export const fileEntry = (key: string) => `files/${key}`

const encoder = new TextEncoder()

/**
 * The zip, made as it is read: each `pull` writes the next page of documents or the next file, so
 * a large export never sits in memory whole.
 */
export function writeSiteDataArchive(source: ArchiveSource): ReadableStream<Uint8Array> {
  const chunks = archiveChunks(source)
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      } catch (err) {
        controller.error(err)
      }
    },
    async cancel() {
      await chunks.return(undefined)
    },
  })
}

async function* archiveChunks(source: ArchiveSource): AsyncGenerator<Uint8Array> {
  const out: Uint8Array[] = []
  let failed: Error | null = null
  const zip = new Zip((err, data) => {
    if (err) failed = err
    else out.push(data)
  })
  // Everything fflate has made so far, one chunk at a time.
  function* drain(): Generator<Uint8Array> {
    if (failed) throw failed
    while (out.length) yield out.shift() as Uint8Array
  }
  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    site: source.site,
    exported: (source.now?.() ?? new Date()).toISOString(),
    collections: [],
    files: [],
  }
  for (const name of source.collections) {
    const entry = new ZipDeflate(collectionEntry(name), { level: 6 })
    zip.add(entry)
    let documents = 0
    for await (const page of source.documents(name)) {
      if (!page.length) continue
      documents += page.length
      entry.push(encoder.encode(page.map(d => `${JSON.stringify(d)}\n`).join('')))
      yield* drain()
    }
    entry.push(new Uint8Array(0), true)
    manifest.collections.push({ name, documents })
    yield* drain()
  }
  for await (const file of source.files()) {
    const read = await file.read()
    if (!read) continue
    const entry = new ZipPassThrough(fileEntry(file.key))
    zip.add(entry)
    entry.push(read.bytes, true)
    manifest.files.push({ key: file.key, type: read.type })
    yield* drain()
  }
  const last = new ZipDeflate(ARCHIVE_MANIFEST, { level: 6 })
  zip.add(last)
  last.push(encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`), true)
  zip.end()
  yield* drain()
}

export interface SiteDataArchive {
  manifest: ArchiveManifest
  collections: { name: string; documents: SiteDataDocument[] }[]
  files: { key: string; type: string; bytes: Uint8Array }[]
}

/** Reads an export (see the module comment). Throws ArchiveError. */
export function readSiteDataArchive(data: Uint8Array): SiteDataArchive {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(data, {
      filter: f =>
        f.name === ARCHIVE_MANIFEST ||
        (f.name.startsWith('data/') && f.name.endsWith('.jsonl')) ||
        (f.name.startsWith('files/') && !f.name.endsWith('/')),
    })
  } catch (error) {
    throw new ArchiveError(`Could not read the zip: ${(error as Error).message}`)
  }
  const manifestBytes = entries[ARCHIVE_MANIFEST]
  if (!manifestBytes) {
    throw new ArchiveError(
      `The zip has no ${ARCHIVE_MANIFEST}: it isn't an export of a site's data (fling data export)`
    )
  }
  const decoder = new TextDecoder()
  let manifest: ArchiveManifest
  try {
    manifest = JSON.parse(decoder.decode(manifestBytes)) as ArchiveManifest
  } catch {
    throw new ArchiveError(`${ARCHIVE_MANIFEST} in the zip is not JSON`)
  }
  if (manifest?.format !== ARCHIVE_FORMAT || typeof manifest.version !== 'number') {
    throw new ArchiveError(`${ARCHIVE_MANIFEST} in the zip is not a Fling site data export`)
  }
  if (manifest.version > ARCHIVE_VERSION) {
    throw new ArchiveError(
      `The zip is a newer export (version ${manifest.version}) than this CLI reads: update it`
    )
  }
  const types = new Map(
    (Array.isArray(manifest.files) ? manifest.files : []).map(f => [f.key, f.type])
  )
  const collections: SiteDataArchive['collections'] = []
  const files: SiteDataArchive['files'] = []
  for (const [name, bytes] of Object.entries(entries)) {
    if (name.startsWith('data/')) {
      let collection: string
      try {
        collection = decodeURIComponent(name.slice('data/'.length, -'.jsonl'.length))
      } catch {
        throw new ArchiveError(`${name} in the zip is not a collection's file`)
      }
      const documents: SiteDataDocument[] = []
      decoder
        .decode(bytes)
        .split('\n')
        .forEach((line, i) => {
          if (!line.trim()) return
          try {
            const doc = JSON.parse(line) as SiteDataDocument
            if (typeof doc?.id !== 'string') throw new Error('no id')
            documents.push(doc)
          } catch {
            throw new ArchiveError(`Line ${i + 1} of ${name} is not a document with an id`)
          }
        })
      collections.push({ name: collection, documents })
    } else if (name.startsWith('files/')) {
      const key = name.slice('files/'.length)
      files.push({ key, type: types.get(key) ?? archiveFileType(key), bytes })
    }
  }
  collections.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { manifest, collections, files }
}

/**
 * A document of an export as an import writes it: its own fields, and the time left of its
 * expiry. Null when it has expired.
 */
export function importDocumentOf(
  collection: string,
  doc: SiteDataDocument,
  now: Date = new Date()
): SiteDataImportDocument | null {
  const { id, _rev, _updated, _expires, ...fields } = doc
  let expiresIn: number | undefined
  if (typeof _expires === 'string') {
    const left = Math.ceil((Date.parse(_expires) - now.getTime()) / 1000)
    if (!(left > 0)) return null
    expiresIn = left
  }
  return { collection, id, doc: fields, ...(expiresIn ? { expiresIn } : {}) }
}

/** A file's type by its name, for an export that doesn't say. */
export function archiveFileType(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase()
  return ARCHIVE_TYPES[ext] ?? 'application/octet-stream'
}

const ARCHIVE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  md: 'text/markdown',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  zip: 'application/zip',
}
