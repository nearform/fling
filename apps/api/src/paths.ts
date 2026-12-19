/**
 * Paths: top-level folders of a site, each with its own versions, owners and publishers (PathRecord
 * in store/types.ts). A path publish to one folder (`--path PAY-412`) publishes to that folder's
 * Path, making it on first use; nested folders (`reports/2026`) are path publishes of the site
 * itself (publication.ts). Publishing to a Path never touches the site's version or another Path,
 * so teammates publishing to different Paths never wait on each other.
 *
 * Serving: a site with live Paths says so in its route value (`p`), and each live Path has its own
 * route key, `path:<siteId>/<folder>` → `{id, v, m?}` (kvs.ts). The edge serves a request whose
 * first folder is a live Path from the Path's version; everything else from the site's. A Path
 * hides the site's own copy of its folder.
 *
 * Access is the site's: whoever sees the site sees its Paths. Changing a Path is asked of policy as
 * the site action on `pathPolicySite` (policy.ts): its owners and publishers, and the site's
 * owners. Making a new Path is `site.deploy` on the site.
 *
 * The home page: while a site has live Paths and its home page asks for them (a Paths block in its
 * root index.html, or no home page at all: `VersionRecord.home`, rendering.ts), the API renders
 * the page with the listing filled in (paths-index.ts in shared) to
 * `sites/<siteId>/_rendered/<hash>.html`, with the listing's data beside it as `.json`, and the
 * route value names the hash (`i`), so the edge serves them for `/` and `/_fling-paths.json`. The
 * hash names the content, so the objects are immutable. `refreshHome` brings it up to date after
 * any change to the site's version or its Paths.
 */
import { createHash } from 'node:crypto'
import {
  cacheControlFor,
  displayPublishPath,
  type PathDetail,
  renderedObjectKey,
  type SitePath,
  type SiteRoleInput,
  siteObjectKey,
} from '@fling/shared'
import { type PathListing, renderPathsIndex } from '@fling/shared/paths-index'
import { withViewBeacon } from '@fling/shared/view-beacon'
import { ApiError, conflict, notFound } from './lib/errors.ts'
import { GRACE_MS, queueMaintenance } from './maintenance.ts'
import { type Action, type Actor, can, pathPolicySite } from './policy.ts'
import { type RouteSync, syncRoutes } from './route-sync.ts'
import {
  actorOn,
  applyRoles,
  archiveTarget,
  requireSiteAs,
  rolesView,
  toSite,
  writeSite,
} from './sites.ts'
import type { PathRecord, SiteRecord, User, VersionRecord } from './store/types.ts'
import { ConditionFailed } from './table/types.ts'
import { pathRef, type Target, targetOf } from './target.ts'
import type { Deps } from './types.ts'
import { countsViews } from './view-counting.ts'

/** How many replaced home pages a site remembers for maintenance to delete (`homeOld`). */
const MAX_HOME_OLD = 50

/** A path publish to one top-level folder publishes to its Path (`nested/folders` don't). */
export const isPathFolder = (path: string) => path.indexOf('/') === -1

/** Served at `/<folder>/`: not archived, and published. */
export const isLivePath = (path: PathRecord) => !path.archived && path.currentVersionId !== null

/**
 * Before `path` becomes live (a first publish, a publish to an archived or unpublished Path,
 * unarchiving one): refuse when its site already has as many live Paths as the instance
 * allows (`pathsPerSite`, PATHS_PER_SITE_MAX), since each live Path is a route key and some
 * platforms' route tables are small and shared by every site. Archived Paths don't count. 413
 * `too_large`, with the count and the limit, naming the way out. `paths`: the site's Paths, when
 * the caller has them.
 */
export async function ensureRoomForLivePath(
  deps: Deps,
  site: SiteRecord,
  path: Pick<PathRecord, 'folder'> | null,
  paths?: readonly PathRecord[]
) {
  const all = paths ?? (await deps.store.listPaths(site.id))
  const live = all.filter(p => isLivePath(p) && p.folder !== path?.folder).length
  const max = deps.config.pathsPerSite
  if (live < max) return
  throw new ApiError(
    413,
    'too_large',
    `"${site.name}" has ${live} live Paths, the most this Fling allows: archive one (fling paths archive ${site.name} <folder>) or publish to an existing one`,
    { livePaths: live, pathsPerSite: max }
  )
}

/** The listing the home page shows: the live Paths, as paths-index.ts takes them. */
export function pathListing(paths: readonly PathRecord[]): PathListing[] {
  return paths.filter(isLivePath).map(p => ({
    folder: p.folder,
    title: p.title,
    updated: p.updatedAt,
    version: p.currentVersionId as string,
  }))
}

export interface HomeRefresh {
  /** write the site's routes even when nothing changed: a save that left them to this (`goLive`) */
  routes?: boolean
  /** the site's Paths, when the caller read them after its own save */
  paths?: readonly PathRecord[]
  /** the version the caller just made current, and its files' bytes, which it holds */
  version?: VersionRecord
  read?: (path: string) => Promise<Uint8Array | null>
  /** whether views are counted now, when the caller read it */
  counting?: boolean
}

/**
 * Bring the site's Paths flag (`paths`) and rendered home page (`home`) up to date with its
 * current version and live Paths, and its routes with them. Writes only those fields, on the site
 * as it is when written (`writeSite`), and only while its current version is the one this read: a
 * publish meanwhile refreshes it again. `opts`: what the caller holds, not read again.
 */
export async function refreshHome(deps: Deps, site: SiteRecord, opts: HomeRefresh = {}) {
  const paths = pathListing(opts.paths ?? (await deps.store.listPaths(site.id)))
  let home: string | undefined
  if (paths.length > 0 && site.currentVersionId) {
    const version =
      opts.version?.id === site.currentVersionId
        ? opts.version
        : await deps.store.getVersion(site, site.currentVersionId)
    let html: string | null = null
    if (version?.home === 'block') {
      const read = opts.version?.id === version.id ? opts.read : undefined
      const bytes = read
        ? await read('index.html')
        : await deps.blobs.get(siteObjectKey(site.id, version.id, 'index.html'))
      html = bytes ? new TextDecoder().decode(bytes) : null
    }
    if (version?.home) {
      const rendered = renderPathsIndex(html, paths, { siteName: site.name })
      // A version whose pages count views counts its home page too.
      const counted =
        opts.counting === undefined
          ? await countsViews(deps, version)
          : opts.counting && version.counted === true
      const page = counted ? { ...rendered, html: withViewBeacon(rendered.html) } : rendered
      home = createHash('sha256')
        .update(page.html)
        .update('\0')
        .update(page.json)
        .digest('hex')
        .slice(0, 16)
      if (home !== site.home) {
        const encoder = new TextEncoder()
        await deps.blobs.put(renderedObjectKey(site.id, home, 'html'), encoder.encode(page.html), {
          contentType: 'text/html; charset=utf-8',
          cacheControl: cacheControlFor('a.html'),
        })
        await deps.blobs.put(renderedObjectKey(site.id, home, 'json'), encoder.encode(page.json), {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'no-cache',
        })
      }
    }
  }
  const hasPaths = paths.length > 0
  const versionId = site.currentVersionId
  // Only the Paths fields change, on the site as it is when written; a rendered page is not a
  // change to the site, so `updatedAt` stays.
  let replaced = false
  const written = await writeSite(
    deps,
    site,
    s => {
      replaced = false
      if (s.currentVersionId !== versionId) return false
      if ((s.paths === true) === hasPaths && s.home === home) return false
      if (hasPaths) s.paths = true
      else delete s.paths
      if (s.home && s.home !== home) {
        const at = deps.clock.now().toISOString()
        s.homeOld = [...(s.homeOld ?? []), { sha: s.home, at }].slice(-MAX_HOME_OLD)
        replaced = true
      }
      if (home) s.home = home
      else delete s.home
      return true
    },
    { touch: false }
  )
  if (!written && opts.routes) {
    await syncRoutes(deps, targetOf(site), {
      ...(opts.version ? { version: opts.version } : {}),
      ...(opts.counting === undefined ? {} : { counting: opts.counting }),
    })
  }
  // The page it replaced is maintenance's to delete, after the grace.
  if (replaced) await queueMaintenance(deps, site, deps.clock.now().getTime() + GRACE_MS)
}

/**
 * Write the Path, while its current version is still `base` (the one read; else 409
 * `base_changed`: a change meanwhile wins), and its route. Its site's home page is the caller's
 * (`refreshHome`).
 */
export async function putPath(
  deps: Deps,
  site: SiteRecord,
  path: PathRecord,
  base: string | null,
  routes: RouteSync = {}
) {
  try {
    await deps.store.putPath(path, base === null ? {} : { ifCurrentVersion: base })
  } catch (err) {
    if (err instanceof ConditionFailed) {
      throw conflict(
        `${displayPublishPath(path.folder)} of "${site.name}" changed meanwhile: try again`,
        'base_changed'
      )
    }
    throw err
  }
  await syncRoutes(deps, targetOf(site, path), routes)
}

/**
 * Take an archived Path out of the archive as it is (a publish of its current version), when
 * there is room for another live Path; its route and the site's home page follow.
 */
export async function unarchivePath(deps: Deps, site: SiteRecord, path: PathRecord) {
  if (!isLivePath(path)) await ensureRoomForLivePath(deps, site, path)
  const base = path.currentVersionId
  path.archived = false
  path.updatedAt = deps.clock.now().toISOString()
  await putPath(deps, site, path, base)
  await refreshHome(deps, site)
}

// --- the Path routes (/api/sites/:name/paths…) -------------------------------------------------

/**
 * The site named `name`, its Path at `folder` and the user resolved against the Path
 * (`pathPolicySite`), if they may see the site and do every one of `actions` to the Path; else
 * 404, as for a Path that isn't there.
 */
export async function requirePath(
  deps: Deps,
  user: User,
  name: string,
  folder: string,
  ...actions: Action[]
): Promise<{ site: SiteRecord; path: PathRecord; actor: Actor; siteActor: Actor }> {
  const { site, actor: siteActor } = await requireSiteAs(deps, user, name, 'site.view')
  const path = await deps.store.getPath(site.id, folder)
  const policySite = path ? pathPolicySite(site, path) : site
  const actor = path ? await actorOn(deps, siteActor, policySite) : siteActor
  if (!path || !actions.every(a => can(actor, a, policySite))) {
    throw notFound(`"${name}" has no Path ${displayPublishPath(folder)}`)
  }
  return { site, path, actor, siteActor }
}

/**
 * The target of the site named `name` (with `folder`, that Path's), if the user may do every one
 * of `actions` to it: `requireSiteAs` for the site, `requirePath` for a Path; else 404. `actor`:
 * the user resolved against the target; `siteActor`, against the site.
 */
export async function requireTarget(
  deps: Deps,
  user: User,
  name: string,
  folder: string | undefined,
  ...actions: [Action, ...Action[]]
): Promise<{ target: Target; actor: Actor; siteActor: Actor }> {
  if (folder === undefined) {
    const { site, actor } = await requireSiteAs(deps, user, name, ...actions)
    return { target: targetOf(site), actor, siteActor: actor }
  }
  const { site, path, actor, siteActor } = await requirePath(deps, user, name, folder, ...actions)
  return { target: targetOf(site, path), actor, siteActor }
}

/** The Path as the API shows it to `actor` (SitePathSchema). */
export async function toSitePath(
  deps: Deps,
  site: SiteRecord,
  siteActor: Actor,
  path: PathRecord
): Promise<SitePath> {
  const policySite = pathPolicySite(site, path)
  const actor = await actorOn(deps, siteActor, policySite)
  const onSite = can(siteActor, 'site.read', site)
  const canManage = can(actor, 'site.owners', policySite)
  return {
    folder: path.folder,
    title: path.title,
    url: `${toSite(deps, siteActor, site).url}${encodeURIComponent(path.folder)}/`,
    currentVersionId: path.currentVersionId,
    archived: path.archived,
    ...(onSite || canManage ? { ...(await rolesView(deps, path)), createdBy: path.createdBy } : {}),
    canPublish: can(actor, 'site.deploy', policySite),
    canManage,
    createdAt: path.createdAt,
    updatedAt: path.updatedAt,
  }
}

/**
 * GET /api/sites/:name/paths: whoever sees the site sees its live Paths (as its home page lists
 * them); those on the site (`site.read`) see the archived and unpublished ones too, with roles.
 */
export async function listPathsOf(deps: Deps, user: User, name: string): Promise<SitePath[]> {
  const { site, actor } = await requireSiteAs(deps, user, name, 'site.view')
  const onSite = can(actor, 'site.read', site)
  const paths = (await deps.store.listPaths(site.id)).filter(p => onSite || isLivePath(p))
  return Promise.all(paths.map(p => toSitePath(deps, site, actor, p)))
}

/** GET /api/sites/:name/paths/:folder: the Path and its versions (`version.list` on it). */
export async function pathDetail(
  deps: Deps,
  user: User,
  name: string,
  folder: string
): Promise<PathDetail> {
  const { site, path, siteActor } = await requirePath(deps, user, name, folder, 'version.list')
  const versions = await deps.store.listVersions(pathRef(site, path))
  return {
    ...(await toSitePath(deps, site, siteActor, path)),
    versions: versions
      .filter(v => v.status === 'complete')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(v => ({
        id: v.id,
        fileCount: v.fileCount,
        totalBytes: v.totalBytes,
        ...(v.publishedBy ? { publishedBy: v.publishedBy } : {}),
        path: path.folder,
        ...(v.base ? { base: v.base } : {}),
        ...(v.suggestions ? { suggestions: v.suggestions } : {}),
        createdAt: v.createdAt,
      })),
  }
}

/**
 * PATCH /api/sites/:name/paths/:folder: its owners and publishers (`site.owners` /
 * `site.publishers` on the Path: its owners and the site's), and archiving (`site.archive`).
 */
export async function updatePath(
  deps: Deps,
  user: User,
  name: string,
  folder: string,
  patch: { owners?: SiteRoleInput; publishers?: SiteRoleInput; archived?: boolean }
): Promise<SitePath> {
  const actions: Action[] = [
    ...(patch.owners === undefined ? [] : (['site.owners'] as const)),
    ...(patch.publishers === undefined ? [] : (['site.publishers'] as const)),
    ...(patch.archived === undefined ? [] : (['site.archive'] as const)),
  ]
  const { site, path, siteActor } = await requirePath(
    deps,
    user,
    name,
    folder,
    ...(actions.length ? actions : (['site.owners'] as const))
  )
  const base = path.currentVersionId
  if (patch.owners !== undefined || patch.publishers !== undefined) {
    await applyRoles(deps, path, patch)
  }
  // The roles are saved with the archive state, or on their own.
  if (patch.archived !== undefined) {
    await archiveTarget(deps, targetOf(site, path), patch.archived)
  } else {
    path.updatedAt = deps.clock.now().toISOString()
    await putPath(deps, site, path, base)
    await refreshHome(deps, site)
  }
  return toSitePath(deps, site, siteActor, path)
}
