/**
 * Deleting a site or a Path, and restoring one (deletion.ts in @fling/shared has what clients
 * share). A delete is soft unless the instance sets `SITE_DELETE=hard` (`config.siteDelete`,
 * advertised as `recoverableDeletes`): it takes the site down and frees its name at once, but keeps
 * its files where they are, with a recovery file beside them, and a deleted-site record lets an
 * admin find it and put it back. What it kept stays until an admin restores it or deletes it for
 * good (purges it) on Admin → Deleted.
 *
 * Soft delete (`removeTarget`: a site, or a Path deleted on its own), in this order:
 *   0. A site is marked `deleting` with a save of its own (`markDeleting`), which lands only on
 *      its latest save: from then on every save of it is refused (`writeSite`, 404) and its routes
 *      are written as gone (route-sync.ts), so a share link made or a version published while the
 *      delete runs never outlives it. The delete works from the copy marked, and removes the
 *      share key of the link it read and of the one marked.
 *   1. The recovery file, `sites/<siteId>/deleted.json` (`deletedKey`), and one for each of the
 *      site's Paths at `sites/<pathId>/deleted.json` (a Path's files have their own prefix):
 *      `format: 1`, the domain records (never Table items): the site record, its versions,
 *      comments and form responses, the comments' reactions, its Paths' ids, the names of its secrets (never a value,
 *      sealed or not), its webhooks (never their signing secrets), who deleted it, when, and the bytes its versions hold. A Path's holds its
 *      Path record and versions. One already there is kept when a deleted-site record names it:
 *      a retried delete keeps the first, complete snapshot. One no record names is left from an
 *      earlier restore and is written afresh.
 *   2. The deleted-site record (`Store.putDeletedSite`), only if none is there: no expiry.
 *   3. The audit entry (`site.delete`, `path.delete`), for every delete, an owner's own included.
 *   4. The teardown, as a hard delete does it but for the files: the site's route and share link,
 *      its Paths (each one's route and records), its server retired on its platform, then its
 *      records (secrets, webhooks and their delivery log included) and the name claim, last.
 * If 1 or 2 fails the delete fails and the site, marked, takes no changes until it is deleted
 * again; if a later step fails, deleting it again finds the record and the snapshot and finishes. Blobs are keyed by the site's id, so a new
 * site of the same name never touches the files kept. A hard delete is the teardown with the
 * files deleted, and writes no recovery file or record (but is audited).
 *
 * Restore (`restoreSite`, `restorePath`): an admin's, from their browser session only
 * (`admin.deleted.restore`); listing what is kept is any admin credential's (`admin.deleted.read`).
 * It uses only the ports, so it is the same on every platform. Refusals: no record, 404; the
 * recovery file gone (removed from storage by hand), 410 `files_gone`; a purge under way, 409
 * `purge_in_progress`; one this code can't read, 422
 * `recovery_unreadable`; the name held by a live site, 409 `name_taken` with suggestions (it never
 * takes one over: the claim goes through `createSite`'s transaction); records of the site still
 * there (a delete that didn't finish), 409 `delete_incomplete`. A Path's: its site gone, 409
 * `site_gone`; its folder taken, 409 `path_taken`; no room for another live Path, 413 `too_large`
 * (`ensureRoomForLivePath`).
 *
 * Who comes back (`keptPeople`): the owners, publishers and audience as recorded, less the groups
 * that no longer exist and the people no longer on the instance, which the result lists. An owner
 * or publisher must still be a member (admitted by the email policy or ADMIN_EMAILS, or holding a
 * live member invitation while INVITES is on: what naming them needs, `checkMembers`); an audience
 * address must still be able to sign in (the email policy, or a live invitation of either kind).
 * Nobody is invited by a restore. A site restricted before is restricted after, so dropping
 * someone never widens who can open it. When no person owner is left, the restoring admin becomes
 * the owner. The share link isn't restored. The current version goes live again on the site and
 * on its Paths by rewriting their routes from the records (the files passed the secret scan when
 * they were published); an archived site comes back archived, as its owners archive one: without
 * the archive policy's marks (`archivedBy`, `policyWarning`), so the policy, which deletes only
 * what it archived, never deletes it again. Its site server comes back waiting
 * (`server.awaiting` naming the live version, the route's `x`): with secrets to set it reports
 * `needs_secrets`, and setting the last starts it the usual way (servers/api.ts `startAwaiting`);
 * with none to set it is started now. The static site is live whatever the server does. Its
 * webhooks come back off, each with a new signing secret, for an owner to read and turn on.
 *
 * Restoring is safe to retry when it fails midway: before writing anything it marks the record
 * `restoring` with the name it claims, so a retry knows the records it finds are its own (not an
 * unfinished delete) and carries on under that name once it holds it. It writes the versions,
 * comments and Path records first (idempotent writes into the site's own partitions, which nothing
 * reads without the site), then claims the name and creates the site, then makes it live and
 * writes its routes, then starts its server, queues maintenance (retention applies again) and
 * audits. Only then does it forget the deleted-site record and, after it, the recovery files: a
 * crash between the two leaves a file no record names, which the next delete of the site writes
 * afresh.
 *
 * Purge (`purgeSite`, `purgePath`): an admin's, from their browser session only
 * (`admin.deleted.purge`), as a restore is, or the archive policy's (archive-policy.ts
 * `purgeDue`, PURGE_DELETED_DAYS); both go through `purgeRecord`, with the same checks. It deletes the files kept, `sites/<id>/` for the site
 * and for each Path the record names (a site's: every Path deleted with it), and then the record.
 * The ids come from the record, never the recovery file, so it finishes whether or not that file is
 * still there. It never deletes the files of a live site or Path:
 *   - a record marked `restoring` is refused, 409 `restore_in_progress` (a restore under way, or
 *     one that finished but didn't forget its record);
 *   - then, whatever the record says, any record of the site or of one of those Paths still in the
 *     store (`hasSiteRecords`: a live site, a live Path, or a delete that didn't finish) is refused,
 *     409 `site_live` (`path_live` for a Path deleted on its own, whose folder is checked too);
 *   - then it marks the record `purging` (`Store.markPurging`), only while it isn't `restoring`,
 *     and a restore marks `restoring` only while it isn't `purging`: both conditions are on the
 *     one record item, so exactly one of a purge and a restore racing each other goes ahead. A
 *     restore marks before it writes anything and keeps the mark until it forgets the record, so
 *     a purge that marked first meets no record of the site, and once a restore has marked no
 *     purge can. Ids are random and never reused, so nothing else can bring that id back to life.
 * Then, in this order: the audit entry (`site.purge`, `path.purge`), the files (`deletePrefix`, for
 * each prefix) and each one's suggested edits (suggestions.ts `suggestionsDoc`), a site's site
 * data and site files queued for the maintenance tick to delete in batches (servers/data-work.ts
 * `queueDataPurge`), and the record with its copies, which takes it
 * off the totals. Until then a deleted site's data and files are kept, as its files are, and a
 * restore finds them where they were (they are keyed by the site's id). A purge that stops
 * part way is retried by asking again: the record is still there, marked `purging`, and the files
 * already gone are nothing to delete (the retry audits again). A record marked `purging` is never
 * restored: a restore refuses it, 409 `purge_in_progress`.
 */
import {
  DELETED_PAGE,
  DELETED_PAGE_MAX,
  type DeletedOrder,
  type DeletedSite,
  type DeletedSites,
  displayPublishPath,
  isValidSiteName,
  type RestoreResult,
  type RestoreSiteRequest,
  siteLabel,
  sitePrefix,
  siteUrl,
  WebhookEventsSchema,
} from '@fling/shared'
import { z } from 'zod'
import { ensure } from './admin.ts'
import { audit } from './audit.ts'
import { admittedByConfig } from './auth/standing.ts'
import { deletedKey } from './blobs/types.ts'
import { mapLimit } from './lib/concurrency.ts'
import { ApiError, badRequest, conflict, notFound } from './lib/errors.ts'
import { queueMaintenance } from './maintenance.ts'
import { ensureRoomForLivePath, isLivePath, refreshHome, requireTarget } from './paths.ts'
import { type Principal, restrictsToAudience } from './policy.ts'
import { syncRoutes, syncSiteRoutes } from './route-sync.ts'
import { startAwaiting } from './servers/api.ts'
import { queueDataPurge } from './servers/data-work.ts'
import { SERVER_PATH_FOLDER, serverSite } from './servers/index.ts'
import { nameTaken, writeSite } from './sites.ts'
import {
  type CommentRecord,
  type DeletedSiteRecord,
  firstOwner,
  isLiveInvitation,
  type PathRecord,
  type ReactionRecord,
  type ServerMark,
  type SiteAudience,
  type SiteRecord,
  type SiteRef,
  type SiteRoleList,
  type User,
  type VersionRecord,
} from './store/types.ts'
import { suggestionsDoc } from './suggestions.ts'
import { pathRef, type Target, targetOf } from './target.ts'
import type { Deps } from './types.ts'
import { newWebhookSecret, sealWebhookSecret, webhooksOn } from './webhooks/sign.ts'

/** Records, files and routes a delete, restore or purge handles at once. */
const CONCURRENCY = 8

/** The recovery file's format: the one this code writes and reads. */
export const RECOVERY_FORMAT = 1

/** Whether a delete on this instance keeps the files (`SITE_DELETE=soft`, the default). */
export const softDeletes = (deps: Pick<Deps, 'config'>) => deps.config.siteDelete === 'soft'

// --- the recovery file ---------------------------------------------------------------------------

const RoleListSchema = z.object({ emails: z.array(z.string()), groups: z.array(z.string()) })

/** The fields a restore relies on; the rest of each record passes through as it was written. */
const SiteSnapshotSchema = z.looseObject({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  visibility: z.enum(['public', 'private']),
  spa: z.boolean(),
  archived: z.boolean(),
  currentVersionId: z.string().nullable(),
  audience: RoleListSchema,
  restricted: z.boolean().optional(),
  owners: RoleListSchema,
  publishers: RoleListSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
})

const VersionSnapshotSchema = z.looseObject({
  siteId: z.string(),
  id: z.string(),
  status: z.enum(['pending', 'complete', 'pruning', 'sweeping']),
  fileCount: z.number(),
  totalBytes: z.number(),
  createdAt: z.string(),
})

const CommentSnapshotSchema = z.looseObject({
  siteId: z.string(),
  id: z.string(),
  parentId: z.string().nullable(),
  path: z.string(),
  body: z.string(),
  createdAt: z.string(),
})

const ReactionSnapshotSchema = z.looseObject({
  siteId: z.string(),
  commentId: z.string(),
  emoji: z.string(),
  createdAt: z.string(),
})

const PathSnapshotSchema = z.looseObject({
  siteId: z.string(),
  folder: z.string(),
  id: z.string(),
  currentVersionId: z.string().nullable(),
  owners: RoleListSchema,
  publishers: RoleListSchema,
  archived: z.boolean(),
  title: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/** A webhook as a recovery file keeps it: where it pointed and what it heard, never its secret. */
const KeptWebhookSchema = z.object({
  id: z.string(),
  url: z.string(),
  events: WebhookEventsSchema,
  createdBy: z.string(),
  createdAt: z.string(),
})

const Deletion = {
  format: z.literal(RECOVERY_FORMAT),
  deletedBy: z.string(),
  deletedAt: z.string(),
  /** the bytes its versions hold, from their records (a Path's: its own) */
  bytes: z.number(),
}

/** `sites/<siteId>/deleted.json`. */
export const SiteRecoverySchema = z.object({
  ...Deletion,
  kind: z.literal('site'),
  site: SiteSnapshotSchema,
  versions: z.array(VersionSnapshotSchema),
  comments: z.array(CommentSnapshotSchema),
  /** absent from files written before comments had reactions */
  reactions: z.array(ReactionSnapshotSchema).optional(),
  paths: z.array(z.object({ folder: z.string(), pathId: z.string() })),
  /** the names of its secrets; never a value */
  secrets: z.array(z.string()),
  /** its webhooks, without their signing secrets; absent from files written before webhooks */
  webhooks: z.array(KeptWebhookSchema).optional(),
})
export type SiteRecovery = z.infer<typeof SiteRecoverySchema>

/** `sites/<pathId>/deleted.json`: a Path's, deleted with its site or on its own. */
export const PathRecoverySchema = z.object({
  ...Deletion,
  kind: z.literal('path'),
  siteId: z.string(),
  siteName: z.string(),
  path: PathSnapshotSchema,
  versions: z.array(VersionSnapshotSchema),
})
export type PathRecovery = z.infer<typeof PathRecoverySchema>

/** What a delete writes: the same files, with the records as the store has them. */
type SiteRecoveryFile = Omit<SiteRecovery, 'site' | 'versions' | 'comments' | 'reactions'> & {
  site: SiteRecord
  versions: VersionRecord[]
  comments: CommentRecord[]
  reactions: ReactionRecord[]
}
type PathRecoveryFile = Omit<PathRecovery, 'path' | 'versions'> & {
  path: PathRecord
  versions: VersionRecord[]
}

const bytesOf = (versions: readonly Pick<VersionRecord, 'totalBytes'>[]) =>
  versions.reduce((n, v) => n + (v.totalBytes || 0), 0)

/**
 * Write a recovery file unless it is the first snapshot of a delete under way: one is there and
 * a deleted-site record names it (`recorded`). `build` is asked only when it is written.
 */
async function writeRecovery(
  deps: Deps,
  storageId: string,
  recorded: boolean,
  build: () => Promise<SiteRecoveryFile | PathRecoveryFile>
) {
  const key = deletedKey(storageId)
  if (recorded && (await deps.blobs.head(key))) return
  await deps.blobs.putJson(key, await build())
}

async function pathRecovery(
  deps: Deps,
  target: Target & { path: PathRecord },
  by: string,
  at: string
): Promise<PathRecoveryFile> {
  const { site, path } = target
  const versions = await deps.store.listVersions(target.ref)
  return {
    format: RECOVERY_FORMAT,
    kind: 'path',
    deletedBy: by,
    deletedAt: at,
    bytes: bytesOf(versions),
    siteId: site.id,
    siteName: site.name,
    path,
    versions,
  }
}

/** The recovery file of `storageId`, checked: 410 `files_gone` when it isn't there. */
async function readRecovery<S extends z.ZodType>(
  deps: Deps,
  storageId: string,
  schema: S,
  what: string
): Promise<z.infer<S>> {
  const raw = await deps.blobs.getJson<unknown>(deletedKey(storageId))
  if (raw === null) {
    throw new ApiError(
      410,
      'files_gone',
      `The files of ${what} are gone from storage: it can't be restored`,
      { storageId }
    )
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new ApiError(
      422,
      'recovery_unreadable',
      `The recovery file of ${what} (${deletedKey(storageId)}) isn't one this Fling reads (format ${RECOVERY_FORMAT}): its files are still in storage, to recover by hand`,
      { storageId }
    )
  }
  return parsed.data
}

// --- deleting ------------------------------------------------------------------------------------

/**
 * DELETE /api/sites/:name, and with `folder` DELETE /api/sites/:name/paths/:folder: the site, or
 * that Path (`site.delete` on it), soft or hard as the instance deletes (`removeTarget`). The site
 * comes from the name claim (requireSiteAs → findSite), so the `site:<name>` key removed is always
 * this site's; a stale record of another user's for the same name can never reach it.
 */
export async function deleteTarget(deps: Deps, user: User, name: string, folder?: string) {
  const { target } = await requireTarget(deps, user, name, folder, 'site.delete')
  await removeTarget(deps, target, user.email)
  // The home page lists the Paths left.
  if (target.path) await refreshHome(deps, target.site)
}

/**
 * Delete a target, soft or hard as the instance deletes (see the header): a site with every one of
 * its Paths, or one Path on its own (the caller refreshes its site's home page; a soft delete
 * keeps its files with a recovery file and a record of its own, under its site's name). `by` is
 * who deletes it, a user who may (resolved against it) or the archive policy
 * (ARCHIVE_POLICY_ACTOR).
 */
export async function removeTarget(deps: Deps, target: Target, by: string) {
  const { site, path } = target
  const soft = softDeletes(deps)
  // A site is marked first, so the delete works from its last save: the share link it read may
  // have been replaced since, and both keys go with its routes.
  const readShare = site.shareToken ?? undefined
  if (!path) await markDeleting(deps, site)
  const paths = path ? [] : (await deps.store.listPaths(site.id)).map(p => pathTarget(site, p))
  if (soft) {
    const at = deps.clock.now().toISOString()
    const recorded =
      (await deps.store.getDeletedSite(path ? 'path' : 'site', target.storage)) !== null
    // Each Path's recovery file, then (a site's) the site's, which names them.
    const pathBytes = await mapLimit(
      path ? [pathTarget(site, path)] : paths,
      CONCURRENCY,
      async t => {
        let bytes = 0
        await writeRecovery(deps, t.storage, recorded, async () => {
          const file = await pathRecovery(deps, t, by, at)
          bytes = file.bytes
          return file
        })
        return bytes
      }
    )
    let bytes = pathBytes.reduce((n, b) => n + b, 0)
    const listed = paths.map(t => ({ folder: t.path.folder, pathId: t.path.id }))
    if (!path) {
      await writeRecovery(deps, site.id, recorded, async () => {
        const [versions, comments, reactions, secrets, webhooks] = await Promise.all([
          deps.store.listVersions(site),
          deps.store.listComments(site.id),
          deps.store.listReactions(site.id),
          deps.store.listSiteSecrets(site.id),
          deps.store.listWebhooks(site.id),
        ])
        bytes += bytesOf(versions)
        return {
          format: RECOVERY_FORMAT,
          kind: 'site',
          deletedBy: by,
          deletedAt: at,
          bytes,
          site,
          versions,
          comments,
          reactions,
          paths: listed,
          secrets: secrets.map(s => s.name),
          webhooks: webhooks.map(w => ({
            id: w.id,
            url: w.url,
            events: w.events,
            createdBy: w.createdBy,
            createdAt: w.createdAt,
          })),
        }
      })
    }
    if (!recorded) {
      await deps.store.putDeletedSite({
        kind: path ? 'path' : 'site',
        siteId: site.id,
        name: site.name,
        ...(path
          ? {
              folder: path.folder,
              pathId: path.id,
              owner: path.owners.emails[0] ?? firstOwner(site),
            }
          : { owner: firstOwner(site), paths: listed }),
        deletedBy: by,
        deletedAt: at,
        bytes,
        ...(site.keep ? { keep: true as const } : {}),
      })
    }
  }
  await audit(deps, {
    action: path ? 'path.delete' : 'site.delete',
    actor: by,
    target: path ? `${site.name}/${path.folder}` : site.name,
    owner: firstOwner(site),
    siteId: site.id,
    change: soft ? 'soft' : 'hard',
  })
  // The teardown, as a hard delete does it but for the files kept: the site's routes go first, so
  // its Paths are never served from the site's own copy of their folders meanwhile.
  await syncRoutes(deps, target, { gone: true, oldShareToken: readShare })
  await mapLimit(paths, CONCURRENCY, async t => {
    await syncRoutes(deps, t, { gone: true })
    await tearDown(deps, t, soft)
  })
  await tearDown(deps, target, soft)
}

/**
 * Mark the site as being deleted (`deleting`), through `writeSite`, so the mark lands only on its
 * latest save and every save after it is refused: `site` becomes the copy marked, with the share
 * link and routes it has now. A site already marked (a delete that stopped part way) is left as
 * it is.
 */
async function markDeleting(deps: Deps, site: SiteRecord) {
  if (site.deleting) return
  const at = deps.clock.now().toISOString()
  await writeSite(
    deps,
    site,
    s => {
      s.deleting = at
      return true
    },
    { routes: false, touch: false }
  )
}

/**
 * A target's teardown once its routes are gone: a site's server retired on its platform, its
 * files and suggested edits with a hard delete (and its site data and site files queued for deleting), then its records
 * (a site's last: its secrets and the name claim).
 */
async function tearDown(deps: Deps, target: Target, soft: boolean) {
  const { site, path } = target
  if (!path && site.server && deps.servers) await deps.servers.retire(serverSite(site))
  if (!soft) {
    await deps.blobs.deletePrefix(sitePrefix(target.storage))
    await deps.docLog.drop(suggestionsDoc(target.storage))
  }
  // Only a site with a server ever had site data.
  if (!soft && !path && site.server) await queueDataPurge(deps, site)
  if (path) await deps.store.deletePath(site, path)
  else await deps.store.deleteSite(site)
}

const pathTarget = (site: SiteRecord, path: PathRecord) =>
  targetOf(site, path) as Target & { path: PathRecord }

// --- listing -------------------------------------------------------------------------------------

const toDeletedSite = (r: DeletedSiteRecord): DeletedSite => ({
  kind: r.kind,
  siteId: r.siteId,
  name: r.name,
  ...(r.folder !== undefined ? { folder: r.folder } : {}),
  ...(r.pathId !== undefined ? { pathId: r.pathId } : {}),
  owner: r.owner,
  deletedBy: r.deletedBy,
  deletedAt: r.deletedAt,
  bytes: r.bytes,
  ...(r.paths ? { paths: r.paths } : {}),
})

/**
 * GET /api/admin/deleted?name=&order=&limit=&cursor=: one page of the deleted sites and Paths
 * kept, newest first unless `order` is `oldest`, DELETED_PAGE unless `limit` says (at most
 * DELETED_PAGE_MAX); `name`, only those deleted under exactly that site name.
 */
export async function listDeleted(
  deps: Deps,
  p: Principal,
  opts: { name?: string; order?: DeletedOrder; limit?: number; cursor?: string } = {}
): Promise<DeletedSites> {
  ensure(p, 'admin.deleted.read')
  const named = opts.name?.trim().toLowerCase() || undefined
  if (named !== undefined && !isValidSiteName(named)) return { deleted: [], cursor: null }
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DELETED_PAGE)), DELETED_PAGE_MAX)
  const page = await deps.store.listDeletedSites({
    name: named,
    limit,
    order: opts.order ?? 'newest',
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
  })
  return { deleted: page.records.map(toDeletedSite), cursor: page.cursor ?? null }
}

// --- restoring -----------------------------------------------------------------------------------

interface Dropped {
  emails: Set<string>
  groups: Set<string>
}

/** Whether each address may still be named (see the header): `role`, a member; else signs in. */
async function stillHere(
  deps: Deps,
  emails: readonly string[],
  as: 'role' | 'audience'
): Promise<Set<string>> {
  const out = new Set<string>()
  for (const email of new Set(emails)) {
    if (admittedByConfig(deps.config, email)) out.add(email)
    else if (deps.config.invites) {
      const invitation = await deps.store.getInvitation(email)
      if (isLiveInvitation(invitation) && (as === 'audience' || invitation.role === 'member')) {
        out.add(email)
      }
    }
  }
  return out
}

/**
 * The owners, publishers and audience to restore: as recorded, less the groups that are gone and
 * the people no longer on the instance (added to `dropped`).
 */
async function keptPeople<
  T extends { owners: SiteRoleList; publishers: SiteRoleList; audience?: SiteAudience },
>(deps: Deps, record: T, dropped: Dropped): Promise<Pick<T, 'owners' | 'publishers' | 'audience'>> {
  const lists = [record.owners, record.publishers, ...(record.audience ? [record.audience] : [])]
  const groupIds = [...new Set(lists.flatMap(l => l.groups))]
  const groups = new Set((await deps.store.getGroups(groupIds)).map(g => g.id))
  const members = await stillHere(
    deps,
    [...record.owners.emails, ...record.publishers.emails],
    'role'
  )
  const viewers = record.audience
    ? await stillHere(deps, record.audience.emails, 'audience')
    : new Set<string>()
  const keep = (list: SiteRoleList, here: Set<string>): SiteRoleList => {
    for (const e of list.emails) if (!here.has(e)) dropped.emails.add(e)
    for (const g of list.groups) if (!groups.has(g)) dropped.groups.add(g)
    return {
      emails: list.emails.filter(e => here.has(e)),
      groups: list.groups.filter(g => groups.has(g)),
    }
  }
  return {
    owners: keep(record.owners, members),
    publishers: keep(record.publishers, members),
    ...(record.audience ? { audience: keep(record.audience, viewers) } : {}),
  } as Pick<T, 'owners' | 'publishers' | 'audience'>
}

/** Make `email` an owner (and no longer a publisher). */
function ownedBy(roles: { owners: SiteRoleList; publishers: SiteRoleList }, email: string) {
  roles.owners = { ...roles.owners, emails: [...roles.owners.emails, email] }
  roles.publishers = {
    ...roles.publishers,
    emails: roles.publishers.emails.filter(e => e !== email),
  }
}

const siteUrlOf = (deps: Deps, name: string) =>
  siteUrl(siteLabel(name), deps.config.sitesDomain, `${deps.config.siteScheme}:`)

const droppedOf = (d: Dropped) => ({ emails: [...d.emails], groups: [...d.groups] })

/** 409 `delete_incomplete`: the delete stopped part way, so its records are still there. */
const deleteIncomplete = (what: string) =>
  conflict(
    `${what} was not fully deleted (some of its records are still there): delete it again first, then restore it`,
    'delete_incomplete'
  )

/** Why a record couldn't be marked: a purge under way holds it (409), else it is gone (404). */
async function markRefused(deps: Deps, record: DeletedSiteRecord, missing: string) {
  const now = await deps.store.getDeletedSite(record.kind, deletedIdOf(record))
  return now?.purging ? purgeInProgress() : notFound(missing)
}

/** 409 `purge_in_progress`: an admin is deleting it for good. */
const purgeInProgress = () =>
  conflict(
    "It is being deleted for good (its files are being removed from storage): it can't be restored",
    'purge_in_progress'
  )

const deletedIdOf = (r: DeletedSiteRecord) => (r.kind === 'path' ? (r.pathId ?? '') : r.siteId)

/** Forget what a restore used: the record first, then the recovery files (see the header). */
async function forget(deps: Deps, record: DeletedSiteRecord, storageIds: readonly string[]) {
  await deps.store.deleteDeletedSite(record)
  await mapLimit(storageIds, CONCURRENCY, id => deps.blobs.delete(deletedKey(id)))
}

/** A recovery file's versions, back into their target's partition (`ref`). */
async function putVersions(deps: Deps, ref: SiteRef, versions: readonly unknown[]) {
  await mapLimit(versions, CONCURRENCY, v => deps.store.putVersion(ref, v as VersionRecord))
}

/**
 * A Path back on its site (`site`: where its versions are kept, under the site's creator): its
 * versions, then its record. Whether the Path at its folder is this one (made now, or by a restore
 * that stopped part way); false when another holds the folder.
 */
async function putBackPath(
  deps: Deps,
  site: Pick<SiteRecord, 'email'>,
  path: PathRecord,
  versions: readonly unknown[]
): Promise<boolean> {
  await putVersions(deps, pathRef(site, path), versions)
  if (await deps.store.createPath(path)) return true
  return (await deps.store.getPath(path.siteId, path.folder))?.id === path.id
}

/**
 * The server state a restored site comes back with: waiting, as `awaiting` names its live
 * version, so the route says `x` until it starts; the admin's stop and raised limits as they were.
 */
function waitingServer(
  site: Pick<SiteRecord, 'server'>,
  version: VersionRecord & { server: ServerMark }
): SiteRecord['server'] {
  const { stopped, limits } = site.server ?? {}
  return {
    ...(stopped ? { stopped } : {}),
    ...(limits ? { limits } : {}),
    awaiting: { versionId: version.id, secrets: [...version.server.secrets] },
  }
}

/**
 * A restored site's webhooks: back as they were kept, but off, with a fresh signing secret (the
 * old one was never kept), so nothing is sent until an owner has the new secret and turns each one
 * on. Only where the instance still has webhooks; one already back (a retried restore) is kept.
 */
async function restoreWebhooks(
  deps: Deps,
  site: SiteRecord,
  kept: readonly z.infer<typeof KeptWebhookSchema>[]
) {
  if (!webhooksOn(deps.config)) return
  const at = deps.clock.now().toISOString()
  await mapLimit(kept, CONCURRENCY, w =>
    deps.store.putWebhook(
      {
        siteId: site.id,
        id: w.id,
        url: w.url,
        secret: sealWebhookSecret(deps, site.id, w.id, newWebhookSecret()),
        events: w.events,
        active: false,
        failures: 0,
        createdBy: w.createdBy,
        createdAt: w.createdAt,
        updatedAt: at,
      },
      null
    )
  )
}

/** POST /api/admin/deleted/:siteId/restore (see the header). */
export async function restoreSite(
  deps: Deps,
  user: User,
  p: Principal,
  siteId: string,
  req: RestoreSiteRequest
): Promise<RestoreResult> {
  ensure(p, 'admin.deleted.restore')
  const record = await deps.store.getDeletedSite('site', siteId)
  if (record?.kind !== 'site') throw notFound(`No deleted site ${siteId}`)
  if (record.purging) throw purgeInProgress()
  const what = `"${record.name}" (${siteId})`
  const file = await readRecovery(deps, siteId, SiteRecoverySchema, what)
  const pathFiles = await mapLimit(file.paths, CONCURRENCY, ({ folder, pathId }) =>
    readRecovery(deps, pathId, PathRecoverySchema, `${displayPublishPath(folder)} of ${what}`)
  )

  // The name: the one a restore under way holds, else the one asked for, else its own.
  const held = record.restoring
    ? (await deps.store.getNameClaim(record.restoring.name))?.siteId === siteId
    : false
  const name = held && record.restoring ? record.restoring.name : (req.name ?? file.site.name)
  if (!isValidSiteName(name)) throw badRequest(`"${name}" is not a valid site name`, 'invalid_name')
  if (!held) {
    const claim = await deps.store.getNameClaim(name)
    if (claim && claim.siteId !== siteId) throw await nameTaken(deps, user, name)
    if (!record.restoring) {
      const left = await Promise.all([
        deps.store.hasSiteRecords(siteId),
        ...file.paths.map(p => deps.store.hasSiteRecords(p.pathId)),
      ])
      if (left.some(Boolean)) throw deleteIncomplete(what)
    }
    const at = deps.clock.now().toISOString()
    if (!(await deps.store.markRestoring(record, { name, by: user.email, at }))) {
      throw await markRefused(deps, record, `No deleted site ${siteId}`)
    }
  }

  // Who comes back.
  const dropped: Dropped = { emails: new Set(), groups: new Set() }
  const people = await keptPeople(deps, file.site as unknown as SiteRecord, dropped)
  const adminBecameOwner = people.owners.emails.length === 0
  if (adminBecameOwner) ownedBy(people, user.email)

  // The records, into the site's own partitions: nothing reads them until the site exists.
  const original = file.site as unknown as SiteRecord
  const ref = { id: siteId, email: original.email }
  await putVersions(deps, ref, file.versions)
  await mapLimit(file.comments, CONCURRENCY, c =>
    deps.store.createComment(c as unknown as CommentRecord)
  )
  await mapLimit(file.reactions ?? [], CONCURRENCY, r =>
    deps.store.putReaction(r as unknown as ReactionRecord)
  )
  const paths = await mapLimit(pathFiles, CONCURRENCY, async pf => {
    const recorded = pf.path as unknown as PathRecord
    const path: PathRecord = { ...recorded, siteId, ...(await keptPeople(deps, recorded, dropped)) }
    if (!(await putBackPath(deps, ref, path, pf.versions))) throw deleteIncomplete(what)
    return path
  })

  // The name, through the usual claim; then the site goes live as it was.
  const {
    shareToken: _share,
    server: _server,
    paths: _paths,
    home: _home,
    revision: _revision,
    deleting: _deleting,
    // The policy's marks: a restored site is an ordinary one, archived as an owner archives, so
    // the policy that deleted it never deletes it again (archive-policy.ts).
    archivedBy: _archivedBy,
    policyWarning: _policyWarning,
    ...kept
  } = original
  const created = await deps.store.createSite({
    ...kept,
    id: siteId,
    name,
    owners: people.owners,
    publishers: people.publishers,
    audience: people.audience ?? { emails: [], groups: [] },
    // Restricted as before, so dropping someone never widens who can open it.
    restricted: restrictsToAudience(original),
    shareToken: null,
    currentVersionId: null,
    archived: false,
  })
  if (created?.id !== siteId) throw await nameTaken(deps, user, name)
  const site = created
  const current = original.currentVersionId
    ? await deps.store.getVersion(site, original.currentVersionId)
    : null
  const withServer = current?.server ? (current as VersionRecord & { server: ServerMark }) : null
  // Every save changes `updatedAt`, so this one writes the role items and grants afresh.
  await writeSite(
    deps,
    site,
    s => {
      s.currentVersionId = current ? current.id : null
      s.archived = original.archived
      delete s.archivedBy
      delete s.policyWarning
      if (withServer) s.server = waitingServer(original, withServer)
      else delete s.server
      return true
    },
    { routes: false }
  )
  await syncSiteRoutes(deps, site, paths)
  if (paths.length > 0) await refreshHome(deps, site)
  await restoreWebhooks(deps, site, file.webhooks ?? [])

  let server: RestoreResult['server']
  if (withServer) {
    const started = await startAwaiting(deps, user, site, withServer)
    if (started.missing) server = { state: 'needs_secrets', secrets: started.missing }
    else if (started.deployed && 'url' in started.deployed) server = { state: 'running' }
    else server = { state: 'failed', message: started.deployed?.message ?? 'It did not start' }
  }
  await queueMaintenance(deps, site)
  await audit(deps, {
    action: 'site.restore',
    actor: user.email,
    target: name,
    owner: firstOwner(site),
    siteId,
  })
  await forget(deps, record, [siteId, ...file.paths.map(p => p.pathId)])
  return {
    name,
    url: siteUrlOf(deps, name),
    dropped: droppedOf(dropped),
    adminBecameOwner,
    ...(server ? { server } : {}),
    ...(paths.length ? { paths: paths.map(p => p.folder) } : {}),
  }
}

/** POST /api/admin/deleted/:siteId/paths/:pathId/restore (see the header). */
export async function restorePath(
  deps: Deps,
  user: User,
  p: Principal,
  siteId: string,
  pathId: string
): Promise<RestoreResult> {
  ensure(p, 'admin.deleted.restore')
  const record = await deps.store.getDeletedSite('path', pathId)
  if (record?.kind !== 'path' || record.siteId !== siteId) {
    throw notFound(`No deleted Path ${pathId} of ${siteId}`)
  }
  if (record.purging) throw purgeInProgress()
  const what = `${displayPublishPath(record.folder ?? '')} of "${record.name}"`
  const file = await readRecovery(deps, pathId, PathRecoverySchema, what)
  const stored = await deps.store.getSiteById(siteId)
  const site = stored ? await deps.store.findSite(stored.name) : null
  if (!site || site.id !== siteId) {
    throw conflict(
      `The site ${what} belonged to is no longer there: restore the site first`,
      'site_gone'
    )
  }
  const recorded = file.path as unknown as PathRecord
  const folder = recorded.folder
  const there = await deps.store.getPath(siteId, folder)
  const resumed = there?.id === pathId
  const taken = () =>
    conflict(
      `"${site.name}" has a Path at ${displayPublishPath(folder)} already: delete or archive it first`,
      'path_taken'
    )
  if (there && !resumed) throw taken()
  if (!resumed) {
    if (!record.restoring && (await deps.store.hasSiteRecords(pathId))) {
      throw deleteIncomplete(what)
    }
    if (folder === SERVER_PATH_FOLDER && site.server?.live) {
      throw conflict(
        `"${site.name}" has a site server, which answers at /${SERVER_PATH_FOLDER}/: a Path there would be hidden`,
        'path_conflict'
      )
    }
    if (isLivePath(recorded)) await ensureRoomForLivePath(deps, site, null)
    const at = deps.clock.now().toISOString()
    if (!(await deps.store.markRestoring(record, { name: site.name, by: user.email, at }))) {
      throw await markRefused(deps, record, `No deleted Path ${pathId} of ${siteId}`)
    }
  }

  const dropped: Dropped = { emails: new Set(), groups: new Set() }
  const people = await keptPeople(deps, recorded, dropped)
  const adminBecameOwner = people.owners.emails.length === 0
  if (adminBecameOwner) ownedBy(people, user.email)
  const path: PathRecord = { ...recorded, siteId, ...people }
  if (resumed) await putVersions(deps, pathRef(site, path), file.versions)
  else if (!(await putBackPath(deps, site, path, file.versions))) throw taken()
  await syncRoutes(deps, targetOf(site, path))
  await refreshHome(deps, site)
  await queueMaintenance(deps, site)
  await audit(deps, {
    action: 'path.restore',
    actor: user.email,
    target: `${site.name}/${folder}`,
    owner: firstOwner(site),
    siteId,
  })
  await forget(deps, record, [pathId])
  return {
    name: site.name,
    folder,
    url: `${siteUrlOf(deps, site.name)}${encodeURIComponent(folder)}/`,
    dropped: droppedOf(dropped),
    adminBecameOwner,
  }
}

// --- purging -------------------------------------------------------------------------------------

/** 409: what a purge refuses rather than delete the files of something live (see the header). */
async function ensurePurgeable(
  deps: Deps,
  record: DeletedSiteRecord,
  what: string,
  storageIds: readonly string[],
  code: 'site_live' | 'path_live'
) {
  if (record.restoring) {
    throw conflict(
      `${what} is being restored (or was, and its record is left): it can't be deleted for good`,
      'restore_in_progress'
    )
  }
  const left = await Promise.all(storageIds.map(id => deps.store.hasSiteRecords(id)))
  if (left.some(Boolean)) {
    throw conflict(
      `${what} still has records in the store (it is live again, or its delete didn't finish): its files are kept`,
      code
    )
  }
}

/** Mark the purge under way, audit it, delete each prefix, then forget the record (see the header). */
async function purge(
  deps: Deps,
  by: string,
  record: DeletedSiteRecord,
  storageIds: readonly string[],
  entry: { action: 'site.purge' | 'path.purge'; target: string },
  what: string
) {
  const at = deps.clock.now().toISOString()
  if (!(await deps.store.markPurging(record, { by, at }))) {
    const now = await deps.store.getDeletedSite(record.kind, deletedIdOf(record))
    if (!now) throw notFound(`No deleted ${what}`)
    throw conflict(`${what} is being restored: it can't be deleted for good`, 'restore_in_progress')
  }
  await audit(deps, {
    action: entry.action,
    actor: by,
    target: entry.target,
    owner: record.owner,
    siteId: record.siteId,
  })
  await mapLimit(storageIds, CONCURRENCY, async id => {
    await deps.blobs.deletePrefix(sitePrefix(id))
    await deps.docLog.drop(suggestionsDoc(id))
  })
  if (record.kind === 'site') await queueDataPurge(deps, { id: record.siteId, name: record.name })
  await deps.store.deleteDeletedSite(record)
}

/** DELETE /api/admin/deleted/:siteId: a deleted site's files for good, its Paths' too. */
export async function purgeSite(deps: Deps, user: User, p: Principal, siteId: string) {
  ensure(p, 'admin.deleted.purge')
  const record = await deps.store.getDeletedSite('site', siteId)
  if (record?.kind !== 'site') throw notFound(`No deleted site ${siteId}`)
  await purgeRecord(deps, user.email, record)
}

/** DELETE /api/admin/deleted/:siteId/paths/:pathId: a Path deleted on its own, for good. */
export async function purgePath(
  deps: Deps,
  user: User,
  p: Principal,
  siteId: string,
  pathId: string
) {
  ensure(p, 'admin.deleted.purge')
  const record = await deps.store.getDeletedSite('path', pathId)
  if (record?.kind !== 'path' || record.siteId !== siteId) {
    throw notFound(`No deleted Path ${pathId} of ${siteId}`)
  }
  await purgeRecord(deps, user.email, record)
}

/**
 * Purge what a deleted-site record kept, with every check of the header's: an admin's purge, or
 * the archive policy's (`by`: ARCHIVE_POLICY_ACTOR), which asks nothing of policy.
 */
export async function purgeRecord(deps: Deps, by: string, record: DeletedSiteRecord) {
  if (record.kind === 'site') {
    const what = `"${record.name}" (${record.siteId})`
    const storageIds = [record.siteId, ...(record.paths ?? []).map(p => p.pathId)]
    await ensurePurgeable(deps, record, what, storageIds, 'site_live')
    await purge(deps, by, record, storageIds, { action: 'site.purge', target: record.name }, what)
    return
  }
  const pathId = record.pathId as string
  const folder = record.folder ?? ''
  const what = `${displayPublishPath(folder)} of "${record.name}"`
  await ensurePurgeable(deps, record, what, [pathId], 'path_live')
  // Its Path record lives in its site's partition, which hasSiteRecords(pathId) doesn't read.
  if ((await deps.store.getPath(record.siteId, folder))?.id === pathId) {
    throw conflict(`${what} is live again: its files are kept`, 'path_live')
  }
  await purge(
    deps,
    by,
    record,
    [pathId],
    { action: 'path.purge', target: `${record.name}/${folder}` },
    what
  )
}
