/**
 * Site data's and site files' part of the instance's own work, written once for every platform:
 * the indexes a version going live declares, the maintenance tick's jobs, and a purged site's
 * data and files deleted.
 *
 * - **Indexes follow the live version.** As a version with a server goes live (a publish, a
 *   repoint, a rollback), `reconcileLive` makes the site's indexes the ones its `fling.json`
 *   declares (site-data `reconcileIndexes`): new ones are declared, building, and those no longer
 *   declared are dropped. The deploy result says what changed. A version without a server leaves
 *   them as they are: it can't read the data, and a later one with a server reconciles again.
 * - **The tick finds the work by key.** Whatever makes work queues the site's maintenance for
 *   when it falls due (`queueSiteWork`, the `MAINTAIN/DUE#` queue): an index declared or dropped
 *   (its grace's end), a document written with an expiry (its expiry, by slot), an upload link (its
 *   settling). Maintaining a site with a server (`maintainSiteData`) then backfills, purges and
 *   sweeps its data (`SiteData.maintain`) and settles its uploads (`SiteFiles.settle`), touching
 *   at most DATA_WORK_ITEMS items; what is left queues it again for the next run. An index that was
 *   declared again while being dropped is declared once its purge has finished, if the live
 *   version still declares it.
 * - **A purge deletes the data and files.** Archiving, soft deletion and restoring keep them. A
 *   site deleted for good (a purge after its restore window, or a hard delete) queues a purge entry
 *   (`MaintenanceDueRecord.purge`), and the tick deletes its data and files a batch at a time
 *   (`purgeSiteData`) until none are left. Site ids are never reused, so nothing can write them
 *   again meanwhile.
 *
 * The data lives in the Table the platform hands site servers (`Deps.serverData`): an instance
 * without one has no site data, and keeps a purge entry for when it has.
 */
import type { SiteDataIndexChanges } from '@fling/shared'
import { errorRef, logUnexpected } from '../lib/errors.ts'
import type { SiteRecord, VersionRecord } from '../store/types.ts'
import type { Deps } from '../types.ts'
import { serverDataOn } from './data-route.ts'
import { type IndexRef, reconcileIndexes, SiteData, siteDataOf } from './site-data/index.ts'
import { SiteFiles, siteFilesOf, siteFilesPrefix } from './site-files.ts'

/** The most items one site's data and files work touches in one maintenance run. */
export const DATA_WORK_ITEMS = 2000
/** How long a purge entry waits on an instance with no site data Table before trying again. */
const NO_TABLE_RETRY_MS = 24 * 60 * 60 * 1000

/**
 * After `version` went live on the site: its indexes reconciled with the site's, and what changed,
 * if anything did. Only while it is still the live one (of two publishes racing, the later one
 * reconciles). Never throws: the version is live whatever happens here, and is logged.
 */
export async function reconcileLive(
  deps: Deps,
  site: SiteRecord,
  version: Pick<VersionRecord, 'id' | 'server'>
): Promise<SiteDataIndexChanges | undefined> {
  const table = deps.serverData?.table
  if (!version.server || !table || !serverDataOn(deps)) return undefined
  try {
    const now = await deps.store.getSiteById(site.id)
    if (now?.currentVersionId !== version.id) return undefined
    const changes = await reconcileIndexes(
      siteDataOf(deps, table, now),
      version.server.indexes ?? {}
    )
    if (!changes.added.length && !changes.dropped.length && !changes.waiting.length) {
      return undefined
    }
    return {
      added: changes.added,
      dropped: changes.dropped,
      ...(changes.waiting.length ? { waiting: changes.waiting } : {}),
    }
  } catch (err) {
    logUnexpected(errorRef(), { msg: 'indexes not reconciled', site: site.name }, err)
    return undefined
  }
}

/**
 * Queue a site deleted for good for its data and files to be deleted (see the header). Throws
 * when it can't: the purge or delete fails, and asking again queues it.
 */
export async function queueDataPurge(deps: Deps, site: { id: string; name: string }) {
  await deps.store.queueMaintenance({
    siteId: site.id,
    name: site.name,
    dueAt: deps.clock.now().toISOString(),
    purge: true,
  })
}

/**
 * One site's site data and site files work in a maintenance run (see the header). Returns when
 * its next work falls due (epoch ms): now when the budget ran out with work left.
 */
export async function maintainSiteData(deps: Deps, site: SiteRecord): Promise<number | undefined> {
  const table = deps.serverData?.table
  if (!table || !site.server) return undefined
  const now = deps.clock.now().getTime()
  const data = siteDataOf(deps, table, site)
  const outcome = await data.maintain({ limit: DATA_WORK_ITEMS })
  if (outcome.purged.length) await declareWaiting(deps, data, site, outcome.purged)
  const files = siteFilesOf(deps, table, deps.blobs, site)
  const settled = await files.settle({ limit: 100 })
  let next = outcome.next === undefined ? undefined : Date.parse(outcome.next)
  if (settled.next !== undefined) next = Math.min(next ?? Infinity, Date.parse(settled.next))
  if (!outcome.done || !settled.done) return now
  return next === undefined ? undefined : Math.max(next, now)
}

/** The purged indexes the live version declares, declared again. */
async function declareWaiting(deps: Deps, data: SiteData, site: SiteRecord, purged: IndexRef[]) {
  const now = await deps.store.getSiteById(site.id)
  if (!now?.currentVersionId) return
  const declared = (await deps.store.getVersion(now, now.currentVersionId))?.server?.indexes ?? {}
  const wanted: Record<string, string[][]> = {}
  for (const { collection, fields } of purged) {
    if (declared[collection]?.some(f => f.join(',') === fields.join(','))) {
      wanted[collection] = [...(wanted[collection] ?? []), fields]
    }
  }
  if (Object.keys(wanted).length) await reconcileIndexes(data, wanted, { drop: false })
}

/**
 * Deletes up to DATA_WORK_ITEMS of a purged site's data items and files. Returns when to carry on
 * (epoch ms; now with more left), or undefined once none are left.
 */
export async function purgeSiteData(deps: Deps, siteId: string): Promise<number | undefined> {
  const now = deps.clock.now().getTime()
  const table = deps.serverData?.table
  if (!table) {
    // The objects can go now; the data waits for the Table.
    await deps.blobs.deletePrefix(siteFilesPrefix(siteId))
    return now + NO_TABLE_RETRY_MS
  }
  const data = new SiteData(table, { siteId, quotaBytes: 0 })
  const files = new SiteFiles(table, deps.blobs, { siteId, quotaBytes: 0, fileBytes: 0 })
  const half = DATA_WORK_ITEMS / 2
  const d = await data.deleteAll({ limit: half })
  const f = await files.deleteAll({ limit: half })
  return d.done && f.done ? undefined : now
}
