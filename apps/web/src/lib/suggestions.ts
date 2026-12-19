/**
 * Suggested edits on the review page and the site page (`suggestEdits` capability): what the
 * panel lists and how each card reads, what the shell lays over the page, what Publish accepted
 * takes in, what "Copy for your agent" copies, why someone can't suggest, and a version's credit
 * line. The API decides who may do what (`can`, `canDrop`, `canDecide`); this only presents it.
 */
import {
  type BridgeRefusal,
  type BridgeSuggestion,
  peerName,
  type SuggestBlocked,
  type Suggestion,
  type Version,
  type VersionSuggestionCounts,
  VersionSuggestionCountsSchema,
} from '@fling/shared'
import {
  parseTableSummary,
  type TableChangeLine,
  tableChangeLines,
  tableChanges,
} from './table-diff'
import { compactDiff, type DiffPart, wordDiff } from './word-diff'

/** The localStorage key of Show suggestions: one setting for both modes, on by default. */
export const SHOW_SUGGESTIONS_KEY = 'reviewShowSuggestions'

/** The review page's two modes. */
export type ReviewMode = 'comment' | 'suggest'

/** Which suggestions the panel lists: waiting to be taken in, stale, or both. */
export type SuggestionShow = 'waiting' | 'stale' | 'all'

export interface SuggestionFilter {
  /** the page to list, or null for every page (the default) */
  path: string | null
  show: SuggestionShow
  /** only this person's, or null */
  mine: string | null
}

const listed = (s: Suggestion, show: SuggestionShow) =>
  show === 'waiting'
    ? s.status === 'open'
    : show === 'stale'
      ? s.status === 'stale'
      : s.status === 'open' || s.status === 'stale'

/**
 * The panel's suggestions under `filter`, oldest first as they were made: the cards, and apart from
 * them the reader's own suggestions someone else's replaced (listed only for their author).
 */
export function panelSuggestions(
  list: readonly Suggestion[],
  filter: SuggestionFilter
): { cards: Suggestion[]; replaced: Suggestion[] } {
  const onPage = (s: Suggestion) => filter.path === null || s.path === filter.path
  const byTime = (a: Suggestion, b: Suggestion) => a.at.localeCompare(b.at)
  return {
    cards: list
      .filter(s => onPage(s) && listed(s, filter.show) && (!filter.mine || s.by === filter.mine))
      .sort(byTime),
    replaced: list.filter(s => onPage(s) && s.status === 'replaced').sort(byTime),
  }
}

/** How many suggestions each choice of the filter's Show lists, on the page (or every page). */
export function suggestionCounts(
  list: readonly Suggestion[],
  path: string | null
): Record<SuggestionShow, number> {
  const here = list.filter(s => path === null || s.path === path)
  return {
    waiting: here.filter(s => listed(s, 'waiting')).length,
    stale: here.filter(s => listed(s, 'stale')).length,
    all: here.filter(s => listed(s, 'all')).length,
  }
}

/** Waiting to be taken in: the count beside the Suggestions tab and in the Review toggle. */
export const waitingCount = (list: readonly Suggestion[]) =>
  list.filter(s => s.status === 'open').length

/** Who made a suggestion, as a card names them. */
export const suggesterName = (s: { by: string; byName?: string | undefined }) =>
  peerName(s.by, s.byName)

/** The suggestions the shell lays over the frame's file: those waiting, the latest last. */
export function laidFor(list: readonly Suggestion[], file: string | null): BridgeSuggestion[] {
  if (!file) return []
  return list
    .filter(s => s.file === file && s.status === 'open')
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(s => ({
      chain: s.chain,
      kind: s.kind,
      table: s.table,
      after: s.after,
      by: suggesterName(s).slice(0, 100),
    }))
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`

function shapeChange(before: [number, number], after: [number, number]): string[] {
  const out: string[] = []
  const [dr, dc] = [after[0] - before[0], after[1] - before[1]]
  if (dr) out.push(`${plural(Math.abs(dr), 'row')} ${dr > 0 ? 'added' : 'removed'}`)
  if (dc) out.push(`${plural(Math.abs(dc), 'column')} ${dc > 0 ? 'added' : 'removed'}`)
  return out
}

export interface SuggestionCard {
  /** what kind of block: a table names its change ("1 row added") before its text */
  kind: 'text' | 'list' | 'table'
  /** "1 row added", for a table whose shape changed */
  shape: string[]
  /** "3 rows × 3 columns → 4 rows × 3 columns" for a table, "List" for a list */
  kindLine: string | null
  /**
   * a table's changes row by row ("1 row added: …", "February → March"), when its summaries
   * read back as rows and cells (lib/table-diff.ts); else null and `diff` says it
   */
  table: { lines: TableChangeLine[]; more: number } | null
  diff: DiffPart[]
}

const isList = (s: Pick<Suggestion, 'kind' | 'after'>) =>
  s.kind === 'outer' || /^\s*<(ul|ol|li)\b/i.test(s.after)

/** How a suggestion's card reads: its kind, a table's change of shape, and a word diff. */
export function suggestionCard(
  s: Pick<Suggestion, 'kind' | 'table' | 'after' | 'beforeText' | 'afterText'>
): SuggestionCard {
  const before = s.table ? parseTableSummary(s.beforeText) : null
  const after = s.table ? parseTableSummary(s.afterText) : null
  if (before && after) {
    const from: [number, number] = [before.rows, before.columns]
    const to: [number, number] = [after.rows, after.columns]
    const shape = shapeChange(from, to)
    const sized = (n: [number, number]) => `${plural(n[0], 'row')} × ${plural(n[1], 'column')}`
    const rows =
      before.cells && after.cells ? tableChangeLines(tableChanges(before.cells, after.cells)) : null
    return {
      kind: 'table',
      shape,
      kindLine: shape.length ? `${sized(from)} → ${sized(to)}` : sized(to),
      table: rows && rows.lines.length > 0 ? rows : null,
      diff: compactDiff(wordDiff(before.text, after.text)),
    }
  }
  const list = isList(s)
  return {
    kind: list ? 'list' : 'text',
    shape: [],
    kindLine: list ? 'List' : null,
    table: null,
    diff: compactDiff(wordDiff(s.beforeText, s.afterText)),
  }
}

/**
 * The ids Publish accepted takes in: the waiting suggestions the reader decides on, less those
 * they unticked. Stale ones never go: their block changed since.
 */
export const acceptedIds = (list: readonly Suggestion[], unticked: ReadonlySet<string>) =>
  list.filter(s => s.status === 'open' && s.canDecide && !unticked.has(s.id)).map(s => s.id)

/**
 * What "Copy for your agent" copies: how to take the suggestions in from the site's source, so a
 * site an agent builds keeps them in its next publish.
 */
export function agentInstructions(name: string, waiting: number): string {
  const these =
    waiting === 1
      ? 'the suggestion it lists'
      : `the ${waiting > 1 ? `${waiting} ` : ''}suggestions it lists`
  return (
    `Take in the suggested edits on ${name}: pull it with its suggestions (fling_pull, or ` +
    `\`fling pull ${name}\`), check ${these} against your source, apply them ` +
    `there too, then deploy on that base. Reject any you disagree with using ` +
    `fling_suggestion_reject.`
  )
}

/** Why the reader can't suggest, for the disabled Suggest switch. */
export function blockedReason(blocked: SuggestBlocked | undefined): {
  title: string
  detail: string
} {
  switch (blocked) {
    case 'not_chosen':
      return {
        title: 'You aren’t one of the people chosen to suggest edits.',
        detail: 'The site’s owners choose who can, in its Access settings.',
      }
    case 'sign_in':
      return { title: 'Sign in to suggest edits.', detail: 'Guests can comment, but not suggest.' }
    case 'feature_off':
      return { title: 'Suggested edits are off on this instance.', detail: '' }
    default:
      return {
        title: 'Nobody can suggest edits to this site yet.',
        detail:
          'An owner chooses who can in the site’s Access settings, or asks their agent: “let Ana suggest edits”.',
      }
  }
}

/** The reasons a block is refused that come from the page's script, not from its markup. */
const SCRIPTED = /script/i

/**
 * The panel's footnote on the page's blocks, or null before the shell has analysed it:
 * "23 blocks on this page take suggestions; 1 is drawn by the page's script and can't." With
 * none taking suggestions, the page is built by script (a single-page app) or isn't HTML.
 */
export function analysisNote(a: {
  editable: number
  refused: readonly BridgeRefusal[]
  problem?: string | undefined
}): { text: string; why: boolean; nothing: boolean } {
  if (a.problem) return { text: a.problem, why: false, nothing: true }
  const scripted = a.refused.filter(r => SCRIPTED.test(r.reason)).reduce((n, r) => n + r.count, 0)
  if (a.editable === 0) {
    return {
      text: scripted
        ? 'Nothing on this page takes suggestions: its script builds what it shows. To change it, change its source, with your agent.'
        : 'Nothing on this page takes suggestions: it has no text, lists or tables to change.',
      why: scripted > 0,
      nothing: true,
    }
  }
  const take = `${plural(a.editable, 'block')} on this page ${a.editable === 1 ? 'takes' : 'take'} suggestions`
  const cant = scripted
    ? `; ${scripted} ${scripted === 1 ? 'is' : 'are'} drawn by the page’s script and can’t.`
    : '.'
  return { text: `${take}${cant}`, why: scripted > 0, nothing: false }
}

/** Why some blocks can't take suggestions, for the footnote's "Why?". */
export const SCRIPTED_WHY =
  'A suggestion changes the page’s file, so only what the file holds can take one. Whatever the page’s script draws or changes after it loads isn’t in the file: change it in its source, with your agent.'

/** "Ana", "Ana and Ben", "Ana, Ben and Cy", "Ana, Ben and 3 others". */
export function namesList(names: readonly string[]): string {
  const unique = [...new Set(names)]
  if (unique.length <= 1) return unique[0] ?? ''
  if (unique.length <= 3) return `${unique.slice(0, -1).join(', ')} and ${unique.at(-1)}`
  return `${unique.slice(0, 2).join(', ')} and ${unique.length - 2} others`
}

/** A version's suggestion counts, when the server reports them. */
export function versionCredit(v: Version): VersionSuggestionCounts | null {
  const parsed = VersionSuggestionCountsSchema.safeParse(
    (v as { suggestions?: unknown }).suggestions
  )
  return parsed.success && parsed.data.took + parsed.data.rejected > 0 ? parsed.data : null
}

/** A version's history line: "took in 4 suggestions by Ana and Ben, 1 rejected". */
export function creditLine(counts: VersionSuggestionCounts, nameOf = (email: string) => email) {
  const rejected = counts.rejected ? `${counts.rejected} rejected` : ''
  if (!counts.took) return `${plural(counts.rejected, 'suggestion')} rejected`
  const by = counts.by.length ? ` by ${namesList(counts.by.map(nameOf))}` : ''
  return `took in ${plural(counts.took, 'suggestion')}${by}${rejected ? `, ${rejected}` : ''}`
}
