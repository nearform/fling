/**
 * Whether views are counted now (views.ts has the counting itself): read on its own by every route
 * write (route-sync.ts) and every go-live render (rendering.ts), so it imports nothing of the
 * lifecycle.
 */
import type { VersionRecord, ViewCountingRecord } from './store/types.ts'
import type { Deps } from './types.ts'

/** Whether views are counted now: the instance allows it and view counting is on. */
export async function viewCountingOn(deps: Pick<Deps, 'config' | 'store'>): Promise<boolean> {
  if (!deps.config.viewCounts) return false
  return viewCountingIn(deps.config, await deps.store.getViewCounting())
}

/** `viewCountingOn`, from the switch's record already read. */
export const viewCountingIn = (
  config: Pick<Deps['config'], 'viewCounts'>,
  record: ViewCountingRecord | null | undefined
): boolean => config.viewCounts && (record?.on ?? true)

/**
 * Whether the edge serves a version's copies with the view beacon (route value `c`): it has them,
 * and views are counted now.
 */
export async function countsViews(deps: Deps, version: Pick<VersionRecord, 'counted'> | null) {
  return version?.counted === true && (await viewCountingOn(deps))
}
