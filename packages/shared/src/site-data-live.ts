// Site data's change pings: what a page watching a site's data hears over the instance's live
// rooms. A page asks its own server for a watch (`collection.watch()` in the server helpers), which
// answers with a socket URL good for a short while; the socket then hears one message per change,
// naming the collection, the document's id and the operation, never the document: the page fetches
// it again through its server, which decides what each viewer sees. The socket is receive-only:
// whatever a page sends on it is ignored. Browser-safe (zod only).

import { z } from 'zod'

/** How many sockets may watch one site's data at once, unless the instance says (SITE_WATCHERS). */
export const SITE_WATCHERS_DEFAULT = 100

/** Changes to one document within this many milliseconds are told as one ping, where hubs can. */
export const SITE_DATA_PING_COALESCE_MS = 250

/** room → watcher: a document was written (`put`, also a create), patched, or deleted (or expired). */
export const SiteDataChangeSchema = z.object({
  type: z.literal('change'),
  collection: z.string(),
  id: z.string(),
  op: z.enum(['put', 'update', 'delete']),
})
export type SiteDataChange = z.infer<typeof SiteDataChangeSchema>

/** What `collection.watch()` answers: open a WebSocket on `url` before `expires`. */
export const SiteDataWatchSchema = z.object({
  url: z.string(),
  /** when the ticket in `url` stops admitting a socket (ISO 8601); an open socket stays open */
  expires: z.string(),
})
export type SiteDataWatch = z.infer<typeof SiteDataWatchSchema>
