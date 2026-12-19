/**
 * Live rooms: review mode's realtime, one room per site (protocol in @fling/shared/review-live),
 * and, within a site, the named rooms its site data's watchers listen in (site-data-live in
 * @fling/shared; servers/site-data/realtime.ts names them and publishes to them). Everything here
 * is written once and used by every platform's hub:
 *
 * - `issueLiveTicket` (POST /api/sites/:name/live): policy decides (`comment.read`, as for the
 *   comments the room is about; a refusal is the same 404 as a site nobody holds), then a ticket
 *   the socket presents. The ticket is HMAC-signed with SESSION_SECRET and good for
 *   LIVE_TICKET_TTL_SECONDS: it names the room (the site's id) and the peer's display name,
 *   colour and profile picture, never an email, because it travels in the socket URL, and
 *   whether they may suggest edits (`site.suggest`, asked when the ticket is made).
 * - `admitTicket`: the hub's check when a socket connects. Nothing else is asked then: the
 *   ticket is the whole authorisation, so it is short-lived.
 * - `relay`: what a client's message asks of the room. `editing` and `caret` (suggesting with
 *   others) pass on only from a peer whose ticket says it may suggest, so nobody can fake being in
 *   a block, and a peer's carets at most one per LIVE_CARET_INTERVAL_MS (`CaretThrottle`: per
 *   process, best effort on hubs spread over several).
 * - `joinRoom`, `receive`, `leaveRoom`, `broadcast`: what a room does, over `LiveRoom` (however
 *   a hub keeps its connections: in memory, as Durable Object sockets, as stored records).
 * - `LiveHub`: the port the core publishes through (comments.ts: `comments` after every change;
 *   site data: `ping` after every committed write). The default hub does nothing, so an instance
 *   without live rooms just has none.
 *
 * A named room (`sd:<siteId>:…`) is receive-only: a watch ticket (`signWatchTicket`, made only for
 * a site's server, after its own checks) admits a socket to one room of one site, with the most
 * watchers the site may have (SITE_WATCHERS) in the ticket, so a hub needs no config to enforce it.
 * A watcher has no peer: nobody hears it join or leave, it is in no `welcome`, and whatever it sends
 * is ignored. `admitLive` tells the two kinds of ticket apart; each is signed under its own label,
 * so neither passes for the other.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  LIVE_CARET_INTERVAL_MS,
  LIVE_MESSAGE_MAX_BYTES,
  LiveClientMessageSchema,
  type LivePeer,
  type LiveServerMessage,
  type LiveTicket,
  peerColour,
  peerName,
  peerPicture,
  SITE_DATA_PING_COALESCE_MS,
  type SiteDataChange,
} from '@fling/shared'
import { notFound } from './lib/errors.ts'
import { type Actor, can } from './policy.ts'
import { resolveSite } from './sites.ts'
import type { Deps } from './types.ts'

/** How long a ticket admits a socket: connect straight after asking for one. */
export const LIVE_TICKET_TTL_SECONDS = 60

/** How long a hub that stores connections keeps one (API Gateway's own limit is 2 hours). */
export const LIVE_CONNECTION_TTL_SECONDS = 2 * 60 * 60

/** The port: tell a site's rooms something (no-op when nobody is there). */
export interface LiveHub {
  /** everyone in the site's review room */
  publish(siteId: string, message: LiveServerMessage): Promise<void>
  /**
   * every watcher of any of `rooms`, named rooms within the site (each watcher once): a change
   * to its site data. Hubs that live long enough coalesce a document's pings (`PingCoalescer`).
   */
  ping(siteId: string, rooms: readonly string[], change: SiteDataChange): Promise<void>
}

/** The hub of an instance without live rooms. */
export const noLiveHub: LiveHub = { publish: async () => {}, ping: async () => {} }

/** What a valid ticket admits: a person (as a peer, less the per-connection id) to a room. */
export interface Admission {
  /** the room: the site's id */
  siteId: string
  siteName: string
  name: string
  colour: string
  picture?: string
  /** they may suggest edits to the site: the room passes on their `editing` and `caret` */
  suggest?: boolean
}

interface TicketPayload {
  s: string
  n: string
  nm: string
  c: string
  p?: string
  /** 1: may suggest edits */
  sg?: 1
  /** expiry, epoch seconds */
  x: number
}

/** What a valid watch ticket admits: a socket to one named room of a site, receive-only. */
export interface WatchAdmission {
  siteId: string
  /** the room, `sd:<siteId>:…` */
  room: string
  /** the most sockets that may watch the site's rooms at once (SITE_WATCHERS) */
  max: number
}

interface WatchPayload {
  s: string
  r: string
  m: number
  x: number
}

// Keeps a ticket's MAC apart from anything else signed with the session secret, and a watch
// ticket's from a review ticket's.
const LABELS = { review: 'fling-live-ticket', watch: 'fling-live-watch' } as const
const sign = (secret: string, payload: string, label: string = LABELS.review) =>
  createHmac('sha256', secret).update(`${label}:${payload}`).digest('base64url')

const seal = (secret: string, payload: object, label: string) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${sign(secret, body, label)}`
}

/** A ticket's payload, if its MAC under `label` is good and it hasn't expired; else null. */
function unseal(
  secret: string,
  ticket: string | null | undefined,
  now: Date,
  label: string
): Record<string, unknown> | null {
  if (!ticket || ticket.length > 4096) return null
  const [body, mac, ...rest] = ticket.split('.')
  if (!body || !mac || rest.length) return null
  const want = Buffer.from(sign(secret, body, label))
  const got = Buffer.from(mac)
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null
  let p: unknown
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof p !== 'object' || p === null) return null
  const x = (p as { x?: unknown }).x
  if (typeof x !== 'number' || x * 1000 <= now.getTime()) return null
  return p as Record<string, unknown>
}

/** The prefix of every named room of a site. */
export const siteRoomPrefix = (siteId: string) => `sd:${siteId}:`

/** A signed watch ticket, valid until `expiresAt`. */
export function signWatchTicket(secret: string, watch: WatchAdmission, expiresAt: Date): string {
  if (!watch.room.startsWith(siteRoomPrefix(watch.siteId))) {
    throw new Error(`room ${watch.room} is not one of site ${watch.siteId}'s`)
  }
  const payload: WatchPayload = {
    s: watch.siteId,
    r: watch.room,
    m: watch.max,
    x: Math.floor(expiresAt.getTime() / 1000),
  }
  return seal(secret, payload, LABELS.watch)
}

/** The watch a ticket carries, or null when it isn't a good, unexpired watch ticket. */
export function admitWatch(
  secret: string,
  ticket: string | null | undefined,
  now: Date
): WatchAdmission | null {
  const p = unseal(secret, ticket, now, LABELS.watch)
  if (!p || typeof p.s !== 'string' || typeof p.r !== 'string' || typeof p.m !== 'number') {
    return null
  }
  if (!p.r.startsWith(siteRoomPrefix(p.s)) || !Number.isInteger(p.m) || p.m < 0) return null
  return { siteId: p.s, room: p.r, max: p.m }
}

/** Whether an admission is a watcher's (else a review peer's). */
export const isWatch = (a: Admission | WatchAdmission): a is WatchAdmission => 'room' in a

/** What either kind of ticket admits: a review peer, a watcher, or nothing (null). */
export function admitLive(
  secret: string,
  ticket: string | null | undefined,
  now: Date
): Admission | WatchAdmission | null {
  return admitTicket(secret, ticket, now) ?? admitWatch(secret, ticket, now)
}

/** A signed ticket for an admission, valid until `expiresAt`. */
export function signTicket(secret: string, admission: Admission, expiresAt: Date): string {
  const payload: TicketPayload = {
    s: admission.siteId,
    n: admission.siteName,
    nm: admission.name,
    c: admission.colour,
    ...(admission.picture && { p: admission.picture }),
    ...(admission.suggest && { sg: 1 as const }),
    x: Math.floor(expiresAt.getTime() / 1000),
  }
  return seal(secret, payload, LABELS.review)
}

/** The admission a ticket carries, or null when it is malformed, tampered with or expired. */
export function admitTicket(
  secret: string,
  ticket: string | null | undefined,
  now: Date
): Admission | null {
  const p = unseal(secret, ticket, now, LABELS.review) as Partial<TicketPayload> | null
  if (!p) return null
  if (![p.s, p.n, p.nm, p.c].every(v => typeof v === 'string')) return null
  const picture = typeof p.p === 'string' ? peerPicture(p.p) : undefined
  return {
    siteId: p.s as string,
    siteName: p.n as string,
    name: p.nm as string,
    colour: p.c as string,
    ...(picture && { picture }),
    ...(p.sg === 1 && { suggest: true }),
  }
}

/** The peer a connection is: the admitted person, with an id of its own. */
export const newPeer = (admission: Admission, id: string = randomUUID()): LivePeer => ({
  id,
  name: admission.name,
  colour: admission.colour,
  ...(admission.picture && { picture: admission.picture }),
  ...(admission.suggest && { suggest: true }),
})

/** 404 unless the instance has live rooms. */
function requireLive(deps: Deps) {
  if (!deps.config.comments || !deps.config.live || !deps.config.liveUrl) {
    throw notFound('Live review is turned off on this instance')
  }
}

/**
 * A ticket into the site's room, for someone who may read its comments; else 404. It says whether
 * they may suggest edits to the site (`site.suggest`, with suggested edits on), which is what lets
 * the room pass on their editing.
 */
export async function issueLiveTicket(deps: Deps, actor: Actor, name: string): Promise<LiveTicket> {
  requireLive(deps)
  if (actor.kind !== 'user') throw notFound(`No site named "${name}"`)
  const { site, actor: onSite } = await resolveSite(deps, actor, name, 'comment.read')
  // Suggested edits are on with comments (`suggestEditsOn`), and requireLive asked for comments.
  const suggest = deps.config.suggestions && can(onSite, 'site.suggest', site)
  const user = await deps.store.getUser(actor.email)
  const now = deps.clock.now()
  const ticket = signTicket(
    deps.config.secrets.sessionSecret,
    {
      siteId: site.id,
      siteName: site.name,
      name: peerName(actor.email, user?.name),
      colour: peerColour(actor.email),
      picture: peerPicture(user?.picture),
      ...(suggest && { suggest }),
    },
    new Date(now.getTime() + LIVE_TICKET_TTL_SECONDS * 1000)
  )
  return { url: deps.config.liveUrl as string, ticket, expiresIn: LIVE_TICKET_TTL_SECONDS }
}

// --- what a room does ---

/** What a client's message asks of the room; null: ignore it. */
export type Relayed =
  /** answer the sender */
  | { to: 'sender'; message: LiveServerMessage }
  /** tell everyone else */
  | { to: 'others'; message: LiveServerMessage }
  /** answer the sender with `welcome` (only the hub knows who is in the room) */
  | { to: 'welcome' }

/** Bytes of a message as received. */
function sizeOf(raw: string | ArrayBuffer | Uint8Array): number {
  if (typeof raw === 'string') return Buffer.byteLength(raw)
  return raw.byteLength
}

/**
 * Each peer's last caret passed on, to drop the ones that come faster than
 * LIVE_CARET_INTERVAL_MS. Kept per process: a hub whose messages are handled by several (API
 * Gateway's Lambdas) throttles per process, which is enough to keep a runaway client in check.
 */
export class CaretThrottle {
  private last = new Map<string, number>()

  constructor(
    private intervalMs: number = LIVE_CARET_INTERVAL_MS,
    private max = 10_000
  ) {}

  /** Whether `peerId`'s caret at `now` (ms) may pass; if so, it is noted. */
  pass(peerId: string, now: number): boolean {
    const was = this.last.get(peerId)
    if (was !== undefined && now - was < this.intervalMs) return false
    if (this.last.size >= this.max) {
      for (const [id, t] of this.last) if (now - t >= this.intervalMs) this.last.delete(id)
      if (this.last.size >= this.max) this.last.clear()
    }
    this.last.delete(peerId)
    this.last.set(peerId, now)
    return true
  }
}

const carets = new CaretThrottle()

/**
 * A client message, checked: too large, not JSON, or not in the protocol (an unknown type
 * included) → null, and the hub ignores it. A pointer, editing and caret are passed on stamped
 * with the sender's peer id, so nobody can move someone else's; editing and caret only from a
 * peer that may suggest, and a peer's carets at most one per LIVE_CARET_INTERVAL_MS.
 */
export function relay(
  peer: LivePeer,
  raw: string | ArrayBuffer | Uint8Array,
  opts: { now?: number; throttle?: CaretThrottle } = {}
): Relayed | null {
  if (sizeOf(raw) > LIVE_MESSAGE_MAX_BYTES) return null
  let data: unknown
  try {
    data = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString())
  } catch {
    return null
  }
  const parsed = LiveClientMessageSchema.safeParse(data)
  if (!parsed.success) return null
  const msg = parsed.data
  switch (msg.type) {
    case 'hello':
      return { to: 'welcome' }
    case 'ping':
      return { to: 'sender', message: { type: 'pong' } }
    case 'cursor':
      return {
        to: 'others',
        message: {
          type: 'cursor',
          peerId: peer.id,
          path: msg.path,
          hash: msg.hash,
          anchor: msg.anchor,
        },
      }
    case 'editing':
      if (!peer.suggest) return null
      return {
        to: 'others',
        message: {
          type: 'editing',
          from: peer.id,
          path: msg.path,
          file: msg.file,
          block: msg.block,
        },
      }
    case 'caret':
      if (!peer.suggest) return null
      if (!(opts.throttle ?? carets).pass(peer.id, opts.now ?? Date.now())) return null
      return { to: 'others', message: { type: 'caret', from: peer.id, caret: msg.caret } }
  }
}

/**
 * A room's connections, however a hub keeps them. `C` is the hub's handle on a connection (a
 * socket, a connection id).
 */
export interface LiveRoom<C> {
  /** everyone connected now, with the peer each one is */
  members(): Promise<{ conn: C; peer: LivePeer }[]>
  /** deliver a message; a connection that has gone is the room's to forget, never an error */
  send(conn: C, message: LiveServerMessage): Promise<void>
}

/** Tell everyone in the room, except the peer `except`. */
export async function broadcast<C>(room: LiveRoom<C>, message: LiveServerMessage, except?: string) {
  const members = await room.members()
  await Promise.all(
    members.filter(m => m.peer.id !== except).map(m => room.send(m.conn, message).catch(() => {}))
  )
}

/** A peer arrived: the others hear `join` (the newcomer gets `welcome` when it says `hello`). */
export function joinRoom<C>(room: LiveRoom<C>, peer: LivePeer) {
  return broadcast(room, { type: 'join', peer }, peer.id)
}

/** A peer went: the others hear `leave`. */
export function leaveRoom<C>(room: LiveRoom<C>, peerId: string) {
  return broadcast(room, { type: 'leave', peerId }, peerId)
}

/** A message from `peer` (on connection `conn`): answer it, pass it on, or ignore it. */
export async function receive<C>(
  room: LiveRoom<C>,
  conn: C,
  peer: LivePeer,
  raw: string | ArrayBuffer | Uint8Array
) {
  const out = relay(peer, raw)
  if (!out) return
  if (out.to === 'sender') return room.send(conn, out.message)
  if (out.to === 'others') return broadcast(room, out.message, peer.id)
  const members = await room.members()
  await room.send(conn, {
    type: 'welcome',
    you: peer,
    peers: members.filter(m => m.peer.id !== peer.id).map(m => m.peer),
  })
}

/** Publish without failing the caller: a room that can't be told is not the request's problem. */
export async function publishQuietly(deps: Deps, siteId: string, message: LiveServerMessage) {
  try {
    await (deps.live ?? noLiveHub).publish(siteId, message)
  } catch (err) {
    console.error(
      JSON.stringify({ level: 'warn', msg: 'live publish failed', siteId, error: String(err) })
    )
  }
}

/** Publish without failing the caller, for site data's pings: see `publishQuietly`. */
export async function pingQuietly(
  hub: LiveHub,
  siteId: string,
  rooms: readonly string[],
  change: SiteDataChange
) {
  try {
    await hub.ping(siteId, rooms, change)
  } catch (err) {
    console.error(
      JSON.stringify({ level: 'warn', msg: 'site data ping failed', siteId, error: String(err) })
    )
  }
}

type Pending = { rooms: Set<string>; change: SiteDataChange }

/**
 * Coalesces site data's pings per document, for a hub that lives long enough to hold a timer (in
 * process, a Durable Object): the first ping of a document goes at once and opens a window of
 * SITE_DATA_PING_COALESCE_MS; pings of it within the window become one, sent when the window
 * closes (to every room any of them named, with the last operation), which opens another. So a
 * watcher hears the first change straight away and the last one at most a window later. Best
 * effort: a hub that stops loses what it held.
 */
export class PingCoalescer {
  private windows = new Map<string, { pending?: Pending }>()

  constructor(
    private send: (siteId: string, rooms: string[], change: SiteDataChange) => Promise<void>,
    private windowMs: number = SITE_DATA_PING_COALESCE_MS
  ) {}

  /** Sent now, or held for the end of the document's window; never fails. */
  async offer(siteId: string, rooms: readonly string[], change: SiteDataChange): Promise<void> {
    const key = `${siteId}\u0000${change.collection}\u0000${change.id}`
    const open = this.windows.get(key)
    if (open) {
      const rooms0 = open.pending?.rooms ?? new Set<string>()
      for (const r of rooms) rooms0.add(r)
      open.pending = { rooms: rooms0, change }
      return
    }
    this.open(key, siteId)
    await this.deliver(siteId, [...new Set(rooms)], change)
  }

  private open(key: string, siteId: string) {
    const window: { pending?: Pending } = {}
    this.windows.set(key, window)
    const timer = setTimeout(() => {
      const { pending } = window
      if (!pending) {
        this.windows.delete(key)
        return
      }
      this.open(key, siteId)
      void this.deliver(siteId, [...pending.rooms], pending.change)
    }, this.windowMs) as unknown as { unref?: () => void }
    // A pending ping never keeps a Node process alive.
    timer.unref?.()
  }

  private async deliver(siteId: string, rooms: string[], change: SiteDataChange) {
    try {
      await this.send(siteId, rooms, change)
    } catch (err) {
      console.error(
        JSON.stringify({ level: 'warn', msg: 'site data ping failed', siteId, error: String(err) })
      )
    }
  }
}
