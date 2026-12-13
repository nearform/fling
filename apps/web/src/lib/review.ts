/**
 * Review mode, the parts that need no React: the review page's URL, the page the frame is asked
 * for, which threads a page shows and which pins the review shell draws. The shell (on the site's
 * origin) reports where the frame is; these turn that into what the page shows.
 */
import {
  type BridgePin,
  type Comment,
  type CommentAnchor,
  type CommentList,
  type CommentReaction,
  type CommentThread,
  MENTIONS_MAX,
  mentionParts,
  mentionsIn,
  normalizeCommentPath,
  peerName,
  REACTIONS,
  type SitePerson,
} from '@fling/shared'

/** The app route of a site's review page. */
export function reviewHref(name: string, path?: string): string {
  const base = `/review/${encodeURIComponent(name)}`
  return path && path !== '/' ? `${base}?path=${encodeURIComponent(path)}` : base
}

/** The page path from the `?path=` of a review URL (anything unusable → the home page). */
export function reviewPath(raw: string | null): string {
  return normalizeCommentPath(raw) ?? '/'
}

/** The URL of a page of the site on its own (the "Open" link): `target` may carry a hash. */
export function frameUrl(siteUrl: string, target: string): string {
  return new URL(target.replace(/^\/+/, ''), siteUrl).toString()
}

/** Where the frame is: a comment path (normalised) and the fragment, '' or `#…`. */
export interface FrameLocation {
  path: string
  hash: string
}

/**
 * The page a `?path=` (or the path bar) asks for: its comment path, plus its `#…` fragment so a
 * hash-routed single-page app reopens on the same view. Anything unusable is the home page.
 */
export function reviewTarget(raw: string | null): FrameLocation {
  const value = (raw ?? '').trim()
  const i = value.indexOf('#')
  const hash = i >= 0 ? value.slice(i, i + 1024) : ''
  return { path: reviewPath(i >= 0 ? value.slice(0, i) : value), hash: hash === '#' ? '' : hash }
}

/** A location as the path bar and `?path=` show it. */
export const targetString = (loc: FrameLocation) => `${loc.path}${loc.hash}`

/** Which threads the panel lists, by state: `open` (the default), `resolved` or `all`. */
export type ThreadStatus = 'open' | 'resolved' | 'all'

/** How the panel orders threads: as they sit on the page, newest first, or unread first. */
export type ThreadSort = 'page' | 'newest' | 'unread'

/**
 * The Filter menu's choices. `mine` is the reviewer's email when only their threads show;
 * `mentions` is it when only threads that mention them show.
 */
export interface ThreadFilter {
  status: ThreadStatus
  mine: string | null
  mentions?: string | null
}

/**
 * When a comment's text was last edited; null when it never was. A response's `updatedAt` is when
 * it was answered again, which is no edit.
 */
export const editedAt = (c: Comment): string | null => (c.response ? null : (c.updatedAt ?? null))

/** The list with comment `id`'s pin at `anchor`: what the page shows before the server answers. */
export function withPinAt(list: CommentList, id: string, anchor: CommentAnchor): CommentList {
  return { ...list, comments: list.comments.map(c => (c.id === id ? { ...c, anchor } : c)) }
}

/**
 * The list with `me`'s reaction `emoji` on comment `id` added (`on`) or taken back, as the server
 * will have it: what the panel shows before the server answers. Unchanged when it already is so.
 */
export function withReaction(
  list: CommentList,
  id: string,
  emoji: string,
  me: string,
  on: boolean
): CommentList {
  const rank = (e: string) => {
    const i = (REACTIONS as readonly string[]).indexOf(e)
    return i === -1 ? REACTIONS.length : i
  }
  const toggle = (reactions: readonly CommentReaction[]): CommentReaction[] => {
    const at = reactions.find(r => r.emoji === emoji)
    if (on === (at?.mine ?? false)) return [...reactions]
    if (!on && at) {
      const by = at.by.filter(b => b !== me)
      return reactions
        .map(r => (r === at ? { ...r, count: r.count - 1, mine: false, by } : r))
        .filter(r => r.count > 0)
    }
    if (at)
      return reactions.map(r =>
        r === at ? { ...r, count: r.count + 1, mine: true, by: [...r.by, me] } : r
      )
    return [...reactions, { emoji, count: 1, mine: true, by: [me] }].sort(
      (a, b) => rank(a.emoji) - rank(b.emoji)
    )
  }
  return {
    ...list,
    comments: list.comments.map(c =>
      c.id === id ? { ...c, reactions: toggle(c.reactions ?? []) } : c
    ),
  }
}

/** Who reacted, for a reaction's tooltip: "You, ana@example.com and bob@example.com reacted with 👍". */
export function reactionTitle(r: CommentReaction, me?: string | null): string {
  const own = me?.toLowerCase()
  const names = [
    ...(r.mine ? ['You'] : []),
    ...r.by.filter(b => !(r.mine && b.toLowerCase() === own)),
  ]
  const more = r.count - names.length
  if (more > 0) names.push(`${more} more`)
  const who =
    names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  return `${who} reacted with ${r.emoji}`
}

/** A page note: a thread on a page with no pin, about the page as a whole. */
export const isPageNote = (t: CommentThread) => t.comment.anchor === null

/** Whether `email` started the thread or replied in it. */
export function involves(t: CommentThread, email: string): boolean {
  const by = (c: Comment) => c.author.kind === 'user' && c.author.email === email
  return by(t.comment) || t.replies.some(by)
}

/** Whether the thread's first comment or a reply mentions `email`. */
export function mentions(t: CommentThread, email: string): boolean {
  const target = email.toLowerCase()
  return [t.comment, ...t.replies].some(c => !c.response && mentionsIn(c.body).includes(target))
}

/** Whether a thread passes the Filter menu's status, "Only mine" and "Mentions me". */
export function threadMatches(t: CommentThread, filter: ThreadFilter): boolean {
  const resolved = t.comment.resolvedAt !== null
  if (filter.status === 'open' && resolved) return false
  if (filter.status === 'resolved' && !resolved) return false
  if (filter.mentions && !mentions(t, filter.mentions)) return false
  return filter.mine === null || involves(t, filter.mine)
}

/**
 * The mention being typed at the caret: an `@` at the start or after a space or bracket, and what
 * follows it up to the caret (no space). `start` is where the `@` is. Null when there is none.
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const m = /(^|[\s(["'])@([^\s@]*(?:@[^\s@]*)?)$/.exec(before)
  if (!m) return null
  const start = caret - (m[2] as string).length - 1
  return { start, query: m[2] as string }
}

/**
 * The text with the mention being typed (from `start`, through the rest of its word) replaced by
 * `@<label> ` (an address, or a name the field shows), and where the caret goes after it.
 */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  label: string
): { text: string; caret: number } {
  const rest = text.slice(caret)
  const tail = /^\S*/.exec(rest)?.[0].length ?? 0
  const after = rest.slice(tail)
  const inserted = `@${label}${after.startsWith(' ') ? '' : ' '}`
  return {
    text: `${text.slice(0, start)}${inserted}${after}`,
    caret: start + inserted.length + (after.startsWith(' ') ? 1 : 0),
  }
}

/**
 * A comment field shows a mention as `@<name>` while the text it sends, and the comment stores,
 * keeps `@<email>` (`mentionsIn`). `MentionNames` is what the field remembers: which address each
 * name it put in stands for. A name is put in only when nothing else in the field already reads
 * `@<that name>`, so two people with one name never share it: the second keeps the address.
 */
export type MentionNames = ReadonlyMap<string, string>

/**
 * The mentioned addresses whose reach the panel asks the server about (`GET …/people?check=`), so
 * that a mention which reached no one doesn't show as a chip: those in comments (not responses,
 * whose text the server writes), less the reader and the people the list names (`CommentList.names`),
 * sorted, at most MENTIONS_MAX.
 */
export function mentionsToCheck(
  comments: readonly Comment[],
  names: Readonly<Record<string, string>> | undefined,
  me?: string | null
): string[] {
  const own = me?.toLowerCase()
  const all = new Set(comments.filter(c => !c.response).flatMap(c => mentionsIn(c.body)))
  return [...all]
    .filter(e => e !== own && !names?.[e])
    .sort()
    .slice(0, MENTIONS_MAX)
}

/** The name a mention of `email` shows: the profile name, else the address's local part. */
export function mentionName(email: string, name?: string | null): string {
  const shown = peerName(email, name).replace(/\s+/g, ' ').trim()
  return shown && !shown.includes('@') ? shown : peerName(email)
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `@<name>` for any of `names`, the longest first (so "Ana Silva" wins over "Ana"), standing alone as
 * a mention does: not inside a word or an address, and not running on into one.
 */
function namesPattern(names: Iterable<string>): RegExp | null {
  const list = [...names].sort((a, b) => b.length - a.length).map(escapeRegExp)
  if (list.length === 0) return null
  return new RegExp(
    `(?<![\\p{L}\\p{N}_.+%@-])@(${list.join('|')})(?![\\p{L}\\p{N}_@-]|[.+%][\\p{L}\\p{N}])`,
    'gu'
  )
}

/** Whether `text` reads `@<name>` anywhere. */
const reads = (text: string, name: string) => namesPattern([name])?.test(text) ?? false

/** The names of `names` that `text` still reads, with their addresses. */
function namesIn(text: string, names: MentionNames): Map<string, string> {
  return new Map([...names].filter(([name]) => reads(text, name)))
}

/** The text a field sends: each `@<name>` it put in turned back into `@<email>`. */
export function mentionsToEmails(text: string, names: MentionNames): string {
  const pattern = namesPattern(names.keys())
  if (!pattern) return text
  return text.replace(pattern, (whole, name: string) => {
    const email = names.get(name)
    return email ? `@${email}` : whole
  })
}

/**
 * A stored comment's text as a field shows it: each mention `@<email>` as `@<name>` (from `names`,
 * the comments list's, else the local part), with what each name stands for. A mention keeps its
 * address when another address already shows that name, or when the text already reads
 * `@<name>` without it being a mention.
 */
export function mentionsToNames(
  body: string,
  names: Readonly<Record<string, string>> = {}
): { text: string; names: Map<string, string> } {
  const used = new Map<string, string>()
  const text = mentionParts(body)
    .map(part => {
      if (!('mention' in part)) return part.text
      const name = mentionName(part.mention, names[part.mention])
      const taken = used.get(name)
      if (taken === part.mention) return `@${name}`
      if (taken !== undefined || reads(body, name)) return part.text
      used.set(name, part.mention)
      return `@${name}`
    })
    .join('')
  return { text, names: used }
}

/**
 * `insertMention` for a person picked from the suggestions: `@<name>` (`mentionName`) when no
 * other `@<that name>` is in the field, else `@<email>`; and the names the field now remembers.
 */
export function insertPerson(
  text: string,
  start: number,
  caret: number,
  person: SitePerson,
  names: MentionNames
): { text: string; caret: number; names: Map<string, string> } {
  const name = mentionName(person.email, person.name)
  const others = `${text.slice(0, start)}${text.slice(caret)}`
  const live = namesIn(others, names)
  const taken = live.get(name)
  const usable = taken === person.email || (taken === undefined && !reads(others, name))
  const next = insertMention(text, start, caret, usable ? name : person.email)
  if (usable) live.set(name, person.email)
  return { ...next, names: live }
}

/** Suggestions shown at most. */
export const MENTION_SUGGESTIONS_MAX = 6

/**
 * The people to suggest for what was typed after the `@`: those whose address or name starts with
 * it (or has a word that does) first, then those that contain it; never `me`.
 */
export function suggestPeople(
  people: readonly SitePerson[],
  query: string,
  me?: string | null
): SitePerson[] {
  const q = query.toLowerCase()
  const rank = (p: SitePerson) => {
    const email = p.email.toLowerCase()
    const name = (p.name ?? '').toLowerCase()
    if (email.startsWith(q) || name.startsWith(q) || name.split(/\s+/).some(w => w.startsWith(q))) {
      return 0
    }
    return email.includes(q) || name.includes(q) ? 1 : 2
  }
  return people
    .filter(p => p.email !== me)
    .map(p => ({ p, r: rank(p) }))
    .filter(x => x.r < 2)
    .sort((a, b) => a.r - b.r)
    .slice(0, MENTION_SUGGESTIONS_MAX)
    .map(x => x.p)
}

/**
 * Each pinned thread's number: its place among the site's pinned threads, oldest first, so a
 * number stays with its pin whatever the panel shows. Page notes have none.
 */
export function pinNumbers(threads: readonly CommentThread[]): Map<string, number> {
  const numbers = new Map<string, number>()
  for (const t of threads) if (!isPageNote(t)) numbers.set(t.comment.id, numbers.size + 1)
  return numbers
}

/**
 * The pins the shell draws on the page the frame is on: threads with an anchor on that path and
 * hash route (an anchor without a hash is on the page's plain view) that pass the filter,
 * numbered as in the panel. The selected thread's pin is adjustable when the reviewer may edit
 * the thread and it is a spot or a box, not quoted text (and `adjust` isn't false: the new
 * comment's pin is being adjusted instead).
 */
export function pinsFor(
  threads: readonly CommentThread[],
  at: FrameLocation,
  opts: { filter: ThreadFilter; selectedId: string | null; adjust?: boolean }
): BridgePin[] {
  const numbers = pinNumbers(threads)
  const pins: BridgePin[] = []
  for (const t of threads) {
    const { anchor, path, resolvedAt, id } = t.comment
    if (!anchor || path !== at.path || (anchor.hash ?? '') !== at.hash) continue
    if (!threadMatches(t, opts.filter)) continue
    const selected = id === opts.selectedId
    const adjustable =
      selected && opts.adjust !== false && t.comment.canEdit === true && !anchor.quote
    pins.push({
      id,
      n: numbers.get(id) ?? 1,
      anchor,
      selected,
      resolved: resolvedAt !== null,
      ...(adjustable ? { adjustable } : {}),
    })
  }
  return pins
}

/** The threads to show: one page's (or every page's, `path` null) that pass the filter. */
export function visibleThreads(
  threads: readonly CommentThread[],
  opts: { path: string | null; filter: ThreadFilter }
): CommentThread[] {
  return threads.filter(
    t => (opts.path === null || t.comment.path === opts.path) && threadMatches(t, opts.filter)
  )
}

/** Where a pin sits down the page: document pixels when it knows them, else its viewport spot. */
function pageY(t: CommentThread): number {
  const a = t.comment.anchor
  if (!a) return Number.NEGATIVE_INFINITY
  return a.docY ?? (a.y / 100) * (a.vh ?? 800)
}

/** A thread's latest activity: its newest reply, or itself. */
export function lastActivity(t: CommentThread): string {
  let at = t.comment.createdAt
  for (const r of t.replies) if (r.createdAt > at) at = r.createdAt
  return at
}

/**
 * The threads in the order chosen: `page`, page notes first and then pins from the top of the
 * page down; `newest`, by latest activity; `unread`, threads with something unread first, newest
 * first within each. Ties keep the order they came in.
 */
export function sortThreads(
  threads: readonly CommentThread[],
  sort: ThreadSort,
  unread: ReadonlySet<string> = new Set()
): CommentThread[] {
  const byNewest = (a: CommentThread, b: CommentThread) =>
    lastActivity(b).localeCompare(lastActivity(a))
  const list = [...threads]
  if (sort === 'page') {
    return list.sort((a, b) => {
      const [ya, yb] = [pageY(a), pageY(b)]
      return ya === yb ? 0 : ya < yb ? -1 : 1
    })
  }
  if (sort === 'newest') return list.sort(byNewest)
  const has = (t: CommentThread) => threadUnread(t, unread)
  return list.sort((a, b) => Number(has(b)) - Number(has(a)) || byNewest(a, b))
}

/** One page's threads in the panel: its page notes, then its pinned threads. */
export interface PageGroup {
  path: string
  notes: CommentThread[]
  pinned: CommentThread[]
  /** the page's open threads, whatever the filter shows */
  open: number
}

/**
 * Threads grouped by page, pages in path order, each page's notes before its pins, keeping the
 * order they come in. The open counts are of `all`.
 */
export function groupByPage(
  threads: readonly CommentThread[],
  all: readonly CommentThread[] = threads
): PageGroup[] {
  const counts = openCountsByPath(all)
  const groups = new Map<string, PageGroup>()
  for (const t of threads) {
    const path = t.comment.path
    let g = groups.get(path)
    if (!g) {
      g = { path, notes: [], pinned: [], open: counts.get(path) ?? 0 }
      groups.set(path, g)
    }
    if (isPageNote(t)) g.notes.push(t)
    else g.pinned.push(t)
  }
  return [...groups.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/** The thread ids in the order the panel lists them, for J and K. */
export const listedIds = (groups: readonly PageGroup[]) =>
  groups.flatMap(g => [...g.notes, ...g.pinned].map(t => t.comment.id))

/**
 * The thread J (`1`) or K (`-1`) moves to from `current`: the next or previous one listed, the
 * first or last when none is selected, staying put at either end.
 */
export function stepThread(
  ids: readonly string[],
  current: string | null,
  dir: 1 | -1
): string | null {
  if (ids.length === 0) return null
  const i = current === null ? -1 : ids.indexOf(current)
  if (i < 0) return (dir === 1 ? ids[0] : ids[ids.length - 1]) ?? null
  return ids[Math.min(ids.length - 1, Math.max(0, i + dir))] ?? null
}

/** The localStorage key of when the reviewer last had a site's review page open. */
export function seenKey(site: string): string {
  return `reviewSeen:${site}`
}

/**
 * The comments someone else wrote since the reviewer last had the review open (`seenAt`, an ISO
 * time; null on a first visit, when nothing is marked), less the threads read since (`read`).
 */
export function unreadIds(
  threads: readonly CommentThread[],
  opts: { seenAt: string | null; me: string | undefined; read?: ReadonlySet<string> }
): Set<string> {
  const unread = new Set<string>()
  const { seenAt } = opts
  if (seenAt === null) return unread
  for (const t of threads) {
    if (opts.read?.has(t.comment.id)) continue
    for (const c of [t.comment, ...t.replies]) {
      const mine = c.author.kind === 'user' && c.author.email === opts.me
      if (!mine && c.createdAt > seenAt) unread.add(c.id)
    }
  }
  return unread
}

/** Whether a thread, or a reply in it, is unread. */
export const threadUnread = (t: CommentThread, unread: ReadonlySet<string>) =>
  unread.has(t.comment.id) || t.replies.some(r => unread.has(r.id))

/** How many threads have something unread. */
export const unreadThreadCount = (threads: readonly CommentThread[], unread: ReadonlySet<string>) =>
  threads.reduce((n, t) => (threadUnread(t, unread) ? n + 1 : n), 0)

/** The narrowest the side panel goes, in rem. */
export const PANEL_MIN_REM = 18
/** The side panel's width until the reviewer drags it, in rem. */
export const PANEL_DEFAULT_REM = 22
/** The share of the review body the frame always keeps beside the panel. */
export const FRAME_MIN_SHARE = 0.55
/** The localStorage key of the side panel's width, in CSS px. */
export const PANEL_WIDTH_KEY = 'reviewPanelWidth'

/** The side panel's width limits in CSS px, beside a review body `body` px wide. */
export function panelWidthBounds(body: number, rem = 16): { min: number; max: number } {
  const min = PANEL_MIN_REM * rem
  return { min, max: Math.max(min, Math.floor(body * (1 - FRAME_MIN_SHARE) + 1e-6)) }
}

/** A panel width kept within its limits; anything unreadable is the default. */
export function clampPanelWidth(width: number, body: number, rem = 16): number {
  const { min, max } = panelWidthBounds(body, rem)
  const w = Number.isFinite(width) ? width : PANEL_DEFAULT_REM * rem
  return Math.round(Math.min(max, Math.max(min, w)))
}

/** The heights the sheet snaps to, as shares of the review body: a peek, half, nearly all. */
export const SHEET_SNAPS = { peek: 0.3, half: 0.55, full: 0.92 } as const
export type SheetSnap = keyof typeof SHEET_SNAPS
const SNAP_ORDER: SheetSnap[] = ['peek', 'half', 'full']

/** The snap nearest a sheet height (a share of the body). */
export function nearestSnap(share: number): SheetSnap {
  return SNAP_ORDER.reduce((best, s) =>
    Math.abs(SHEET_SNAPS[s] - share) < Math.abs(SHEET_SNAPS[best] - share) ? s : best
  )
}

/** The next snap up (`1`) or down (`-1`), staying at the ends. */
export function stepSnap(snap: SheetSnap, dir: 1 | -1): SheetSnap {
  const i = SNAP_ORDER.indexOf(snap) + dir
  return SNAP_ORDER[Math.min(SNAP_ORDER.length - 1, Math.max(0, i))] ?? snap
}

/**
 * What "Hand to your agent" copies: a prompt that sends an agent to the site's open comments
 * through the Fling MCP tools or the CLI, whose results say what to do with them.
 */
export function agentPrompt(opts: { open: number; name: string; reviewUrl: string }): string {
  const n = opts.open
  return (
    `There ${n === 1 ? 'is 1 open review comment' : `are ${n} open review comments`} on the Fling ` +
    `site \`${opts.name}\` (${opts.reviewUrl}). Use the Fling MCP tools (\`fling_comments_list\`) ` +
    `or the CLI (\`fling comments ${opts.name}\`) to read them and follow their guidance.`
  )
}

/** A link to one thread: its review page, with `thread=` to select it. */
export function threadLink(reviewPageUrl: string, id: string): string {
  const url = new URL(reviewPageUrl)
  url.searchParams.set('thread', id)
  return url.toString()
}

/** Open threads per page path, for the "All pages" counts. */
export function openCountsByPath(threads: readonly CommentThread[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const t of threads) {
    if (t.comment.resolvedAt === null) {
      counts.set(t.comment.path, (counts.get(t.comment.path) ?? 0) + 1)
    }
  }
  return counts
}

/** Where a link the shell stopped goes, for a toast: its host, or the link itself if unparsable. */
export function linkHost(href: string): string {
  try {
    return new URL(href).host || href
  } catch {
    return href
  }
}

/** How many threads are open, on every page: the count on the comments toggle. */
export function openThreadCount(threads: readonly CommentThread[]): number {
  return threads.reduce((n, t) => (t.comment.resolvedAt === null ? n + 1 : n), 0)
}

/**
 * The comments panel as the reviewer last left it in this browser: `open`, `closed`, or `auto`
 * until they choose (shown beside a wide frame, hidden as a sheet over a narrow one).
 */
export type PanelChoice = 'open' | 'closed' | 'auto'

/** The localStorage key of the reviewer's panel choice. */
export const PANEL_CHOICE_KEY = 'reviewCommentsPanel'

/** The localStorage key of the comment type a reviewer last chose on a site's review page. */
export function commentTypeKey(site: string): string {
  return `reviewCommentType:${site}`
}

/**
 * The form a new comment is written with: the type picked in this composer, else, once the
 * composer is in use, the type last picked on this site. `''` is a plain comment, and so is a
 * remembered form that doesn't apply to this page.
 */
export function composerFormId(opts: {
  picked: string | null
  remembered: string
  inUse: boolean
  formIds: readonly string[]
}): string {
  const id = opts.picked ?? (opts.inUse ? opts.remembered : '')
  return opts.formIds.includes(id) ? id : ''
}

/** A stored panel choice; anything else is `auto`. */
export function panelChoice(raw: string | null): PanelChoice {
  return raw === 'open' || raw === 'closed' ? raw : 'auto'
}

/**
 * Whether the comments panel shows. Something that points at a thread (a `?thread=` link, a pin
 * clicked in the page) reveals it for this visit without changing the stored choice. With no
 * choice, it shows beside the frame and starts hidden when it would be a sheet over the site.
 */
export function panelOpen(opts: {
  choice: PanelChoice
  revealed: boolean
  sheet: boolean
}): boolean {
  if (opts.revealed) return true
  return opts.choice === 'auto' ? !opts.sheet : opts.choice === 'open'
}

/** A stored thread order; anything else is page order. */
export function threadSort(raw: string | null): ThreadSort {
  return raw === 'newest' || raw === 'unread' ? raw : 'page'
}
