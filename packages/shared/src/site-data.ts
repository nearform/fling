// Site data and site files as their owners see them: the contracts of the owner API
// (`/api/sites/:name/data…`, apps/api servers/data-api.ts), which `fling data`, both MCP servers'
// fling_data and the site page's Data tab read, the words they say a site's data in, and how a
// deploy result knows its server uses either. Browser-safe (zod only).
//
// The site's server reads and writes through the server helpers (`db`, `files`); this is the
// other way in, for the site's owners and the instance's admins (`data.read`, `data.write` in
// policy.ts), never its publishers alone.

import { z } from 'zod'

/** An index of a collection and its state: being built, answering lists, or being removed. */
export const SiteDataIndexSchema = z.object({
  fields: z.array(z.string()),
  state: z.enum(['building', 'ready', 'dropping']),
  /** when it was declared (building) or dropped (dropping) */
  since: z.string().optional(),
})
export type SiteDataIndex = z.infer<typeof SiteDataIndexSchema>

export const SiteDataCollectionSchema = z.object({
  name: z.string(),
  documents: z.number(),
  bytes: z.number(),
  indexes: z.array(SiteDataIndexSchema),
})
export type SiteDataCollection = z.infer<typeof SiteDataCollectionSchema>

/**
 * GET /api/sites/:name/data: the site's collections with their documents, bytes and indexes, its
 * files, and the quotas each is held to.
 */
export const SiteDataSummarySchema = z.object({
  name: z.string(),
  data: z.object({
    bytes: z.number(),
    quotaBytes: z.number(),
    collections: z.array(SiteDataCollectionSchema),
  }),
  files: z.object({
    files: z.number(),
    /** every file's bytes, and every upload in flight's declared size */
    bytes: z.number(),
    quotaBytes: z.number(),
    /** the largest one file may be */
    fileBytes: z.number(),
  }),
  /** the site's pages may watch its data (the `siteRealtime` capability) */
  realtime: z.boolean(),
})
export type SiteDataSummary = z.infer<typeof SiteDataSummarySchema>

/** A document as it is read: the author's fields with its id, revision and when it was written. */
export const SiteDataDocumentSchema = z.looseObject({
  id: z.string(),
  _rev: z.string(),
  _updated: z.string(),
  /** when it expires, if it was written with an expiry */
  _expires: z.string().optional(),
})
export type SiteDataDocument = z.infer<typeof SiteDataDocumentSchema>

/**
 * GET /api/sites/:name/data/collections/:collection?where=&order=&limit=&cursor=: a page of a
 * collection's documents, by id or by a declared index (`where=field=value`, repeatable).
 */
export const SiteDataDocumentsPageSchema = z.object({
  items: z.array(SiteDataDocumentSchema),
  /** pass back as `cursor` for the next page; null: no more */
  cursor: z.string().nullable(),
})
export type SiteDataDocumentsPage = z.infer<typeof SiteDataDocumentsPageSchema>

/** The most documents one page of the owner API holds, and its size when none is asked for. */
export const SITE_DATA_PAGE_MAX = 100
export const SITE_DATA_PAGE_DEFAULT = 50

export const SiteFileItemSchema = z.object({
  key: z.string(),
  size: z.number(),
  updated: z.string(),
})
export type SiteFileItem = z.infer<typeof SiteFileItemSchema>

/** GET /api/sites/:name/data/files?prefix=&limit=&cursor=: a page of files, in key order. */
export const SiteFilesPageSchema = z.object({
  items: z.array(SiteFileItemSchema),
  cursor: z.string().nullable(),
})
export type SiteFilesPage = z.infer<typeof SiteFilesPageSchema>

/** GET /api/sites/:name/data/files/link?key=: a link for one download, good for minutes. */
export const SiteFileLinkSchema = z.object({
  key: z.string(),
  url: z.string(),
  expires: z.string(),
})
export type SiteFileLink = z.infer<typeof SiteFileLinkSchema>

/** POST /api/sites/:name/data/files/upload { key, size, type }: a link for one upload. */
export const SiteFileUploadRequestSchema = z.object({
  key: z.string().min(1).max(512),
  size: z.number().int().nonnegative(),
  type: z.string().min(1).max(255),
})
export type SiteFileUploadRequest = z.infer<typeof SiteFileUploadRequestSchema>

export const SiteFileUploadLinkSchema = z.object({
  url: z.string(),
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()),
  expires: z.string(),
})
export type SiteFileUploadLink = z.infer<typeof SiteFileUploadLinkSchema>

/** The most documents one import request carries. */
export const SITE_DATA_IMPORT_MAX = 500

/** One document an import writes, replacing any with its id. */
export const SiteDataImportDocumentSchema = z.object({
  collection: z.string().min(1),
  id: z.string().min(1),
  doc: z.record(z.string(), z.unknown()),
  /** seconds until it expires, for one exported with an expiry */
  expiresIn: z.number().int().positive().optional(),
})
export type SiteDataImportDocument = z.infer<typeof SiteDataImportDocumentSchema>

/** POST /api/sites/:name/data/import { documents }: writes them, a page at a time. */
export const SiteDataImportRequestSchema = z.object({
  documents: z.array(SiteDataImportDocumentSchema).max(SITE_DATA_IMPORT_MAX),
})
export const SiteDataImportResponseSchema = z.object({ imported: z.number() })

/**
 * DELETE /api/sites/:name/data?confirm=<site name>: deletes every document and file, a batch at a
 * time. `done: false`: more is left, ask again.
 */
export const SiteDataClearResponseSchema = z.object({ done: z.boolean() })
export type SiteDataClearResponse = z.infer<typeof SiteDataClearResponseSchema>

/** `0 bytes`, `62 KB`, `8.1 MB`, `1 GB`. */
export function formatDataBytes(n: number): string {
  if (n < 1024) return `${n} byte${n === 1 ? '' : 's'}`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value)
  return `${rounded} ${units[unit]}`
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** `state`, `state (building)`, `owner, createdAt`. */
export function describeIndex(index: SiteDataIndex): string {
  const name = index.fields.join(', ')
  return index.state === 'ready' ? name : `${name} (${index.state})`
}

/**
 * The summary as `fling data <site>` prints it, a line per collection and one for the files:
 *
 *   posts      41 documents   62 KB   index: state
 *   files      12 files       8.1 MB  of 1 GB
 */
export function describeSiteData(summary: SiteDataSummary): string[] {
  const rows: [string, string, string, string][] = summary.data.collections.map(c => [
    c.name,
    plural(c.documents, 'document'),
    formatDataBytes(c.bytes),
    c.indexes.length
      ? `${c.indexes.length === 1 ? 'index' : 'indexes'}: ${c.indexes.map(describeIndex).join('; ')}`
      : '',
  ])
  rows.push([
    'files',
    plural(summary.files.files, 'file'),
    formatDataBytes(summary.files.bytes),
    `of ${formatDataBytes(summary.files.quotaBytes)}`,
  ])
  const width = (i: number) => Math.max(...rows.map(r => r[i].length))
  const lines = rows.map(r =>
    [r[0].padEnd(width(0)), r[1].padEnd(width(1)), r[2].padEnd(width(2)), r[3]]
      .join('   ')
      .trimEnd()
  )
  lines.push(
    `data: ${formatDataBytes(summary.data.bytes)} of ${formatDataBytes(summary.data.quotaBytes)}`
  )
  return lines
}

/** `data: 41 documents · files: 8.1 MB`: the site's data in a deploy result's server line. */
export function siteDataUsageLine(summary: SiteDataSummary): string {
  const documents = summary.data.collections.reduce((n, c) => n + c.documents, 0)
  return `data: ${plural(documents, 'document')} · files: ${formatDataBytes(summary.files.bytes)}`
}

/**
 * What a deploy result says about the site's data, after the server line: each index not yet
 * ready, so an agent knows a list by it may answer `index_building` for a few minutes.
 */
export function describeIndexStates(summary: SiteDataSummary): string[] {
  const lines: string[] = []
  for (const c of summary.data.collections) {
    for (const i of c.indexes) {
      if (i.state === 'building') {
        lines.push(
          `Index ${c.name} (${i.fields.join(', ')}) is building: lists by it read the whole collection until it is ready, and a large one answers index_building.`
        )
      } else if (i.state === 'dropping') {
        lines.push(`Index ${c.name} (${i.fields.join(', ')}) is being removed.`)
      }
    }
  }
  return lines
}

/** Which of the data helpers a server bundle imports from the helper module. */
export interface SiteDataUse {
  db: boolean
  files: boolean
}

/**
 * Whether a server's bundle uses its site data (`db`) or site files (`files`): read from the
 * import of the helper module, which every bundle keeps as it is. A namespace import counts as
 * both. Read from the text, not parsed, as the bundle checks are.
 */
export function siteDataUseOf(source: string, helperModule: string): SiteDataUse {
  const use = { db: false, files: false }
  const quoted = helperModule.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const re = new RegExp(`import\\s*([^;'"]*?)\\s*from\\s*["']${quoted}["']`, 'g')
  for (const m of source.matchAll(re)) {
    const clause = m[1] ?? ''
    if (/\*\s*as\s/.test(clause)) return { db: true, files: true }
    const named = clause.match(/\{([^}]*)\}/)?.[1] ?? ''
    for (const part of named.split(',')) {
      const imported = part
        .trim()
        .split(/\s+as\s+/)[0]
        ?.trim()
      if (imported === 'db') use.db = true
      if (imported === 'files') use.files = true
    }
  }
  return use
}

/**
 * A `where` condition as `fling data ls --where field=value` and the owner API's query take it:
 * the value as JSON when it reads as a number, `true`, `false`, `null` or a quoted string, else
 * the text as it is. Null when there is no `=`.
 */
export function parseWhere(text: string): [string, string | number | boolean | null] | null {
  const at = text.indexOf('=')
  if (at < 1) return null
  const field = text.slice(0, at)
  const raw = text.slice(at + 1)
  if (/^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null|".*")$/.test(raw)) {
    try {
      return [field, JSON.parse(raw) as string | number | boolean | null]
    } catch {
      // not JSON after all: the text
    }
  }
  return [field, raw]
}

/**
 * What a deploy result says when the server uses its data (`siteDataUseOf`): how much it holds
 * and any index not ready, or, for a deployer who can't read it, where its owners can.
 */
export function describeDataAfterDeploy(summary: SiteDataSummary | null, how: string): string[] {
  if (!summary) return [`Its server keeps site data: the site's owners see it with ${how}.`]
  return [siteDataUsageLine(summary), ...describeIndexStates(summary)]
}
