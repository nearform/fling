/**
 * The route table as a projection of the store, for a target (target.ts): a live site's
 * `site:<label>` (and `share:<token>`), and a live Path's `path:<siteId>/<folder>` (kvs.ts). Each
 * key is present while its target is live (not archived, with a current version, its site not
 * being deleted) and gone otherwise. Written once after each save of a site (`writeSite`, sites.ts) or a Path (`putPath`,
 * paths.ts), and for every target of a site by the sweeps that rewrite them (`syncSiteRoutes`:
 * the route format's rewrite, view counting's rollout, a restore).
 *
 * In the format an admin chose (`routeFormat`), read for every sync, never cached, so no
 * instance goes on writing the format it replaced (route-format.ts).
 */
import {
  encodePathValue,
  encodeShareValue,
  encodeSiteValue,
  type KvsPathValue,
  type KvsSiteValue,
  pathKvsKey,
  type RouteFormat,
  shareKvsKey,
  siteKvsKey,
  siteLabel,
} from '@fling/shared'
import { mapLimit } from './lib/concurrency.ts'
import { isRestricted } from './policy.ts'
import { awaitsSecretsLive, serversOn } from './servers/index.ts'
import type { PathRecord, SiteRecord, VersionRecord } from './store/types.ts'
import { type Target, targetsOf } from './target.ts'
import type { Deps } from './types.ts'
import { countsViews, viewCountingOn } from './view-counting.ts'

/** Routes written in parallel by `syncSiteRoutes`. */
const SYNC_CONCURRENCY = 8

/** The format route writes take now: the chosen one, or `json`. */
export async function routeFormat(deps: Deps): Promise<RouteFormat> {
  return (await deps.store.getRouteFormat())?.format ?? 'json'
}

export interface RouteSync {
  /** the target's current version, when the caller holds it: not read again */
  version?: VersionRecord | null
  /** the route format and whether views are counted, when the caller read them for several */
  format?: RouteFormat
  counting?: boolean
  /** the share link the site had before this save: its key goes when it changed */
  oldShareToken?: string
  /** the target is being deleted: its keys go, whatever its record says */
  gone?: boolean
}

/** A target's live version, as `RouteSync` holds it or as stored. */
async function currentVersion(deps: Deps, target: Target, opts: RouteSync) {
  const current = target.current as string
  if (opts.version?.id === current) return opts.version
  return deps.store.getVersion(target.ref, current)
}

/**
 * Make the target's routes match it (see the header). A site's value says whether its current
 * version's Markdown has rendered pages (`m`), whether it has live Paths (`p`) and its rendered
 * home page (`i`; paths.ts), whether its pages count views (`c`), and whether the version has a
 * site server (`f`, with `t`, where it is reached, and `x` when an admin stopped it, the instance
 * runs no servers, or it waits to be started, `awaitsSecretsLive`: `/api/*` then answers 503).
 * A Path's says its version, and `m` and `c` as a site's.
 */
export async function syncRoutes(deps: Deps, target: Target, opts: RouteSync = {}) {
  const { site, path } = target
  const { routeTable } = deps
  if (path) {
    const key = pathKvsKey(site.id, path.folder)
    if (opts.gone || site.deleting || path.archived || !path.currentVersionId) {
      await routeTable.delete(key)
      return
    }
    const version = await currentVersion(deps, target, opts)
    const value: KvsPathValue = {
      id: path.id,
      v: path.currentVersionId,
      ...(version?.markdown ? { m: 1 as const } : {}),
      ...((await counts(deps, version, opts)) ? { c: 1 as const } : {}),
    }
    await routeTable.put(key, encodePathValue(value, opts.format ?? (await routeFormat(deps))))
    return
  }
  const label = siteLabel(site.name)
  if (opts.oldShareToken && opts.oldShareToken !== site.shareToken) {
    await routeTable.delete(shareKvsKey(opts.oldShareToken))
  }
  if (opts.gone || site.deleting || site.archived || !site.currentVersionId) {
    await routeTable.delete(siteKvsKey(label))
    if (site.shareToken) await routeTable.delete(shareKvsKey(site.shareToken))
    return
  }
  const version = await currentVersion(deps, target, opts)
  const value: KvsSiteValue = {
    id: site.id,
    v: site.currentVersionId,
    vis: site.visibility,
    spa: site.spa,
    ...(isRestricted(site) ? { r: 1 as const } : {}),
    ...(site.paths ? { p: 1 as const } : {}),
    ...(site.paths && site.home ? { i: site.home } : {}),
    ...(version?.markdown ? { m: 1 as const } : {}),
    ...((await counts(deps, version, opts)) ? { c: 1 as const } : {}),
    ...(version?.server
      ? {
          f: 1 as const,
          ...(site.server?.target ? { t: site.server.target } : {}),
          ...(site.server?.stopped || !serversOn(deps) || awaitsSecretsLive(site)
            ? { x: 1 as const }
            : {}),
        }
      : {}),
  }
  const format = opts.format ?? (await routeFormat(deps))
  const encoded = encodeSiteValue(value, format)
  await routeTable.put(siteKvsKey(label), encoded)
  if (site.shareToken) {
    await routeTable.put(
      shareKvsKey(site.shareToken),
      encodeShareValue(label, site.id, encoded, format)
    )
  }
}

const counts = async (deps: Deps, version: VersionRecord | null, opts: RouteSync) =>
  opts.counting === undefined
    ? countsViews(deps, version)
    : opts.counting && version?.counted === true

/**
 * Every route of the site: its own (and its share link's) and each of its Paths' (`paths`: the
 * site's, as the caller read them), the format and view counting read once for all of them.
 */
export async function syncSiteRoutes(
  deps: Deps,
  site: SiteRecord,
  paths: readonly PathRecord[],
  opts: Pick<RouteSync, 'gone'> = {}
) {
  const [format, counting] = await Promise.all([routeFormat(deps), viewCountingOn(deps)])
  await mapLimit(targetsOf(site, paths), SYNC_CONCURRENCY, t =>
    syncRoutes(deps, t, { ...opts, format, counting })
  )
}
