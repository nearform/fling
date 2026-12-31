/**
 * Site lifecycle around publication (publication.ts makes versions live, rollback included): name
 * checks, listing, settings, share links, archive, delete. The route table is a projection of
 * the store, written after every save (`writeSite`; route-sync.ts).
 *
 * Names are one global namespace (first come, first served). Deleting a site frees its name;
 * archiving keeps it.
 *
 * Access: a site is found by its name (through the name claim, whoever owns it), then policy.ts
 * decides whether the user may do the action. Refusals look exactly like a missing site (404), so
 * the API never confirms that someone else's site exists beyond what `checkName` says.
 *
 * Access levels (access.ts): a site is open to its owner only, every member, an audience, or
 * anyone (`applyAccess`, through `updateSite` and a new site's first deploy, `initialAccess`). A
 * new site that names no level gets the instance's default (`SITE_DEFAULT_ACCESS`).
 *
 * Audiences: the owner may limit a private site to listed addresses and groups (`applyAudience`
 * through `updateSite`), each address one the instance would let sign in or one they invite as a
 * guest (invitations.ts, with `INVITES` on), each group one that exists (named by slug, stored by
 * id). A restricted site (an audience, or only the owner) has a
 * route value carrying `r: 1`, and the edge wants a site pass, which `/auth/login` hands to whoever
 * policy lets view it (`signedInReturn`). Deleting a group takes it out of the audiences that name
 * it, never widening one (`dropGroup`).
 *
 * Shared with me (`listShared`): the private sites of others that the user may see, listed from
 * their direct grants and their groups' site items, which carry each site's listing, and from the
 * site directory for those open to every member.
 *
 * Owners and publishers (site-roles.ts): the owners may name other members, people or groups, as
 * owners or publishers (`applyRoles` through `updateSite`); the owners always keep an address.
 * A user's sites (`listSites`) are those they hold a role on: the sites they created while they
 * still do, and those their role items and their groups' role items name. Deleting a group takes
 * it out of every site's roles.
 *
 * Saving: every change to a site is a function given to `writeSite` (or `changeSite`, for a
 * user's change, which asks policy again), applied to the site as read at the start of the request
 * and written only while it is still at that revision (`SiteRecord.revision`). When someone saved
 * it meanwhile, the change is made again to the newer copy, so no request writes back a stale
 * copy over another's change.
 *
 * Thumbnails (`putThumbnail`, `siteThumbnail`; thumbnails.ts in shared): a PNG of the home page
 * that an owner's or publisher's browser takes of the current version, kept beside the site's
 * files and read by whoever may view the site.
 */
import {
  type AccessLevel,
  AUDIENCE_EMAILS_MAX,
  AUDIENCE_GROUPS_MAX,
  type Audience,
  type AudienceEmail,
  type AudienceInput,
  AudienceInputSchema,
  accessProblem,
  deletedGroupId,
  deletedGroupRef,
  initialsFromEmail,
  isGeneratedListing,
  isValidSiteName,
  type Manifest,
  type ManifestFile,
  type NameCheck,
  nameSuggestions,
  needsAudience,
  OWNER_EMAILS_MAX,
  OWNER_GROUPS_MAX,
  OwnersInputSchema,
  PUBLISHER_EMAILS_MAX,
  PUBLISHER_GROUPS_MAX,
  PublishersInputSchema,
  parseLabel,
  reviewUrl,
  type SharedSite,
  SITE_PASS_PATH,
  type Site,
  type SiteDetail,
  type SiteRole,
  type SiteRoleInput,
  type SiteRoleMembers,
  type SuggestInput,
  SuggestInputSchema,
  type SuggestSetting,
  shareLabel,
  siteLabel,
  siteObjectKey,
  siteUrl,
  slugify,
  suggestProblem,
  type Thumbnail,
  thumbnailProblem,
  type Visibility,
  WHY_SITE_NAME,
  type WhySite,
} from '@fling/shared'
import type { SitesMetrics } from '@fling/shared/metrics'
import {
  PASS_HANDOFF_TTL_SECONDS,
  signDenyHandoff,
  signPassHandoff,
} from '@fling/shared/site-cookie'
import { siteArchiveDue } from './archive-policy.ts'
import { audit } from './audit.ts'
import { admittedByConfig, asRequestUser } from './auth/standing.ts'
import { thumbnailKey } from './blobs/types.ts'
import {
  checkAddresses,
  checkMembers,
  guestsAmong,
  type Inviter,
  inviteGuests,
  inviterOf,
} from './invitations.ts'
import { mapLimit } from './lib/concurrency.ts'
import { ApiError, badRequest, conflict, notFound } from './lib/errors.ts'
import { newShareToken } from './lib/ids.ts'
import { type PageRequest, pageOfSites } from './lib/site-page.ts'
import { queueMaintenance } from './maintenance.ts'
import { actingOf, notifyAudienceChange, notifyRoleChange } from './notifications/notify.ts'
import { ensureRoomForLivePath, putPath, refreshHome } from './paths.ts'
import {
  type Action,
  type Actor,
  byAdminOnly,
  can,
  isRestricted,
  type PolicySite,
  type Principal,
  rolesOf,
  SITE_CHANGES,
  userActor,
} from './policy.ts'
import { syncRoutes } from './route-sync.ts'
import { serverDataOn } from './servers/data-route.ts'
import {
  limitsOf,
  publicServerMessage,
  renewOnRoleChange,
  serverSite,
  serversOn,
  tokenHoldersOf,
} from './servers/index.ts'
import {
  accessOfSite,
  firstOwner,
  hasListing,
  listingOf,
  type SharedListing,
  type SiteAudience,
  SiteChanged,
  type SiteRecord,
  type SiteRoleList,
  type SiteSuggest,
  type User,
  type VersionRecord,
} from './store/types.ts'
import { suggestEditsOn } from './suggestions.ts'
import { type Target, targetOf } from './target.ts'
import type { Deps } from './types.ts'
import { listedMetrics } from './views.ts'

/** A root index.html bigger than this can't be a generated listing page; don't read it. */
const MAX_LISTING_BYTES = 1024 * 1024

/**
 * What's kept at manifestKey(): the deploy manifest plus, once finalized, whether the root
 * index.html is Fling's generated "List HTML files" page (absent on versions finalized earlier).
 * A version published on a base (after a pull) keeps the whole merged version, with `layer`: the
 * version it builds on, and the paths it copies from it at finalize rather than have uploaded.
 */
export type StoredManifest = Manifest & {
  generatedIndex?: boolean
  layer?: { base: string; kept: string[] }
  /** the suggested edits a pull spliced in, taken in as it goes live (publication.ts) */
  suggestions?: string[]
}

/**
 * Is the version's root index.html the generated listing page? Reads it (it's small) to check,
 * with `read` when the caller holds the bytes.
 */
export async function detectGeneratedIndex(
  deps: Deps,
  siteId: string,
  versionId: string,
  files: readonly ManifestFile[],
  read: (path: string) => Promise<Uint8Array | null> = path =>
    deps.blobs.get(siteObjectKey(siteId, versionId, path))
): Promise<boolean> {
  const index = files.find(f => f.path === 'index.html')
  if (!index || index.size > MAX_LISTING_BYTES) return false
  const bytes = await read('index.html')
  return bytes ? isGeneratedListing(new TextDecoder().decode(bytes)) : false
}

const protocol = (deps: Deps) => `${deps.config.siteScheme}:`

/**
 * The caller's role on the site, as clients show it: owner, publisher, or an admin administering
 * it; none for anyone else.
 */
export function siteRoleOf(actor: Actor, site: SiteRecord): SiteRole | undefined {
  const [role] = rolesOf(actor, site)
  if (role === 'owner' || role === 'publisher') return role
  return role === 'admin' || role === 'admin-token' ? 'admin' : undefined
}

/**
 * The site as `actor` (resolved against it, `actorOn`) sees it: with their role, and the share
 * link only if they may read it (not a publisher).
 */
/**
 * Whether the actor may pull the site's current version (`pullable`, pull.ts): `site.pull`, while
 * it has one; an archived site's also needs `version.read`.
 */
export const canPullCurrent = (actor: Actor, site: SiteRecord): boolean =>
  site.currentVersionId !== null &&
  can(actor, 'site.pull', site) &&
  (!site.archived || can(actor, 'version.read', site))

export function toSite(deps: Deps, actor: Actor, site: SiteRecord): Site {
  const { sitesDomain } = deps.config
  const role = siteRoleOf(actor, site)
  return {
    name: site.name,
    url: siteUrl(siteLabel(site.name), sitesDomain, protocol(deps)),
    visibility: site.visibility,
    spa: site.spa,
    archived: site.archived,
    currentVersionId: site.currentVersionId,
    shareUrl:
      site.shareToken && can(actor, 'share.read', site)
        ? siteUrl(shareLabel(site.shareToken), sitesDomain, protocol(deps))
        : null,
    access: accessOfSite(site),
    restricted: isRestricted(site),
    audienceSize: site.audience.emails.length + site.audience.groups.length,
    audienceGroups: site.audience.groups.length,
    ...(role ? { role } : {}),
    canPull: canPullCurrent(actor, site),
    ...(site.thumbnail ? { thumbnail: site.thumbnail } : {}),
    ...(site.server?.live ? { hasServer: true } : {}),
    ...(site.keep ? { keep: true } : {}),
    ...(site.archived && site.archivedAt ? { archivedAt: site.archivedAt } : {}),
    ...(site.archived && site.archivedBy ? { archivedBy: site.archivedBy } : {}),
    createdAt: site.createdAt,
    updatedAt: site.updatedAt,
  }
}

/**
 * The audience as its owner sees it: each address, whether it has signed in yet and whether it is a
 * guest (`guestsAmong`); each group by
 * slug, with its name and size. A group that has been deleted (kept because it was the only entry,
 * `dropGroup`) is `deleted`, named by its reference.
 */
export function audienceOf(deps: Deps, site: SiteRecord): Promise<Audience> {
  return peopleOf(deps, site.audience)
}

/**
 * Addresses and groups (an audience, the owners or the publishers) as the API reports them: each
 * address, whether it has signed in yet and whether it is a guest; each group by slug, with its
 * name and size, or `deleted`.
 */
async function peopleOf(
  deps: Deps,
  list: SiteAudience | SiteRoleList
): Promise<{ emails: AudienceEmail[]; groups: Audience['groups'] }> {
  const [known, guests, groups] = await Promise.all([
    deps.store.knownEmails(list.emails),
    guestsAmong(deps, list.emails),
    deps.store.getGroups(list.groups),
  ])
  const byId = new Map(groups.map(g => [g.id, g]))
  return {
    emails: list.emails.map(email => ({
      email,
      known: known.has(email),
      ...(guests.has(email) ? { guest: true } : {}),
    })),
    groups: list.groups.map(id => {
      const g = byId.get(id)
      return g
        ? { slug: g.slug, name: g.name, size: g.size }
        : { slug: deletedGroupRef(id), name: 'a deleted group', size: 0, deleted: true }
    }),
  }
}

/** Who can suggest edits to the site as the API reports it (`peopleOf`); absent is `off`. */
export async function suggestView(
  deps: Deps,
  site: Pick<SiteRecord, 'suggest'>
): Promise<SuggestSetting> {
  const setting = site.suggest ?? NO_SUGGEST()
  return { level: setting.level, ...(await peopleOf(deps, setting)) }
}

/** Nobody can suggest edits: a site's setting until its owners change it. */
const NO_SUGGEST = (): SiteSuggest => ({ level: 'off', emails: [], groups: [] })

/** The site's owners and publishers as the API reports them (`peopleOf`). */
export async function rolesView(
  deps: Deps,
  site: Pick<SiteRecord, 'owners' | 'publishers'>
): Promise<{ owners: SiteRoleMembers; publishers: SiteRoleMembers }> {
  const [owners, publishers] = await Promise.all([
    peopleOf(deps, site.owners),
    peopleOf(deps, site.publishers),
  ])
  return { owners, publishers }
}

const SUGGESTION_COUNT = 3
const MAX_CANDIDATES = 48

/** The first few free names from nameSuggestions(): `<base>-<initials>`, `<base>-<initials>2`, … */
export async function freeNameSuggestions(deps: Deps, user: User, base: string) {
  const initials = initialsFromEmail(user.email)
  const free: string[] = []
  let checked = 0
  for (let batch = 6; free.length < SUGGESTION_COUNT && checked < MAX_CANDIDATES; batch *= 2) {
    const candidates = nameSuggestions(base, initials, Math.min(checked + batch, MAX_CANDIDATES))
      .slice(checked)
      .filter(isValidSiteName)
    checked += batch
    const claims = await Promise.all(candidates.map(n => deps.store.getNameClaim(n)))
    candidates.forEach((n, i) => {
      if (!claims[i] && free.length < SUGGESTION_COUNT && !free.includes(n)) free.push(n)
    })
  }
  return free
}

const suggestionBase = (name: string) => slugify(name) || 'site'

export async function nameTaken(deps: Deps, user: User, name: string) {
  const suggestions = await freeNameSuggestions(deps, user, name)
  const hint = suggestions.length ? ` Try ${suggestions.join(', ')}.` : ''
  return conflict(`"${name}" is already taken by someone else.${hint}`, 'name_taken', {
    suggestions,
  })
}

/** GET /api/names/:name — can this user fling to `name`? */
export async function checkName(deps: Deps, user: User, name: string): Promise<NameCheck> {
  if (!isValidSiteName(name)) {
    return {
      name,
      status: 'invalid',
      suggestions: await freeNameSuggestions(deps, user, suggestionBase(name)),
    }
  }
  const yours: NameCheck = { name, status: 'yours', suggestions: [] }
  const taken = async (): Promise<NameCheck> => ({
    name,
    status: 'taken',
    suggestions: await freeNameSuggestions(deps, user, name),
  })
  const site = await deps.store.findSite(name)
  if (site) return can(await siteActor(deps, user, site), 'site.deploy', site) ? yours : taken()
  // A claim without a site (only ever transient): it is the claimant's.
  const claim = await deps.store.getNameClaim(name)
  if (!claim) return { name, status: 'available', suggestions: [] }
  return claim.email === user.email ? yours : taken()
}

/**
 * The instance's why-fling site, when anyone may open it: public, live and not archived. A site of
 * that name that is not public gives `null`, the same as none, so it reveals nothing.
 */
export async function whySite(deps: Deps): Promise<WhySite> {
  const site = await deps.store.findSite(WHY_SITE_NAME)
  const open =
    site && !site.archived && site.currentVersionId && can({ kind: 'anonymous' }, 'site.view', site)
  return {
    url: open ? siteUrl(siteLabel(site.name), deps.config.sitesDomain, protocol(deps)) : null,
  }
}

/** The ids of the groups `email` belongs to (one query): the one place policy's `groups` come from. */
function groupsOf(deps: Deps, email: string): Promise<string[]> {
  return deps.store.listMemberships(email)
}

/**
 * Whether policy reads the actor's groups for this site: where groups hold roles, let people in,
 * or let people suggest edits.
 */
const readsGroups = (site: SiteRecord) =>
  site.owners.groups.length > 0 ||
  site.publishers.groups.length > 0 ||
  (isRestricted(site) && site.audience.groups.length > 0) ||
  (site.suggest?.level === 'people' && site.suggest.groups.length > 0)

/**
 * The actor as policy needs them for this site: a user carries their groups where the site's
 * owners or publishers name groups, it is restricted to an audience that does, or it lets the
 * members of groups suggest edits, the only places policy reads them (so other sites cost no
 * lookup).
 */
export async function actorOn(deps: Deps, actor: Actor, site: SiteRecord): Promise<Actor> {
  if (actor.kind !== 'user' || actor.groups || !readsGroups(site)) return actor
  return { ...actor, groups: await groupsOf(deps, actor.email) }
}

/** A signed-in user as policy needs them for this site (`actorOn`). */
export function siteActor(deps: Deps, user: User, site: SiteRecord): Promise<Actor> {
  return actorOn(deps, userActor(user), site)
}

/**
 * The site named `name` and the actor resolved against it, if the actor may do every one of
 * `actions` to it; else 404, the same answer as for a name nobody holds. A change an admin may make
 * only because they are one is audited first (`site.change`, one entry per action), so it is on
 * record before it happens.
 */
export async function resolveSite(
  deps: Deps,
  actor: Actor,
  name: string,
  ...actions: [Action, ...Action[]]
): Promise<{ site: SiteRecord; actor: Actor }> {
  const site = isValidSiteName(name) ? await deps.store.findSite(name) : null
  const resolved = site ? await actorOn(deps, actor, site) : actor
  if (!site || !actions.every(a => can(resolved, a, site))) {
    throw notFound(`No site named "${name}"`)
  }
  for (const action of actions) {
    // Every delete is audited, an admin's included, by deletion.ts.
    if (SITE_CHANGES.has(action) && action !== 'site.delete') {
      await auditAdmin(deps, resolved, site, action)
    }
  }
  return { site, actor: resolved }
}

/**
 * Audit what an admin does to a site only because they are one: `site.change` for a change,
 * `site.open` for a site pass. Nothing for anyone else, nor for what they could do anyway.
 */
export async function auditAdmin(deps: Deps, actor: Actor, site: SiteRecord, action: Action) {
  if (actor.kind !== 'user' || !byAdminOnly(actor, action, site)) return
  await audit(deps, {
    action: action === 'site.view' ? 'site.open' : 'site.change',
    actor: actor.email,
    target: site.name,
    owner: firstOwner(site),
    ...(action === 'site.view' ? {} : { change: action }),
  })
}

/** The site named `name`, if the user may do every one of `actions` to it; else 404. */
export async function requireSite(
  deps: Deps,
  user: User,
  name: string,
  ...actions: [Action, ...Action[]]
): Promise<SiteRecord> {
  return (await requireSiteAs(deps, user, name, ...actions)).site
}

/** `requireSite`, with the user resolved against the site (for `toSite`). */
export function requireSiteAs(
  deps: Deps,
  user: User,
  name: string,
  ...actions: [Action, ...Action[]]
): Promise<{ site: SiteRecord; actor: Actor }> {
  return resolveSite(deps, userActor(user), name, ...actions)
}

/** How many reads of a site a change is applied to before it gives up (409 `site_changed`). */
const SITE_WRITE_ATTEMPTS = 5

export interface SiteWrite {
  /** whether `updatedAt` moves (default true): false for what is no change to the site */
  touch?: boolean
  /** whether its routes are written after (default true) */
  routes?: boolean
  /** its current version, when the caller holds it: its route is written from it, not read again */
  version?: VersionRecord
  /** whether views are counted now, when the caller read it */
  counting?: boolean
  /** only while the stored site's current version is that one (`ConditionFailed` otherwise) */
  ifCurrentVersion?: string
}

/**
 * Apply `change` to the site and write it (with its index items, `putSite`) and its routes. The
 * write holds only while the site is as `site` was read (its `revision`): when someone saved it
 * meanwhile, it is read again, `recheck` (which throws to give up: a refusal, or a change that no
 * longer applies) is asked of the newer copy, and `change` is applied to that. So a change is
 * always made to the site as it is now, never written over one it did not see. `change` returns
 * false when it leaves nothing to write. Afterwards `site` is the copy written, or the newest one
 * read. 404 when the site was deleted meanwhile or is being deleted (`deleting`), 409
 * `site_changed` when it keeps changing.
 */
export async function writeSite(
  deps: Deps,
  site: SiteRecord,
  change: (site: SiteRecord) => boolean | undefined | Promise<boolean | undefined>,
  opts: SiteWrite & { recheck?: (site: SiteRecord) => void | Promise<void> } = {}
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      const fresh = await deps.store.findSite(site.name)
      if (fresh?.id !== site.id) throw notFound(`No site named "${site.name}"`)
      becomes(site, fresh)
      await opts.recheck?.(site)
    }
    // A site being deleted takes no more saves: nothing written now would outlive the delete.
    if (site.deleting) throw notFound(`No site named "${site.name}"`)
    const oldShareToken = site.shareToken ?? undefined
    const holders = tokenHoldersOf(site)
    if ((await change(site)) === false) return false
    await renewOnRoleChange(deps, site, holders)
    if (opts.touch !== false) site.updatedAt = deps.clock.now().toISOString()
    try {
      await deps.store.putSite(
        site,
        opts.ifCurrentVersion === undefined ? {} : { ifCurrentVersion: opts.ifCurrentVersion }
      )
    } catch (err) {
      if (!(err instanceof SiteChanged)) throw err
      if (attempt < SITE_WRITE_ATTEMPTS) continue
      throw conflict(`"${site.name}" is changing: try again`, 'site_changed')
    }
    if (opts.routes !== false) {
      await syncRoutes(deps, targetOf(await newest(deps, site)), {
        oldShareToken,
        ...(opts.version ? { version: opts.version } : {}),
        ...(opts.counting === undefined ? {} : { counting: opts.counting }),
      })
    }
    return true
  }
}

/** Make `site` (the object callers hold) the copy `from`. */
function becomes(site: SiteRecord, from: SiteRecord) {
  for (const k of Object.keys(site)) delete (site as unknown as Record<string, unknown>)[k]
  Object.assign(site, from)
}

/**
 * The site as stored now, if a save newer than `site` landed after it: the routes follow the
 * newest save, whichever request writes them last.
 */
async function newest(deps: Deps, site: SiteRecord): Promise<SiteRecord> {
  const stored = await deps.store.findSite(site.name)
  return stored?.id === site.id && (stored.revision ?? 0) > (site.revision ?? 0) ? stored : site
}

/**
 * `writeSite` on behalf of `actor`, who may do `actions` to the site: when the site is read again,
 * the actor is resolved against the newer copy and asked again (404 as `resolveSite` when they no
 * longer may), then `recheck`. `change` gets the actor as resolved; so does the caller, returned.
 */
export async function changeSite(
  deps: Deps,
  actor: Actor,
  site: SiteRecord,
  actions: readonly Action[],
  change: (site: SiteRecord, actor: Actor) => boolean | undefined | Promise<boolean | undefined>,
  opts: SiteWrite & { recheck?: (site: SiteRecord, actor: Actor) => void | Promise<void> } = {}
): Promise<Actor> {
  let resolved = actor
  const { recheck, ...write } = opts
  await writeSite(deps, site, s => change(s, resolved), {
    ...write,
    recheck: async fresh => {
      resolved = await actorOn(deps, actor, fresh)
      if (!actions.every(a => can(resolved, a, fresh))) {
        throw notFound(`No site named "${fresh.name}"`)
      }
      await recheck?.(fresh, resolved)
    },
  })
  return resolved
}

/**
 * A new audience for the site, checked: every address it adds one the instance would let sign in,
 * or one `inviter` may invite (`checkAddresses`, invitations.ts), every group slug one that exists
 * (400 `unknown_group`, naming them), stored by id. A deleted group's reference (`#<id>`) keeps
 * it, if the audience already names it. Returns the audience it had: once the site is saved,
 * `inviteAdded` invites the outside addresses it added and `notifyAudienceChange` tells the
 * addresses and groups it added.
 */
export async function applyAudience(
  deps: Deps,
  site: Pick<SiteRecord, 'audience'>,
  input: AudienceInput,
  inviter: Inviter
): Promise<SiteAudience> {
  const audience = AudienceInputSchema.parse(input)
  const emails = [...new Set(audience.emails)]
  if (emails.length > AUDIENCE_EMAILS_MAX) {
    throw badRequest(`An audience holds at most ${AUDIENCE_EMAILS_MAX} addresses`)
  }
  const slugs = [...new Set(audience.groups)]
  if (slugs.length > AUDIENCE_GROUPS_MAX) {
    throw badRequest(`An audience names at most ${AUDIENCE_GROUPS_MAX} groups`)
  }
  const had = new Set(site.audience.emails)
  await checkAddresses(
    deps,
    emails.filter(e => !had.has(e)),
    inviter
  )
  const groups = await groupIds(deps, slugs, site.audience.groups)
  const before = site.audience
  site.audience = { emails, groups }
  return before
}

/**
 * Group slugs as ids, each once: every slug one that exists (400 `unknown_group`, naming them). A
 * deleted group's reference (`#<id>`) keeps it, if `current` already names it.
 */
async function groupIds(
  deps: Deps,
  slugs: readonly string[],
  current: readonly string[]
): Promise<string[]> {
  const ids = await Promise.all(
    slugs.map(async slug => {
      const kept = deletedGroupId(slug)
      if (kept !== null) return current.includes(kept) ? kept : null
      return (await deps.store.findGroup(slug))?.id ?? null
    })
  )
  const unknown = slugs.filter((_, i) => !ids[i])
  if (unknown.length) {
    throw new ApiError(400, 'unknown_group', `No group named ${unknown.join(', ')}`, {
      groups: unknown,
    })
  }
  return [...new Set(ids as string[])]
}

/**
 * New owners and publishers for the site, checked (site-roles.ts): each list within its caps,
 * every address it adds a member of the instance (`checkMembers`: never a guest, and nobody is
 * invited), every group slug one that exists, stored by id. The owners must keep an address (400
 * `last_owner`), and whoever is in both lists stays an owner only. What isn't given is kept.
 */
export async function applyRoles(
  deps: Deps,
  site: Pick<SiteRecord, 'owners' | 'publishers'>,
  input: { owners?: SiteRoleInput; publishers?: SiteRoleInput }
): Promise<void> {
  const parse = (
    given: SiteRoleInput | undefined,
    schema: typeof OwnersInputSchema,
    caps: [emails: number, groups: number, what: string]
  ) => {
    if (given === undefined) return undefined
    const parsed = schema.parse(given)
    const emails = [...new Set(parsed.emails)]
    const slugs = [...new Set(parsed.groups)]
    const [emailsMax, groupsMax, what] = caps
    if (emails.length > emailsMax) {
      throw badRequest(`A site has at most ${emailsMax} ${what} addresses`)
    }
    if (slugs.length > groupsMax)
      throw badRequest(`A site names at most ${groupsMax} ${what} groups`)
    return { emails, slugs }
  }
  const owners = parse(input.owners, OwnersInputSchema, [
    OWNER_EMAILS_MAX,
    OWNER_GROUPS_MAX,
    'owner',
  ])
  const publishers = parse(input.publishers, PublishersInputSchema, [
    PUBLISHER_EMAILS_MAX,
    PUBLISHER_GROUPS_MAX,
    'publisher',
  ])
  if (owners && owners.emails.length === 0) {
    throw new ApiError(
      400,
      'last_owner',
      'A site needs at least one person as an owner: add another owner before removing the last'
    )
  }
  const had = new Set([...site.owners.emails, ...site.publishers.emails])
  await checkMembers(
    deps,
    [...(owners?.emails ?? []), ...(publishers?.emails ?? [])].filter(e => !had.has(e))
  )
  const next = {
    owners: owners
      ? {
          emails: owners.emails,
          groups: await groupIds(deps, owners.slugs, site.owners.groups),
        }
      : site.owners,
    publishers: publishers
      ? {
          emails: publishers.emails,
          groups: await groupIds(deps, publishers.slugs, site.publishers.groups),
        }
      : site.publishers,
  }
  site.owners = next.owners
  site.publishers = {
    emails: next.publishers.emails.filter(e => !next.owners.emails.includes(e)),
    groups: next.publishers.groups.filter(g => !next.owners.groups.includes(g)),
  }
}

/**
 * Who can suggest edits to the site, checked (suggest.ts in @fling/shared): only `people` names
 * anyone (400, `suggestProblem`), each address it adds a member of the instance (`checkMembers`:
 * never a guest, and nobody is invited), each group slug one that exists, stored by id. `off` and
 * `everyone` keep no names.
 */
export async function applySuggest(
  deps: Deps,
  site: Pick<SiteRecord, 'suggest'>,
  input: SuggestInput
): Promise<void> {
  const problem = suggestProblem(input)
  if (problem) throw badRequest(problem)
  const parsed = SuggestInputSchema.parse(input)
  const current = site.suggest ?? NO_SUGGEST()
  const emails = [...new Set(parsed.emails)]
  const had = new Set(current.emails)
  await checkMembers(
    deps,
    emails.filter(e => !had.has(e))
  )
  const groups = await groupIds(deps, [...new Set(parsed.groups)], current.groups)
  site.suggest = { level: parsed.level, emails, groups }
}

/**
 * Once the site is saved with a new audience: invite as guests the outside addresses it added
 * since `before` (invitations.ts `inviteGuests`; nothing when invitations are off).
 */
export async function inviteAdded(
  deps: Deps,
  inviter: Inviter,
  site: SiteRecord,
  before: SiteAudience
) {
  const had = new Set(before.emails)
  const added = site.audience.emails.filter(e => !had.has(e) && !admittedByConfig(deps.config, e))
  if (added.length) await inviteGuests(deps, inviter, added, { via: 'share', siteId: site.id })
}

/** What an access level sets on a site. */
export type AccessFields = Pick<SiteRecord, 'visibility' | 'restricted' | 'audience'>

const NO_AUDIENCE = (): SiteAudience => ({ emails: [], groups: [] })

/**
 * Set the site's access level, checked (400 when `audience` doesn't fit it, `accessProblem`):
 * `only_me` and `members` make it private and empty the audience, `groups` and `people` make it
 * private and restricted to `audience` (`applyAudience`), and `public` keeps the private settings
 * for when it is private again. Returns the audience it had, for `notifyAudienceChange`.
 */
export async function applyAccess(
  deps: Deps,
  site: AccessFields,
  level: AccessLevel,
  audience: AudienceInput | undefined,
  inviter: Inviter
): Promise<SiteAudience> {
  const problem = accessProblem(level, audience)
  if (problem) throw badRequest(problem)
  const before = site.audience
  if (level === 'public') {
    site.visibility = 'public'
    return before
  }
  site.visibility = 'private'
  site.restricted = level !== 'members'
  if (needsAudience(level)) await applyAudience(deps, site, audience as AudienceInput, inviter)
  else site.audience = NO_AUDIENCE()
  return before
}

/**
 * Who can open a new site: the level its first deploy names (with its audience), else the
 * instance's default (`SITE_DEFAULT_ACCESS`). A new public site keeps the default's private
 * settings for when it is made private. Checked before the name is claimed, so a bad audience
 * claims nothing.
 */
export async function initialAccess(
  deps: Deps,
  req: { access?: AccessLevel; audience?: AudienceInput },
  inviter: Inviter
): Promise<AccessFields> {
  const level = req.access ?? deps.config.siteDefaultAccess
  if (req.access === undefined && req.audience !== undefined) {
    throw badRequest('`audience` goes with `access` ("groups" or "people")')
  }
  const fields: AccessFields = {
    visibility: 'private',
    restricted: deps.config.siteDefaultAccess === 'only_me',
    audience: NO_AUDIENCE(),
  }
  await applyAccess(deps, fields, level, req.audience, inviter)
  return fields
}

/**
 * Take a group out of the audiences and the roles that name it (deleting the group), never
 * widening who sees a site: an audience that names others as well loses it; one it is the only
 * entry of keeps its id, which matches nobody, so the site stays restricted to its owners until
 * they change the audience. Owners and publishers always lose it (the owners keep their
 * addresses). Each site is saved the usual way.
 */
export async function dropGroup(deps: Deps, groupId: string) {
  const [audiences, roles] = await Promise.all([
    deps.store.listGroupSites(groupId),
    deps.store.listGroupRoleSites(groupId),
  ])
  const named = new Map<string, string>()
  for (const item of audiences) named.set(item.siteId, item.name)
  for (const item of roles) named.set(item.id, item.name)
  const without = (list: SiteRoleList) => ({
    ...list,
    groups: list.groups.filter(g => g !== groupId),
  })
  for (const [siteId, name] of named) {
    const site = await deps.store.findSite(name)
    if (site?.id !== siteId) continue
    await writeSite(deps, site, s => {
      let changed = false
      const audience = s.audience
      const groups = audience.groups.filter(g => g !== groupId)
      if (groups.length < audience.groups.length && audience.emails.length + groups.length > 0) {
        s.audience = { ...audience, groups }
        changed = true
      }
      for (const role of ['owners', 'publishers'] as const) {
        if (s[role].groups.includes(groupId)) {
          s[role] = without(s[role])
          changed = true
        }
      }
      return changed
    })
  }
}

export function applySettings(site: SiteRecord, opts: { spa?: boolean; visibility?: Visibility }) {
  if (opts.spa !== undefined) site.spa = opts.spa
  if (opts.visibility !== undefined) site.visibility = opts.visibility
}

/**
 * The sites `email` holds a role on (owner or publisher), each once, newest copy first, read from
 * index items alone: the sites they created (kept only while they still hold a role), their role
 * items, and their groups' role items (`groups`, their memberships). Each copy is asked of policy,
 * so an item a role no longer backs (two saves of a site racing) lists nothing.
 */
export async function roleSites(
  deps: Deps,
  user: { email: string; guest?: true },
  groups: readonly string[]
): Promise<SiteRecord[]> {
  // A guest holds no role, even one an address or a group names.
  if (user.guest) return []
  const { email } = user
  const [created, held, viaGroups] = await Promise.all([
    deps.store.listSites(email),
    deps.store.listRoleSites(email),
    mapLimit([...groups], SHARED_READ_CONCURRENCY, id => deps.store.listGroupRoleSites(id)),
  ])
  const newest = new Map<string, SiteRecord>()
  for (const copy of [...created, ...held, ...viaGroups.flat()]) {
    const { role: _role, ...site } = copy as SiteRecord & { role?: string }
    if ((newest.get(site.id)?.updatedAt ?? '') < site.updatedAt) newest.set(site.id, site)
  }
  // No admin flag: an admin's sites are the ones they hold a role on.
  const actor: Actor = { kind: 'user', email, groups }
  return [...newest.values()].filter(s =>
    rolesOf(actor, s).some(r => r === 'owner' || r === 'publisher')
  )
}

/**
 * GET /api/sites — the sites the user owns or publishes (`roleSites`): live ones, or the archived
 * ones, in `page.sort` order (last updated first by default), all of them or, with `page.limit`,
 * one page (`pageOfSites`).
 */
export async function listSites(
  deps: Deps,
  user: User,
  archived: boolean,
  page: PageRequest = {},
  opts: { metrics?: boolean } = {}
): Promise<{ sites: Site[]; cursor?: string | null; metrics?: SitesMetrics }> {
  const groups = await listingGroups(deps, user.email)
  const actor: Actor = { ...userActor(user), groups }
  const sites = (await roleSites(deps, user, groups)).filter(
    s => s.archived === archived && (archived || s.currentVersionId !== null)
  )
  const listed = pageOfSites(sites, page)
  // Live sites only: read with the list, in one batch.
  const counted = opts.metrics && !archived ? await listedMetrics(deps, actor, sites) : undefined
  return {
    ...listed,
    sites: listed.sites.map(s => {
      const days = counted?.days.get(s.id)
      return { ...toSite(deps, actor, s), ...(days ? { days } : {}) }
    }),
    ...(counted ? { metrics: counted.metrics } : {}),
  }
}

/** Above this many groups, listing someone's sites logs `many groups` (each is a query). */
export const MANY_GROUPS = 50

/** The groups a listing reads, one query each: logged (without the person) when there are many. */
async function listingGroups(deps: Deps, email: string): Promise<string[]> {
  const groups = await groupsOf(deps, email)
  if (groups.length > MANY_GROUPS) {
    console.log(JSON.stringify({ level: 'info', msg: 'many groups', groups: groups.length }))
  }
  return groups
}

/** Group-site queries, and sites read for v1 index items, run at once while listing. */
const SHARED_READ_CONCURRENCY = 10

/** Site directory items read at once for the sites open to every member. */
const DIRECTORY_PAGE = 1000

/**
 * The live sites open to every member (access level `members`), for someone who may open such a
 * site: policy is asked of one, so a guest gets none. Read from the site directory, whose items
 * are written in the site's own transaction, so none lingers once the site is restricted.
 */
async function memberSites(deps: Deps, actor: Actor): Promise<SharedListing[]> {
  const open: PolicySite = {
    owners: NO_AUDIENCE(),
    publishers: NO_AUDIENCE(),
    visibility: 'private',
    shareToken: null,
    audience: NO_AUDIENCE(),
    restricted: false,
  }
  if (!can(actor, 'site.view', open)) return []
  const found: SharedListing[] = []
  let after: string | null = null
  for (;;) {
    const page = await deps.store.pageSites({ after, limit: DIRECTORY_PAGE })
    found.push(...page.sites.filter(s => s.access === 'members' && s.live && !s.archived))
    after = page.sites.at(-1)?.name ?? null
    if (!page.more || after === null) return found
  }
}

/**
 * GET /api/shared — the private sites of others that the user may see: those whose audience names
 * them, directly or through a group they are in, and those open to every member (`memberSites`).
 * One query for their direct grants, one for their memberships, one per group for its site items,
 * and the site directory; each item carries the site's listing (`SharedListing`), so no site is
 * read. Sites that aren't live (archived, or no current version) are left out, as are public ones,
 * whose address may be meant for someone else, and those the user owns or publishes (`roleSites`),
 * which are in their own list. In `page.sort` order (last
 * updated first by default), all of them or, with `page.limit`, one page (`pageOfSites`).
 *
 * Being in the audience is implied by the item existing (items are written and removed with the
 * audience, `putSite`), and a group counts only while the user is a member of it now. An item the
 * audience no longer backs (two saves of a site racing) lists the site's name until it is
 * cleaned, nothing more: opening the site goes through `requireSite`, policy and the edge's site
 * pass, which read the audience. A v1 item (no listing) is answered from the site itself, asked
 * of policy.
 */
export async function listShared(
  deps: Deps,
  user: User,
  page: PageRequest = {}
): Promise<{ sites: SharedSite[]; cursor?: string | null }> {
  const [grants, groups] = await Promise.all([
    deps.store.listSiteGrants(user.email),
    listingGroups(deps, user.email),
  ])
  const actor: Actor = {
    kind: 'user',
    email: user.email,
    groups,
    ...(user.guest ? { guest: true as const } : {}),
  }
  const [groupSites, held, everyone] = await Promise.all([
    mapLimit(groups, SHARED_READ_CONCURRENCY, id => deps.store.listGroupSites(id)).then(s =>
      s.flat()
    ),
    roleSites(deps, user, groups).then(sites => new Set(sites.map(s => s.id))),
    memberSites(deps, actor),
  ])
  const open = new Set(everyone.map(s => s.siteId))

  const listed = new Map<string, SharedListing>()
  const unlisted = new Map<string, string>()
  for (const item of [...grants, ...groupSites]) {
    if (!hasListing(item)) unlisted.set(item.siteId, item.name)
    else if ((listed.get(item.siteId)?.updatedAt ?? '') < item.updatedAt) {
      listed.set(item.siteId, item)
    }
  }
  const direct = new Set(grants.map(g => g.siteId))
  const viaGroups = new Map<string, string[]>()
  for (const item of groupSites) {
    viaGroups.set(item.siteId, [...(viaGroups.get(item.siteId) ?? []), item.groupId])
  }
  // An item left from before a site was opened to everyone gives way to the directory's.
  const shown = (s: SharedListing) =>
    !held.has(s.siteId) && !open.has(s.siteId) && !s.archived && s.live && s.restricted
  const visible: {
    listing: SharedListing
    direct: boolean
    groups: string[]
    everyone?: true
  }[] = [
    ...[...listed.values()].filter(shown).map(listing => ({
      listing,
      direct: direct.has(listing.siteId),
      groups: viaGroups.get(listing.siteId) ?? [],
    })),
    ...everyone
      .filter(s => !held.has(s.siteId))
      .map(listing => ({ listing, direct: false, groups: [], everyone: true as const })),
  ]

  // v1 items: read the site and ask policy, as the listing would have answered.
  const fromSites = await mapLimit(
    [...unlisted].filter(([id]) => !listed.has(id)),
    SHARED_READ_CONCURRENCY,
    async ([id, name]) => {
      const site = await deps.store.findSite(name)
      if (site?.id !== id || !shown(listingOf(site)) || !can(actor, 'site.view', site)) return []
      return [
        {
          listing: listingOf(site),
          direct: site.audience.emails.includes(user.email),
          groups: site.audience.groups.filter(g => groups.includes(g)),
        },
      ]
    }
  )
  visible.push(...fromSites.flat())

  const slugs = new Map(
    (await deps.store.getGroups([...new Set(visible.flatMap(v => v.groups))])).map(g => [
      g.id,
      g.slug,
    ])
  )
  const { sitesDomain, appOrigin, comments } = deps.config
  return pageOfSites(
    visible.map(({ listing, direct, groups, everyone }) => ({
      name: listing.name,
      url: siteUrl(siteLabel(listing.name), sitesDomain, protocol(deps)),
      ...(comments ? { reviewUrl: reviewUrl(appOrigin, listing.name) } : {}),
      owner: listing.owner,
      via: {
        direct,
        groups: groups.flatMap(id => slugs.get(id) ?? []),
        ...(everyone ? { everyone } : {}),
      },
      ...(listing.thumbnailAt ? { thumbnail: { updatedAt: listing.thumbnailAt } } : {}),
      createdAt: listing.createdAt,
      updatedAt: listing.updatedAt,
    })),
    page
  )
}

/**
 * How long after a site last changed its root page may still be missing at the edge: routes
 * reach it eventually, usually within seconds, so the sites' 404 page asks `siteArrival` before
 * saying a site that was just published is missing.
 */
export const ARRIVAL_WINDOW_SECONDS = 30

/**
 * Whether a site of this name is on its way to the edge for this viewer: it is live, they can
 * open it, and it changed in the last ARRIVAL_WINDOW_SECONDS. Anyone who can't open it, and any
 * name with no live site, gets the same `false`, so the answer says nothing about a private site.
 */
export async function siteArrival(
  deps: Deps,
  user: User,
  name: string
): Promise<{ arriving: boolean }> {
  let site: SiteRecord
  try {
    ;({ site } = await requireSiteAs(deps, user, name, 'site.view'))
  } catch (err) {
    if (err instanceof ApiError) return { arriving: false }
    throw err
  }
  if (site.archived || !site.currentVersionId) return { arriving: false }
  const age = deps.clock.now().getTime() - Date.parse(site.updatedAt)
  return { arriving: age >= 0 && age < ARRIVAL_WINDOW_SECONDS * 1000 }
}

export async function siteDetail(deps: Deps, user: User, name: string): Promise<SiteDetail> {
  const { site, actor } = await requireSiteAs(deps, user, name, 'site.read', 'version.list')
  const [versions, audience, roles, due, suggest] = await Promise.all([
    deps.store.listVersions(site),
    audienceOf(deps, site),
    rolesView(deps, site),
    siteArchiveDue(deps, site),
    suggestEditsOn(deps.config) ? suggestView(deps, site) : undefined,
  ])
  return {
    ...toSite(deps, actor, site),
    owner: firstOwner(site),
    audience,
    ...roles,
    ...(suggest ? { suggest } : {}),
    versions: versions
      .filter(v => v.status === 'complete')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(v => ({
        id: v.id,
        fileCount: v.fileCount,
        totalBytes: v.totalBytes,
        ...(v.publishedBy ? { publishedBy: v.publishedBy } : {}),
        ...(v.path ? { path: v.path } : {}),
        ...(v.base ? { base: v.base } : {}),
        ...(v.server ? { server: true } : {}),
        ...(v.suggestions ? { suggestions: v.suggestions } : {}),
        createdAt: v.createdAt,
      })),
    ...(serversOn(deps) && site.server?.live
      ? {
          server: {
            stopped: site.server.stopped === true,
            limits: limitsOf(deps, site),
            raised: { ...site.server.limits },
          },
        }
      : {}),
    ...(serversOn(deps) && site.server?.awaiting
      ? { awaitingSecrets: { ...site.server.awaiting } }
      : {}),
    ...(due ? { archiveDue: due } : {}),
    ...(serverDataOn(deps) && can(actor, 'data.read', site)
      ? { siteData: { write: !site.archived && can(actor, 'data.write', site) } }
      : {}),
  }
}

/**
 * PATCH /api/sites/:name. `access` sets the level (with `audience` for `groups` and `people`);
 * without it, `visibility` and `audience` edit those alone, and an audience edit restricts the site
 * when the audience names someone and opens it to every member when it is empty. `owners` and
 * `publishers` replace those lists (`applyRoles`), and `suggest` who can suggest edits
 * (`applySuggest`; 400 `suggestions_off` where the instance has them off).
 */
export async function updateSite(
  deps: Deps,
  user: User,
  name: string,
  patch: {
    spa?: boolean
    visibility?: Visibility
    audience?: AudienceInput
    access?: AccessLevel
    owners?: SiteRoleInput
    publishers?: SiteRoleInput
    suggest?: SuggestInput
    confirmPublicServer?: boolean
  },
  principal: Principal
): Promise<
  Site & {
    audience?: Audience
    owners?: SiteRoleMembers
    publishers?: SiteRoleMembers
    suggest?: SuggestSetting
  }
> {
  if (patch.access !== undefined && patch.visibility !== undefined) {
    throw badRequest('Pass `access` or `visibility`, not both')
  }
  const actions: Action[] = [
    ...(patch.visibility === undefined && patch.access === undefined
      ? []
      : (['site.visibility'] as const)),
    ...(patch.spa === undefined ? [] : (['site.settings'] as const)),
    ...(patch.audience === undefined && patch.access === undefined
      ? []
      : (['site.audience'] as const)),
    ...(patch.owners === undefined ? [] : (['site.owners'] as const)),
    ...(patch.publishers === undefined ? [] : (['site.publishers'] as const)),
    ...(patch.suggest === undefined ? [] : (['site.suggestions'] as const)),
  ]
  if (patch.suggest !== undefined && !suggestEditsOn(deps.config)) {
    throw badRequest('This Fling has suggested edits turned off', 'suggestions_off')
  }
  const [first = 'site.settings', ...rest] = actions
  const { site, actor } = await requireSiteAs(deps, user, name, first, ...rest)
  const roles = patch.owners !== undefined || patch.publishers !== undefined
  let rolesBefore = { owners: site.owners, publishers: site.publishers }
  let before: SiteAudience | undefined
  const inviter = inviterOf(principal)
  await changeSite(deps, actor, site, [first, ...rest], async s => {
    const goesPublic =
      s.visibility !== 'public' && (patch.visibility === 'public' || patch.access === 'public')
    if (goesPublic && s.server?.live && !patch.confirmPublicServer) {
      throw conflict(publicServerMessage(s.name), 'public_server')
    }
    rolesBefore = { owners: s.owners, publishers: s.publishers }
    if (roles) await applyRoles(deps, s, patch)
    if (patch.suggest !== undefined) await applySuggest(deps, s, patch.suggest)
    applySettings(s, patch)
    before = undefined
    if (patch.access !== undefined) {
      before = await applyAccess(deps, s, patch.access, patch.audience, inviter)
    } else if (patch.audience !== undefined) {
      before = await applyAudience(deps, s, patch.audience, inviter)
      s.restricted = s.audience.emails.length + s.audience.groups.length > 0
    }
    return true
  })
  // The invitations first: the share's email, sent later, goes only to people with standing.
  if (before) await inviteAdded(deps, inviter, site, before)
  if (before) await notifyAudienceChange(deps, user.email, site, before, actingOf(principal))
  if (roles) await notifyRoleChange(deps, user.email, site, rolesBefore, actingOf(principal))
  // The caller may have just changed their own role.
  const after = await siteActor(deps, user, site)
  return {
    ...toSite(deps, after, site),
    ...(before ? { audience: await audienceOf(deps, site) } : {}),
    ...(roles ? await rolesView(deps, site) : {}),
    ...(patch.suggest === undefined ? {} : { suggest: await suggestView(deps, site) }),
  }
}

export async function rotateShare(deps: Deps, user: User, name: string) {
  const { site, actor } = await requireSiteAs(deps, user, name, 'share.create')
  const shareToken = newShareToken()
  await changeSite(deps, actor, site, ['share.create'], s => {
    s.shareToken = shareToken
    return true
  })
  return {
    shareUrl: siteUrl(shareLabel(shareToken), deps.config.sitesDomain, protocol(deps)),
  }
}

export async function revokeShare(deps: Deps, user: User, name: string) {
  const { site, actor } = await requireSiteAs(deps, user, name, 'share.revoke')
  const as = await changeSite(deps, actor, site, ['share.revoke'], s => {
    s.shareToken = null
    return true
  })
  return toSite(deps, as, site)
}

/**
 * Take the site out of the archive (an unarchive, or a version going live): what the archive
 * held goes, and the archive policy counts it as activity (`unarchivedAt`, archive-policy.ts).
 * A warning the policy gave goes too: nothing it warned of is due any more.
 */
export function unarchive(site: SiteRecord, at: string) {
  if (site.archived) site.unarchivedAt = at
  site.archived = false
  delete site.archivedAt
  delete site.archivedBy
  delete site.policyWarning
}

/** Put the site in the archive: `by` the archive policy, or (absent) its owners or an admin. */
export function archive(site: SiteRecord, at: string, by?: 'policy') {
  if (!site.archived) site.archivedAt = at
  site.archived = true
  if (by) site.archivedBy = by
  else delete site.archivedBy
  delete site.policyWarning
}

export async function setArchived(deps: Deps, user: User, name: string, archived: boolean) {
  const { site, actor } = await requireSiteAs(deps, user, name, 'site.archive')
  const saved = await archiveTarget(deps, targetOf(site), archived, { actor })
  return toSite(deps, saved.actor ?? actor, site)
}

/**
 * Archive the target, or take it out of the archive, and what follows: its routes; a site's
 * server, dark while the site is archived or an admin stopped it; a Path's site's home page,
 * which lists it while it is live. A site is saved on behalf of `opts.actor` (its owners or an
 * admin, asked again of a newer copy) or, for the archive policy (`by`), only while `when` holds
 * of the site as saved. A Path (its owners'; whatever else changed in it, its roles, saved with
 * it) is saved only while its current version is the one read, and taken out of the archive
 * only while there is room for another live Path. Whether it was saved, and for a site saved on
 * behalf of an actor, the actor as resolved against it.
 */
export async function archiveTarget(
  deps: Deps,
  target: Target,
  archived: boolean,
  opts: { actor?: Actor; by?: 'policy'; when?: (site: SiteRecord) => boolean; at?: string } = {}
): Promise<{ written: boolean; actor?: Actor }> {
  const { site, path } = target
  const at = opts.at ?? deps.clock.now().toISOString()
  if (path) {
    if (!archived && path.archived && path.currentVersionId !== null) {
      await ensureRoomForLivePath(deps, site, path)
    }
    const base = path.currentVersionId
    path.archived = archived
    path.updatedAt = at
    await putPath(deps, site, path, base)
    await refreshHome(deps, site)
    return { written: true }
  }
  let written = false
  const change = (s: SiteRecord) => {
    written = false
    if (opts.when && !opts.when(s)) return false
    if (archived) archive(s, at, opts.by)
    else unarchive(s, at)
    written = true
    return true
  }
  let actor: Actor | undefined
  if (opts.actor) actor = await changeSite(deps, opts.actor, site, ['site.archive'], change)
  else await writeSite(deps, site, change)
  // An archived site's server goes dark with it; restored, it runs again unless an admin stopped it.
  if (written && site.server && deps.servers) {
    await deps.servers.setEnabled(serverSite(site), !site.archived && !site.server.stopped)
  }
  return { written, ...(actor ? { actor } : {}) }
}

/**
 * PUT /api/sites/:name/keep: exempt the site from the archive policy, or stop exempting it
 * (`site.keep`: its owners, and admins from their browser session, audited as `site.change`).
 * Keeping it takes back a warning the policy gave; the site's `updatedAt` stays.
 */
export async function setKeep(deps: Deps, user: User, name: string, keep: boolean) {
  const { site, actor: resolved } = await requireSiteAs(deps, user, name, 'site.keep')
  const actor = await changeSite(
    deps,
    resolved,
    site,
    ['site.keep'],
    s => {
      if ((s.keep === true) === keep) return false
      if (keep) {
        s.keep = true
        delete s.policyWarning
      } else delete s.keep
      return true
    },
    { touch: false, routes: false }
  )
  // Not kept any more: the policy looks at it again now, rather than at the sweep.
  if (!keep) await queueMaintenance(deps, site)
  return toSite(deps, actor, site)
}

/**
 * PUT /api/sites/:name/thumbnail: a PNG of the home page (`thumbnailProblem`: at most 200 KB, of a
 * thumbnail's size), taken of `versionId`. Kept only while that version is current (409
 * `version_changed` otherwise: the browser that took it gave the site page an older version than
 * is live now, and the next look takes another). The site's `updatedAt` stays: a new picture is
 * not a change to the site.
 */
export async function putThumbnail(
  deps: Deps,
  user: User,
  name: string,
  versionId: string,
  bytes: Uint8Array
): Promise<Thumbnail> {
  const { site, actor } = await requireSiteAs(deps, user, name, 'site.thumbnail')
  const problem = thumbnailProblem(bytes)
  if (problem) {
    throw new ApiError(problem.code === 'too_large' ? 413 : 400, problem.code, problem.message)
  }
  const changed = () =>
    conflict(`Version ${versionId} is not the current version of "${name}"`, 'version_changed')
  if (site.archived || site.currentVersionId !== versionId) throw changed()
  await deps.blobs.put(thumbnailKey(site.id), bytes, {
    contentType: 'image/png',
    cacheControl: 'private, no-cache',
  })
  const thumbnail = { versionId, updatedAt: deps.clock.now().toISOString() }
  // Only the thumbnail changes, on the site as it is when written: a change made while the
  // picture was stored stays.
  await changeSite(
    deps,
    actor,
    site,
    ['site.thumbnail'],
    s => {
      if (s.archived || s.currentVersionId !== versionId) throw changed()
      s.thumbnail = thumbnail
      return true
    },
    { touch: false, routes: false }
  )
  return thumbnail
}

/** GET /api/sites/:name/thumbnail: the thumbnail, for whoever may view the site; 404 without one. */
export async function siteThumbnail(
  deps: Deps,
  user: User,
  name: string
): Promise<{ bytes: Uint8Array; thumbnail: Thumbnail }> {
  const site = await requireSite(deps, user, name, 'site.view')
  const bytes = site.thumbnail ? await deps.blobs.get(thumbnailKey(site.id)) : null
  if (!site.thumbnail || !bytes) throw notFound(`"${name}" has no thumbnail`)
  return { bytes, thumbnail: site.thumbnail }
}

/**
 * Where `/auth/login` sends a signed-in user (`ret`, already through safeReturnUrl). A restricted
 * site's host, and a members-level site's to a guest, is let in only through a site pass: someone
 * policy lets view it goes by its
 * `/_fling-pass` with a 60-second handoff naming them and the site; anyone else goes the same way
 * with a 60-second deny handoff naming only the site, after which the edge answers the site as a
 * missing one (its 404 page at the address asked for). A user in another app's frame (`embed`,
 * auth/embed.ts) needs one for a members-level site too, as the frame holds no `fling_site`. An
 * admin is let in to any site, and an admin let in only as one is audited (`site.open`). Every
 * other return URL is unchanged.
 */
export async function signedInReturn(deps: Deps, user: User, ret: string): Promise<string> {
  const { config } = deps
  const suffix = `.${config.sitesDomain}`
  let url: URL
  try {
    url = new URL(ret)
  } catch {
    return ret
  }
  if (url.protocol !== `${config.siteScheme}:` || !url.host.endsWith(suffix)) return ret
  const label = parseLabel(url.host.slice(0, -suffix.length))
  if (label?.kind !== 'site') return ret
  const site = await deps.store.findSite(label.name)
  // The edge wants a pass for a restricted site, and for a members-level one from a guest.
  if (!site || site.visibility === 'public') return ret
  if (!isRestricted(site) && !user.guest && !user.embed) return ret
  // A browser session: an admin opens any site, on the record. A frame's user is never an admin.
  const viewing = user.embed ? user : asRequestUser(config, user, 'session')
  const actor = await actorOn(deps, userActor(viewing), site)
  const x = Math.floor(deps.clock.now().getTime() / 1000) + PASS_HANDOFF_TTL_SECONDS
  const key = config.secrets.siteHmacKey
  const viewer = can(actor, 'site.view', site)
  if (viewer) await auditAdmin(deps, actor, site, 'site.view')
  const t = viewer
    ? signPassHandoff({ s: site.id, e: user.email, x }, key)
    : signDenyHandoff({ s: site.id, x }, key)
  const r = encodeURIComponent(`${url.pathname}${url.search}`)
  // `p=1`: a pass the browser keeps for a frame inside another app (site-routing.ts).
  return `${url.origin}${SITE_PASS_PATH}?t=${t}&r=${r}${user.embed ? '&p=1' : ''}`
}
