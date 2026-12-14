/**
 * Site data in the core: the document store a site's server keeps its state in (store.ts, over
 * the Table port, bound to one site id) and what the instance decides about it. A site's quota is
 * the instance's `SITE_DATA_BYTES` unless an admin raised it for the site
 * (`SiteRecord.server.dataBytes`, set through `adminSetServer` in servers/api.ts).
 */
import type { SiteRecord } from '../../store/types.ts'
import type { Table } from '../../table/types.ts'
import type { Deps } from '../../types.ts'
import { SiteData } from './store.ts'

export { encodeValue } from './encoding.ts'
export * from './store.ts'

/** The most bytes of documents a site may keep: an admin's raise, or `SITE_DATA_BYTES`. */
export function dataQuotaOf(deps: Pick<Deps, 'config'>, site: Pick<SiteRecord, 'server'>): number {
  return site.server?.dataBytes ?? deps.config.servers.dataBytes
}

/** A site's data in `table`, with the site's quota and the instance's clock. */
export function siteDataOf(
  deps: Pick<Deps, 'config' | 'clock'>,
  table: Table,
  site: Pick<SiteRecord, 'id' | 'server'>
): SiteData {
  return new SiteData(table, {
    siteId: site.id,
    quotaBytes: dataQuotaOf(deps, site),
    now: () => deps.clock.now(),
  })
}
