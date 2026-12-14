/**
 * Site data in the core: the document store a site's server keeps its state in (store.ts, over
 * the Table port, bound to one site id) and what the instance decides about it. A site's quota is
 * the instance's `SITE_DATA_BYTES` unless an admin raised it for the site
 * (`SiteRecord.server.dataBytes`, set through `adminSetServer` in servers/api.ts).
 */

import { queueSiteWork } from '../../maintenance.ts'
import type { SiteRecord } from '../../store/types.ts'
import type { Table } from '../../table/types.ts'
import type { Deps } from '../../types.ts'
import { pingChanges, realtimeOn } from './realtime.ts'
import { type IndexInfo, SiteData } from './store.ts'

export { encodeValue } from './encoding.ts'
export { collectionRoom, realtimeOn, valueRoom, watchOf } from './realtime.ts'
export * from './store.ts'

/** The most bytes of documents a site may keep: an admin's raise, or `SITE_DATA_BYTES`. */
export function dataQuotaOf(deps: Pick<Deps, 'config'>, site: Pick<SiteRecord, 'server'>): number {
  return site.server?.dataBytes ?? deps.config.servers.dataBytes
}

/**
 * A site's data in `table`, with the site's quota, the instance's clock and index grace, its
 * maintenance queued when it makes work for the tick (servers/data-work.ts), and, with realtime
 * on, a change ping after each committed write (realtime.ts). `pings` is handed each ping's work,
 * for a caller that must keep it alive past its answer; without it, the work runs on its own.
 */
export function siteDataOf(
  deps: Deps,
  table: Table,
  site: Pick<SiteRecord, 'id' | 'name' | 'server'>,
  opts: { pings?: (work: Promise<void>) => void } = {}
): SiteData {
  const { indexGraceMs } = deps.config.servers
  const realtime = realtimeOn(deps, deps.serverData !== undefined)
  return new SiteData(table, {
    siteId: site.id,
    quotaBytes: dataQuotaOf(deps, site),
    now: () => deps.clock.now(),
    ...(indexGraceMs === undefined ? {} : { indexGraceMs }),
    onWork: (at, why) => queueSiteWork(deps, site, at, { round: why === 'expiry' }),
    ...(realtime
      ? {
          onChange: changes => {
            const work = pingChanges(deps, site.id, changes)
            if (opts.pings) opts.pings(work)
          },
        }
      : {}),
  })
}

/** An index of a collection, as reconciliation names it. */
export interface IndexRef {
  collection: string
  fields: string[]
}

/** How `reconcileIndexes` changed a site's indexes (SiteDataIndexChangesSchema). */
export interface IndexChanges {
  /** declared now, building */
  added: IndexRef[]
  /** dropped now: no longer kept, their entries purged by the tick */
  dropped: IndexRef[]
  /** declared but still being dropped: declared by the tick once the purge has finished */
  waiting: IndexRef[]
}

/**
 * Makes a site's indexes the `declared` ones (normaliseIndexes' shape, a version's `fling.json`):
 * declares those it lacks and drops those it has that aren't declared. An index still being
 * dropped can't be declared again yet: it waits for the tick (`waiting`). With `drop: false`,
 * only declares.
 */
export async function reconcileIndexes(
  data: SiteData,
  declared: Record<string, string[][]>,
  opts: { drop?: boolean } = {}
): Promise<IndexChanges> {
  const changes: IndexChanges = { added: [], dropped: [], waiting: [] }
  const have = new Map<string, Map<string, IndexInfo>>()
  for (const c of (await data.usage()).collections) {
    have.set(c.name, new Map(c.indexes.map(i => [i.fields.join(','), i])))
  }
  for (const [collection, list] of Object.entries(declared)) {
    for (const fields of list) {
      const state = have.get(collection)?.get(fields.join(','))?.state
      if (state === 'dropping') changes.waiting.push({ collection, fields })
      else if (!state) {
        await data.declareIndex(collection, fields)
        changes.added.push({ collection, fields })
      }
    }
  }
  if (opts.drop === false) return changes
  for (const [collection, indexes] of have) {
    const wanted = new Set((declared[collection] ?? []).map(f => f.join(',')))
    for (const [name, info] of indexes) {
      if (info.state === 'dropping' || wanted.has(name)) continue
      await data.dropIndex(collection, info.fields)
      changes.dropped.push({ collection, fields: info.fields })
    }
  }
  return changes
}
