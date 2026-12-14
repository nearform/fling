/**
 * Site data's realtime: change pings over the instance's live rooms (live.ts), on where site data
 * is and the instance has live rooms (`siteRealtimeOn`, the `siteRealtime` capability). Only the
 * site's server reads and writes; a page only hears that something changed and asks its server
 * again, which decides what each viewer sees.
 *
 * - Rooms: named rooms within a site, `sd:<siteId>:<collection>` for a collection, and
 *   `sd:<siteId>:<collection>:<field>=<value>` for one value of a field an index starts with. The
 *   collection and the field are URI-encoded (so neither can pass for the other's `:` or `=`) and
 *   the value is its index encoding (encoding.ts) in base64url.
 * - Watches (`watchOf`, the server helper's `collection.watch({ where? })`): a watch ticket
 *   (live.ts, LIVE_TICKET_TTL_SECONDS to connect) naming the room, with the site's watcher cap
 *   (SITE_WATCHERS), in the instance's live socket URL. A `where` is one field's equality, on a
 *   field a ready index starts with; anything else is 400 `watch_index`. With realtime off, 403
 *   `realtime_off`.
 * - Pings (`pingChanges`): after each committed write, `{ type: 'change', collection, id, op }` to
 *   the collection's room and to the room of each indexed value the document had before or has
 *   now. Never awaited by the write and never failing it: errors are logged.
 */
import type { SiteDataChange, SiteDataWatch } from '@fling/shared'
import { ApiError, badRequest } from '../../lib/errors.ts'
import {
  LIVE_TICKET_TTL_SECONDS,
  noLiveHub,
  pingQuietly,
  signWatchTicket,
  siteRoomPrefix,
} from '../../live.ts'
import type { Deps } from '../../types.ts'
import { encodeValue, type IndexValue, isIndexValue } from './encoding.ts'
import {
  checkName,
  type DataChange,
  type FieldCondition,
  INDEX_VALUE_MAX_BYTES,
  type SiteData,
} from './store.ts'

/** The room of a whole collection. */
export const collectionRoom = (siteId: string, collection: string) =>
  `${siteRoomPrefix(siteId)}${encodeURIComponent(collection)}`

/** The room of one value of a field of a collection. */
export const valueRoom = (siteId: string, collection: string, field: string, value: IndexValue) =>
  `${collectionRoom(siteId, collection)}:${encodeURIComponent(field)}=${Buffer.from(
    encodeValue(value)
  ).toString('base64url')}`

/**
 * Whether a site's pages may watch its data: site data is on (`siteDataOn`, given by the caller)
 * and the instance has live rooms, with a hub to carry them (Deps.live).
 */
export function realtimeOn(deps: Pick<Deps, 'config' | 'live'>, siteDataOn: boolean): boolean {
  return (
    siteDataOn &&
    deps.config.live &&
    deps.config.liveUrl !== undefined &&
    deps.live !== undefined &&
    deps.live !== noLiveHub
  )
}

/** The rooms a change reaches: its collection's, and each indexed value's. */
export function roomsOf(siteId: string, change: DataChange): string[] {
  return [
    collectionRoom(siteId, change.collection),
    ...change.indexed.map(i => valueRoom(siteId, change.collection, i.field, i.value)),
  ]
}

/**
 * Pings each change's rooms through the hub. Resolves when the hub has been told (or failed, which
 * is logged): a caller that must keep the work alive past its answer waits on it.
 */
export function pingChanges(
  deps: Pick<Deps, 'live'>,
  siteId: string,
  changes: DataChange[]
): Promise<void> {
  const hub = deps.live ?? noLiveHub
  return Promise.all(
    changes.map(c => {
      const ping: SiteDataChange = {
        type: 'change',
        collection: c.collection,
        id: c.id,
        op: c.op,
      }
      return pingQuietly(hub, siteId, roomsOf(siteId, c), ping)
    })
  ).then(() => {})
}

const watchIndex = (message: string) => badRequest(message, 'watch_index')

/** The one field and value a watch's `where` names: a value, or `{ eq: value }`. */
function equalityOf(where: Record<string, FieldCondition>): [string, IndexValue] {
  const entries = Object.entries(where).filter(([, c]) => c !== undefined)
  const only = 'A watch names one field of an index, with one value: where: { field: value }'
  if (entries.length !== 1) throw watchIndex(only)
  const [field, c] = entries[0] as [string, FieldCondition]
  const value =
    typeof c === 'object' && c !== null && !Array.isArray(c)
      ? Object.keys(c).length === 1 && 'eq' in c
        ? c.eq
        : undefined
      : c
  if (value === undefined || !isIndexValue(value)) throw watchIndex(only)
  if (Buffer.byteLength(encodeValue(value), 'utf8') > INDEX_VALUE_MAX_BYTES) {
    throw watchIndex(`The value of ${field} is too long to watch`)
  }
  return [field, value]
}

/**
 * A watch on a collection of the site's data, or one value of a field a ready index starts with:
 * where to open the socket, and until when.
 */
export async function watchOf(
  deps: Deps,
  data: SiteData,
  siteId: string,
  on: boolean,
  collection: string,
  options: { where?: Record<string, FieldCondition> } = {}
): Promise<SiteDataWatch> {
  if (!on) {
    throw new ApiError(
      403,
      'realtime_off',
      "This Fling has no live rooms, so pages can't watch site data: poll your server instead"
    )
  }
  checkName('collection', collection)
  let room = collectionRoom(siteId, collection)
  const where = options.where ?? {}
  if (typeof where !== 'object' || where === null || Array.isArray(where)) {
    throw watchIndex('where is an object: { field: value }')
  }
  if (Object.values(where).some(c => c !== undefined)) {
    const [field, value] = equalityOf(where)
    const indexes = await data.indexes(collection)
    if (!indexes.some(i => i.state === 'ready' && i.fields[0] === field)) {
      throw watchIndex(
        `A watch on ${field} needs a built index of ${collection} that starts with it: declare one in fling.json ("indexes": { "${collection}": [${JSON.stringify(field)}] }) and wait until it is ready`
      )
    }
    room = valueRoom(siteId, collection, field, value)
  }
  const now = deps.clock.now()
  const expires = new Date(now.getTime() + LIVE_TICKET_TTL_SECONDS * 1000)
  const ticket = signWatchTicket(
    deps.config.secrets.sessionSecret,
    { siteId, room, max: deps.config.servers.watchers },
    expires
  )
  const url = new URL(deps.config.liveUrl as string)
  url.searchParams.set('ticket', ticket)
  return { url: url.toString(), expires: expires.toISOString() }
}
