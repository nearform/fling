// Comments on a site: the API contract (`/api/sites/:name/comments`), the page-path rule every
// client and the API agree on, and the threading the web, the CLI and the MCP servers show.
// Browser-safe (zod only).
//
// A comment is made in review mode: an app-origin page that frames the review shell, a page on the
// site's own origin that frames the site and reports what it sees (review-bridge.ts). A comment
// attaches to `{ path, versionId }`, the page the frame was showing and the version being served
// when it was made. An optional `anchor` is the spot the reviewer pinned (a point, a box they drew
// or text they selected), with enough context (element, document point, scroll, viewport, SPA hash
// route, the quoted text) to find it again on another screen.
//
// A comment may mention people by writing `@<email>` in its text (`mentionsIn`). Only people who
// can see the site, as its access stands, are mentioned (the API checks each through policy and
// returns the rest as `mentionsIgnored`); a mention is plain text, so every client can show it as
// written. The list carries the mentioned people's names (`CommentList.names`), so a client may show
// `@<name>` instead; the stored text keeps the address.
//
// Anyone who can read a site's comments may react to one with an emoji from a fixed set
// (`REACTIONS`): one of each per person, at most REACTIONS_PER_COMMENT_MAX on a comment. A
// reaction tells nobody; open review pages hear of it as of any change to the comments.

import { z } from 'zod'
import { isMarkdownPath } from './markdown-path.ts'

/** Characters in one comment. */
export const COMMENT_MAX_CHARS = 4000
/** Comments (threads and replies) one site may hold. */
export const COMMENTS_PER_SITE_MAX = 1000
/** Characters in a page path. */
export const COMMENT_PATH_MAX = 1024
/** Characters in a form's id (forms.ts). */
export const FORM_ID_MAX = 40
/** The most a response's data may weigh, as JSON (UTF-8 bytes). */
export const RESPONSE_DATA_MAX_BYTES = 16 * 1024
/** Responses one site may hold, counted apart from its comments. */
export const RESPONSES_PER_SITE_MAX = 10_000
/** People one comment may mention. */
export const MENTIONS_MAX = 10
/** People `GET /api/sites/:name/people` lists at most. */
export const SITE_PEOPLE_MAX = 200
/** Reactions (every person's, every emoji's) one comment may hold. */
export const REACTIONS_PER_COMMENT_MAX = 50

/**
 * The emoji a comment may be reacted to with, in the order clients offer them. A fixed set keeps
 * the vocabulary small for people and agents: 👀 says "looking at it", ✅ "done".
 */
export const REACTIONS = ['👍', '❤️', '🎉', '👀', '✅', '😄'] as const
export type Reaction = (typeof REACTIONS)[number]

/** Each reaction's name, which the CLI and the MCP tools accept in place of the emoji. */
export const REACTION_NAMES: Record<Reaction, string> = {
  '👍': '+1',
  '❤️': 'heart',
  '🎉': 'tada',
  '👀': 'eyes',
  '✅': 'check',
  '😄': 'smile',
}

/** Emoji compared without variation selectors, so a plain ❤ is ❤️. */
const bare = (s: string) => s.replace(/\uFE0F/g, '')

/** The reaction `input` is (its emoji, or its name from REACTION_NAMES); null when none is. */
export function reactionOf(input: string): Reaction | null {
  const s = bare(input.trim()).toLowerCase()
  return REACTIONS.find(r => bare(r) === s || REACTION_NAMES[r] === s) ?? null
}

/**
 * `@<email>`: not inside a word or an address (so `ana@example.com` alone is no mention), and
 * without a trailing full stop or other punctuation.
 */
const MENTION =
  /(?<![\w.+%@-])@([a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?![a-z0-9-])/gi

/** The addresses a comment's text mentions (`@ana@example.com`): lower-cased, each once, in order. */
export function mentionsIn(body: string): string[] {
  const out: string[] = []
  for (const m of body.matchAll(MENTION)) {
    const email = (m[1] as string).toLowerCase()
    if (!out.includes(email)) out.push(email)
  }
  return out
}

/** A comment's text as runs of plain text and mentions, for clients that show mentions apart. */
export function mentionParts(
  body: string
): ({ text: string } | { mention: string; text: string })[] {
  const parts: ({ text: string } | { mention: string; text: string })[] = []
  let at = 0
  for (const m of body.matchAll(MENTION)) {
    const start = m.index as number
    if (start > at) parts.push({ text: body.slice(at, start) })
    parts.push({ mention: (m[1] as string).toLowerCase(), text: m[0] })
    at = start + m[0].length
  }
  if (at < body.length) parts.push({ text: body.slice(at) })
  return parts
}

const commentText = z
  .string()
  .trim()
  .min(1)
  .max(COMMENT_MAX_CHARS)
  .refine(body => mentionsIn(body).length <= MENTIONS_MAX, {
    message: `a comment mentions at most ${MENTIONS_MAX} people`,
  })

/**
 * Who wrote a comment: a signed-in user, or (later) a guest who opened a share link and gave a
 * name (`guest`: a signed per-site cookie, not built yet; the API never creates one today).
 */
export const CommentAuthorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), email: z.string() }),
  z.object({ kind: z.literal('guest'), name: z.string() }),
])
export type CommentAuthor = z.infer<typeof CommentAuthorSchema>

/** Characters in an anchor's CSS selector. */
export const ANCHOR_SELECTOR_MAX = 512
/** Characters of selected text an anchor quotes. */
export const ANCHOR_QUOTE_MAX = 500

const px = z.number().finite().min(-1e7).max(1e7)
const percent = z.number().min(0).max(100)

/**
 * A spot on a page. `x`/`y` (percentages of the frame's viewport) are always there and are the last
 * resort; the review shell finds the spot again by, in order: `selector` plus `ex`/`ey` (the
 * element and the point inside it, as percentages of its box), then `docX`/`docY` (document
 * pixels), then `x`/`y`. `scrollX`/`scrollY` and `vw`/`vh` record the scroll and viewport the pin
 * was placed with; `hash` is the page's fragment, the route of a hash-routed single-page app.
 *
 * An area (a box the reviewer drew, or text they selected) has the spot as its top-left corner and
 * a size: `ew`/`eh` (percentages of the element's box) and `docW`/`docH` (document pixels). Selected
 * text also has its `quote`, which the shell finds again inside the element before falling back to
 * the box.
 */
export const CommentAnchorSchema = z.object({
  x: percent,
  y: percent,
  selector: z.string().min(1).max(ANCHOR_SELECTOR_MAX).optional(),
  ex: percent.optional(),
  ey: percent.optional(),
  docX: px.optional(),
  docY: px.optional(),
  scrollX: px.optional(),
  scrollY: px.optional(),
  vw: z.number().finite().min(0).max(1e5).optional(),
  vh: z.number().finite().min(0).max(1e5).optional(),
  hash: z.string().max(COMMENT_PATH_MAX).optional(),
  ew: percent.optional(),
  eh: percent.optional(),
  docW: z.number().finite().min(0).max(1e7).optional(),
  docH: z.number().finite().min(0).max(1e7).optional(),
  quote: z.string().min(1).max(ANCHOR_QUOTE_MAX).optional(),
})
export type CommentAnchor = z.infer<typeof CommentAnchorSchema>

/** A form's id: letters, digits, `-` and `_`, starting with a letter or digit. */
export const FormIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'letters, digits, - and _, starting with a letter or digit')
  .max(FORM_ID_MAX)

/** The bytes a value takes as JSON (UTF-8). */
export const jsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value) ?? '').byteLength

/** A response's data: a JSON object of at most RESPONSE_DATA_MAX_BYTES. */
export const ResponseDataSchema = z
  .record(z.string(), z.unknown())
  .refine(data => jsonBytes(data) <= RESPONSE_DATA_MAX_BYTES, {
    message: `at most ${RESPONSE_DATA_MAX_BYTES / 1024} KB of data`,
  })

/**
 * The response a comment carries (forms.ts): the form, the data (valid against the form's schema
 * when it was written) and the version whose forms it answered. Its `body` is the response's
 * summary (`responseSummary`), so clients that don't know forms still show something readable.
 */
export const CommentResponseSchema = z.object({
  formId: z.string(),
  data: z.record(z.string(), z.unknown()),
  versionId: z.string().nullable(),
})
export type CommentResponse = z.infer<typeof CommentResponseSchema>

/** One emoji's reactions on a comment (an emoji is a string, so a newer server's set still parses). */
export const CommentReactionSchema = z.object({
  emoji: z.string(),
  count: z.number().int().min(1),
  mine: z.boolean(),
  by: z.array(z.string()),
})
export type CommentReaction = z.infer<typeof CommentReactionSchema>

export const CommentSchema = z.object({
  id: z.string(),
  /** the thread this replies to; null for the comment that starts a thread */
  parentId: z.string().nullable(),
  /** the page, as normalizeCommentPath() writes it ('/', '/docs/', '/about.html') */
  path: z.string(),
  /** the version the site was serving when the comment was made (null: none was) */
  versionId: z.string().nullable(),
  anchor: CommentAnchorSchema.nullable(),
  body: z.string(),
  author: CommentAuthorSchema,
  createdAt: z.string(),
  /** threads only: when and by whom it was resolved (null: open) */
  resolvedAt: z.string().nullable(),
  resolvedBy: CommentAuthorSchema.nullable(),
  /** whether the caller may delete it (policy's answer, so clients don't guess) */
  canDelete: z.boolean(),
  /**
   * whether the caller may change its text: its author, and never a response (policy's answer;
   * absent from servers that cannot edit comments)
   */
  canEdit: z.boolean().optional(),
  /** a response to a form (forms.ts); absent on a plain comment */
  response: CommentResponseSchema.optional(),
  /**
   * when its text was last edited, or a page-kind response last answered again (absent until
   * either happens)
   */
  updatedAt: z.string().optional(),
  /**
   * only in the answer to adding or editing it: the addresses its text mentions of people who
   * cannot see the site. They stay plain text and are not notified.
   */
  mentionsIgnored: z.array(z.string()).optional(),
  /**
   * its reactions, one entry per emoji in REACTIONS order: how many, whether the caller's is among
   * them, and who reacted (authorLabel, oldest first). Always sent; absent from servers without
   * reactions.
   */
  reactions: z.array(CommentReactionSchema).optional(),
})
export type Comment = z.infer<typeof CommentSchema>

/**
 * GET /api/sites/:name/comments[?path=] — the site (as much as a reviewer needs: members can't
 * read the site itself), its comments oldest first, and what the caller may do. 404 when the
 * caller may not read comments on the site, or the instance has comments turned off.
 */
export const CommentListSchema = z.object({
  site: z.object({
    name: z.string(),
    url: z.string(),
    currentVersionId: z.string().nullable(),
    /** its live version has a site server (`servers` capability): the review page says so */
    hasServer: z.boolean().optional(),
  }),
  comments: z.array(CommentSchema),
  /**
   * The profile names of the people the comments mention, by address (lower case); an address
   * without one is not in it. Absent from older servers.
   */
  names: z.record(z.string(), z.string()).optional(),
  can: z.object({
    create: z.boolean(),
    resolve: z.boolean(),
    /** delete anyone's comment (everyone may delete their own) */
    deleteAny: z.boolean(),
  }),
})
export type CommentList = z.infer<typeof CommentListSchema>

/**
 * POST /api/sites/:name/comments → CommentSchema (201). A reply takes its thread's path.
 *
 * With `response` (the `forms` capability) the comment answers one of the live version's forms
 * that applies to `path`, and `body` is ignored (the server writes the response's summary). A
 * page-kind form takes no `anchor`: it is one response per reviewer per page, and sending it again
 * replaces it (same id). A comment-kind response starts a new thread, pinned like a comment. Never
 * a reply. 400 `unknown_form` when no such form applies to the page, 400 `invalid_response` when
 * the data doesn't fit the form's schema (`error.errors`: FieldError[], forms.ts) or the kind doesn't fit.
 */
export const CreateCommentRequestSchema = z
  .object({
    body: commentText.optional(),
    path: z.string().max(COMMENT_PATH_MAX).optional(),
    parentId: z.string().min(1).max(100).optional(),
    anchor: CommentAnchorSchema.optional(),
    response: z.object({ formId: FormIdSchema, data: ResponseDataSchema }).optional(),
  })
  .refine(req => req.body !== undefined || req.response !== undefined, {
    message: 'body: a comment needs some text',
    path: ['body'],
  })
export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>

/**
 * PATCH /api/sites/:name/comments/:id → CommentSchema. `{ resolved }` resolves or reopens a thread
 * (threads only); `{ body }` changes the text of a comment the caller wrote (a thread or a reply,
 * never a response: 400) and sets its `updatedAt`; `{ anchor }` moves or resizes the pin of a
 * thread the caller wrote (a spot or a box: 400 for a reply, a response, a thread without a pin,
 * a pin on selected text or an anchor with a `quote`). Moving a pin leaves `updatedAt` alone: it
 * is no edit of the text.
 */
export const UpdateCommentRequestSchema = z.union([
  z.object({ resolved: z.boolean() }).strict(),
  z.object({ body: commentText }).strict(),
  z.object({ anchor: CommentAnchorSchema }).strict(),
])
export type UpdateCommentRequest = z.infer<typeof UpdateCommentRequestSchema>

/*
 * PUT /api/sites/:name/comments/:id/reactions/:emoji → CommentSchema: add the caller's reaction (the
 * emoji, URL-encoded, or its REACTION_NAMES name); DELETE takes it back. Both are idempotent. 400
 * `unknown_reaction` for anything not in REACTIONS, 400 `too_many_reactions` past
 * REACTIONS_PER_COMMENT_MAX. 404 as for the comments.
 */

/** Someone a comment on the site may mention: their address and, once they have signed in, name. */
export const SitePersonSchema = z.object({ email: z.string(), name: z.string().nullable() })
export type SitePerson = z.infer<typeof SitePersonSchema>

/**
 * GET /api/sites/:name/people[?check=a@x,b@y] — who a comment on the site may mention: its owners
 * and publishers (a Path's owners too), its audience, the members of the groups those name, and
 * whoever has commented on it, each only if they can see the site and its comments now; sorted by
 * address, at most SITE_PEOPLE_MAX. `cannotSee`: of the `check` addresses (at most MENTIONS_MAX),
 * those a mention would not reach. 404 as for the comments.
 */
export const SitePeopleSchema = z.object({
  people: z.array(SitePersonSchema),
  cannotSee: z.array(z.string()).optional(),
})
export type SitePeople = z.infer<typeof SitePeopleSchema>

/**
 * A page path as comments store it: site-relative with a leading slash, without the query or
 * fragment, `index.html` folded into its folder (`/docs/index.html` → `/docs/`). Accepts a full
 * URL (its path is used) and a bare relative path (`about.html` → `/about.html`). Null when it is
 * not a path. One query is kept: a Markdown file's source (`/plan.md?raw=1`, markdown.ts) is a page
 * of its own, so a comment on it reopens there and not on the rendered page.
 */
export function normalizeCommentPath(input: string | undefined | null): string | null {
  let path = (input ?? '').trim()
  if (path === '') return '/'
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    try {
      const url = new URL(path)
      path = url.pathname + url.search
    } catch {
      return null
    }
  }
  const query = /^[^?#]*\?([^#]*)/.exec(path)?.[1] ?? ''
  path = path.replace(/[?#].*$/, '')
  if (isMarkdownPath(path) && query.split('&').includes('raw=1')) path += RAW_QUERY
  if (!path.startsWith('/')) path = `/${path}`
  path = path.replace(/\/{2,}/g, '/').replace(/(^|\/)index\.html$/, '$1')
  if (path.length > COMMENT_PATH_MAX || /\s/.test(path)) return null
  if (path.split('/').some(s => s === '.' || s === '..')) return null
  return path
}

const RAW_QUERY = '?raw=1'

/** A thread: the comment that starts it and its replies, oldest first. */
export interface CommentThread {
  comment: Comment
  replies: Comment[]
}

/**
 * Comments (oldest first, as the API lists them) grouped into threads, oldest thread first.
 * Replies whose thread is gone are dropped.
 */
export function commentThreads(comments: readonly Comment[]): CommentThread[] {
  const threads = new Map<string, CommentThread>()
  for (const c of comments) {
    if (c.parentId === null) threads.set(c.id, { comment: c, replies: [] })
  }
  for (const c of comments) {
    if (c.parentId !== null) threads.get(c.parentId)?.replies.push(c)
  }
  return [...threads.values()]
}

/**
 * What to do with a site's open comments when the user asks for them to be addressed, as
 * fling_comments_list and `fling comments` say after the threads (the review page's "Hand to your
 * agent" prompt sends an agent there).
 */
export const ADDRESS_COMMENTS =
  'To address them (when the user asks): pull the live version, change what each open thread ' +
  'asks for, and deploy on the pulled base; then reply to each thread saying what changed, and ' +
  'resolve it. Leave open any thread you did not address.'

/**
 * What the CLI and the MCP tools say after adding or editing a comment whose mentions did not all
 * reach someone (`mentionsIgnored`); '' when they did.
 */
export function mentionsIgnoredNote(comment: Pick<Comment, 'mentionsIgnored'>): string {
  const ignored = comment.mentionsIgnored ?? []
  if (ignored.length === 0) return ''
  return ` Not mentioned: ${ignored.join(', ')} can't see this site, so they were not told.`
}

/**
 * A comment's reactions in one line (`👍 2 · 👀 1`), as the CLI and the MCP tools show them; '' when
 * it has none.
 */
export function reactionsLine(comment: Pick<Comment, 'reactions'>): string {
  return (comment.reactions ?? []).map(r => `${r.emoji} ${r.count}`).join(' · ')
}

/** How an author is shown: their email, or a guest's name marked as such. */
export function authorLabel(author: CommentAuthor): string {
  return author.kind === 'user' ? author.email : `${author.name} (guest)`
}

/** The review page of a site on the app: `https://fling.example.test/review/<name>[?path=…]`. */
export function reviewUrl(appOrigin: string, name: string, path?: string): string {
  const base = `${appOrigin.replace(/\/+$/, '')}/review/${name === '<name>' ? name : encodeURIComponent(name)}`
  return path && path !== '/' ? `${base}?path=${encodeURIComponent(path)}` : base
}
