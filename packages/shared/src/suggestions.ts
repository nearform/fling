// Suggested edits on a site: the API contract (`/api/sites/:name/suggestions`) every client reads.
// Browser-safe (zod only).
//
// A suggestion changes one block of one file of the version being served: its contents (`inner`),
// or the whole element when a paragraph becomes a list (`outer`). Once someone adds or removes a
// table's row or column, the table is the block and its suggestion holds its cells' (`table`). A
// block is named by its chain from `<body>`: the tag and the position among same-tag siblings
// (1-based) at each level, as @fling/doc's `Chain` has it. The latest suggestion to a block wins.
// Suggestions reach the site only when an owner or publisher takes them in: by pulling them and
// deploying on that base, or with Publish accepted on the review page. Until then the site serves
// the published files.

import { z } from 'zod'

/** One level of a block's place in its file: [tag, position among same-tag siblings, from 1]. */
export const SuggestionStepSchema = z.tuple([
  z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .max(64),
  z.number().int().min(1),
])
export const SuggestionChainSchema = z.array(SuggestionStepSchema).min(1).max(64)
export type SuggestionChain = z.infer<typeof SuggestionChainSchema>

/** What the review shell sends when someone suggests a change to a block. */
export const CreateSuggestionRequestSchema = z.object({
  /** the version's file the block is in (`notes/index.html`), as the manifest maps the page */
  file: z.string().min(1).max(1024),
  chain: SuggestionChainSchema,
  kind: z.enum(['inner', 'outer']),
  table: z.boolean().default(false),
  /** SHA-256 (hex) of the block's bytes in the published file, as @fling/doc's `hash` gives it */
  beforeHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** the new contents (or element, for `outer`), cleaned in the browser; the core cleans it again */
  after: z.string().max(64 * 1024),
  /** the version the shell read the file from; a suggestion on an older one is refused as stale */
  versionId: z.string().min(1).max(128),
})
export type CreateSuggestionRequest = z.input<typeof CreateSuggestionRequestSchema>

export const SuggestionStatusSchema = z.enum(['open', 'stale', 'replaced', 'rejected'])
export type SuggestionStatus = z.infer<typeof SuggestionStatusSchema>

/** A suggestion as clients see it. */
export const SuggestionSchema = z.object({
  id: z.string(),
  file: z.string(),
  /** the page it is on, as the review page names pages (`/notes/`) */
  path: z.string(),
  /** a Path's folder, when the file belongs to a Path */
  pathFolder: z.string().optional(),
  chain: SuggestionChainSchema,
  /** the block's key in its file (`@fling/doc`'s `chainKey`) */
  blockKey: z.string(),
  kind: z.enum(['inner', 'outer']),
  table: z.boolean(),
  beforeHash: z.string(),
  after: z.string(),
  /** plain-text summaries of the block before and after, for the panel and the CLI */
  beforeText: z.string(),
  afterText: z.string(),
  /** its author, their display name when known, and when they made it */
  by: z.string(),
  byName: z.string().optional(),
  at: z.string(),
  /**
   * `open`: waiting to be taken in; `stale`: the block changed in a later version, so it is left out
   * and kept for its author to redo or drop; `replaced`: someone else's suggestion to the same block
   * came later (listed only for its author); `rejected`: rejected since the last version.
   */
  status: SuggestionStatusSchema,
  replacedBy: z.object({ id: z.string(), by: z.string() }).optional(),
  decidedBy: z.string().optional(),
  /** what this reader may do with it */
  canDrop: z.boolean(),
  canDecide: z.boolean(),
})
export type Suggestion = z.infer<typeof SuggestionSchema>

/** Why someone can't suggest, for the disabled Suggest switch. */
export const SuggestBlockedSchema = z.enum(['off', 'not_chosen', 'sign_in', 'feature_off'])
export type SuggestBlocked = z.infer<typeof SuggestBlockedSchema>

/** `GET /api/sites/:name/suggestions[?path=<folder>]` */
export const SuggestionListSchema = z.object({
  site: z.object({ name: z.string(), url: z.string() }),
  /** the version being served, which suggestions are checked against */
  versionId: z.string().nullable(),
  /**
   * The version each target listed is serving: the site's (no `pathFolder`) and each live Path's.
   * A suggestion is made on, and published from, its own target's version.
   */
  targets: z
    .array(z.object({ pathFolder: z.string().optional(), versionId: z.string().nullable() }))
    .default([]),
  can: z.object({
    /** may make suggestions */
    suggest: z.boolean(),
    /** may accept, reject and publish them (owners and publishers) */
    take: z.boolean(),
  }),
  /** set when `can.suggest` is false */
  blocked: SuggestBlockedSchema.optional(),
  /** empty for people who can neither suggest nor take suggestions in */
  suggestions: z.array(SuggestionSchema),
})
export type SuggestionList = z.infer<typeof SuggestionListSchema>

/** `POST /api/sites/:name/suggestions/publish`: makes a version with these suggestions taken in. */
export const PublishSuggestionsRequestSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(500),
  /** the version they were reviewed on; a different live version is `base_changed` */
  base: z.string().min(1).max(128),
})
export type PublishSuggestionsRequest = z.infer<typeof PublishSuggestionsRequestSchema>

export const PublishSuggestionsResponseSchema = z.object({
  versionId: z.string(),
  url: z.string(),
  /** taken in, and left out because their block changed */
  took: z.array(z.string()),
  stale: z.array(z.string()),
})
export type PublishSuggestionsResponse = z.infer<typeof PublishSuggestionsResponseSchema>

/** A suggestion in a version's credit: who made it, what it changed and who decided. */
export const SuggestionCreditSchema = z.object({
  id: z.string(),
  file: z.string(),
  by: z.string(),
  byName: z.string().optional(),
  at: z.string(),
  beforeText: z.string(),
  afterText: z.string(),
  decidedBy: z.string(),
  decidedAt: z.string(),
})
export type SuggestionCredit = z.infer<typeof SuggestionCreditSchema>

/** `GET /api/sites/:name/versions/:versionId/suggestions` */
export const VersionSuggestionsSchema = z.object({
  took: z.array(SuggestionCreditSchema),
  rejected: z.array(SuggestionCreditSchema),
})
export type VersionSuggestions = z.infer<typeof VersionSuggestionsSchema>

/** The counts a version carries for the history line ("took in 4 suggestions by Ana, 1 rejected"). */
export const VersionSuggestionCountsSchema = z.object({
  took: z.number().int().min(0),
  rejected: z.number().int().min(0),
  /** who made the suggestions it took in, by email */
  by: z.array(z.string()),
})
export type VersionSuggestionCounts = z.infer<typeof VersionSuggestionCountsSchema>

/**
 * The file a page of the version comes from, as the sites router serves it (`routeSiteRequest`):
 * a folder's page is its `index.html`, a path with an extension is that file. Null for a path the
 * router would redirect (no extension, no trailing slash) or that isn't an HTML file. `path` is
 * the review page's page path (`normalizeCommentPath`), never URL-encoded twice.
 */
export function fileForPath(path: string): string | null {
  let p = path.split(/[?#]/, 1)[0] ?? ''
  try {
    p = decodeURIComponent(p)
  } catch (_e) {
    return null
  }
  if (!p.startsWith('/')) return null
  if (p.endsWith('/')) p += 'index.html'
  else if (!p.slice(p.lastIndexOf('/') + 1).includes('.')) return null
  const file = p.slice(1)
  return /\.html?$/i.test(file) ? file : null
}

/** The page path a version's file is served at: `notes/index.html` is `/notes/`. */
export function pathForFile(file: string): string {
  const p = `/${file}`
  return /(^|\/)index\.html$/i.test(p) ? p.replace(/index\.html$/i, '') : p
}

/** Why someone can't suggest, in words (`SuggestBlocked`). */
export const SUGGEST_BLOCKED_TEXT: Record<SuggestBlocked, string> = {
  off: 'nobody can suggest edits to it (its owners choose who can, in Access)',
  not_chosen: "you aren't one of the people its owners chose to suggest edits",
  sign_in: 'sign in to suggest edits',
  feature_off: 'this Fling has suggested edits turned off',
}

const clip = (text: string, max = 120) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/**
 * A site's suggestions in words, for `fling suggestions` and both MCP servers: how many wait (and
 * how many are stale), then one line each with its id, status, page, author and change.
 */
export function describeSuggestions(list: SuggestionList, opts: { reviewUrl?: string } = {}) {
  const lines: string[] = []
  const { suggestions: all, site } = list
  if (!list.can.suggest && !list.can.take) {
    lines.push(
      `You can't see suggestions on ${site.name}: ${SUGGEST_BLOCKED_TEXT[list.blocked ?? 'off']}.`
    )
  } else {
    const waiting = all.filter(s => s.status === 'open' || s.status === 'stale')
    const stale = waiting.filter(s => s.status === 'stale').length
    lines.push(
      waiting.length === 0
        ? `No suggestions waiting on ${site.name}.`
        : `${waiting.length} suggestion${waiting.length === 1 ? '' : 's'} waiting on ${site.name}${stale ? ` (${stale} stale: the block changed since, so ${stale === 1 ? 'it is' : 'they are'} left out)` : ''}:`
    )
    for (const s of all) {
      const who = s.byName ? `${s.byName} <${s.by}>` : s.by
      const decided = s.status === 'rejected' && s.decidedBy ? ` by ${s.decidedBy}` : ''
      lines.push(
        `- ${s.id} [${s.status}${decided}] ${s.path} by ${who}: "${clip(s.beforeText)}" → "${clip(s.afterText)}"`
      )
    }
  }
  if (opts.reviewUrl) lines.push(`Review page: ${opts.reviewUrl}`)
  return lines.join('\n')
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cy": the people who made `suggestions`, each once. */
function namesIn(suggestions: readonly Pick<Suggestion, 'by' | 'byName'>[]): string {
  const names = [...new Set(suggestions.map(s => s.byName || s.by.split('@')[0] || s.by))]
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/**
 * What a pull took in, for `fling pull` and `fling_pull`: "Took in 3 suggestions by Ana (1 stale,
 * left out)", or null when there were none either way.
 */
export function describeTakenIn(
  took: readonly Pick<Suggestion, 'by' | 'byName'>[],
  stale: number
): string | null {
  if (took.length === 0 && stale === 0) return null
  const left = stale ? ` (${stale} stale, left out)` : ''
  if (took.length === 0) return `Took in no suggestions${left}`
  return `Took in ${took.length} suggestion${took.length === 1 ? '' : 's'} by ${namesIn(took)}${left}`
}

/**
 * What a deploy took in of the suggestions its pull spliced (DeployRequest.suggestions), for the CLI
 * and the local MCP server: "Took in 2 suggestions (1 skipped: …)".
 */
export function describeDeployTakeIn(result: {
  took: readonly string[]
  skipped: readonly string[]
}) {
  const n = result.took.length
  const skipped = result.skipped.length
  return `Took in ${n} suggestion${n === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped: rejected or dropped since the pull, or the block changed; their changes are in this version all the same)` : ''}`
}

/**
 * The target a page's file belongs to: a live Path's when the file's first folder is one, else the
 * site's (`pathFolder` absent), with the version it is serving. Null when the list names neither.
 */
export function targetForFile(
  list: Pick<SuggestionList, 'targets' | 'versionId'>,
  file: string
): { pathFolder?: string; versionId: string | null } | null {
  // a server that names no targets serves every page from the site's version
  if (list.targets.length === 0) return { versionId: list.versionId }
  const slash = file.indexOf('/')
  const folder = slash === -1 ? null : file.slice(0, slash)
  const path = folder === null ? undefined : list.targets.find(t => t.pathFolder === folder)
  return path ?? list.targets.find(t => t.pathFolder === undefined) ?? null
}
