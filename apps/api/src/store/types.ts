/** The persistence façade routes use, implemented once by `Records` (records.ts) over Table. */
import type {
  AccessLevel,
  ChannelId,
  CommentAnchor,
  CommentAuthor,
  CommentResponse,
  EventKey,
  InvitationRole,
  InvitationVia,
  LivePeer,
  NotificationPreferences,
  RouteFormat,
  SuggestLevel,
  VersionSuggestionCounts,
  Visibility,
  WebhookEvents,
  WebhookEventType,
  WebhookLastDelivery,
} from '@fling/shared'
import { accessLevelOf } from '@fling/shared'
import type { ServerLimits } from '../config.ts'
import { isRestricted, restrictsToAudience } from '../policy.ts'

export interface User {
  email: string
  name: string
  picture: string | null
  /** globally unique handle (shown by `fling whoami`); no longer part of site hosts */
  userSlug: string
  createdAt: string
  updatedAt: string
  /** every sign-in sets it (upsertUser); absent on users who haven't signed in since it exists */
  lastSignInAt?: string
  /**
   * When an admin last ended this person's access (`endAccess`, admin.ts): every session, API key
   * and app connection made at or before it stays dead, even after access is restored.
   */
  accessEndedAt?: string
  /**
   * Set while an admin has denied this person (`endAccess`): their standing is `none` whatever the
   * email policy or an invitation says, so they can't sign in or use any credential. Restoring
   * access removes it.
   */
  accessDeniedAt?: string
  /**
   * Never stored: set on the signed-in user of a request whose standing is `guest`
   * (auth/standing.ts), so policy (`userActor`, `principalOf`) sees it wherever the user goes.
   */
  guest?: true
  /**
   * Never stored: set on the signed-in user of a request when they are an admin (and not
   * impersonating), with how they signed in, so policy (`userActor`) gives them the admin role.
   */
  admin?: 'session' | 'token'
  /**
   * Never stored: set on the user of a request made in another app's frame (auth/embed.ts), so
   * policy lets them view and review, nothing more.
   */
  embed?: true
}

/**
 * A user as the admin's users list shows them: the `USERS/USER#<email>` index item, written with
 * the user record (and backfilled by migration 0003), so listing users is one query.
 */
export interface UserSummary {
  email: string
  name: string
  picture: string | null
  userSlug: string
  /** null: unknown (a user record from before it was always written) */
  createdAt: string | null
  /** to the day: the first sign-in of the UTC day of the last one (the user record is exact) */
  lastSignInAt: string | null
  /** a copy of the user's `accessDeniedAt`, for the list (the user record decides) */
  accessDeniedAt?: string
}

export type AuditAction =
  | 'impersonation.start'
  | 'impersonation.stop'
  | 'invitation.create'
  | 'invitation.revoke'
  /** an admin ended someone's access: their sessions, keys and app connections (`target`) */
  | 'access.end'
  /** an admin restored someone's access after ending it (`target`) */
  | 'access.restore'
  | 'site.change'
  | 'site.open'
  /** a version with a site server went live (publication, rollback): who, which site and version */
  | 'site.server_published'
  /** an admin learned whose a viewer id is (`target`: the site; `change`: the id) */
  | 'viewer.resolved'
  /** an admin chose the route table's format (`target`: the format) */
  | 'routes.format'
  /** an admin turned view counting on or off (`target`: `on` or `off`) */
  | 'usage.view_counting'
  /** a site was deleted, by anyone (`target`: its name; `siteId`; `change`: `soft` or `hard`) */
  | 'site.delete'
  /** an admin restored a deleted site (`target`: the name it came back under; `siteId`) */
  | 'site.restore'
  /** a Path was deleted on its own (`target`: `<site>/<folder>`; `siteId`; `change`: `soft` or `hard`) */
  | 'path.delete'
  /** an admin restored a Path deleted on its own (`target`: `<site>/<folder>`; `siteId`) */
  | 'path.restore'
  /** an admin deleted a deleted site's files for good, its Paths' too (`target`: its name; `siteId`) */
  | 'site.purge'
  /** an admin deleted a deleted Path's files for good (`target`: `<site>/<folder>`; `siteId`) */
  | 'path.purge'
  /** the archive policy archived a site (`actor`: ARCHIVE_POLICY_ACTOR; `target`: its name; `siteId`) */
  | 'site.archive'
  /** an admin turned the archive policy live or back to dry run (`target`: `live` or `dry_run`) */
  | 'archive_policy.switch'

/**
 * An address outside the email policy that may sign in (`INVITE#<email>/INVITE`, with a directory
 * copy at `INVITES/INVITE#<email>`). One per address: an admin's invite upgrades a guest to a
 * member, nothing demotes one, and a later invite of a revoked address starts afresh.
 */
export interface InvitationRecord {
  /** lowercase */
  email: string
  role: InvitationRole
  /** who invited them (the admin, or whoever shared) */
  invitedBy: string
  via: InvitationVia
  /** the site whose audience first named them (via `share`) */
  siteId?: string
  /** the group they were added to (via `group`) */
  groupId?: string
  createdAt: string
  /** every write sets it: what the next write is conditioned on */
  updatedAt: string
  /** set by revoking: kept for the record, and ends the access it gave */
  revokedAt?: string
}

/** A live invitation: one that hasn't been revoked. */
export const isLiveInvitation = (i: InvitationRecord | null): i is InvitationRecord =>
  i !== null && i.revokedAt === undefined

/**
 * A revocation on the edge's revocation list (`revoked:<mac>` in the route table, route-keys.ts),
 * kept at `REVOKED/<dueAt>#<mac>` so the sweep (revocations.ts) finds the ones to take off it.
 */
export interface RevocationRecord {
  /** the list key's `mac` (revocationMac): no address is kept */
  mac: string
  /** the list's value: member cookies expiring no later than this (epoch seconds) are stopped */
  before: number
  /** when it comes off the list */
  dueAt: string
}

/**
 * Maintenance a site has due (`MAINTAIN/DUE#<dueAt>#<siteId>`): at `dueAt` something it holds
 * needs work (maintenance.ts). Sorted by when, so the due ones are one query; one site may have
 * several, and the same site and time is one record.
 */
export interface MaintenanceDueRecord {
  siteId: string
  /** the site's name when it was queued: what maintenance looks it up by */
  name: string
  dueAt: string
  /**
   * The site was deleted for good: its site data and site files are deleted, a batch a run
   * (servers/data-work.ts `purgeSiteData`), rather than the site maintained.
   */
  purge?: true
}

/**
 * The route table's format (`ROUTES/FORMAT`, route-format.ts): what the API writes, chosen by an
 * admin, and maintenance's rewrite of every site's routes into it. Absent: `json`, nothing to do.
 */
export interface RouteFormatRecord {
  format: RouteFormat
  setBy: string
  setAt: string
  /** how far the rewrite has gone: the last site name done, how many so far, when it finished */
  rewrite: { after: string | null; sites: number; finishedAt?: string }
}

/**
 * View counting, as an admin set it (`VIEWS/COUNTING`, views.ts): on or off, and maintenance's
 * rollout of it to every live site. Absent: on, with every live site still to do.
 */
export interface ViewCountingRecord {
  on: boolean
  /** absent: Fling itself, for the sites live before view counting existed */
  setBy?: string
  setAt: string
  /**
   * While on: since when it has been on without a break (setting it on again while on keeps it).
   * Absent: `setAt`. What the archive policy measures counting by (archive-policy.ts).
   */
  onSince?: string
  rollout: { after: string | null; sites: number; finishedAt?: string }
}

/**
 * The archive policy's state (`ARCHIVE/POLICY`, archive-policy.ts): the admins' switch (absent:
 * dry run, never set) and what maintenance has seen of view counting.
 */
export interface ArchivePolicyRecord {
  /** live: it acts; false: dry run */
  live: boolean
  /** who set the switch, and when; absent while nobody has */
  setBy?: string
  setAt?: string
  /**
   * Since when maintenance has seen views counted without a break (the later of this and the
   * view-counting switch's `onSince` is what counts); null: it last saw them not counted;
   * absent: it hasn't looked yet.
   */
  countingSince?: string | null
}

/** What maintenance's sweep tallies of the sites' use in a lap (views.ts `tallySite`). */
export type UsageTally = import('@fling/shared/metrics').UsageTally

/** What a site's counts are added up as (views.ts): views and pushes. */
export interface SiteCounts {
  views: number
  pushes: number
}

/**
 * One bucket of a site's counts (`SITE#<id>/METRIC#<D|W|M>#<bucket>`): a UTC day (`2026-11-22`),
 * ISO week (`2026-W47`) or month (`2026-11`). Each expires on its own (views.ts).
 */
export interface SiteMetricRecord extends SiteCounts {
  size: 'D' | 'W' | 'M'
  bucket: string
}

/**
 * When a site was last viewed and pushed (`SITE#<id>/ACTIVITY`), and when its first count was
 * stored. Apart from the site record, so a count never changes the site's revision.
 */
export interface SiteActivityRecord {
  since: string
  lastViewAt?: string
  lastPushAt?: string
}

/** How far maintenance's sweep of the site directory has gone (`MAINTAIN/CURSOR`). */
export interface MaintenanceCursorRecord {
  /** the last site name swept; null at the start of a lap */
  after: string | null
  /** when the lap under way began: a lap's length is how long every site waits for a sweep */
  lapStartedAt: string
  /** how long the sweep has worked at the lap under way, over how many runs (Admin → Routes) */
  workMs?: number
  runs?: number
  /**
   * the last lap finished (Admin → Routes): how long from the lap before's end and when; how long
   * the sweep worked at it, over how many runs, for how many sites (absent on laps before these
   * were measured); absent before the first
   */
  lastLap?: { lapMs: number; finishedAt: string; workMs?: number; runs?: number; sites?: number }
  /** what the lap under way has found of the sites' use so far (views.ts `tallySite`) */
  tally?: UsageTally
  /** the tally of the last lap finished (Admin → Usage); absent before the first */
  lastUsage?: UsageTally & { lapStartedAt: string; finishedAt: string }
}

/**
 * An emailed single-use sign-in link (`MAGIC#<sha256 of the token>/MAGIC`). Only the hash of the
 * token is stored; consuming it deletes it.
 */
export interface SignInLinkRecord {
  /** sha256 hex of the token */
  hash: string
  email: string
  /** where to go once signed in (an app path or a site URL, checked when it was made) */
  return: string
  createdAt: string
  expiresAt: string
}

/**
 * Something an admin did, or an invitation someone made, kept for a while (`expiresAt`) and listed
 * newest first.
 */
export interface AuditRecord {
  /** time-sortable (newSortableId), so the AUDIT partition lists in time order */
  id: string
  at: string
  action: AuditAction
  /** who did it: the admin, or whoever invited by sharing */
  actor: string
  /** whom it was done to (site.change, site.open: the site's name) */
  target: string
  /** site.change, site.open: the site's owner */
  owner?: string
  /** site.change: what the admin did (a policy action, e.g. `site.archive`) */
  change?: string
  /** impersonation.start: when the impersonation lapses */
  until?: string
  /** impersonation.stop: true when it had already lapsed */
  lapsed?: boolean
  /** invitation.create: how it came about */
  via?: InvitationVia
  /** invitation.create: what it lets them be */
  role?: InvitationRole
  /** site.* and path.* deletes, restores and purges: the site's id (its files' prefix) */
  siteId?: string
  expiresAt: string
}

export interface ApiKeyRecord {
  id: string
  email: string
  name: string
  /** sha256 hex of the plaintext key */
  hash: string
  createdAt: string
  lastUsedAt: string | null
}

/**
 * Who may see a restricted site besides its owner: addresses, and group ids. Kept, and ignored,
 * while the site is public or open to every member.
 */
export interface SiteAudience {
  /** lowercase, each admitted by the instance's email policy when it was added */
  emails: string[]
  groups: string[]
}

/**
 * A site's owners or publishers: addresses, and group ids (`site-roles.ts` in @fling/shared). The
 * owners always hold an address.
 */
export interface SiteRoleList {
  /** lowercase, each a member of the instance when it was added */
  emails: string[]
  groups: string[]
}

/**
 * Who can suggest edits to a site (suggest.ts in @fling/shared): the level, and for `people` the
 * addresses and group ids it names. The owners and publishers are included whenever it isn't `off`.
 */
export interface SiteSuggest {
  level: SuggestLevel
  /** lowercase, each a member of the instance when it was added */
  emails: string[]
  groups: string[]
}

export interface SiteRecord {
  /** random siteId; S3 prefix `sites/<id>/` */
  id: string
  /**
   * The creator: who first deployed it. Never changes and grants nothing by itself (`owners`
   * does); it keys the name claim, the `USER#<email>/SITE#<name>` index item and the old-layout
   * version keys.
   */
  email: string
  name: string
  visibility: Visibility
  spa: boolean
  archived: boolean
  currentVersionId: string | null
  shareToken: string | null
  /** v2; older records read as the empty audience */
  audience: SiteAudience
  /**
   * Private and limited to the owner and the audience: with an empty audience, the owner alone
   * (the `only_me` access level). Absent on records written before access levels: restricted
   * exactly when the audience names someone, as they were then (`restrictsToAudience`, policy.ts).
   */
  restricted?: boolean
  /** v3; older records read as the creator alone */
  owners: SiteRoleList
  /** v3; older records read as none */
  publishers: SiteRoleList
  /** who can suggest edits; absent is `off` (nobody), so it needs no new version */
  suggest?: SiteSuggest
  /** while archived: when (absent on sites archived before the archive policy) */
  archivedAt?: string
  /** while archived: `policy` when the archive policy archived it (only those does it delete) */
  archivedBy?: 'policy'
  /** when it was last unarchived: activity, for the archive policy (archive-policy.ts) */
  unarchivedAt?: string
  /** its owners or an admin exempt it from the archive policy */
  keep?: true
  /**
   * The archive policy told its owners it will archive it (`archive`) or, archived by the policy,
   * delete it (`delete`) at `dueAt`: when (`at`). It holds only while nothing happened since (a
   * view, a publish, an unarchive: archive-policy.ts).
   */
  policyWarning?: { kind: 'archive' | 'delete'; at: string; dueAt: string }
  /**
   * Its home page's thumbnail (`thumbnailKey`, blobs/types.ts): the version it was taken of and
   * when. Absent until an owner's or publisher's browser takes one (thumbnails.ts in shared).
   * Writing it leaves `updatedAt` alone: a new picture is not a change to the site.
   */
  thumbnail?: { versionId: string; updatedAt: string }
  /** it has live Paths (PathRecord): the edge looks a request's first folder up (`p`) */
  paths?: true
  /**
   * Its rendered home page and Paths listing (`sites/<id>/_rendered/<home>.html|json`, paths.ts):
   * the hash they are named by, while it has live Paths and its home page lists them.
   */
  home?: string
  /**
   * Rendered home pages it served before (`sha`) and when they were replaced (`at`), newest
   * last: maintenance.ts deletes their objects once nothing can still be serving them.
   */
  homeOld?: { sha: string; at: string }[]
  /**
   * Its site server, once a version with one has been live: whether the current version has one,
   * where the platform reaches it (the route value's `t`), whether an admin stopped it (`/api/*` answers 503), and the limits an admin
   * raised for it (each over the instance's `SERVER_*`).
   */
  server?: SiteServerState
  /**
   * How many times the site has been saved (`putSite`): each save writes the next one, and only
   * while the stored site still has the one its caller read, so a save never writes over a change
   * it did not see (`SiteChanged`). Absent counts as 0: a site created and never saved since, or
   * last saved by code without revisions.
   */
  revision?: number
  /**
   * When a delete of the site began (deletion.ts `removeTarget`): from then on every save is
   * refused (`writeSite`, sites.ts) and its routes are kept gone (route-sync.ts), so nothing
   * written while the delete runs outlives it. Set by the delete's own save, never cleared: the
   * record goes with the delete, and a restore creates the site without it.
   */
  deleting?: string
  createdAt: string
  updatedAt: string
}

/**
 * The site changed (or was deleted) after the copy being saved was read: nothing was written. The
 * caller reads it again and decides afresh (`writeSite`, sites.ts).
 */
export class SiteChanged extends Error {
  override name = 'SiteChanged'
  constructor() {
    super('The site changed since it was read')
  }
}

export interface SiteServerState {
  /** its current version has a server (the site's `hasServer`) */
  live?: true
  /** what `SiteServers.activate` returned for it, the route value's `t` (AWS: an endpoint domain; Cloudflare: a run name) */
  target?: string
  stopped?: true
  limits?: Partial<ServerLimits>
  /** the site data quota an admin raised for this site, in bytes (the instance's is `SITE_DATA_BYTES`) */
  dataBytes?: number
  /** the site files quota an admin raised for this site, in bytes (the instance's is `SITE_FILES_BYTES`) */
  filesBytes?: number
  /** the largest site file an admin allowed this site, in bytes (the instance's is `SITE_FILE_BYTES`) */
  fileBytes?: number
  /**
   * The pending version a publish could not take live only because these declared secrets were
   * unset (409 `secrets_missing`): setting the last of them takes it live (servers/api.ts). Only
   * the latest such publish waits: staging another version of the site, or any version going
   * live, ends the wait.
   */
  awaiting?: { versionId: string; secrets: string[] }
  /**
   * The generation of the server's site data token (`FLING_DATA_TOKEN`, servers/data-route.ts):
   * one more each time a server version goes live and each time the site's owners or publishers
   * change, so a token read before then stops working. Absent counts as 0.
   */
  dataGen?: number
}

/**
 * A site secret (`SITE#<siteId>/SECRET#<name>`): its value encrypted (servers/secrets.ts), who set
 * it and when. Deleted with the site.
 */
export interface SiteSecretRecord {
  siteId: string
  name: string
  /** AES-256-GCM: base64url of iv ‖ ciphertext ‖ tag */
  sealed: string
  setBy: string
  setAt: string
}

/** A role a person or group holds on a site (policy.ts). */
export type SiteRoleName = 'owner' | 'publisher'

/**
 * A role item (`USER#<email>/ROLE#<siteId>`, `GROUP#<groupId>/ROLE#<siteId>`): a full copy of
 * the site and the role the person or group holds on it, written with the site while they hold
 * one, so the sites someone owns or publishes are one query per source. A projection: policy reads
 * the site's `owners` and `publishers`.
 */
export type SiteRoleRecord = SiteRecord & { role: SiteRoleName }

/** The person a listing names as the site's owner: its first person owner. */
export const firstOwner = (site: Pick<SiteRecord, 'email' | 'owners'>): string =>
  site.owners.emails[0] ?? site.email

/**
 * What Shared with me shows and filters on, copied from a site onto its index items (direct grants
 * and group-site items) so the list needs no read of the site. `live`: it has a current version.
 * `restricted`: policy's `isRestricted`.
 */
export interface SharedListing {
  siteId: string
  name: string
  owner: string
  createdAt: string
  updatedAt: string
  archived: boolean
  live: boolean
  restricted: boolean
  /** when its thumbnail was taken; absent while it has none */
  thumbnailAt?: string
}

/** What Shared with me shows of a site, as its index items carry it. */
export function listingOf(site: SiteRecord): SharedListing {
  return {
    siteId: site.id,
    name: site.name,
    owner: firstOwner(site),
    createdAt: site.createdAt,
    updatedAt: site.updatedAt,
    archived: site.archived,
    live: site.currentVersionId !== null,
    restricted: isRestricted(site),
    ...(site.thumbnail ? { thumbnailAt: site.thumbnail.updatedAt } : {}),
  }
}

/** The site's access level (`packages/shared/src/access.ts`), from what is stored. */
export function accessOfSite(site: SiteRecord): AccessLevel {
  return accessLevelOf({
    visibility: site.visibility,
    restricted: restrictsToAudience(site),
    emails: site.audience.emails.length,
    groups: site.audience.groups.length,
  })
}

/**
 * A site in the instance's site directory (`SITES/SITE#<name>`): its listing and access level,
 * written with the site, so the admins' list of every site reads one partition.
 */
export type SiteDirectoryRecord = SharedListing & { access: AccessLevel }

export const directoryOf = (site: SiteRecord): SiteDirectoryRecord => ({
  ...listingOf(site),
  access: accessOfSite(site),
})

/**
 * The listing on an index item. v1 items (written before the listing was copied) carry only the
 * site's id, name and owner: whoever reads one falls back to the site itself (`hasListing`).
 */
export type ListingCopy = Pick<SharedListing, 'siteId' | 'name' | 'owner'> &
  Partial<Omit<SharedListing, 'siteId' | 'name' | 'owner'>>

/** Does the index item carry the whole listing (v2), or only the site's id, name and owner (v1)? */
export const hasListing = <T extends ListingCopy>(item: T): item is T & SharedListing =>
  typeof item.live === 'boolean' &&
  typeof item.archived === 'boolean' &&
  typeof item.restricted === 'boolean' &&
  typeof item.createdAt === 'string' &&
  typeof item.updatedAt === 'string'

/**
 * A user's direct grant on someone else's site (`USER#<email>/SHARED#<siteId>`): written with the
 * site while the email is in its audience, so the sites shared with a user are one query. A
 * projection: the site's audience is what policy reads. It carries the site's listing, rewritten
 * whenever the listing changes.
 */
export type SiteGrantRecord = ListingCopy & { email: string }

/**
 * A group: a named list of people any member may use in an audience, changed only by its owner.
 * Its members are items of their own (`GROUP#<id>/MEMBER#<email>`); `size` counts them.
 */
export interface GroupRecord {
  /** random id; what audiences store */
  id: string
  /** unique on the instance (the `GROUPNAME#<slug>` claim); what clients name it by */
  slug: string
  name: string
  /** the user who made it */
  owner: string
  size: number
  createdAt: string
  updatedAt: string
}

/**
 * A site whose audience names a group (`GROUP#<id>/SITE#<siteId>`): what deleting the group
 * updates, and how its members find the site. It carries the site's listing, like a direct grant.
 */
export type GroupSiteRecord = ListingCopy & { groupId: string }

/** What locates a site's versions. */
export type SiteRef = Pick<SiteRecord, 'id' | 'email'>

/** Global claim on a site name (names are one namespace, first come, first served). */
export interface NameClaim {
  name: string
  /** owner */
  email: string
  siteId: string
  createdAt: string
}

/**
 * A version's life: `pending` (staged, uploading) → `complete` (published; can be current) →
 * `pruning` (past retention, marked for deletion: no longer offered, and revived to `complete` if
 * it is published again meanwhile) → `sweeping` (its files are being deleted; then the record goes).
 */
export type VersionStatus = 'pending' | 'complete' | 'pruning' | 'sweeping'

export interface VersionRecord {
  /** the site's id, or a Path's storage id (`PathRecord.id`) for a Path's version */
  siteId: string
  id: string
  status: VersionStatus
  fileCount: number
  totalBytes: number
  /** settings requested with the deploy, applied when it goes live */
  spa?: boolean
  visibility?: Visibility
  /** who published it: the email of whoever made it live (absent on versions published before it was recorded) */
  publishedBy?: string
  /**
   * A Path's version: the Path's folder (`PAY-412`). A publish on a base: the version whose
   * other files it carried forward
   */
  path?: string
  base?: string
  /** when retention marked it `pruning` */
  prunedAt?: string
  /** its Markdown files have rendered pages (`.rendered/<path>.html`), which the edge serves */
  markdown?: true
  /**
   * Its pages count views: `true`, every HTML page it serves has a copy with the view beacon
   * (`.counted/<path>`, rendering.ts), served while view counting is on; `false`, it can't
   * (too many pages, or one too big), so view counting's rollout doesn't try again. Absent: never
   * tried (published while view counting was off, or before it existed).
   */
  counted?: boolean
  /**
   * Its home page, for a site with Paths (paths.ts): `block`, its root index.html has a Paths
   * block to fill in; `none`, it has no home page, so the default one lists the Paths. Absent: its
   * own home page, served as it is.
   */
  home?: 'block' | 'none'
  /** its home page's title (`<title>`, or a rendered Markdown home page's first heading) */
  title?: string
  /**
   * The server mark: it has a site server (`_fling/server.mjs`), run for `/api/*`, and what its
   * `fling.json` said: the site secrets it needs, the start probe's health path and its site
   * data's indexes.
   */
  server?: ServerMark
  /**
   * The suggested edits it took in and those rejected since the version before it, counted, with
   * who made those it took (suggestions.ts): its credit is the blob beside its manifest. Absent:
   * none of either.
   */
  suggestions?: VersionSuggestionCounts
  createdAt: string
}

/** A version's site server, as its deploy described it (ServerConfig in @fling/shared). */
export interface ServerMark {
  secrets: string[]
  health?: string
  /** its site data's indexes, by collection (normaliseIndexes); none declared when absent */
  indexes?: Record<string, string[][]>
}

/**
 * A Path: a top-level folder of a site with its own versions, owners and publishers, served at
 * `/<folder>/` of the site from its own current version (`path:<siteId>/<folder>` in the route
 * table). Its access is the site's. Kept in the site's partition (`SITE#<siteId>/PATH#<folder>`);
 * its versions are ordinary versions in the partition of its storage id `id`, and its files are at
 * `sites/<id>/<versionId>/<path>`, relative to the folder.
 */
export interface PathRecord {
  siteId: string
  folder: string
  /** random storage id: the Path's versions' partition and blob prefix */
  id: string
  currentVersionId: string | null
  /** whoever created it, at first; its owners act on it like a site's on a site */
  owners: SiteRoleList
  publishers: SiteRoleList
  /** hidden from the site (its route removed) and from the Paths listing; kept */
  archived: boolean
  /** its current version's index.html `<title>`, for the Paths listing */
  title: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

/**
 * A comment on a site (a thread's first comment, or a reply to one). Kept in the site's partition,
 * so it outlives versions and goes with the site.
 *
 * v2: a comment may be a **response** to one of the site's forms (`response`, forms.ts in
 * @fling/shared). A page-kind response has the id `R<hash of form, path, author>`, so a reviewer
 * has one per page and answering again changes it (`Store.updateResponse`): `respondent` (the
 * author's email, a scalar the update is conditioned on) and `updatedAt` say whose it is and when
 * it last changed. Its `body` is the response's summary.
 */
export interface CommentRecord {
  siteId: string
  /** sortable by creation time (newCommentId), except a page-kind response's (`R<hash>`) */
  id: string
  /** the thread's first comment; null when this starts a thread */
  parentId: string | null
  /** normalizeCommentPath() */
  path: string
  /** the version being served when it was made */
  versionId: string | null
  anchor: CommentAnchor | null
  body: string
  author: CommentAuthor
  createdAt: string
  resolvedAt: string | null
  resolvedBy: CommentAuthor | null
  response?: CommentResponse
  /** a response's author, by email (page-kind responses: what `updateResponse` checks) */
  respondent?: string
  /** when its text was last edited (`Store.editComment`), or a page-kind response answered again */
  updatedAt?: string
}

/** What answering a page-kind form again changes. */
export type ResponseUpdate = Required<Pick<CommentRecord, 'response' | 'body' | 'updatedAt'>>

/** What editing a comment changes. */
export type CommentEdit = Required<Pick<CommentRecord, 'body' | 'updatedAt'>>

/**
 * One person's reaction to a comment with one emoji (REACTIONS in @fling/shared). A record of its
 * own, keyed by comment, emoji and person, so adding it again changes nothing and two people
 * reacting at once never overwrite each other.
 */
export interface ReactionRecord {
  siteId: string
  commentId: string
  emoji: string
  author: CommentAuthor
  createdAt: string
}

/**
 * A connection to a site's live room (live.ts), kept for hubs whose connections outlive any one
 * process (API Gateway WebSockets on AWS); in-process hubs keep theirs in memory. It expires with
 * the longest a connection may last, so one whose goodbye was lost disappears on its own.
 */
export interface LiveConnectionRecord {
  siteId: string
  /** the hub's id for the connection */
  connectionId: string
  peer: LivePeer
  connectedAt: string
  expiresAt: string
}

/**
 * A socket watching a named room of a site's data (site data's change pings, live.ts), kept for
 * hubs whose connections outlive any one process, as `LiveConnectionRecord` is. A watcher is no
 * peer of the review room: it is kept apart, and only pings reach it.
 */
export interface WatchConnectionRecord {
  siteId: string
  /** the hub's id for the connection */
  connectionId: string
  /** the named room, `sd:<siteId>:…` */
  room: string
  connectedAt: string
  expiresAt: string
}

/** An OAuth client registered through DCR (RFC 7591). CIMD clients are fetched, not stored. */
export interface OAuthClientRecord {
  clientId: string
  clientName: string
  clientUri: string | null
  redirectUris: string[]
  createdAt: string
  /** unused registrations expire; every authorization pushes this out */
  expiresAt: string
}

/** A validated /oauth/authorize request waiting for the user's consent. */
export interface OAuthRequestRecord {
  id: string
  email: string
  clientId: string
  clientName: string
  clientUri: string | null
  /** CIMD: host of the client_id URL (what the consent page names as the app) */
  clientIdHost: string | null
  redirectUri: string
  state: string | null
  codeChallenge: string
  resource: string
  scope: string
  createdAt: string
  expiresAt: string
}

/** An authorization code (stored by hash, single use). */
export interface AuthCodeRecord {
  hash: string
  email: string
  clientId: string
  clientName: string
  clientHost: string | null
  redirectUri: string
  codeChallenge: string
  resource: string
  scope: string
  expiresAt: string
}

/** A connected app's one-use address for a frame (auth/embed.ts), stored by hash. */
export interface EmbedTicketRecord {
  hash: string
  email: string
  /** the grant it was asked with; null for an outside authorization server's token */
  grantId: string | null
  /** the site's name, the page of it (a path) and what the frame shows */
  site: string
  path: string
  mode: 'site' | 'review'
  expiresAt: string
}

/** One app's standing authorization (a "connection"): refresh tokens and access tokens hang off it. */
export interface GrantRecord {
  id: string
  email: string
  clientId: string
  clientName: string
  clientHost: string | null
  resource: string
  scope: string
  /** sha256 of the one refresh token that is currently valid */
  refreshHash: string
  createdAt: string
  lastUsedAt: string | null
  /** sliding: pushed out on every refresh */
  expiresAt: string
}

export interface RefreshTokenRecord {
  /** sha256 hex of the opaque token */
  hash: string
  grantId: string
  email: string
  expiresAt: string
  /** set when exchanged; presenting it again is reuse → the grant is revoked */
  usedAt?: string
}

/** A chunked MCP upload (fling_upload_begin … finish). Parts live in storage under uploads/<id>/. */
export interface UploadRecord {
  id: string
  email: string
  name: string
  spa?: boolean
  visibility?: Visibility
  /** a path publish: the folder the files go to (normalised; `DeployRequest.path`) */
  path?: string
  /** a partial publish on this version (`DeployRequest.base`): the files are those changed */
  base?: string
  /** with `base`: the site's files to delete (normalised) */
  remove?: string[]
  /** who can open the site, if the upload creates it (`DeployRequest`) */
  access?: AccessLevel
  audience?: { emails: string[]; groups: string[] }
  createdAt: string
  expiresAt: string
}

export interface UploadFileRecord {
  uploadId: string
  path: string
  encoding: 'utf8' | 'base64'
  /** parts 0..parts-1 are at uploadPartKey(uploadId, path, n) */
  parts: number
  /** the bytes of its parts, as sent (absent: none counted) */
  bytes?: number
  expiresAt: string
}

/**
 * A deleted site, or a Path deleted on its own (`kind: 'path'`), kept for an admin to restore
 * (deletion.ts): `DELETED/SITE#<siteId>` or `DELETED/PATH#<pathId>`, with copies to list them
 * newest first (`DELETED/AT#<deletedAt>#<id>`) and by name (`DELETEDNAME#<name>/<deletedAt>#<id>`).
 * Its files and their recovery file (`deleted.json`) are in the blob store; it has no expiry: it
 * goes when the site is restored or an admin purges it.
 */
export interface DeletedSiteRecord {
  kind: 'site' | 'path'
  /** the site's id; for a Path, its site's */
  siteId: string
  /** the site's name when it was deleted (a Path's: its site's then) */
  name: string
  /** a Path's folder and storage id */
  folder?: string
  pathId?: string
  /** the site's (or the Path's) first owner when it was deleted */
  owner: string
  deletedBy: string
  deletedAt: string
  /** the bytes its kept versions hold, from their records */
  bytes: number
  /** a site's Paths, deleted with it */
  paths?: { folder: string; pathId: string }[]
  /** the site was kept from the archive policy (`keep`) when deleted: never purged by it */
  keep?: true
  /**
   * A restore under way (set before it writes anything): the name it claims, who and when. A
   * retry carries on under that name, and the records it finds are its own, not a delete left
   * unfinished.
   */
  restoring?: { name: string; by: string; at: string }
  /**
   * A purge under way (set before it deletes anything): who and when. Never set beside
   * `restoring`: each is marked only while the other isn't, so a purge and a restore never overlap.
   */
  purging?: { by: string; at: string }
}

/** What the deleted-site records add up to (`DELETED/TOTALS`): a guide, not a ledger. */
export interface DeletedTotals {
  sites: number
  paths: number
  bytes: number
}

export interface Store extends NotificationStore, WebhookStore {
  getUser(email: string): Promise<User | null>
  /**
   * A sign-in: create the user (claiming a unique userSlug derived from `preferredSlug`) or
   * refresh name/picture on an existing one; either way the user's `lastSignInAt` = `now`. The
   * users index item is written with it when the name or picture changed or its last sign-in was
   * on an earlier UTC day, so the index's `lastSignInAt` is the first sign-in of that day.
   */
  upsertUser(
    input: { email: string; name: string; picture: string | null; preferredSlug: string },
    now: string
  ): Promise<User>
  /**
   * Users by email (byte order), optionally only those whose email starts with `prefix`, a page
   * at a time.
   */
  listUsers(opts: {
    prefix?: string
    limit: number
    cursor?: string
  }): Promise<{ users: UserSummary[]; cursor?: string }>
  /** Deny the user from `at` (`accessEndedAt`, `accessDeniedAt`); false when there is no such user. */
  endUserAccess(email: string, at: string): Promise<boolean>
  /** Lift the deny (removes `accessDeniedAt`), keeping `accessEndedAt`; false when no such user. */
  restoreUserAccess(email: string): Promise<boolean>

  // --- audit (admin actions) ---
  /** The site secrets of a site, by name. */
  listSiteSecrets(siteId: string): Promise<SiteSecretRecord[]>
  /**
   * Set a site secret. A new name is written only while the site has fewer than `max` (false
   * when it has as many already); an existing one is replaced.
   */
  putSiteSecret(secret: SiteSecretRecord, max: number): Promise<boolean>
  /** false when there was none */
  deleteSiteSecret(siteId: string, name: string): Promise<boolean>
  /**
   * Note that the site's current version has a server (`SERVERS/SITE#<siteId>`), or no longer
   * has: what SERVERS_MAX_SITES counts.
   */
  markServerSite(siteId: string, name: string, on: boolean): Promise<void>
  /** How many sites have a server now, and whether `siteId` is one of them. */
  serverSites(siteId: string): Promise<{ count: number; listed: boolean }>

  addAuditEntry(entry: AuditRecord): Promise<void>
  /** The latest `limit` entries, newest first. */
  listAuditEntries(limit: number): Promise<AuditRecord[]>

  createApiKey(key: ApiKeyRecord): Promise<void>
  findApiKeyByHash(hash: string): Promise<ApiKeyRecord | null>
  listApiKeys(email: string): Promise<ApiKeyRecord[]>
  /** false when it didn't exist */
  deleteApiKey(email: string, id: string): Promise<boolean>
  touchApiKey(email: string, id: string, at: string): Promise<void>

  /**
   * The site holding the name claim for `name`, whoever owns it (null → no claim, or no site
   * record for it). Access is policy's decision, not the lookup's.
   */
  findSite(name: string): Promise<SiteRecord | null>
  /**
   * The sites `email` created (their `USER#<email>/SITE#<name>` index items), by name, whatever
   * role they hold on them now.
   */
  listSites(email: string): Promise<SiteRecord[]>
  /** The sites `email` holds a role on by address (their role items), by site id. */
  listRoleSites(email: string): Promise<SiteRoleRecord[]>
  /** The sites a group holds a role on (its role items), by site id. */
  listGroupRoleSites(groupId: string): Promise<SiteRoleRecord[]>
  /** Who owns `name` globally (null → free). */
  getNameClaim(name: string): Promise<NameClaim | null>
  /**
   * Claim `site.name` for `site.email` and insert the site (with its index and directory items),
   * atomically. Returns the stored
   * record (the existing one if this user already has it), or null when another user owns
   * the name.
   */
  createSite(site: SiteRecord): Promise<SiteRecord | null>
  /**
   * Write the site and its index item, and keep its other index items in step with the stored
   * one: the directory item is rewritten when the listing or access level changed; emails that
   * leave the audience lose their direct grant and groups their group-site item; those that join
   * gain one; and when the listing (`SharedListing`) changed, every grant and group-site item is
   * rewritten. Every person (but the creator, whose index item stands in) and group holding a role
   * has a role item, rewritten with each save; one that no longer holds one loses it.
   * Only while the stored site has the `revision` `site` carries (absent: none), else
   * `SiteChanged` and nothing is written; it is written with the next one, which `site` then
   * carries. The other items are kept in step with that stored site, the one the condition
   * guards. `ifCurrentVersion`: only while the stored site's current version is that one, else
   * `ConditionFailed` and the site is unchanged.
   */
  putSite(site: SiteRecord, opts?: { ifCurrentVersion?: string }): Promise<void>
  /**
   * Delete the site with its versions, grants, group-site items, role items and directory item,
   * and release its name claim (if the claim is its).
   */
  deleteSite(site: SiteRecord): Promise<void>
  /**
   * The site record by its id (`SITE#<id>/SITE`), whatever holds its name: null when there is
   * none. For what knows only the id (a deleted Path's site); a name's site is `findSite`.
   */
  getSiteById(siteId: string): Promise<SiteRecord | null>
  /**
   * Whether any of the site's own records are left: its record, a version, a Path or a comment
   * (an unfinished delete). Counts and live connections don't count.
   */
  hasSiteRecords(siteId: string): Promise<boolean>

  // --- deleted sites (deletion.ts) ---
  /**
   * Record a deleted site or Path with its listing copies, in one transaction, and add it to the
   * totals. False, with nothing written, when one with its id is recorded already (a retried
   * delete keeps the first).
   */
  putDeletedSite(record: DeletedSiteRecord): Promise<boolean>
  /** A deleted site by its id, or a Path deleted on its own by its storage id. */
  getDeletedSite(kind: DeletedSiteRecord['kind'], id: string): Promise<DeletedSiteRecord | null>
  /**
   * Deleted sites and Paths, a page of at most `limit`, newest first (`order: 'oldest'`, oldest
   * first); with `name`, only those deleted under exactly that site name (its Paths' included).
   * `cursor`: set when more may follow, passed back (with the same `name` and `order`) for the next.
   */
  listDeletedSites(opts: {
    name?: string
    limit: number
    cursor?: string
    order?: 'newest' | 'oldest'
  }): Promise<{ records: DeletedSiteRecord[]; cursor?: string }>
  /**
   * Every name's deleted sites and Paths, oldest first, at most `limit`, from the first after
   * `after` (one a page returned) or from the oldest: the archive policy's purge.
   */
  oldestDeletedSites(opts: {
    limit: number
    after?: DeletedSiteRecord
  }): Promise<DeletedSiteRecord[]>
  /** Mark a restore under way (`restoring`); false when the record is gone or being purged. */
  markRestoring(
    record: DeletedSiteRecord,
    restoring: NonNullable<DeletedSiteRecord['restoring']>
  ): Promise<boolean>
  /**
   * Mark a purge under way (`purging`); false when the record is gone or a restore is under way
   * (`restoring`).
   */
  markPurging(
    record: DeletedSiteRecord,
    purging: NonNullable<DeletedSiteRecord['purging']>
  ): Promise<boolean>
  /** Forget a deleted site (restored or purged) with its copies, and take it off the totals. */
  deleteDeletedSite(record: DeletedSiteRecord): Promise<boolean>
  /** What the deleted-site records add up to (zeros before the first). */
  deletedTotals(): Promise<DeletedTotals>
  /** The sites shared with `email` directly (its grants, with their listings), by site id. */
  listSiteGrants(email: string): Promise<SiteGrantRecord[]>
  /** Which of these addresses have signed in (have a `USERS/USER#<email>` index item). */
  knownEmails(emails: readonly string[]): Promise<Set<string>>
  /**
   * Whether any audience names `email`: a direct grant or a group membership (two queries of one
   * item each). What keeps a guest's standing.
   */
  isNamedAnywhere(email: string): Promise<boolean>

  // --- invitations and sign-in links ---
  getInvitation(email: string): Promise<InvitationRecord | null>
  /**
   * Invite an address: one invitation per address, written with its directory copy. A live
   * member invitation is never turned into a guest one, and a live invitation of the same role is
   * left as it is (`changed: false`); otherwise (none, a revoked one, or a guest becoming a
   * member) `invitation` replaces it. Returns what is stored.
   */
  putInvitation(
    invitation: Omit<InvitationRecord, 'updatedAt' | 'revokedAt'>
  ): Promise<{ invitation: InvitationRecord; changed: boolean }>
  /** The invitation directory by address (byte order), a page at a time, optionally under `prefix`. */
  listInvitations(opts: {
    prefix?: string
    limit: number
    cursor?: string
  }): Promise<{ invitations: InvitationRecord[]; cursor?: string }>
  /** Revoke the invitation (set `revokedAt`, kept if set already); null when there is none. */
  revokeInvitation(email: string, at: string): Promise<InvitationRecord | null>
  putSignInLink(link: SignInLinkRecord): Promise<void>
  /** A sign-in link by its hash, left in place: null when unknown, expired or taken. */
  getSignInLink(hash: string): Promise<SignInLinkRecord | null>
  /** Take a sign-in link by its hash, once: null when unknown, expired or already taken. */
  consumeSignInLink(hash: string): Promise<SignInLinkRecord | null>
  /** Whether the link was taken (until it would have expired): "used" rather than "expired". */
  signInLinkUsed(hash: string): Promise<boolean>
  /** Count one more new address `email` invited by sharing on `day` (`NINVITE`); returns the count. */
  countInvitation(email: string, day: Day): Promise<number>
  /** The addresses `email` invited by sharing on `day`, without counting one. */
  invitationsOn(email: string, day: Day): Promise<number>
  /** Count one more sign-in link asked for `email` this hour; returns the count. */
  countSignInLinkRequest(email: string, hour: Hour): Promise<number>
  /** Count one more sign-in link asked of the instance this minute; returns the count. */
  countSignInLinkInstance(minute: Minute): Promise<number>
  /** Keep a revocation until it is due to come off the edge's list. */
  putRevocation(revocation: RevocationRecord): Promise<void>
  /** Revocations due by `now`, oldest first, at most `limit`. */
  dueRevocations(now: string, limit: number): Promise<RevocationRecord[]>
  /** Forget a revocation (no-op when it is gone already). */
  deleteRevocation(revocation: RevocationRecord): Promise<void>

  // --- maintenance ---
  /** Queue maintenance for a site at `dueAt` (a no-op when the same site and time is queued). */
  queueMaintenance(due: MaintenanceDueRecord): Promise<void>
  /** Maintenance due by `now`, oldest first, at most `limit`. */
  dueMaintenance(now: string, limit: number): Promise<MaintenanceDueRecord[]>
  /** Take one off the queue (no-op when it is gone already). */
  deleteMaintenance(due: MaintenanceDueRecord): Promise<void>
  getMaintenanceCursor(): Promise<MaintenanceCursorRecord | null>
  getRouteFormat(): Promise<RouteFormatRecord | null>
  // --- site metrics (views.ts) ---
  /**
   * Add `counts` to the site's day, week and month buckets of `at` (each created with its expiry
   * when absent, by atomic adds, so concurrent writers are safe), and move its last view and last
   * push to `at` for the counts that are not 0.
   */
  addSiteCounts(
    siteId: string,
    at: Date,
    counts: Partial<SiteCounts>,
    expiry: Record<SiteMetricRecord['size'], string>
  ): Promise<void>
  /** Every bucket the site has that has not expired, and its activity (null: never counted). */
  getSiteMetrics(
    siteId: string
  ): Promise<{ buckets: SiteMetricRecord[]; activity: SiteActivityRecord | null }>
  /**
   * Many sites' metrics in one read (`Table.getMany`): for each of `siteIds`, in order, the buckets
   * a read at `now` shows (`metricRanges`: the days, weeks and months) that exist, and its activity.
   */
  getSitesMetrics(
    siteIds: readonly string[],
    now: Date
  ): Promise<{ buckets: SiteMetricRecord[]; activity: SiteActivityRecord | null }[]>
  /** The site's activity alone (null: never counted). */
  getSiteActivity(siteId: string): Promise<SiteActivityRecord | null>
  /** Add `counts` to the instance's own buckets of `at` (every site's together), as addSiteCounts. */
  addInstanceCounts(
    at: Date,
    counts: Partial<SiteCounts>,
    expiry: Record<SiteMetricRecord['size'], string>
  ): Promise<void>
  /** Every bucket of the instance's that has not expired. */
  getInstanceMetrics(): Promise<SiteMetricRecord[]>
  /**
   * Write the route format. With `ifSetAt`, only while the stored one is that choice (its
   * `setAt`; null: none stored), so a rewrite's progress never undoes a newer choice; returns
   * whether it was written.
   */
  putRouteFormat(record: RouteFormatRecord, ifSetAt?: string | null): Promise<boolean>
  /** View counting as an admin set it (`VIEWS/COUNTING`); null: never set. */
  getViewCounting(): Promise<ViewCountingRecord | null>
  /** Store it; with `ifSetAt`, only over that setting (null: only where none is stored). */
  putViewCounting(record: ViewCountingRecord, ifSetAt?: string | null): Promise<boolean>
  /** The archive policy's state (`ARCHIVE/POLICY`); null: never written. */
  getArchivePolicy(): Promise<ArchivePolicyRecord | null>
  /**
   * Set these fields of it, and only these (created in dry run when absent), so the admins' switch and what maintenance saw never write over each other.
   */
  updateArchivePolicy(fields: Partial<ArchivePolicyRecord>): Promise<void>
  putMaintenanceCursor(cursor: MaintenanceCursorRecord): Promise<void>
  /**
   * The site directory (every site on the instance, for admins and maintenance) a page at a time,
   * by name (byte order), from the first name after `after` (from the start without it).
   * `prefix`: only names that start with it. `more` is false once the page reached the end.
   */
  pageSites(opts: {
    after?: string | null
    limit: number
    prefix?: string
  }): Promise<{ sites: SiteDirectoryRecord[]; more: boolean }>

  // --- groups ---
  /**
   * Claim `group.slug` and insert the group with its members. Returns the stored group, or null
   * when the slug is taken.
   */
  createGroup(group: GroupRecord, members: readonly string[]): Promise<GroupRecord | null>
  /** The group holding the slug claim (null: no such group). */
  findGroup(slug: string): Promise<GroupRecord | null>
  /** Groups by id, in the order asked; ids of groups that are gone are left out. */
  getGroups(ids: readonly string[]): Promise<GroupRecord[]>
  /** Every group on the instance, by slug. */
  listGroups(): Promise<GroupRecord[]>
  /** The groups `email` owns, by slug. */
  listOwnedGroups(email: string): Promise<GroupRecord[]>
  /** The group's members, by email. */
  listGroupMembers(groupId: string): Promise<string[]>
  /** The ids of the groups `email` is a member of: what policy reads. */
  listMemberships(email: string): Promise<string[]>
  /**
   * Write the group (its name, `size`) and, when given, the member changes: `add` gain a member
   * and a membership item, `remove` lose both. The caller sets `size` to the count after them.
   */
  putGroup(
    group: GroupRecord,
    members?: { add: readonly string[]; remove: readonly string[] }
  ): Promise<void>
  /** The sites whose audience names the group, with their listings. */
  listGroupSites(groupId: string): Promise<GroupSiteRecord[]>
  /**
   * Delete the group: its members and memberships, its site items and role items, its index items
   * and claim.
   */
  deleteGroup(group: GroupRecord): Promise<void>

  getVersion(site: SiteRef, id: string): Promise<VersionRecord | null>
  putVersion(site: SiteRef, version: VersionRecord): Promise<void>
  /** In version-id byte order. */
  listVersions(site: SiteRef): Promise<VersionRecord[]>
  /**
   * Move a version from status `from` to the version given (both of its copies), only while it is
   * still `from`: false when it is not (gone, or moved on meanwhile).
   */
  moveVersion(site: SiteRef, from: VersionStatus, version: VersionRecord): Promise<boolean>
  /** Delete a version's record (both copies). Its files are the caller's. */
  deleteVersion(site: SiteRef, id: string): Promise<void>

  // --- Paths ---
  getPath(siteId: string, folder: string): Promise<PathRecord | null>
  /** The site's Paths, archived ones included, by folder (byte order). */
  listPaths(siteId: string): Promise<PathRecord[]>
  /** Create a Path; false when the folder has one already. */
  createPath(path: PathRecord): Promise<boolean>
  /** Write a Path; with `ifCurrentVersion`, only while that is still its current version (ConditionFailed otherwise). */
  putPath(path: PathRecord, opts?: { ifCurrentVersion?: string }): Promise<void>
  /** Delete a Path's record and its versions' records. Its files are the caller's. */
  deletePath(site: SiteRef, path: PathRecord): Promise<void>
  /**
   * Note that `versionId` is staged for the site's Path at `folder`, until `expiresAt`: finalizing
   * names only the site and the version (`POST …/deploys/:versionId/finalize`).
   */
  notePathDeploy(
    siteId: string,
    versionId: string,
    folder: string,
    expiresAt: string
  ): Promise<void>
  /** The folders a version is staged for (`notePathDeploy`), by folder. */
  pathDeploys(siteId: string, versionId: string): Promise<string[]>

  // --- comments ---
  /** Store a new comment (its id is unique: false if one has it already). */
  createComment(comment: CommentRecord): Promise<boolean>
  getComment(siteId: string, id: string): Promise<CommentRecord | null>
  /** In id order (page-kind responses' ids are not by time: the core sorts by `createdAt`). */
  listComments(siteId: string): Promise<CommentRecord[]>
  /**
   * Change a response (its data, summary and `updatedAt`) while it is `respondent`'s; null when
   * the comment is gone or someone else's.
   */
  updateResponse(
    siteId: string,
    id: string,
    respondent: string,
    update: ResponseUpdate
  ): Promise<CommentRecord | null>
  /** Change a comment's text and `updatedAt`; null when the comment is gone. */
  editComment(siteId: string, id: string, edit: CommentEdit): Promise<CommentRecord | null>
  /** Change where a comment's pin is (its anchor) and nothing else; null when the comment is gone. */
  moveCommentPin(siteId: string, id: string, anchor: CommentAnchor): Promise<CommentRecord | null>
  /** Set or clear a comment's resolution; null when the comment is gone. */
  resolveComment(
    siteId: string,
    id: string,
    resolution: Pick<CommentRecord, 'resolvedAt' | 'resolvedBy'>
  ): Promise<CommentRecord | null>
  /** Delete a comment and, for a thread, its replies, with their reactions. false when it didn't exist. */
  deleteComment(siteId: string, id: string): Promise<boolean>
  /** Store a reaction; false (and nothing changes) when the person has it on the comment already. */
  putReaction(reaction: ReactionRecord): Promise<boolean>
  /** Remove a person's reaction; false when they had none with that emoji. */
  deleteReaction(
    siteId: string,
    commentId: string,
    emoji: string,
    author: CommentAuthor
  ): Promise<boolean>
  /** The site's reactions (only one comment's with `commentId`), in key order: by comment, then emoji. */
  listReactions(siteId: string, commentId?: string): Promise<ReactionRecord[]>

  // --- live rooms (hubs that keep connections in the store) ---
  /** Store a connection (replacing one with its id). */
  putLiveConnection(connection: LiveConnectionRecord): Promise<void>
  /** A connection by its id, whichever room it is in. */
  getLiveConnection(connectionId: string): Promise<LiveConnectionRecord | null>
  /** The site's room: its live connections, in connection-id byte order. */
  listLiveConnections(siteId: string): Promise<LiveConnectionRecord[]>
  /** Forget a connection; returns it, or null when it was unknown. */
  deleteLiveConnection(connectionId: string): Promise<LiveConnectionRecord | null>
  /** Store a watcher of a named room (replacing one with its id). */
  putWatchConnection(connection: WatchConnectionRecord): Promise<void>
  /** A watcher by its connection id. */
  getWatchConnection(connectionId: string): Promise<WatchConnectionRecord | null>
  /** The site's watchers, every room's, in connection-id byte order. */
  listWatchConnections(siteId: string): Promise<WatchConnectionRecord[]>
  /** Forget a watcher; returns it, or null when it was unknown. */
  deleteWatchConnection(connectionId: string): Promise<WatchConnectionRecord | null>

  // --- OAuth (remote MCP connector) ---
  putOAuthClient(client: OAuthClientRecord): Promise<void>
  getOAuthClient(clientId: string): Promise<OAuthClientRecord | null>
  putOAuthRequest(req: OAuthRequestRecord): Promise<void>
  getOAuthRequest(id: string): Promise<OAuthRequestRecord | null>
  deleteOAuthRequest(id: string): Promise<void>
  putAuthCode(code: AuthCodeRecord): Promise<void>
  /** Atomically fetch and delete (single use). */
  takeAuthCode(hash: string): Promise<AuthCodeRecord | null>
  putEmbedTicket(ticket: EmbedTicketRecord): Promise<void>
  /** Atomically fetch and delete (single use). */
  takeEmbedTicket(hash: string): Promise<EmbedTicketRecord | null>
  /** Create a grant with its first refresh token. */
  createGrant(grant: GrantRecord, refresh: RefreshTokenRecord): Promise<void>
  getGrant(email: string, id: string): Promise<GrantRecord | null>
  listGrants(email: string): Promise<GrantRecord[]>
  /** false when it didn't exist */
  deleteGrant(email: string, id: string): Promise<boolean>
  /**
   * Store the new refresh token and point the grant at it (sliding its expiry). false when the
   * grant is gone (revoked meanwhile) — it is never recreated.
   */
  rotateGrant(grant: GrantRecord, refresh: RefreshTokenRecord): Promise<boolean>
  touchGrant(email: string, id: string, at: string): Promise<void>
  getRefreshToken(hash: string): Promise<RefreshTokenRecord | null>
  /**
   * Mark a refresh token used. null → unknown; `reused` → it had already been used (the record
   * is returned either way).
   */
  claimRefreshToken(
    hash: string,
    at: string
  ): Promise<{ record: RefreshTokenRecord; reused: boolean } | null>

  // --- finalizing a version ---
  /**
   * Claim the finalize of `versionId` (stored under `storage`: a site's or a Path's id) for
   * `owner` until `until` (ISO): false while another finalize holds an unexpired claim. A claim
   * lapses at `until`, so a crashed finalize holds nothing for long.
   */
  claimFinalize(storage: string, versionId: string, owner: string, until: string): Promise<boolean>
  /** Let the claim go, if `owner` still holds it. */
  releaseFinalize(storage: string, versionId: string, owner: string): Promise<void>

  // --- chunked MCP uploads ---
  putUpload(upload: UploadRecord): Promise<void>
  getUpload(id: string): Promise<UploadRecord | null>
  /** Delete the upload and its file records. */
  deleteUpload(id: string): Promise<void>
  /** Start (or restart) a file: parts = 1. */
  putUploadFile(file: UploadFileRecord): Promise<void>
  /**
   * Reserve the next part of a file (creating it when absent), adding its `bytes` to the file's.
   * Returns the new part count (the part to write is count-1), or null when the file exists with a
   * different encoding.
   */
  appendUploadPart(
    file: Omit<UploadFileRecord, 'parts' | 'bytes'>,
    bytes?: number
  ): Promise<number | null>
  listUploadFiles(uploadId: string): Promise<UploadFileRecord[]>
}

// --- notifications ---

/** A UTC minute, `2026-10-28T14:05`: what the outbox schedules by (`NDUE#<minute>`). */
export type Minute = string
/** A UTC hour, `2026-10-28T14`: what the hourly counters are keyed by. */
export type Hour = string

export const minuteOf = (at: Date): Minute => at.toISOString().slice(0, 16)
export const hourOf = (at: Date): Hour => at.toISOString().slice(0, 13)
/** A UTC day, `2026-10-28`: what the daily counters are keyed by. */
export type Day = string
export const dayOf = (at: Date): Day => at.toISOString().slice(0, 10)
/** The instant a minute starts. */
export const minuteStart = (minute: Minute) => new Date(`${minute}:00.000Z`)
export const addMinutes = (minute: Minute, n: number): Minute =>
  minuteOf(new Date(minuteStart(minute).getTime() + n * 60_000))

/** A recipient's notification preferences (`USER#<email>/NOTIFYPREFS`): only their overrides. */
export interface NotificationPreferencesRecord extends NotificationPreferences {
  email: string
  updatedAt: string
}

/**
 * Something that happened that may concern people (`NOTIFY#<eventId>/EVENT`). Its id is derived
 * from its cause (`comment.created:<siteId>:<commentId>`), so writing it is idempotent. Kept 30
 * days.
 */
export interface NotificationEventRecord {
  id: string
  key: EventKey
  /** who did it: never notified about it */
  actor: string
  siteId: string | null
  /** what the hub needs to find the recipients and render (added addresses, comment id, …) */
  data: Record<string, unknown>
  createdAt: string
  expiresAt: string
}

/** An event still to fan out (`NDUE#<minute>/FANOUT#<eventId>`), with how far it got. */
export interface FanOutRecord {
  eventId: string
  due: Minute
  /**
   * The last recipient queued, in address order: a resumed fan-out carries on after it, so
   * recipients added or removed meanwhile never shift it past anyone
   */
  after?: string
  /** failed attempts so far; the fan-out is given up after a few */
  attempts?: number
  createdAt: string
  expiresAt: string
}

/**
 * A notification waiting for one recipient on one channel
 * (`USER#<email>/NPEND#<channel>#<batch site or ->#<eventId>`). Kept 7 days.
 */
export interface PendingNotificationRecord {
  email: string
  channel: ChannelId
  /**
   * Which of the recipient's batches it goes in: the site it folds with, or null for events
   * batched apart from any site (shares, groups).
   */
  batchSiteId: string | null
  eventId: string
  key: EventKey
  /** the event's site, if any */
  siteId: string | null
  actor: string
  /** a short excerpt (a comment's first characters), when the event has one */
  excerpt?: string
  data?: Record<string, unknown>
  createdAt: string
  expiresAt: string
}

/**
 * A batch: what goes out as one message to one recipient on one channel about one site (or none),
 * due at a minute (`NDUE#<minute>/<channel>#<email>#<site or ->`). `due` until a drainer leases
 * it; a lease lasts until `leaseUntil`, and an expired one can be taken over.
 */
export interface NotificationBatchRecord {
  /** random; what logs and the provider's tags name, never the address */
  id: string
  email: string
  channel: ChannelId
  siteId: string | null
  due: Minute
  state: 'due' | 'leased'
  /** failed sends so far */
  attempts: number
  /** the current lease's token */
  lease?: string
  leaseUntil?: string
  /**
   * Set once the provider has accepted the message, before the bookkeeping: a later lease finishes
   * the batch with it instead of sending again.
   */
  sent?: BatchSent
  createdAt: string
  expiresAt: string
}

/** What a batch's send did, kept on the batch until it is finished. */
export interface BatchSent {
  /** the `NSENT` record's id */
  id: string
  /** every pending notification the batch loaded: deleted when it is finished */
  pendingIds: string[]
  /** the ones the message carried */
  eventIds: string[]
  eventKeys: EventKey[]
  subject: string
  providerId?: string
  sentAt: string
  /** whether the cool-down starts */
  coolDown: boolean
}

/** Names one batch: its recipient, channel, site and due minute. */
export type BatchRef = Pick<NotificationBatchRecord, 'email' | 'channel' | 'siteId' | 'due'>

/**
 * The pointer to a recipient's open batch for a channel and site
 * (`USER#<email>/NBATCH#<channel>#<site or ->`): its due minute, and after a send of cool-down
 * events, `coolDownUntil`, before which the next batch may not be due.
 */
export interface BatchPointerRecord {
  email: string
  channel: ChannelId
  siteId: string | null
  due?: Minute
  coolDownUntil?: string
  expiresAt: string
}

/** What the drainer counts per hour (`NOTIFY/STATS#<hour>`), for the admin page. */
export const NOTIFY_COUNTERS = ['sent', 'retrying', 'givenUp', 'suppressed', 'dropped'] as const
export type NotifyCounter = (typeof NOTIFY_COUNTERS)[number]
export type NotifyStats = { hour: Hour } & Record<NotifyCounter, number>

/** A failed send, for the admin page (`NOTIFY/FAILURE#<sortable id>`, 48 h). No address. */
export interface NotifyFailureRecord {
  id: string
  at: string
  batchId: string
  eventKeys: EventKey[]
  reason: string
  /** the provider's error code (MailResult `detail`) */
  detail?: string
  expiresAt: string
}

/** A message that went out (`USER#<email>/NSENT#<sortable id>`, 30 days): the user's record. */
export interface SentNotificationRecord {
  id: string
  email: string
  channel: ChannelId
  batchId: string
  siteId: string | null
  eventIds: string[]
  eventKeys: EventKey[]
  subject: string
  providerId?: string
  sentAt: string
  expiresAt: string
}

/**
 * An address not to send to (`SUPPRESS#<email>/SUPPRESS`), after a hard bounce or a complaint.
 * One the provider reported at send time expires after 30 days (`SUPPRESSION_MS`, drain.ts), so
 * an address that works again is tried again; the provider's own list still guards it meanwhile.
 */
export interface SuppressionRecord {
  email: string
  kind: 'bounce' | 'complaint'
  at: string
  expiresAt?: string
}

/** The persistence of notifications, part of the Store. Nothing here scans. */
export interface NotificationStore {
  // --- preferences ---
  /** The recipient's preferences (only cells the catalogue still has), or null: all defaults. */
  getNotificationPreferences(email: string): Promise<NotificationPreferencesRecord | null>
  /**
   * Replace them, only while they are as read: `previous` is the `updatedAt` read, or null when
   * there were none. Null when they changed meanwhile (nothing is written): read and try again.
   * Cells for events or channels the catalogue lacks are dropped.
   */
  putNotificationPreferences(
    email: string,
    prefs: NotificationPreferences,
    at: string,
    previous: string | null
  ): Promise<NotificationPreferencesRecord | null>

  // --- events and fan-out ---
  /**
   * Store the event with its fan-out marker due at `due`, in one transaction. false when an event
   * with its id exists already (a retried request): nothing is written.
   */
  putNotificationEvent(
    event: Omit<NotificationEventRecord, 'expiresAt'>,
    due: Minute
  ): Promise<boolean>
  getNotificationEvent(id: string): Promise<NotificationEventRecord | null>
  /** Everything due at `minute`: fan-outs to carry on and batches to send. One query. */
  listDueNotifications(
    minute: Minute
  ): Promise<{ fanOuts: FanOutRecord[]; batches: NotificationBatchRecord[] }>
  /** Record the last recipient (in address order) a fan-out has queued. */
  saveFanOutProgress(minute: Minute, eventId: string, after: string): Promise<void>
  /**
   * Move a fan-out marker to a later minute, keeping its progress, or setting it and the failed
   * attempts when given.
   */
  moveFanOut(
    from: Minute,
    to: Minute,
    eventId: string,
    changes?: { after?: string; attempts?: number }
  ): Promise<void>
  /** The fan-out is complete: forget its marker. */
  finishFanOut(minute: Minute, eventId: string): Promise<void>

  // --- pending notifications and batches ---
  /**
   * Queue a notification for its recipient: fold it into their open batch for its channel and
   * batch site while that batch is still due, else open one due at `earliest` or the end of the
   * cool-down, whichever is later (the pointer and the batch in one transaction, so racing
   * fan-outs open one batch). `queued` is false when the same event was pending already.
   * `floor` is the first minute the drainer has yet to walk (later than the cursor): a batch due
   * before it is never folded into, since no drain would read it again, and `earliest` is never
   * before it.
   */
  queueNotification(
    item: Omit<PendingNotificationRecord, 'expiresAt'>,
    earliest: Minute,
    floor?: Minute
  ): Promise<{ batch: NotificationBatchRecord; opened: boolean; queued: boolean }>
  getBatchPointer(
    email: string,
    channel: ChannelId,
    siteId: string | null
  ): Promise<BatchPointerRecord | null>
  /**
   * Lease a batch until `leaseUntil`: one that is due, or whose lease expired by `now`. Null when
   * it is gone or someone else holds it; of concurrent leases exactly one wins.
   */
  leaseNotificationBatch(
    batch: BatchRef,
    now: string,
    leaseUntil: string
  ): Promise<NotificationBatchRecord | null>
  /** The notifications pending for one batch (its recipient, channel and site), oldest event id first. */
  listPendingNotifications(
    email: string,
    channel: ChannelId,
    siteId: string | null
  ): Promise<PendingNotificationRecord[]>
  /**
   * Done with a leased batch (sent, or dropped): delete it and the pending notifications it
   * handled, close the pointer (keeping `coolDownUntil` when given) and write `sent`, in one
   * transaction where they fit. false when the lease was lost (nothing of the batch is changed).
   */
  finishNotificationBatch(
    batch: NotificationBatchRecord,
    done: {
      eventIds: readonly string[]
      coolDownUntil: string | null
      sent?: Omit<SentNotificationRecord, 'expiresAt'>
    }
  ): Promise<boolean>
  /**
   * Record on a leased batch that the provider accepted its message, so a later lease finishes it
   * without sending again. false when the lease was lost.
   */
  markNotificationBatchSent(batch: NotificationBatchRecord, sent: BatchSent): Promise<boolean>
  /**
   * Move a leased batch to `to` (a later minute), due again (it keeps folding), with `attempts`.
   * `merged`: another batch, due at or after `floor` (the first minute the drainer has yet to
   * walk), already holds its notifications, so it was deleted instead; `lost`: the lease was lost
   * and nothing changed.
   */
  rescheduleNotificationBatch(
    batch: NotificationBatchRecord,
    to: Minute,
    attempts: number,
    floor?: Minute
  ): Promise<'moved' | 'merged' | 'lost'>
  /** The last minute fully drained, or null before the first drain. */
  getNotifyCursor(): Promise<Minute | null>
  /** Move the cursor from `previous` (what was read) to `minute`. false when it moved meanwhile. */
  setNotifyCursor(minute: Minute, previous: Minute | null): Promise<boolean>

  // --- records, counters and suppression ---
  /** Add to the hour's counters (48 h). */
  addNotifyStats(hour: Hour, counts: Partial<Record<NotifyCounter, number>>): Promise<void>
  /** The counters of every hour from `since` on, oldest first. */
  listNotifyStats(since: Hour): Promise<NotifyStats[]>
  addNotifyFailure(failure: Omit<NotifyFailureRecord, 'id' | 'expiresAt'>): Promise<void>
  /** The latest failures, newest first. */
  listNotifyFailures(limit: number): Promise<NotifyFailureRecord[]>
  /** What was sent to `email`, newest first. */
  listSentNotifications(email: string, limit: number): Promise<SentNotificationRecord[]>
  getSuppression(email: string): Promise<SuppressionRecord | null>
  putSuppression(suppression: SuppressionRecord): Promise<void>
  /** Count one more message to `email` this hour (`NRATE`); returns the count. */
  countRecipientSend(email: string, hour: Hour): Promise<number>
  /** Messages to `email` counted this hour, without counting one. */
  recipientSends(email: string, hour: Hour): Promise<number>
  /** Count one more message from the instance this minute (`NOTIFY/RATE`); returns the count. */
  countInstanceSend(minute: Minute): Promise<number>
  /** Count one more test email by the admin `email` this hour (`NTEST`); returns the count. */
  countMailTest(email: string, hour: Hour): Promise<number>
  /** Test emails counted for the admin `email` this hour, without counting one. */
  mailTests(email: string, hour: Hour): Promise<number>
}

// --- webhooks ---

/**
 * A site's webhook (`SITE#<siteId>/WEBHOOK#<id>`): where its events go and the sealed secret they
 * are signed with. At most WEBHOOKS_PER_SITE_MAX per site; deleted with the site's partition.
 */
export interface WebhookRecord {
  siteId: string
  id: string
  url: string
  /** the signing secret (`whsec_…`), sealed (servers/secrets.ts `sealSecret`) */
  secret: string
  events: WebhookEvents
  active: boolean
  /** set when the drainer turned it off: its deliveries kept failing */
  disabledReason?: 'failing'
  /** when the drainer turned it off (ISO 8601); cleared when it is turned back on */
  disabledAt?: string
  /** deliveries given up in a row since the last success */
  failures: number
  lastDelivery?: WebhookLastDelivery
  createdBy: string
  createdAt: string
  updatedAt: string
}

/** Names one delivery: its due minute, webhook and event. */
export type WebhookDeliveryRef = Pick<WebhookDeliveryRecord, 'due' | 'webhookId' | 'eventId'>

/**
 * One event on its way to one webhook (`WHDUE#<minute>/<webhookId>#<eventId>`): the message,
 * frozen when the change happened (`body`, the exact bytes signed and sent on every attempt).
 * `due` until a drainer leases it; a lease lasts until `leaseUntil`, and an expired one can be
 * taken over. Kept 8 days past its due minute.
 */
export interface WebhookDeliveryRecord {
  siteId: string
  webhookId: string
  /** the message's id (`evt_…`), the `webhook-id` header */
  eventId: string
  type: WebhookEventType
  /** the message as JSON */
  body: string
  due: Minute
  state: 'due' | 'leased'
  /** failed attempts so far */
  attempts: number
  lease?: string
  leaseUntil?: string
  createdAt: string
  expiresAt: string
}

/**
 * One delivery attempt (`SITE#<siteId>/WHLOG#<webhookId>#<sortable id>`), for the webhook's
 * recent deliveries. No body. Kept 7 days.
 */
export interface WebhookLogRecord {
  siteId: string
  id: string
  webhookId: string
  eventId: string
  type: WebhookEventType
  at: string
  attempt: number
  ok: boolean
  status?: number
  error?: string
  durationMs: number
  expiresAt: string
}

/** What a delivery attempt does to its webhook's streak of give-ups. */
export type WebhookStreak = 'reset' | 'keep' | 'add'

/** The persistence of webhooks, part of the Store. Nothing here scans. */
export interface WebhookStore {
  /** The site's webhooks, by id. One query. */
  listWebhooks(siteId: string): Promise<WebhookRecord[]>
  getWebhook(siteId: string, id: string): Promise<WebhookRecord | null>
  /**
   * Write the webhook, only while it is as read: `previous` is the `updatedAt` read, or null to
   * create it (false when one with its id exists). false when it changed meanwhile: read again.
   */
  putWebhook(webhook: WebhookRecord, previous: string | null): Promise<boolean>
  deleteWebhook(siteId: string, id: string): Promise<void>
  /**
   * After an attempt: record how it went and change the streak of give-ups (`add` one, `reset`
   * to 0, or `keep` it). The webhook as it now is, or null when it is gone.
   */
  recordWebhookDelivery(
    siteId: string,
    id: string,
    last: WebhookLastDelivery,
    streak: WebhookStreak
  ): Promise<WebhookRecord | null>

  /**
   * Queue an event's deliveries due at `due`, with a marker for the event
   * (`SITE#<siteId>/WHEVENT#<eventId>`, 8 days), all in one transaction. false when the event was
   * queued already (a retried request): nothing is written. At most WEBHOOKS_PER_SITE_MAX.
   */
  queueWebhookDeliveries(
    siteId: string,
    eventId: string,
    deliveries: readonly Omit<WebhookDeliveryRecord, 'expiresAt' | 'state' | 'attempts' | 'due'>[],
    due: Minute
  ): Promise<boolean>
  /** Every delivery due at `minute`. One query. */
  listDueWebhookDeliveries(minute: Minute): Promise<WebhookDeliveryRecord[]>
  /**
   * Lease a delivery until `leaseUntil`: one that is due, or whose lease expired by `now`. Null when
   * it is gone or someone else holds it; of concurrent leases exactly one wins.
   */
  leaseWebhookDelivery(
    delivery: WebhookDeliveryRef,
    now: string,
    leaseUntil: string
  ): Promise<WebhookDeliveryRecord | null>
  /** Move a leased delivery to `to` (a later minute), due again, with `attempts`. false when the lease was lost. */
  rescheduleWebhookDelivery(
    delivery: WebhookDeliveryRecord,
    to: Minute,
    attempts: number
  ): Promise<boolean>
  /** Done with a leased delivery (sent, or given up): delete it. false when the lease was lost. */
  finishWebhookDelivery(delivery: WebhookDeliveryRecord): Promise<boolean>
  /** Record one attempt (7 days). */
  addWebhookLog(entry: Omit<WebhookLogRecord, 'id' | 'expiresAt'>): Promise<void>
  /** The webhook's latest attempts, newest first. */
  listWebhookLogs(siteId: string, webhookId: string, limit: number): Promise<WebhookLogRecord[]>
  /** The last minute the webhook drain fully drained, or null before the first. */
  getWebhookCursor(): Promise<Minute | null>
  /** Move the cursor from `previous` (what was read) to `minute`. false when it moved meanwhile. */
  setWebhookCursor(minute: Minute, previous: Minute | null): Promise<boolean>
}

/** `alice` → `alice`, `alice-2`, `alice-3`… within USER_SLUG_MAX. */
export function slugCandidate(base: string, attempt: number, max = 20): string {
  if (attempt === 0) return base
  const suffix = `-${attempt + 1}`
  return `${base.slice(0, max - suffix.length).replace(/-+$/, '')}${suffix}`
}
