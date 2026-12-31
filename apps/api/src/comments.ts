/**
 * Comments on a site, for the API routes and the remote MCP tools: list, add (a thread or a reply),
 * edit your own, react, resolve/reopen a thread, delete. The site is found by name and every operation asks policy.ts
 * (`comment.*`); a refusal is the same 404 as a site nobody holds. With comments turned off
 * (config `comments`, the `comments` capability) every operation is a 404 too.
 *
 * What a comment is attached to (contract and limitation in @fling/shared/comments): a page path
 * and the version being served when it was made. Comments outlive versions; deleting the site
 * deletes them with its partition.
 *
 * Every change (add, edit, react, resolve, reopen, delete) tells the site's live room `comments`,
 * so open review pages refetch the list (through policy) at once. A new comment, a response (new
 * or answered again) and a thread resolved also tell the site's webhooks (webhooks/emit.ts).
 *
 * A **reaction** (`reactToComment`) is one person's emoji from REACTIONS on a comment, a record of
 * its own (`Store.putReaction`): reacting again with the same emoji changes nothing, and a comment
 * holds at most REACTIONS_PER_COMMENT_MAX. Whoever may read the comments may react
 * (`comment.react`); a reaction notifies nobody. Every comment carries its reactions, summed by
 * emoji (`reactionSummary`), and deleting a comment deletes them.
 *
 * A comment's text may mention people (`@<email>`, mentions.ts): adding it, or editing in a new
 * mention, tells each one who can see the site now (`comment.mention`), and the answer lists the
 * rest as `mentionsIgnored`. `sitePeople` is who the review page suggests. The list carries the
 * display names of the people its comments mention (`mentionNames`), so the review page shows a
 * mention as a name.
 *
 * A comment may be a **response** to one of the live version's forms (forms.ts): `addComment` with
 * `response` checks that the form applies to the page and that the comment fits its kind, then
 * validates the data against its schema (400 `invalid_response` with each field's error). A
 * page-kind response is one per reviewer per page (`pageResponseId`): the first is created and
 * the next ones change it (`Store.updateResponse`), so it is never a second row. Responses count
 * towards RESPONSES_PER_SITE_MAX, apart from the comments' COMMENTS_PER_SITE_MAX. Responses to an
 * `own` form are seen only by their author and those with `response.read.all`, here as in the
 * export; to anyone else such a response does not exist (404), replies included.
 */
import {
  authorLabel,
  COMMENTS_PER_SITE_MAX,
  type Comment,
  type CommentAnchor,
  type CommentAuthor,
  type CommentList,
  type CommentReaction,
  formsForPath,
  MENTIONS_MAX,
  mentionsIn,
  normalizeCommentPath,
  REACTIONS,
  REACTIONS_PER_COMMENT_MAX,
  RESPONSES_PER_SITE_MAX,
  reactionOf,
  responseSummary,
  SITE_PEOPLE_MAX,
  type SitePeople,
  type SitePerson,
  siteLabel,
  siteUrl,
  validateResponse,
} from '@fling/shared'
import { byCreatedAt, pageResponseId, readForms, responseFilter } from './forms.ts'
import { ApiError, badRequest, forbidden, notFound } from './lib/errors.ts'
import { newCommentId } from './lib/ids.ts'
import { publishQuietly } from './live.ts'
import { siteCandidates, sortMentions } from './mentions.ts'
import { type Acting, notifyComment, notifyMentions } from './notifications/notify.ts'
import {
  type Action,
  type Actor,
  can,
  canDeleteComment,
  canEditComment,
  isAuthor,
} from './policy.ts'
import { serversOn } from './servers/index.ts'
import { auditAdmin, resolveSite } from './sites.ts'
import type { CommentRecord, ReactionRecord, SiteRecord } from './store/types.ts'
import type { Deps } from './types.ts'
import { emitComment, emitResolved, emitResponse } from './webhooks/emit.ts'

/** 404 unless the instance has comments on. */
export function requireComments(deps: Deps) {
  if (!deps.config.comments) throw notFound('Comments are turned off on this instance')
}

/**
 * The site named `name` and the actor as policy sees them there, if the actor may `action` its
 * comments; else 404.
 */
export function commentSite(deps: Deps, actor: Actor, name: string, action: Action) {
  requireComments(deps)
  return resolveSite(deps, actor, name, action)
}

const authorOf = (actor: Actor): Extract<CommentAuthor, { kind: 'user' }> => {
  if (actor.kind !== 'user') throw new Error('only signed-in users write comments today')
  return { kind: 'user', email: actor.email }
}

/**
 * A comment's reactions as clients see them: one entry per emoji, in REACTIONS order (any other
 * last), each with its reactors oldest first and whether the actor is one of them.
 */
export function reactionSummary(
  actor: Actor,
  reactions: readonly ReactionRecord[]
): CommentReaction[] {
  const rank = (emoji: string) => {
    const i = (REACTIONS as readonly string[]).indexOf(emoji)
    return i === -1 ? REACTIONS.length : i
  }
  const byEmoji = new Map<string, ReactionRecord[]>()
  for (const r of [...reactions].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r])
  }
  return [...byEmoji.entries()]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([emoji, rs]) => ({
      emoji,
      count: rs.length,
      mine: rs.some(r => isAuthor(actor, r.author)),
      by: rs.map(r => authorLabel(r.author)),
    }))
}

export function toComment(
  actor: Actor,
  site: SiteRecord,
  c: CommentRecord,
  reactions: readonly ReactionRecord[] = []
): Comment {
  return {
    id: c.id,
    parentId: c.parentId,
    path: c.path,
    versionId: c.versionId,
    anchor: c.anchor,
    body: c.body,
    author: c.author,
    createdAt: c.createdAt,
    resolvedAt: c.resolvedAt,
    resolvedBy: c.resolvedBy,
    canDelete: canDeleteComment(actor, site, c),
    canEdit: !c.response && canEditComment(actor, site, c),
    ...(c.response ? { response: c.response } : {}),
    ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
    reactions: reactionSummary(actor, reactions),
  }
}

/** A comment as clients see it, with its reactions read from the store. */
async function withReactions(deps: Deps, actor: Actor, site: SiteRecord, c: CommentRecord) {
  return toComment(actor, site, c, await deps.store.listReactions(site.id, c.id))
}

/** A comment of the site the actor may see (a reply: and its thread), or 404. */
async function findComment(deps: Deps, actor: Actor, site: SiteRecord, id: string, name: string) {
  const comment = await deps.store.getComment(site.id, id)
  if (!comment) throw notFound(`No comment ${id} on "${name}"`)
  const thread =
    comment.parentId === null ? comment : await deps.store.getComment(site.id, comment.parentId)
  const responses = [comment, thread].filter(c => c?.response)
  if (responses.length > 0) {
    const visible = responseFilter(
      actor,
      site,
      await readForms(deps, site.id, site.currentVersionId)
    )
    if (!responses.every(c => visible(c as CommentRecord))) {
      throw notFound(`No comment ${id} on "${name}"`)
    }
  }
  return comment
}

/** The site's comments, oldest first (only one page's with `path`); replies to gone threads dropped. */
export async function listComments(
  deps: Deps,
  actor: Actor,
  name: string,
  opts: { path?: string } = {}
): Promise<CommentList> {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.read')
  const path = opts.path === undefined ? undefined : normalizeCommentPath(opts.path)
  if (path === null) throw badRequest(`"${opts.path}" is not a page path`)
  const [config, stored, reactions] = await Promise.all([
    readForms(deps, site.id, site.currentVersionId),
    deps.store.listComments(site.id),
    deps.store.listReactions(site.id),
  ])
  const reactionsOf = new Map<string, ReactionRecord[]>()
  for (const r of reactions)
    reactionsOf.set(r.commentId, [...(reactionsOf.get(r.commentId) ?? []), r])
  const all = stored.filter(responseFilter(who, site, config)).sort(byCreatedAt)
  const threads = new Set(all.filter(c => c.parentId === null).map(c => c.id))
  const comments = all
    .filter(c => c.parentId === null || threads.has(c.parentId))
    .filter(c => path === undefined || c.path === path)
  return {
    site: {
      name: site.name,
      url: siteUrl(siteLabel(site.name), deps.config.sitesDomain, `${deps.config.siteScheme}:`),
      currentVersionId: site.currentVersionId,
      ...(serversOn(deps) && site.server?.live ? { hasServer: true } : {}),
    },
    comments: comments.map(c => toComment(who, site, c, reactionsOf.get(c.id))),
    names: await mentionNames(deps, comments),
    can: {
      create: can(who, 'comment.create', site),
      resolve: can(who, 'comment.resolve', site),
      deleteAny: can(who, 'comment.delete', site),
    },
  }
}

/** Addresses `mentionNames` looks up at most, for one list. */
const MENTION_NAMES_MAX = 200

/**
 * The profile names of the people `comments` mention (none for responses, whose text the server
 * writes), each address looked up once; an address with no name of its own (none, or the address
 * itself, as `sitePeople` treats it) is left out, and clients show its local part.
 *
 * Privacy: it names only addresses already written in comments the reader may read, so it adds a
 * name to an address they can see anyway and reveals no one new; whether that person can see the
 * site is not told.
 */
async function mentionNames(
  deps: Deps,
  comments: readonly CommentRecord[]
): Promise<Record<string, string>> {
  const emails = [
    ...new Set(comments.filter(c => !c.response).flatMap(c => mentionsIn(c.body))),
  ].slice(0, MENTION_NAMES_MAX)
  const found = await Promise.all(
    emails.map(async email => [email, (await deps.store.getUser(email))?.name?.trim()] as const)
  )
  const names: Record<string, string> = {}
  for (const [email, name] of found) if (name && name !== email) names[email] = name
  return names
}

/** 400 `invalid_response`, with each field's error when the data was at fault. */
const invalidResponse = (message: string, errors?: unknown) =>
  new ApiError(400, 'invalid_response', message, errors ? { errors } : undefined)

/**
 * Start a thread on a page, or reply to one (`parentId`: a reply takes the thread's path); with
 * `response`, answer a form (see the header). The site's owners hear of a new thread
 * (`comment.created`), the thread's author and earlier repliers of a reply (`comment.reply`); a
 * response answered again tells no one.
 */
export async function addComment(
  deps: Deps,
  actor: Actor,
  name: string,
  input: {
    body?: string
    path?: string
    parentId?: string
    anchor?: CommentAnchor
    response?: { formId: string; data: Record<string, unknown> }
  },
  acting: Acting = {}
): Promise<Comment> {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.create')
  let path = normalizeCommentPath(input.path)
  if (path === null) throw badRequest(`"${input.path}" is not a page path`)
  let anchor = input.anchor ?? null
  if (input.parentId !== undefined) {
    if (input.response) throw invalidResponse('A response starts a thread: it is never a reply')
    const parent = await findComment(deps, who, site, input.parentId, name)
    if (parent.parentId !== null) throw badRequest('Reply to the thread, not to a reply')
    path = parent.path
    anchor = null
  }
  const now = deps.clock.now().toISOString()
  const author = authorOf(who)
  let body = input.body?.trim() ?? ''
  let response: CommentRecord['response']
  let id: string | null = null
  if (input.response) {
    const { formId, data } = input.response
    const config = await readForms(deps, site.id, site.currentVersionId)
    const form = formsForPath(config, path).find(f => f.id === formId)
    if (!form) {
      throw badRequest(
        config?.forms.some(f => f.id === formId)
          ? `The form "${formId}" of "${name}" is not for ${path}`
          : `"${name}" has no form "${formId}"`,
        'unknown_form'
      )
    }
    if (form.kind === 'page' && anchor) {
      throw invalidResponse(`"${form.title}" is answered for the whole page: send no anchor`)
    }
    const check = validateResponse(form, data)
    if (!check.ok) {
      throw invalidResponse(
        `The response doesn't fit "${form.title}": ${check.errors
          .map(e => (e.field ? `${e.field} ${e.message}` : e.message))
          .join('; ')}`,
        check.errors
      )
    }
    body = responseSummary(form, data)
    response = { formId, data, versionId: site.currentVersionId }
    if (form.kind === 'page') {
      id = pageResponseId(formId, path, author.email)
      const updated = await deps.store.updateResponse(site.id, id, author.email, {
        response,
        body,
        updatedAt: now,
      })
      if (updated) {
        await publishQuietly(deps, site.id, { type: 'comments' })
        await emitResponse(deps, site, updated, acting)
        return withReactions(deps, who, site, updated)
      }
    }
  }
  if (!response && body === '') throw badRequest('A comment needs some text')
  if (!response) checkMentionCount(body)
  const existing = await deps.store.listComments(site.id)
  if (response) {
    if (existing.filter(c => c.response).length >= RESPONSES_PER_SITE_MAX) {
      throw new ApiError(
        409,
        'too_many_responses',
        `"${name}" has ${RESPONSES_PER_SITE_MAX} responses, the most a site can have`
      )
    }
  } else if (existing.filter(c => !c.response).length >= COMMENTS_PER_SITE_MAX) {
    throw new ApiError(
      409,
      'too_many_comments',
      `"${name}" has ${COMMENTS_PER_SITE_MAX} comments, the most a site can have. Delete some first`
    )
  }
  const record: CommentRecord = {
    siteId: site.id,
    id: id ?? newCommentId(new Date(now)),
    parentId: input.parentId ?? null,
    path,
    versionId: site.currentVersionId,
    anchor,
    body,
    author,
    createdAt: now,
    resolvedAt: null,
    resolvedBy: null,
    ...(response ? { response, respondent: author.email } : {}),
  }
  if (!(await deps.store.createComment(record))) {
    // Two first answers to a page-kind form at once: the other was created, so change it.
    if (id && response) {
      const updated = await deps.store.updateResponse(site.id, id, author.email, {
        response,
        body,
        updatedAt: now,
      })
      if (updated) {
        await publishQuietly(deps, site.id, { type: 'comments' })
        await emitResponse(deps, site, updated, acting)
        return withReactions(deps, who, site, updated)
      }
    }
    throw new Error('comment id collision')
  }
  await publishQuietly(deps, site.id, { type: 'comments' })
  const mentions = response ? null : await sortMentions(deps, site, mentionsIn(body))
  await notifyComment(deps, site, record, mentions?.allowed ?? [], acting)
  if (response) await emitResponse(deps, site, record, acting)
  else await emitComment(deps, site, record, acting)
  return withIgnored(toComment(who, site, record), mentions?.ignored ?? [])
}

const withIgnored = (comment: Comment, ignored: readonly string[]): Comment =>
  ignored.length > 0 ? { ...comment, mentionsIgnored: [...ignored] } : comment

/** 400 unless the text mentions at most MENTIONS_MAX people. */
function checkMentionCount(body: string) {
  if (mentionsIn(body).length > MENTIONS_MAX) {
    throw badRequest(`A comment mentions at most ${MENTIONS_MAX} people`)
  }
}

/**
 * Change the text of a comment the actor wrote (a thread or a reply) and set its `updatedAt`.
 * A response's text is its summary, so a response is never edited (400): a page-kind one is
 * answered again instead. Only the people the edit newly mentions are told (`comment.mention`).
 */
export async function editComment(
  deps: Deps,
  actor: Actor,
  name: string,
  id: string,
  body: string,
  acting: Acting = {}
): Promise<Comment> {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.read')
  const comment = await findComment(deps, who, site, id, name)
  if (comment.response) {
    throw badRequest('A response is changed by answering its form again, not by editing it')
  }
  // Someone who may read but not edit it is told so: the comment is visible to them anyway.
  if (!canEditComment(who, site, comment)) {
    throw forbidden('Only its author can edit a comment')
  }
  const text = body.trim()
  if (text === '') throw badRequest('A comment needs some text')
  checkMentionCount(text)
  const updatedAt = deps.clock.now().toISOString()
  const updated = await deps.store.editComment(site.id, id, { body: text, updatedAt })
  if (!updated) throw notFound(`No comment ${id} on "${name}"`)
  await publishQuietly(deps, site.id, { type: 'comments' })
  const before = new Set(mentionsIn(comment.body))
  const mentions = await sortMentions(deps, site, mentionsIn(text))
  const added = mentions.allowed.filter(email => !before.has(email))
  await notifyMentions(deps, site, updated, added, `${updated.id}:${updatedAt}`, acting)
  return withIgnored(await withReactions(deps, who, site, updated), mentions.ignored)
}

/**
 * Move or resize the pin of a thread the actor wrote: a spot or a box, never a pin on selected
 * text (it belongs to its words) nor a reply's or a response's (400), and only where there is a
 * pin already (a thread without one doesn't gain one this way). Only its author (`canEditComment`,
 * the same rule as editing its text). It changes no text, so `updatedAt` stays (the comment is not
 * "edited") and nobody is notified; the live room hears it.
 */
export async function moveCommentPin(
  deps: Deps,
  actor: Actor,
  name: string,
  id: string,
  anchor: CommentAnchor
): Promise<Comment> {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.read')
  const comment = await findComment(deps, who, site, id, name)
  if (comment.parentId !== null) throw badRequest('A reply has no pin: move its thread’s')
  if (comment.response) throw badRequest('A response’s pin stays where it was answered')
  if (!canEditComment(who, site, comment)) {
    throw forbidden('Only its author can move a comment’s pin')
  }
  if (!comment.anchor) throw badRequest('This comment has no pin to move')
  if (comment.anchor.quote || anchor.quote) {
    throw badRequest('A pin on selected text stays on its text')
  }
  const updated = await deps.store.moveCommentPin(site.id, id, anchor)
  if (!updated) throw notFound(`No comment ${id} on "${name}"`)
  await publishQuietly(deps, site.id, { type: 'comments' })
  return withReactions(deps, who, site, updated)
}

/**
 * Who a comment on the site named `name` may mention (mentions.ts), for an actor who may read its
 * comments: sorted by address, at most SITE_PEOPLE_MAX. With `check`, which of those addresses
 * (at most MENTIONS_MAX) a mention would not reach.
 */
export async function sitePeople(
  deps: Deps,
  actor: Actor,
  name: string,
  check: readonly string[] = []
): Promise<SitePeople> {
  const { site } = await commentSite(deps, actor, name, 'comment.read')
  const { allowed } = await sortMentions(deps, site, await siteCandidates(deps, site))
  const emails = allowed.slice(0, SITE_PEOPLE_MAX)
  const people: SitePerson[] = await Promise.all(
    emails.map(async email => {
      const user = await deps.store.getUser(email)
      return { email, name: user?.name && user.name !== email ? user.name : null }
    })
  )
  const listed = new Set(allowed)
  const asked = [...new Set(check.map(e => e.trim().toLowerCase()))]
    .filter(e => e.includes('@') && !listed.has(e))
    .slice(0, MENTIONS_MAX)
  if (check.length === 0) return { people }
  return { people, cannotSee: (await sortMentions(deps, site, asked)).ignored }
}

/** Resolve (or, `resolved: false`, reopen) a thread. Resolving tells the site's webhooks. */
export async function resolveComment(
  deps: Deps,
  actor: Actor,
  name: string,
  id: string,
  resolved: boolean,
  acting: Acting = {}
): Promise<Comment> {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.resolve')
  const comment = await findComment(deps, who, site, id, name)
  if (comment.parentId !== null) throw badRequest('Only a thread is resolved, not a reply')
  const updated = await deps.store.resolveComment(
    site.id,
    id,
    resolved
      ? { resolvedAt: deps.clock.now().toISOString(), resolvedBy: authorOf(who) }
      : { resolvedAt: null, resolvedBy: null }
  )
  if (!updated) throw notFound(`No comment ${id} on "${name}"`)
  await publishQuietly(deps, site.id, { type: 'comments' })
  // Resolving a thread that was resolved already tells no one again.
  if (resolved && comment.resolvedAt === null) await emitResolved(deps, site, updated, acting)
  return withReactions(deps, who, site, updated)
}

/**
 * React to a comment (a thread or a reply) with one of REACTIONS, given as the emoji or its name
 * (`on`), or take the actor's reaction back (`!on`). Both are idempotent: only a change tells the
 * live room. 400 `unknown_reaction` for anything else, 400 `too_many_reactions` past
 * REACTIONS_PER_COMMENT_MAX. Returns the comment with its reactions.
 */
export async function reactToComment(
  deps: Deps,
  actor: Actor,
  name: string,
  id: string,
  emoji: string,
  on: boolean
): Promise<Comment> {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.react')
  const reaction = reactionOf(emoji)
  if (!reaction) {
    throw badRequest(
      `"${emoji}" is not a reaction: use one of ${REACTIONS.join(' ')}`,
      'unknown_reaction'
    )
  }
  const comment = await findComment(deps, who, site, id, name)
  const author = authorOf(who)
  let changed: boolean
  if (on) {
    const existing = await deps.store.listReactions(site.id, id)
    if (existing.some(r => r.emoji === reaction && isAuthor(who, r.author))) {
      return toComment(who, site, comment, existing)
    }
    if (existing.length >= REACTIONS_PER_COMMENT_MAX) {
      throw badRequest(
        `This comment has ${REACTIONS_PER_COMMENT_MAX} reactions, the most a comment can have`,
        'too_many_reactions'
      )
    }
    changed = await deps.store.putReaction({
      siteId: site.id,
      commentId: id,
      emoji: reaction,
      author,
      createdAt: deps.clock.now().toISOString(),
    })
  } else {
    changed = await deps.store.deleteReaction(site.id, id, reaction, author)
  }
  if (changed) await publishQuietly(deps, site.id, { type: 'comments' })
  return withReactions(deps, who, site, comment)
}

/**
 * Delete a comment (a thread with its replies): the author's own, or any for the owner and admins
 * (an admin deleting someone else's is audited).
 */
export async function deleteComment(deps: Deps, actor: Actor, name: string, id: string) {
  const { site, actor: who } = await commentSite(deps, actor, name, 'comment.read')
  const comment = await findComment(deps, who, site, id, name)
  // Someone who may read but not delete it is told so: the comment is visible to them anyway.
  if (!canDeleteComment(who, site, comment)) {
    throw forbidden('Only its author, the site owner or an admin can delete a comment')
  }
  if (!isAuthor(who, comment.author)) await auditAdmin(deps, who, site, 'comment.delete')
  await deps.store.deleteComment(site.id, id)
  await publishQuietly(deps, site.id, { type: 'comments' })
}
