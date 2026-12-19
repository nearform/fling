/**
 * Suggested edits on html sites: how they are kept and what they add up to. People the site's
 * setting lets suggest (`site.suggest`, policy.ts) change a block of a page on the review page; the
 * site's owners and publishers take suggestions in with a publish, or reject them
 * (`suggestion.take`). Nothing anyone suggests reaches the site until then.
 *
 * Each target keeps its suggestions in one DocLog doc (doc-log/types.ts): the site's pages in
 * `suggest/<siteId>`, a Path's in `suggest/<siteId>/<folder>` (`suggestionsDoc`), since a Path's
 * pages go to the Path's author. Its entries (`SuggestionEntry`):
 *
 * | kind | body | who |
 * |---|---|---|
 * | `suggested` | `SuggestedBody`: the block and its new contents | its author |
 * | `dropped` | `{ id }`: the author takes theirs back | its author |
 * | `rejected` | `{ id, by }` | whoever rejected it |
 * | `taken` | `{ ids, versionId, by }`: a version took these in | whoever published it |
 *
 * What they add up to is a fold over the log (`foldSuggestions`), which is pure:
 * - The latest suggestion to a block wins: an open suggestion with the same `file` and `blockKey`
 *   is superseded. A table's suggestion (`table`) is the unit for its cells: it supersedes the open
 *   suggestions to them (`blockKey` starting `<table's key>>`), and a cell's supersedes the table's.
 * - Superseding one's own suggestion replaces it quietly. Someone else's is `replaced`: it stays,
 *   with its text, for its author to see and copy until they drop it, and is never taken in.
 * - A rejected suggestion is kept until the next version (`taken`), for that version's credit; a
 *   taken one leaves the fold, since the version's credit keeps it (`suggestionsCreditKey`).
 *
 * The log is compacted to the entries the fold still needs (`keepSuggestions`): what is open, the
 * replaced (marked so in its own entry, `replacedBy`) and what was rejected since the last version,
 * so the fold of the compacted log is the fold of the whole one.
 *
 * Checking a suggestion against the page (is its block in the file, and has the block changed since:
 * `SuggestionFiles`) and cleaning its contents (`SuggestionHtml`) are given to this module by its
 * caller, from the package that parses html; it keeps only the records and their fold.
 */
import { z } from 'zod'
import type { Blobs } from './blobs/types.ts'
import { suggestionsCreditKey } from './blobs/types.ts'
import type { Config } from './config.ts'
import type { DocLog, DocLogEntry } from './doc-log/types.ts'

/** Suggested edits are on: an instance's review, so with comments (the `suggestEdits` capability). */
export const suggestEditsOn = (config: Pick<Config, 'comments' | 'suggestions'>) =>
  config.comments && config.suggestions

/** The DocLog doc of a target's suggestions: the site's, or one of its Paths' (`folder`). */
export const suggestionsDoc = (siteId: string, folder?: string) =>
  folder === undefined ? `suggest/${siteId}` : `suggest/${siteId}/${folder}`

/** The longest path or key the entries name, in characters. */
const KEY_MAX = 1024

/**
 * One level of a block's place in its file, from `<body>` down: the element's tag and its position
 * among its parent's element children.
 */
export const ChainStepSchema = z.object({
  tag: z.string().min(1).max(64),
  index: z.number().int().min(0),
})
export type ChainStep = z.infer<typeof ChainStepSchema>

/** A `suggested` entry's body. */
export const SuggestedBodySchema = z.object({
  /** the suggestion's id, made by the core when it is first made */
  id: z.string().min(1).max(64),
  /** the version's file the block is in (`notes/page.html`) */
  file: z.string().min(1).max(KEY_MAX),
  /** where the block is in the file, from `<body>` */
  chain: z.array(ChainStepSchema).max(256),
  /**
   * The block's key in its file: suggestions with the same key are to the same block. A table
   * cell's starts with its table's key and `>`.
   */
  blockKey: z.string().min(1).max(KEY_MAX),
  /** `inner`: new contents for the element; `outer`: a new element (a paragraph made a list) */
  kind: z.enum(['inner', 'outer']),
  /** a table's suggestion, holding its cells' (once a row or column is added or removed) */
  table: z.boolean(),
  /** the hash of the block's contents in the file it was suggested on: stale once that changes */
  beforeHash: z.string().min(1).max(128),
  /** the new contents, cleaned */
  after: z.string(),
  /** the block's text before and after, for lists and the version's credit */
  beforeText: z.string(),
  afterText: z.string(),
  /**
   * Set only by compaction: the suggestion was replaced by someone else's (`id`, by `by`), and is
   * kept for its author until they drop it.
   */
  replacedBy: z.object({ id: z.string(), by: z.string() }).optional(),
})
export type SuggestedBody = z.infer<typeof SuggestedBodySchema>

export const DroppedBodySchema = z.object({ id: z.string().min(1).max(64) })
export const RejectedBodySchema = z.object({ id: z.string().min(1).max(64), by: z.string() })
export const TakenBodySchema = z.object({
  ids: z.array(z.string().min(1).max(64)),
  versionId: z.string().min(1),
  by: z.string(),
})

/** An entry to append to a target's suggestions, by kind. */
export type SuggestionEntry =
  | { kind: 'suggested'; body: SuggestedBody }
  | { kind: 'dropped'; body: z.infer<typeof DroppedBodySchema> }
  | { kind: 'rejected'; body: z.infer<typeof RejectedBodySchema> }
  | { kind: 'taken'; body: z.infer<typeof TakenBodySchema> }

export type SuggestionStatus = 'open' | 'replaced' | 'rejected'

/** A suggestion as the fold has it. */
export interface Suggestion extends Omit<SuggestedBody, 'replacedBy'> {
  /** its author (the `suggested` entry's `who`) and when they made it */
  by: string
  at: string
  /** its `suggested` entry's place in the log */
  seq: number
  status: SuggestionStatus
  /** `replaced`: whose suggestion replaced it */
  replacedBy?: { id: string; by: string }
  /** `rejected`: who rejected it, and when */
  decidedBy?: string
  decidedAt?: string
}

export interface SuggestionsFold {
  /** the latest suggestion to each block, oldest first: what an author takes in or rejects */
  open: Suggestion[]
  /** suggestions someone else's replaced, shown to their authors until dropped */
  replaced: Suggestion[]
  /** suggestions rejected since the last version, for its credit */
  rejected: Suggestion[]
}

/** Whether two suggestions in one file are to the same unit: one block, or a table and its cell. */
function sameUnit(
  a: Pick<Suggestion, 'blockKey' | 'table'>,
  b: Pick<Suggestion, 'blockKey' | 'table'>
) {
  if (a.blockKey === b.blockKey) return true
  if (a.table && b.blockKey.startsWith(`${a.blockKey}>`)) return true
  return b.table && a.blockKey.startsWith(`${b.blockKey}>`)
}

/**
 * The suggestions a log adds up to, by id (`foldSuggestions` without the grouping), and the `seq`
 * of the entry that rejected each rejected one.
 */
function foldById(entries: readonly DocLogEntry[]) {
  const byId = new Map<string, Suggestion>()
  const rejectedIn = new Map<string, number>()
  for (const entry of entries) {
    switch (entry.kind) {
      case 'suggested': {
        const parsed = SuggestedBodySchema.safeParse(entry.body)
        if (!parsed.success || byId.has(parsed.data.id)) break
        const { replacedBy, ...body } = parsed.data
        const s: Suggestion = {
          ...body,
          by: entry.who,
          at: entry.at,
          seq: entry.seq,
          status: replacedBy ? 'replaced' : 'open',
          ...(replacedBy ? { replacedBy } : {}),
        }
        if (s.status === 'open') {
          for (const o of byId.values()) {
            if (o.status !== 'open' || o.file !== s.file || !sameUnit(o, s)) continue
            if (o.by === s.by) byId.delete(o.id)
            else {
              o.status = 'replaced'
              o.replacedBy = { id: s.id, by: s.by }
            }
          }
        }
        byId.set(s.id, s)
        break
      }
      case 'dropped': {
        const parsed = DroppedBodySchema.safeParse(entry.body)
        const s = parsed.success ? byId.get(parsed.data.id) : undefined
        if (s && s.by === entry.who && s.status !== 'rejected') byId.delete(s.id)
        break
      }
      case 'rejected': {
        const parsed = RejectedBodySchema.safeParse(entry.body)
        const s = parsed.success ? byId.get(parsed.data.id) : undefined
        if (s?.status === 'open' && parsed.success) {
          s.status = 'rejected'
          s.decidedBy = parsed.data.by
          s.decidedAt = entry.at
          rejectedIn.set(s.id, entry.seq)
        }
        break
      }
      case 'taken': {
        const parsed = TakenBodySchema.safeParse(entry.body)
        if (!parsed.success) break
        for (const id of parsed.data.ids) if (byId.get(id)?.status === 'open') byId.delete(id)
        // A new version: what was rejected before it is in its credit.
        for (const s of [...byId.values()]) if (s.status === 'rejected') byId.delete(s.id)
        break
      }
    }
  }
  return { byId, rejectedIn }
}

/** What a target's suggestions log adds up to (see the header). */
export function foldSuggestions(entries: readonly DocLogEntry[]): SuggestionsFold {
  const fold: SuggestionsFold = { open: [], replaced: [], rejected: [] }
  for (const s of foldById(entries).byId.values()) fold[s.status].push(s)
  for (const list of [fold.open, fold.replaced, fold.rejected]) list.sort((a, b) => a.seq - b.seq)
  return fold
}

/**
 * The entries a compaction keeps (`DocLog.compact`): each suggestion still in the fold, its
 * `suggested` entry (a replaced one's marked `replacedBy`) and, for a rejected one, the entry that
 * rejected it. Folding them gives what folding the whole log gives.
 */
export function keepSuggestions(entries: readonly DocLogEntry[]): DocLogEntry[] {
  const { byId: live, rejectedIn } = foldById(entries)
  const kept: DocLogEntry[] = []
  for (const entry of entries) {
    if (entry.kind === 'suggested') {
      const id = SuggestedBodySchema.safeParse(entry.body).data?.id
      const s = id === undefined ? undefined : live.get(id)
      if (!s || s.seq !== entry.seq) continue
      const body = entry.body as SuggestedBody
      kept.push(
        s.status === 'replaced' && s.replacedBy
          ? { ...entry, body: { ...body, replacedBy: s.replacedBy } }
          : entry
      )
    } else if (entry.kind === 'rejected') {
      const id = RejectedBodySchema.safeParse(entry.body).data?.id
      if (id !== undefined && live.has(id) && rejectedIn.get(id) === entry.seq) kept.push(entry)
    }
  }
  return kept
}

/** Append entries to a target's suggestions, as `who` at `at`; returns them as logged. */
export function appendSuggestions(
  docLog: DocLog,
  doc: string,
  who: string,
  at: string,
  entries: readonly SuggestionEntry[]
) {
  return docLog.append(
    doc,
    entries.map(e => ({ at, who, kind: e.kind, body: e.body }))
  )
}

/** A target's suggestions now: its whole log, folded. */
export async function readSuggestions(docLog: DocLog, doc: string): Promise<SuggestionsFold> {
  return foldSuggestions((await docLog.read(doc)).entries)
}

/** Compact a target's suggestions to what their fold still needs. */
export function compactSuggestions(docLog: DocLog, doc: string) {
  return docLog.compact(doc, keepSuggestions)
}

/**
 * Where a suggestion's block is in a version's files: given by the caller, from the package that
 * parses html. `null` when the file has no block at `chain` (or has no such file, or the block's
 * text differs: built by the page's script, not in the file).
 */
export interface SuggestionFiles {
  blockAt(file: string, chain: readonly ChainStep[]): Promise<{ hash: string; text: string } | null>
}

/**
 * Cleaning a suggestion's new contents to what a block may hold (no attributes beyond what the
 * block had, no scripts, handlers or styles, links only to http, https, mailto and site paths),
 * and its text: given by the caller, from the package that parses html.
 */
export interface SuggestionHtml {
  clean(html: string, opts: { kind: SuggestedBody['kind']; table: boolean }): string
  text(html: string): string
}

/**
 * Whether each open suggestion is stale: its block is no longer in the files, or has changed since
 * it was suggested on (`beforeHash`). A stale suggestion is left out of what is taken in, and kept
 * for its author to redo or drop.
 */
export async function staleSuggestions(
  open: readonly Suggestion[],
  files: SuggestionFiles
): Promise<Set<string>> {
  const stale = new Set<string>()
  await Promise.all(
    open.map(async s => {
      const block = await files.blockAt(s.file, s.chain)
      if (!block || block.hash !== s.beforeHash) stale.add(s.id)
    })
  )
  return stale
}

// --- each version's credit ---

/** A suggestion in a version's credit: who made it, what it changed, and who decided. */
export const SuggestionCreditSchema = z.object({
  id: z.string(),
  file: z.string(),
  by: z.string(),
  at: z.string(),
  beforeText: z.string(),
  afterText: z.string(),
  decidedBy: z.string(),
  decidedAt: z.string(),
})
export type SuggestionCredit = z.infer<typeof SuggestionCreditSchema>

/** The suggestions a version took in, and those rejected since the version before it. */
export const VersionSuggestionsSchema = z.object({
  took: z.array(SuggestionCreditSchema),
  rejected: z.array(SuggestionCreditSchema),
})
export type VersionSuggestions = z.infer<typeof VersionSuggestionsSchema>

/** A suggestion's credit, decided by `decidedBy` at `decidedAt` (a rejected one's own decision). */
export function creditOf(s: Suggestion, decidedBy: string, decidedAt: string): SuggestionCredit {
  return {
    id: s.id,
    file: s.file,
    by: s.by,
    at: s.at,
    beforeText: s.beforeText,
    afterText: s.afterText,
    decidedBy: s.decidedBy ?? decidedBy,
    decidedAt: s.decidedAt ?? decidedAt,
  }
}

/** A version's credit (`storageId`: the site's id, or a Path's storage id), or null for none. */
export async function readVersionSuggestions(
  blobs: Blobs,
  storageId: string,
  versionId: string
): Promise<VersionSuggestions | null> {
  const stored = await blobs.getJson<unknown>(suggestionsCreditKey(storageId, versionId))
  const parsed = VersionSuggestionsSchema.safeParse(stored)
  return parsed.success ? parsed.data : null
}

/** Keep a version's credit; nothing when it took nothing in and nothing was rejected. */
export async function writeVersionSuggestions(
  blobs: Blobs,
  storageId: string,
  versionId: string,
  credit: VersionSuggestions
) {
  if (credit.took.length === 0 && credit.rejected.length === 0) return
  await blobs.putJson(suggestionsCreditKey(storageId, versionId), credit)
}
