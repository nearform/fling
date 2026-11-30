/**
 * Target: what versions belong to, a site (its root) or one of its Paths (paths.ts). A site and
 * each of its Paths have their own versions, stored apart (`storage`), with their own current
 * version, so the lifecycle (publication, rollback, routes, retention, view counting, pull,
 * delete and restore) is written once, for a target, rather than once for a site and again for a
 * Path.
 *
 * A target is a plain value over the records it is taken of, never a cache: its state (`current`,
 * `archived`, `policy`) is read from the site and the Path each time it is asked, so a site that
 * `writeSite` (sites.ts) read again meanwhile is the one it describes. Nothing is read from the
 * store here; operations that need the site's Paths, or bytes they already hold, take them as
 * arguments.
 *
 * Not to be confused with a site server's target (`SiteRecord.server.target`, servers/index.ts):
 * where the platform reaches the server.
 */
import { displayPublishPath } from '@fling/shared'
import { pathPolicySite } from './policy.ts'
import type { PathRecord, SiteRecord, SiteRef } from './store/types.ts'

export interface Target {
  site: SiteRecord
  /** the Path, for a Path's target; absent for the site's own */
  path?: PathRecord
  /** where its version records are kept */
  ref: SiteRef
  /** where its files are stored: `sites/<storage>/<versionId>/…` */
  storage: string
  /** how messages name it: `"docs"`, or `/<folder>/ of "docs"` */
  what: string
  /** its current version */
  readonly current: string | null
  /** not served: it is archived, or (a Path) its site is */
  readonly archived: boolean
  /** what policy is asked of about it: the site, or for a Path `pathPolicySite` */
  readonly policy: SiteRecord
}

/** Where a Path's versions are kept: its own partition, under the site's creator for the old keys. */
export const pathRef = (
  site: Pick<SiteRecord, 'email'>,
  path: Pick<PathRecord, 'id'>
): SiteRef => ({
  id: path.id,
  email: site.email,
})

/** The site's own target, or with `path` that Path's. */
export function targetOf(site: SiteRecord, path?: PathRecord): Target {
  if (!path) {
    return {
      site,
      ref: site,
      storage: site.id,
      what: `"${site.name}"`,
      get current() {
        return site.currentVersionId
      },
      get archived() {
        return site.archived
      },
      get policy() {
        return site
      },
    }
  }
  return {
    site,
    path,
    ref: pathRef(site, path),
    storage: path.id,
    what: `${displayPublishPath(path.folder)} of "${site.name}"`,
    get current() {
      return path.currentVersionId
    },
    get archived() {
      return path.archived || site.archived
    },
    get policy() {
      return pathPolicySite(site, path)
    },
  }
}

/** The site's target and each of its Paths' (`paths`: the site's, as the caller read them). */
export const targetsOf = (site: SiteRecord, paths: readonly PathRecord[]): Target[] => [
  targetOf(site),
  ...paths.map(p => targetOf(site, p)),
]
