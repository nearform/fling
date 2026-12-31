/**
 * Suggested edits on html sites: how they are kept and what they add up to. People the site's
 * setting lets suggest (`site.suggest`, policy.ts) change a block of a page on the review page; the
 * site's owners and publishers take suggestions in with a publish, or reject them
 * (`suggestion.take`). Nothing anyone suggests reaches the site until then.
 *
 * Each target (target.ts: the site, or one of its Paths) keeps its suggestions in one DocLog doc
 * (doc-log/types.ts), `suggest/<storage>` (`suggestionsDoc`): named by the target's storage id, so
 * a new Path made at a folder an old one had starts with none, and dropped with the target's files
 * when it is deleted for good (deletion.ts). A Path's pages go to the Path's owners and publishers.
 * Its entries (`SuggestionEntry`):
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
 * so the fold of the compacted log is the fold of the whole one. That happens when a version takes
 * suggestions in, and when a new suggestion finds the log holding much more than its fold needs
 * (suggestion-service.ts), so suggesting the same block again and again doesn't grow it.
 *
 * A block is named as @fling/doc names it (`Chain`: `[tag, n]` at each level from `<body>`, n
 * counting same-tag siblings from 1), and checked against a file with its `isStale`.
 * suggestion-service.ts makes, lists, takes in and rejects suggestions over these records.
 */
import { type Chain, isStale } from '@fling/doc/html'
import {
  pathForFile,
  SuggestionChainSchema,
  type SuggestionCredit,
  siteObjectKey,
  type VersionSuggestionCounts,
  type VersionSuggestions,
  VersionSuggestionsSchema,
} from '@fling/shared'
import { z } from 'zod'
import type { Blobs } from './blobs/types.ts'
import { suggestionsCreditKey } from './blobs/types.ts'
import type { Config } from './config.ts'
import type { DocLog, DocLogEntry, DocLogRead } from './doc-log/types.ts'
import { publishQuietly } from './live.ts'
import type { Acting } from './notifications/notify.ts'
import type { Target } from './target.ts'
import type { Deps } from './types.ts'
import { emitWebhook } from './webhooks/emit.ts'

/** Suggested edits are on: an instance's review, so with comments (the `suggestEdits` capability). */
export const suggestEditsOn = (config: Pick<Config, 'comments' | 'suggestions'>) =>
  config.comments && config.suggestions

/** The DocLog doc of a target's suggestions, by its storage id (`Target.storage`). */
export const suggestionsDoc = (storage: string) => `suggest/${storage}`

/** The longest path or key the entries name, in characters. */
const KEY_MAX = 1024

/** A `suggested` entry's body. */
export const SuggestedBodySchema = z.object({
  /** the suggestion's id, made by the core when it is first made */
  id: z.string().min(1).max(64),
  /** the file the block is in, by its path in the site (`notes/index.html`, a Path's included) */
  file: z.string().min(1).max(KEY_MAX),
  /** where the block is in the file, from `<body>` (@fling/doc's `Chain`) */
  chain: SuggestionChainSchema,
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

/**
 * Append entries to a target's suggestions, as `who` at `at`; returns them as logged. With
 * `ifLast`, only if nothing was appended since the read that gave it (`DocLog.append`).
 */
export function appendSuggestions(
  docLog: DocLog,
  doc: string,
  who: string,
  at: string,
  entries: readonly SuggestionEntry[],
  opts: { ifLast?: number } = {}
) {
  return docLog.append(
    doc,
    entries.map(e => ({ at, who, kind: e.kind, body: e.body })),
    opts
  )
}

/** A target's suggestions now: its whole log, folded. */
export async function readSuggestions(docLog: DocLog, doc: string): Promise<SuggestionsFold> {
  return foldSuggestions((await docLog.read(doc)).entries)
}

const utf8 = new TextEncoder()

/** What an entry's body weighs in the log, in bytes of UTF-8 of its JSON. */
export const entryBytes = (body: unknown) => utf8.encode(JSON.stringify(body ?? null)).length

/** A target's suggestions log as read, for a change that first checks what it holds. */
export interface SuggestionsLog {
  fold: SuggestionsFold
  /** the read's `last`: what an append `ifLast` that relies on this read passes */
  last: number
  /** what the entries the fold needs weigh (`keepSuggestions`), in bytes */
  bytes: number
  /** what the log holds beyond those: entries, and their bytes. Compaction drops it */
  waste: { entries: number; bytes: number }
}

/** A target's suggestions now, with what its log holds (`SuggestionsLog`). */
export async function readSuggestionsLog(docLog: DocLog, doc: string): Promise<SuggestionsLog> {
  const read: DocLogRead = await docLog.read(doc)
  const kept = keepSuggestions(read.entries)
  const total = read.entries.reduce((n, e) => n + entryBytes(e.body), 0)
  const bytes = kept.reduce((n, e) => n + entryBytes(e.body), 0)
  return {
    fold: foldSuggestions(read.entries),
    last: read.last,
    bytes,
    waste: { entries: read.entries.length - kept.length, bytes: Math.max(0, total - bytes) },
  }
}

/**
 * The open suggestions of `by`'s that a new one of theirs to `s`'s unit replaces quietly (the
 * fold's rule: one's own earlier suggestion to the same block, or to a table and its cells).
 */
export function ownReplaced(
  fold: SuggestionsFold,
  s: Pick<Suggestion, 'file' | 'blockKey' | 'table'>,
  by: string
): Suggestion[] {
  return fold.open.filter(o => o.by === by && o.file === s.file && sameUnit(o, s))
}

/** Compact a target's suggestions to what their fold still needs. */
export function compactSuggestions(docLog: DocLog, doc: string) {
  return docLog.compact(doc, keepSuggestions)
}

/**
 * Whether each open suggestion is stale: its block is no longer in the files, or has changed since
 * it was suggested on (`beforeHash`). A stale suggestion is left out of what is taken in, and kept
 * for its author to redo or drop.
 */
export async function staleSuggestions(
  open: readonly Suggestion[],
  /** a file's source as the version has it, null when it has no such file */
  source: (file: string) => Promise<string | null>
): Promise<Set<string>> {
  const stale = new Set<string>()
  await Promise.all(
    open.map(async s => {
      const text = await source(s.file)
      if (text === null || (await isStale(text, { ...s, chain: s.chain as Chain }))) stale.add(s.id)
    })
  )
  return stale
}

// --- each version's credit ---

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

// --- taking suggestions in ---

/**
 * A version's files as text, by their path in the site (`prefix`: a Path's `<folder>/`), each read
 * once: what `staleSuggestions` checks suggestions against. Null for a file the version doesn't
 * have.
 */
export function versionSource(
  blobs: Blobs,
  storage: string,
  versionId: string | null,
  prefix = ''
): (file: string) => Promise<string | null> {
  const read = new Map<string, Promise<string | null>>()
  return file => {
    if (versionId === null || !file.startsWith(prefix)) return Promise.resolve(null)
    let text = read.get(file)
    if (!text) {
      text = blobs
        .get(siteObjectKey(storage, versionId, file.slice(prefix.length)))
        .then(bytes => (bytes ? new TextDecoder().decode(bytes) : null))
      read.set(file, text)
    }
    return text
  }
}

/** What a new version of a target takes in (`planTakeIn`), recorded once it is live. */
export interface TakeIn {
  /** the suggestions asked for that are still open and fit the version it is published on */
  took: Suggestion[]
  /** rejected since the version before, for the credit */
  rejected: Suggestion[]
  /** the ids asked for that aren't taken in: no longer open, or their block changed */
  skipped: string[]
}

/**
 * What a publish to a target (`storage`, its pages under `prefix`) takes in: of `ids`, those still
 * open whose block is as it was in `base`, the version the publish replaces; and what was rejected
 * since then.
 */
export async function planTakeIn(
  deps: Pick<Deps, 'docLog' | 'blobs'>,
  storage: string,
  prefix: string,
  base: string | null,
  ids: readonly string[]
): Promise<TakeIn> {
  const fold = await readSuggestions(deps.docLog, suggestionsDoc(storage))
  const open = new Map(fold.open.map(s => [s.id, s]))
  const asked = [...new Set(ids)]
  const candidates = asked.flatMap(id => open.get(id) ?? [])
  const stale = await staleSuggestions(candidates, versionSource(deps.blobs, storage, base, prefix))
  const took = candidates.filter(s => !stale.has(s.id))
  const taken = new Set(took.map(s => s.id))
  return { took, rejected: fold.rejected, skipped: asked.filter(id => !taken.has(id)) }
}

/** A version's counts for the history line, or undefined when it has nothing to credit. */
export function takeInCounts(plan: TakeIn): VersionSuggestionCounts | undefined {
  if (plan.took.length === 0 && plan.rejected.length === 0) return undefined
  return {
    took: plan.took.length,
    rejected: plan.rejected.length,
    by: [...new Set(plan.took.map(s => s.by))],
  }
}

/**
 * Once `versionId` is live on `target`: its credit (`writeVersionSuggestions`), a `taken` entry
 * that closes what it took in and starts the next version's rejected afresh, and the log
 * compacted. The site's live room hears of it, and its webhooks of each suggestion taken in
 * (`suggestion.taken`). Nothing when it has nothing to credit.
 */
export async function recordTakeIn(
  deps: Deps,
  target: Target,
  versionId: string,
  plan: TakeIn,
  by: string,
  acting: Acting = {}
) {
  if (!takeInCounts(plan)) return
  const { site, storage } = target
  const at = deps.clock.now().toISOString()
  await writeVersionSuggestions(deps.blobs, storage, versionId, {
    took: plan.took.map(s => creditOf(s, by, at)),
    rejected: plan.rejected.map(s => creditOf(s, by, at)),
  })
  const doc = suggestionsDoc(storage)
  await appendSuggestions(deps.docLog, doc, by, at, [
    { kind: 'taken', body: { ids: plan.took.map(s => s.id), versionId, by } },
  ])
  await compactSuggestions(deps.docLog, doc)
  await suggestionsChanged(deps, site.id)
  for (const s of plan.took) {
    await emitWebhook(
      deps,
      site,
      {
        type: 'suggestion.taken',
        cause: `${site.id}:${s.id}:${versionId}`,
        actor: by,
        place: { target, page: pathForFile(s.file) },
        data: { suggestionId: s.id, author: s.by, file: s.file, block: s.blockKey, versionId },
      },
      acting
    )
  }
}

/** Tell the site's live room its suggestions changed, so open review pages refetch them. */
export const suggestionsChanged = (deps: Deps, siteId: string) =>
  publishQuietly(deps, siteId, { type: 'suggestions' })
