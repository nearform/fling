// The live room: one per site, where everyone with the site's review page open sees each other's
// pointers and hears that comments or suggested edits changed. The protocol is plain JSON over one WebSocket, the
// same on every platform (a Durable Object on Cloudflare, API Gateway WebSockets on AWS, an
// in-process hub locally); clients learn the socket URL from `POST /api/sites/:name/live`, never
// from which cloud they are on. Browser-safe (zod only).
//
// A comment or suggestion change carries neither: clients refetch the list, which applies policy.
//
// Suggesting with others: a peer that may suggest edits (`suggest` on its ticket) says which block
// it is typing in (`editing`) and where its caret or selection is in that block (`caret`, as
// character offsets into the block's text), and the room passes both on stamped with `from`. The
// room drops them from anyone else, so nobody can fake being in a block. A peer's leaving clears
// its editing, as it clears its pointer. A block someone is in is an advisory lock: nothing on the
// server arbitrates, the latest suggestion wins.

import { z } from 'zod'
import { COMMENT_PATH_MAX, CommentAnchorSchema } from './comments.ts'

/** Bytes in one client message; larger ones are dropped. */
export const LIVE_MESSAGE_MAX_BYTES = 4096
/** How often a client sends its pointer, at most. */
export const LIVE_CURSOR_INTERVAL_MS = 80

/** The least time between two carets of a peer the room passes on: at most ten a second. */
export const LIVE_CARET_INTERVAL_MS = 100
/** How often a client sends its caret while suggesting, at most: slower than the room's limit, so jitter drops none. */
export const LIVE_CARET_SEND_MS = 150

/** Characters in a block's key (its chain, as @fling/doc names blocks) in `editing` and `caret`. */
export const LIVE_BLOCK_MAX = 1024
/** Characters in a file's path in `editing`. */
export const LIVE_FILE_MAX = 1024
/** The largest character offset a caret may name. */
export const LIVE_OFFSET_MAX = 1_000_000

/** Characters in a peer's picture URL; a longer one is left out. */
export const LIVE_PICTURE_MAX = 1024

/** Someone in the room. `id` is per connection: the same person in two tabs is two peers. */
export const LivePeerSchema = z.object({
  id: z.string(),
  name: z.string().max(100),
  colour: z.string().max(32),
  /** their profile picture (https), when sign-in gave one; else clients show initials */
  picture: z.string().max(LIVE_PICTURE_MAX).optional(),
  /** they may suggest edits to the site (their ticket says so): the room passes on their editing */
  suggest: z.boolean().optional(),
})
export type LivePeer = z.infer<typeof LivePeerSchema>

/** POST /api/sites/:name/live → where to connect: `${url}?ticket=${ticket}`. */
export const LiveTicketSchema = z.object({
  url: z.string(),
  ticket: z.string(),
  /** seconds the ticket is good for: connect before then */
  expiresIn: z.number().int(),
})
export type LiveTicket = z.infer<typeof LiveTicketSchema>

const path = z.string().max(COMMENT_PATH_MAX)
const hash = z.string().max(COMMENT_PATH_MAX)
const block = z.string().min(1).max(LIVE_BLOCK_MAX)
const offset = z.number().int().min(0).max(LIVE_OFFSET_MAX)

/**
 * Where a caret is in a block: `at` characters into its text, or a selection from `start` to
 * `end` (start ≤ end). Offsets count the block's text as the DOM has it (@fling/doc's presence).
 */
export const LiveCaretSchema = z.union([
  z.object({ block, at: offset }).strict(),
  z
    .object({ block, start: offset, end: offset })
    .strict()
    .refine(c => c.start <= c.end, 'start after end'),
])
export type LiveCaret = z.infer<typeof LiveCaretSchema>

/** The block a peer is suggesting in: the page `path`, its `file`, the block's key (null: none). */
const editing = {
  path,
  file: z.string().max(LIVE_FILE_MAX),
  block: block.nullable(),
}

/**
 * client → room. A client sends `hello` as soon as the socket opens and the room answers with
 * `welcome`: a room on API Gateway cannot send anything while the connection is being accepted,
 * so on every platform the welcome is the answer to `hello`, never sent unasked.
 */
export const LiveClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello') }),
  /** where this peer's pointer is; `anchor` null when it left the page */
  z.object({
    type: z.literal('cursor'),
    path,
    hash,
    anchor: CommentAnchorSchema.nullable(),
  }),
  z.object({ type: z.literal('ping') }),
  /** the block this peer is suggesting in, or none (`block` null) */
  z.object({ type: z.literal('editing'), ...editing }),
  /** this peer's caret or selection in the block it is suggesting in */
  z.object({ type: z.literal('caret'), caret: LiveCaretSchema }),
])
export type LiveClientMessage = z.infer<typeof LiveClientMessageSchema>

/** room → client */
export const LiveServerMessageSchema = z.discriminatedUnion('type', [
  /** the answer to `hello`: who this connection is, and who else is in the room */
  z.object({ type: z.literal('welcome'), you: LivePeerSchema, peers: z.array(LivePeerSchema) }),
  z.object({ type: z.literal('join'), peer: LivePeerSchema }),
  z.object({ type: z.literal('leave'), peerId: z.string() }),
  z.object({
    type: z.literal('cursor'),
    peerId: z.string(),
    path,
    hash,
    anchor: CommentAnchorSchema.nullable(),
  }),
  /** a peer's `editing`, from the peer `from` */
  z.object({ type: z.literal('editing'), from: z.string(), ...editing }),
  /** a peer's `caret`, from the peer `from` */
  z.object({ type: z.literal('caret'), from: z.string(), caret: LiveCaretSchema }),
  /** the site's comments changed: refetch them */
  z.object({ type: z.literal('comments') }),
  /** the site's suggested edits changed (suggestions.ts): refetch them */
  z.object({ type: z.literal('suggestions') }),
  z.object({ type: z.literal('pong') }),
])
export type LiveServerMessage = z.infer<typeof LiveServerMessageSchema>

/** A stable colour for a person, from their email. */
export function peerColour(email: string): string {
  let h = 0
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0
  return `hsl(${h % 360} 75% 45%)`
}

/** A person's display name: their profile name, else their email's local part. */
export function peerName(email: string, name?: string | null): string {
  const n = name?.trim()
  return (n || email.split('@')[0] || email).slice(0, 100)
}

/** A profile picture a peer may show: an https URL of at most LIVE_PICTURE_MAX characters. */
export function peerPicture(picture?: string | null): string | undefined {
  if (!picture || picture.length > LIVE_PICTURE_MAX) return undefined
  try {
    return new URL(picture).protocol === 'https:' ? picture : undefined
  } catch {
    return undefined
  }
}
