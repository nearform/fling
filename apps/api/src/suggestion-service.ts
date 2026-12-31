/**
 * Suggested edits on a site's html pages, for the API routes, both MCP servers and pull: list,
 * make, drop or reject, take in with a publish, and a version's credit (suggestions.ts keeps the
 * records and their fold; @fling/doc reads and splices the files).
 *
 * Every operation is a 404 while the instance has suggested edits off (`suggestEdits`), and finds
 * the site by name through policy (`comment.read`: whoever takes part in its review); a refusal
 * is the same 404 as a site nobody holds. A page belongs to the site, or to the live Path whose
 * folder it is under (`targetForFile`), and its suggestions to that target: suggesting is
 * `site.suggest`, taking in and rejecting `suggestion.take`, both asked of the target
 * (`Target.policy`: a Path's owners and publishers, under the site's setting).
 *
 * Who sees what: the suggestions of a target are listed only to people who can suggest there or
 * take them in; anyone else gets an empty list with `can` and why they can't suggest (`blocked`).
 * A `replaced` suggestion is listed only to its author. Whether an open suggestion is `stale` is
 * worked out against the target's current version as it is read (`staleSuggestions`).
 *
 * Making one (`createSuggestion`) checks it against the version being served: the shell's
 * `versionId` must be the target's current one, and the block must be in the file as the shell
 * hashed it (`blockInFile`, `hash`), else 409 `stale`. Its new contents are cleaned again here
 * (`cleanSuggestion`, 400 `invalid_suggestion` when they can't take the block's place: a block the
 * editor doesn't offer, a <script> or <style> among them), and the summaries the panel and the
 * credit show are made from the file and the cleaned contents. A target holds so many suggestions,
 * so many from one person and so many bytes of them (409 `too_many_suggestions`), checked and
 * appended atomically (`appendWithRoom`), and its log is compacted when it holds much more than
 * they need.
 *
 * Publishing accepted (`publishSuggestions`) splices the chosen open suggestions into the current
 * version's bytes (`applySuggestions`, bytes outside each block untouched) and publishes just the
 * files that changed on that version (`publishBytes` with a base: 409 `base_changed` when someone
 * published meanwhile), so it goes through admission and the secret scan like any publish; going
 * live takes them in (publication.ts `goLive`, suggestions.ts `recordTakeIn`).
 *
 * Every change tells the site's live room (`suggestionsChanged`), so open review pages refetch,
 * and the site's webhooks (webhooks/emit.ts): a suggestion made, dropped, rejected or taken in.
 */
import {
  applySuggestions,
  blockInFile,
  type Chain,
  chainKey,
  cleanSuggestion,
  hash,
  SuggestionInputSchema,
  summarise,
} from '@fling/doc/html'
import {
  type CreateSuggestionRequest,
  displayPublishPath,
  type PublishSuggestionsRequest,
  type PublishSuggestionsResponse,
  pathForFile,
  type SuggestBlocked,
  type SuggestionList,
  type SuggestionStatus,
  type Suggestion as SuggestionView,
  siteLabel,
  siteUrl,
  type VersionSuggestions,
} from '@fling/shared'
import { AppendConflict } from './doc-log/types.ts'
import { ApiError, badRequest, conflict, notFound } from './lib/errors.ts'
import { newId } from './lib/ids.ts'
import type { Acting } from './notifications/notify.ts'
import { isLivePath, requireTarget } from './paths.ts'
import { type Actor, can, type Principal, userActor } from './policy.ts'
import { publishBytes } from './publication.ts'
import { actorOn, resolveSite } from './sites.ts'
import type { SiteRecord, User } from './store/types.ts'
import {
  appendSuggestions,
  compactSuggestions,
  entryBytes,
  ownReplaced,
  planTakeIn,
  readSuggestions,
  readSuggestionsLog,
  readVersionSuggestions,
  type SuggestedBody,
  type Suggestion,
  type SuggestionsLog,
  staleSuggestions,
  suggestEditsOn,
  suggestionsChanged,
  suggestionsDoc,
  versionSource,
} from './suggestions.ts'
import { type Target, targetOf } from './target.ts'
import type { Deps } from './types.ts'
import { emitWebhook } from './webhooks/emit.ts'

/** The most suggestions a target holds at once (open, replaced and rejected together). */
export const SUGGESTIONS_PER_TARGET_MAX = 500

/** The most suggestions one person has waiting on a target at once (open and replaced). */
export const SUGGESTIONS_PER_AUTHOR_MAX = 100

/** The most a target's suggestions weigh together, as the log keeps them (UTF-8 bytes of JSON). */
export const SUGGESTIONS_BYTES_PER_TARGET_MAX = 4 * 1024 * 1024

/**
 * How much more than its suggestions need a target's log may hold before a new suggestion compacts
 * it: entries (each changed or dropped suggestion leaves one), and their bytes.
 */
export const SUGGESTIONS_LOG_SLACK = { entries: 100, bytes: 1024 * 1024 }

/** How often a new suggestion that lost a race for the log checks the caps again. */
const APPEND_ATTEMPTS = 5

const tooMany = (message: string) => new ApiError(409, 'too_many_suggestions', message)

/**
 * 409 `too_many_suggestions` unless the target has room for `body` from `by`: the suggestions it
 * would hold (not counting `by`'s own that it replaces) within SUGGESTIONS_PER_TARGET_MAX and
 * SUGGESTIONS_BYTES_PER_TARGET_MAX, and `by`'s within SUGGESTIONS_PER_AUTHOR_MAX.
 */
function checkRoom(target: Target, log: SuggestionsLog, body: SuggestedBody, by: string) {
  const { fold } = log
  const replaced = ownReplaced(fold, body, by)
  const freed = replaced.reduce((n, s) => n + entryBytes(suggestedBody(s)), 0)
  const held = fold.open.length + fold.replaced.length + fold.rejected.length - replaced.length
  if (held >= SUGGESTIONS_PER_TARGET_MAX) {
    throw tooMany(
      `${target.what} has ${SUGGESTIONS_PER_TARGET_MAX} suggestions waiting, the most it can have: its owners take them in or reject some first`
    )
  }
  if (log.bytes - freed + entryBytes(body) > SUGGESTIONS_BYTES_PER_TARGET_MAX) {
    throw tooMany(
      `${target.what} has as much in suggestions waiting as it can hold (${SUGGESTIONS_BYTES_PER_TARGET_MAX / 1024 / 1024} MB): its owners take them in or reject some first`
    )
  }
  const mine = [...fold.open, ...fold.replaced].filter(s => s.by === by).length - replaced.length
  if (mine >= SUGGESTIONS_PER_AUTHOR_MAX) {
    throw tooMany(
      `You have ${SUGGESTIONS_PER_AUTHOR_MAX} suggestions waiting on ${target.what}, the most one person can have: drop some, or wait for its owners to take them in or reject them`
    )
  }
}

/** A suggestion as its `suggested` entry has it, to weigh it as the log does. */
const suggestedBody = (s: Suggestion): SuggestedBody => ({
  id: s.id,
  file: s.file,
  chain: s.chain,
  blockKey: s.blockKey,
  kind: s.kind,
  table: s.table,
  beforeHash: s.beforeHash,
  after: s.after,
  beforeText: s.beforeText,
  afterText: s.afterText,
})

/**
 * Appends a new suggestion once the target has room for it (`checkRoom`), compacting the log first
 * when it holds much more than its suggestions need (SUGGESTIONS_LOG_SLACK). The append lands only
 * if nothing was appended since the caps were checked (`ifLast`), so racing suggestions never take
 * the target past them; one that loses reads and checks again.
 */
async function appendWithRoom(
  deps: Deps,
  target: Target,
  doc: string,
  by: string,
  at: string,
  body: SuggestedBody
) {
  for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt++) {
    const log = await readSuggestionsLog(deps.docLog, doc)
    if (
      log.waste.entries >= SUGGESTIONS_LOG_SLACK.entries ||
      log.waste.bytes >= SUGGESTIONS_LOG_SLACK.bytes
    ) {
      await compactSuggestions(deps.docLog, doc)
    }
    checkRoom(target, log, body, by)
    try {
      const [logged] = await appendSuggestions(
        deps.docLog,
        doc,
        by,
        at,
        [{ kind: 'suggested', body }],
        { ifLast: log.last }
      )
      return logged
    } catch (err) {
      if (!(err instanceof AppendConflict)) throw err
    }
  }
  throw new ApiError(429, 'busy', 'Too many changes at once: try again in a moment')
}

/** 404 unless the instance has suggested edits on. */
export function requireSuggestEdits(deps: Deps) {
  if (!suggestEditsOn(deps.config)) {
    throw notFound('Suggested edits are turned off on this instance')
  }
}

/** The site named `name` and the user resolved against it, if they take part in its review. */
async function reviewSite(deps: Deps, user: User, name: string) {
  requireSuggestEdits(deps)
  return resolveSite(deps, userActor(user), name, 'comment.read')
}

/** Where a target's pages are in the site: `''`, or a Path's `<folder>/`. */
const prefixOf = (target: Target) => (target.path ? `${target.path.folder}/` : '')

/**
 * The target a file of the site belongs to: the live Path its first folder is (a Path hides the
 * site's own copy of its folder), else the site.
 */
export async function targetForFile(deps: Deps, site: SiteRecord, file: string): Promise<Target> {
  const slash = file.indexOf('/')
  if (slash > 0) {
    const path = await deps.store.getPath(site.id, file.slice(0, slash))
    if (path && isLivePath(path)) return targetOf(site, path)
  }
  return targetOf(site)
}

/** The site's targets with suggestions to list: the site and its live Paths, or one Path. */
async function targetsOf(deps: Deps, site: SiteRecord, folder?: string): Promise<Target[]> {
  if (folder !== undefined) {
    const path = await deps.store.getPath(site.id, folder)
    if (!path) throw notFound(`"${site.name}" has no Path ${displayPublishPath(folder)}`)
    return [targetOf(site, path)]
  }
  const paths = (await deps.store.listPaths(site.id)).filter(isLivePath)
  return [targetOf(site), ...paths.map(p => targetOf(site, p))]
}

/** What the actor may do with a target's suggestions. */
async function rightsOn(deps: Deps, siteActor: Actor, target: Target) {
  const actor = await actorOn(deps, siteActor, target.policy)
  return {
    actor,
    suggest: can(actor, 'site.suggest', target.policy),
    take: can(actor, 'suggestion.take', target.policy),
  }
}

/** Why the actor can't suggest on the site: nobody can, or they aren't among those who can. */
const blockedOn = (site: SiteRecord): SuggestBlocked =>
  (site.suggest?.level ?? 'off') === 'off' ? 'off' : 'not_chosen'

/** Display names of the people who made `suggestions`, each looked up once. */
async function namesOf(deps: Deps, emails: readonly string[]): Promise<Map<string, string>> {
  const found = await Promise.all(
    [...new Set(emails)].map(async e => [e, (await deps.store.getUser(e))?.name?.trim()] as const)
  )
  return new Map(found.filter((f): f is [string, string] => !!f[1] && f[1] !== f[0]))
}

/** A suggestion as clients see it. */
function toView(
  s: Suggestion,
  target: Target,
  status: SuggestionStatus,
  me: string | null,
  take: boolean,
  names: ReadonlyMap<string, string>
): SuggestionView {
  const byName = names.get(s.by)
  return {
    id: s.id,
    file: s.file,
    path: pathForFile(s.file),
    ...(target.path ? { pathFolder: target.path.folder } : {}),
    chain: s.chain,
    blockKey: s.blockKey,
    kind: s.kind,
    table: s.table,
    beforeHash: s.beforeHash,
    after: s.after,
    beforeText: s.beforeText,
    afterText: s.afterText,
    by: s.by,
    ...(byName ? { byName } : {}),
    at: s.at,
    status,
    ...(s.replacedBy ? { replacedBy: s.replacedBy } : {}),
    ...(s.decidedBy ? { decidedBy: s.decidedBy } : {}),
    canDrop: s.by === me && status !== 'rejected',
    canDecide: take && (status === 'open' || status === 'stale'),
  }
}

/** A target's suggestions `me` may see and their status (see the header), oldest first. */
async function targetSuggestions(
  deps: Deps,
  target: Target,
  me: string | null
): Promise<{ list: Suggestion[]; status: Map<string, SuggestionStatus> }> {
  const fold = await readSuggestions(deps.docLog, suggestionsDoc(target.storage))
  const stale = await staleSuggestions(
    fold.open,
    versionSource(deps.blobs, target.storage, target.current, prefixOf(target))
  )
  const status = new Map<string, SuggestionStatus>()
  for (const s of fold.open) status.set(s.id, stale.has(s.id) ? 'stale' : 'open')
  for (const s of fold.replaced) if (s.by === me) status.set(s.id, 'replaced')
  for (const s of fold.rejected) status.set(s.id, 'rejected')
  const list = [...fold.open, ...fold.replaced, ...fold.rejected]
    .filter(s => status.has(s.id))
    .sort((a, b) => a.seq - b.seq)
  return { list, status }
}

/** GET /api/sites/:name/suggestions[?path=<folder>]: the site's and its live Paths', or one Path's. */
export async function listSuggestions(
  deps: Deps,
  user: User,
  name: string,
  opts: { path?: string } = {}
): Promise<SuggestionList> {
  const { site, actor } = await reviewSite(deps, user, name)
  const targets = await targetsOf(deps, site, opts.path)
  const main = targets[0] as Target
  const listed: { s: Suggestion; target: Target; status: SuggestionStatus; take: boolean }[] = []
  let canSuggest = false
  let canTake = false
  for (const target of targets) {
    const rights = await rightsOn(deps, actor, target)
    if (target === main) canSuggest = rights.suggest
    canTake ||= rights.take
    if (!rights.suggest && !rights.take) continue
    const { list, status } = await targetSuggestions(deps, target, user.email)
    for (const s of list) {
      listed.push({ s, target, status: status.get(s.id) as SuggestionStatus, take: rights.take })
    }
  }
  const names = await namesOf(
    deps,
    listed.map(l => l.s.by)
  )
  return {
    site: {
      name: site.name,
      url: siteUrl(siteLabel(site.name), deps.config.sitesDomain, `${deps.config.siteScheme}:`),
    },
    versionId: main.current,
    targets: targets.map(t => ({
      ...(t.path ? { pathFolder: t.path.folder } : {}),
      versionId: t.current,
    })),
    can: { suggest: canSuggest, take: canTake },
    ...(canSuggest ? {} : { blocked: blockedOn(site) }),
    suggestions: listed.map(l => toView(l.s, l.target, l.status, user.email, l.take, names)),
  }
}

/** POST /api/sites/:name/suggestions: suggest a change to one block of a page (see the header). */
export async function createSuggestion(
  deps: Deps,
  user: User,
  name: string,
  input: CreateSuggestionRequest,
  acting: Acting = {}
): Promise<SuggestionView> {
  const { site, actor } = await reviewSite(deps, user, name)
  const parsed = SuggestionInputSchema.safeParse({ ...input, table: input.table ?? false })
  if (!parsed.success) {
    throw badRequest(
      `That suggestion can't be made: ${parsed.error.issues.map(i => `${i.path.join('.') || 'it'} ${i.message}`).join('; ')}`,
      'invalid_suggestion'
    )
  }
  const s = parsed.data
  const chain = s.chain as Chain
  const target = await targetForFile(deps, site, s.file)
  const rights = await rightsOn(deps, actor, target)
  if (!rights.suggest) throw notFound(`No site named "${name}"`)
  const staleError = () =>
    conflict(
      `The page changed since you opened it: reload it and suggest again on what is there now`,
      'stale'
    )
  if (target.current === null || target.current !== input.versionId) throw staleError()
  const source = await versionSource(
    deps.blobs,
    target.storage,
    target.current,
    prefixOf(target)
  )(s.file)
  if (source === null) throw notFound(`"${name}" has no page ${s.file}`)
  const before = blockInFile(source, chain, s.kind)
  if (before === null || (await hash(before)) !== s.beforeHash) throw staleError()
  const after = cleanSuggestion({ chain, kind: s.kind, table: s.table, after: s.after })
  if (after === null) {
    throw badRequest(
      'A suggestion that changes what a block is must be one list and nothing else',
      'invalid_suggestion'
    )
  }
  const doc = suggestionsDoc(target.storage)
  const at = deps.clock.now().toISOString()
  const body: SuggestedBody = {
    id: newId(),
    file: s.file,
    chain,
    blockKey: chainKey(chain),
    kind: s.kind,
    table: s.table,
    beforeHash: s.beforeHash,
    after,
    beforeText: summarise(before, s.table),
    afterText: summarise(after, s.table),
  }
  const logged = await appendWithRoom(deps, target, doc, user.email, at, body)
  await suggestionsChanged(deps, site.id)
  await emitWebhook(
    deps,
    site,
    {
      type: 'suggestion.created',
      cause: `${site.id}:${body.id}`,
      actor: user.email,
      place: { target, page: pathForFile(body.file) },
      data: {
        suggestionId: body.id,
        file: body.file,
        block: body.blockKey,
        before: body.beforeText,
        after: body.afterText,
        versionId: input.versionId,
      },
    },
    acting
  )
  const made: Suggestion = {
    ...body,
    by: user.email,
    at,
    seq: logged?.seq ?? 0,
    status: 'open',
  }
  return toView(made, target, 'open', user.email, rights.take, await namesOf(deps, [user.email]))
}

/**
 * The suggestion `id` on one of the site's targets the actor may see suggestions on, with the
 * target and their rights there; else 404.
 */
async function findSuggestion(deps: Deps, siteActor: Actor, site: SiteRecord, id: string) {
  for (const target of await targetsOf(deps, site)) {
    const fold = await readSuggestions(deps.docLog, suggestionsDoc(target.storage))
    const s = [...fold.open, ...fold.replaced, ...fold.rejected].find(x => x.id === id)
    if (!s) continue
    const rights = await rightsOn(deps, siteActor, target)
    const me = siteActor.kind === 'user' ? siteActor.email : null
    if (s.by !== me && !rights.take) break
    return { s, target, rights }
  }
  throw notFound(`No suggestion ${id} on "${site.name}"`)
}

/**
 * DELETE /api/sites/:name/suggestions/:id: its author drops it (open, stale or replaced); an owner
 * or publisher of its target rejects an open one (`suggestion.take`), kept for the next version's
 * credit. Anything else is a 404.
 */
export async function removeSuggestion(
  deps: Deps,
  user: User,
  name: string,
  id: string,
  acting: Acting = {}
): Promise<{ status: 'dropped' | 'rejected' }> {
  const { site, actor } = await reviewSite(deps, user, name)
  const { s, target, rights } = await findSuggestion(deps, actor, site, id)
  const doc = suggestionsDoc(target.storage)
  const at = deps.clock.now().toISOString()
  let status: 'dropped' | 'rejected'
  if (s.by === user.email && s.status !== 'rejected') {
    await appendSuggestions(deps.docLog, doc, user.email, at, [{ kind: 'dropped', body: { id } }])
    status = 'dropped'
  } else if (rights.take && s.status === 'open') {
    await appendSuggestions(deps.docLog, doc, user.email, at, [
      { kind: 'rejected', body: { id, by: user.email } },
    ])
    status = 'rejected'
  } else {
    throw notFound(`No suggestion ${id} on "${name}" to drop or reject`)
  }
  await suggestionsChanged(deps, site.id)
  await emitWebhook(
    deps,
    site,
    {
      type: status === 'dropped' ? 'suggestion.removed' : 'suggestion.rejected',
      cause: `${site.id}:${id}`,
      actor: user.email,
      place: { target, page: pathForFile(s.file) },
      data: { suggestionId: id, author: s.by },
    },
    acting
  )
  return { status }
}

/**
 * POST /api/sites/:name/suggestions/publish: a version of the target `base` is current for (the
 * site or a live Path) with `ids` taken in (see the header). 409 `base_changed` when `base` is no
 * longer current; 409 `stale` when none of them still fits.
 */
export async function publishSuggestions(
  deps: Deps,
  user: User,
  name: string,
  req: PublishSuggestionsRequest,
  principal: Principal
): Promise<PublishSuggestionsResponse> {
  const { site, actor } = await reviewSite(deps, user, name)
  const target = (await targetsOf(deps, site)).find(t => t.current === req.base)
  if (!target) {
    throw conflict(
      `"${name}" was published since version ${req.base}: reload the review page and choose again`,
      'base_changed'
    )
  }
  if (!(await rightsOn(deps, actor, target)).take) throw notFound(`No site named "${name}"`)
  const prefix = prefixOf(target)
  const plan = await planTakeIn(deps, target.storage, prefix, req.base, req.ids)
  const read = versionSource(deps.blobs, target.storage, req.base, prefix)
  const byFile = new Map<string, Suggestion[]>()
  for (const s of plan.took) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s])
  const files: { path: string; bytes: Uint8Array }[] = []
  const applied: string[] = []
  const stale = [...plan.skipped]
  for (const [file, list] of byFile) {
    const source = await read(file)
    if (source === null) {
      stale.push(...list.map(s => s.id))
      continue
    }
    const spliced = await applySuggestions(source, list as (Suggestion & { chain: Chain })[])
    stale.push(...spliced.stale.map(s => s.id))
    if (spliced.applied.length === 0) continue
    applied.push(...spliced.applied.map(s => s.id))
    files.push({ path: file, bytes: new TextEncoder().encode(spliced.output) })
  }
  if (files.length === 0) {
    throw conflict(
      'None of those suggestions fits the page as it is now: their blocks changed since',
      'stale'
    )
  }
  const published = await publishBytes(deps, user, name, files, {
    principal,
    base: req.base,
    ...(target.path ? { path: target.path.folder } : {}),
    suggestions: applied,
  })
  const took = published.suggestions?.took ?? []
  const url = published.site.url + (target.path ? `${encodeURIComponent(target.path.folder)}/` : '')
  return {
    versionId: published.versionId,
    url,
    took,
    stale: [...new Set([...stale, ...(published.suggestions?.skipped ?? [])])],
  }
}

/**
 * GET /api/sites/:name/versions/:versionId/suggestions[?path=<folder>]: what the version took in
 * and what was rejected since the version before, for whoever reads the target's versions.
 */
export async function versionSuggestions(
  deps: Deps,
  user: User,
  name: string,
  versionId: string,
  folder?: string
): Promise<VersionSuggestions> {
  requireSuggestEdits(deps)
  const { target } = await requireTarget(deps, user, name, folder, 'version.read')
  const version = await deps.store.getVersion(target.ref, versionId)
  if (version?.status !== 'complete') throw notFound(`No version ${versionId} of ${target.what}`)
  const credit = (await readVersionSuggestions(deps.blobs, target.storage, versionId)) ?? {
    took: [],
    rejected: [],
  }
  const names = await namesOf(
    deps,
    [...credit.took, ...credit.rejected].map(c => c.by)
  )
  const named = <T extends { by: string }>(c: T) => {
    const byName = names.get(c.by)
    return byName ? { ...c, byName } : c
  }
  return { took: credit.took.map(named), rejected: credit.rejected.map(named) }
}

/**
 * For a pull of the target's current version (pull.ts): its open suggestions that still fit, and
 * the ids of those that don't, when the actor takes them in there; null otherwise.
 */
export async function suggestionsToPull(
  deps: Deps,
  siteActor: Actor,
  target: Target
): Promise<{ suggestions: SuggestionView[]; stale: string[] } | null> {
  if (!suggestEditsOn(deps.config) || target.current === null) return null
  const rights = await rightsOn(deps, siteActor, target)
  if (!rights.take) return null
  const me = siteActor.kind === 'user' ? siteActor.email : null
  const { list, status } = await targetSuggestions(deps, target, me)
  const open = list.filter(s => status.get(s.id) === 'open')
  const names = await namesOf(
    deps,
    open.map(s => s.by)
  )
  return {
    suggestions: open.map(s => toView(s, target, 'open', me, true, names)),
    stale: list.filter(s => status.get(s.id) === 'stale').map(s => s.id),
  }
}
