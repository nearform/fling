/**
 * Live rooms on Cloudflare: one Durable Object per site (`LiveRoom`, binding LIVE_ROOMS, named by
 * the site's id) holds the room's sockets with the WebSocket hibernation API, so an idle room
 * costs nothing while its sockets stay open. Each socket's peer is its serialised attachment,
 * which survives hibernation. What a room does (welcome, join, leave, relaying pointers) is the
 * core's (@fling/api/live); this only keeps the sockets.
 *
 * - `handleLiveUpgrade`: the Worker's `GET /api/live?ticket=` (on the app host). The ticket is
 *   checked here, then the upgrade goes to the site's object with the admission in a header only
 *   the Worker can set (a Durable Object has no public address): the forwarded request carries
 *   only the upgrade and that header, none of the client's.
 * - `DurableObjectLiveHub`: the LiveHub port, `POST /publish` and `POST /ping` to the site's
 *   object.
 *
 * Site data's watchers (a watch ticket) go to the same object, the site's, tagged `sd` with their
 * room as the attachment: they are no peers (nobody hears them, they are in no `welcome`), what
 * they send is ignored, and only pings reach them. The object holds every socket of its site, so
 * it counts the site's watchers exactly and refuses one past the cap (SITE_WATCHERS, in the
 * ticket) with 429. Pings are coalesced per document in the object (`PingCoalescer`), while it is
 * in memory.
 */
import type {
  WebSocket as CfWebSocket,
  WebSocketPair as CfWebSocketPair,
  DurableObjectNamespace,
  DurableObjectState,
} from '@cloudflare/workers-types'
import {
  type Admission,
  admitLive,
  broadcast,
  isWatch,
  joinRoom,
  type LiveHub,
  type LiveRoom as LiveRoomPort,
  leaveRoom,
  newPeer,
  PingCoalescer,
  receive,
  type WatchAdmission,
} from '@fling/api/live'
import type { LivePeer, LiveServerMessage, SiteDataChange } from '@fling/shared'

/** The path the Worker accepts live sockets on (LIVE_URL is `wss://<app host>/api/live`). */
export const LIVE_PATH = '/api/live'
const ADMISSION_HEADER = 'x-fling-live-admission'
const WATCH_HEADER = 'x-fling-live-watch'
/** The tag a watcher's socket carries. */
const WATCH_TAG = 'sd'

/** A socket's attachment: a review peer, or a watcher's room. */
type Attachment = LivePeer | { room: string } | null
const peerOf = (a: Attachment): LivePeer | null => (a && !('room' in a) ? a : null)

const WebSocketPair = (globalThis as unknown as { WebSocketPair: typeof CfWebSocketPair })
  .WebSocketPair

const roomOf = (ns: DurableObjectNamespace, siteId: string) => ns.get(ns.idFromName(siteId))

/** `GET /api/live?ticket=`: a WebSocket upgrade with a valid ticket goes to its site's room. */
export async function handleLiveUpgrade(
  request: Request,
  ns: DurableObjectNamespace,
  secret: string,
  now: Date
): Promise<Response> {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 })
  }
  const ticket = new URL(request.url).searchParams.get('ticket')
  const admission = admitLive(secret, ticket, now)
  if (!admission) return new Response('Bad or expired ticket', { status: 401 })
  // Built from scratch: the object reads only these, so no header the client sent reaches it.
  const headers = {
    upgrade: 'websocket',
    [isWatch(admission) ? WATCH_HEADER : ADMISSION_HEADER]: JSON.stringify(admission),
  }
  return (await roomOf(ns, admission.siteId).fetch(request.url, { headers })) as unknown as Response
}

export class DurableObjectLiveHub implements LiveHub {
  constructor(private ns: DurableObjectNamespace) {}

  async publish(siteId: string, message: LiveServerMessage) {
    const res = await roomOf(this.ns, siteId).fetch('https://live-room/publish', {
      method: 'POST',
      body: JSON.stringify(message),
    })
    if (!res.ok) throw new Error(`the live room answered ${res.status}`)
  }

  async ping(siteId: string, rooms: readonly string[], change: SiteDataChange) {
    const res = await roomOf(this.ns, siteId).fetch('https://live-room/ping', {
      method: 'POST',
      body: JSON.stringify({ siteId, rooms, change }),
    })
    if (!res.ok) throw new Error(`the live room answered ${res.status}`)
  }
}

/** One site's room. */
export class LiveRoom {
  constructor(private ctx: DurableObjectState) {}

  private coalescer = new PingCoalescer(async (_siteId, rooms, change) => this.ping(rooms, change))

  private room: LiveRoomPort<CfWebSocket> = {
    members: async () =>
      this.ctx.getWebSockets().flatMap(ws => {
        const peer = peerOf(ws.deserializeAttachment() as Attachment)
        return peer && ws.readyState === 1 ? [{ conn: ws, peer }] : []
      }),
    send: async (ws, message) => {
      try {
        ws.send(JSON.stringify(message))
      } catch {
        // closing: webSocketClose announces it
      }
    },
  }

  /** The watchers of any of `rooms`, each told once. */
  private ping(rooms: readonly string[], change: SiteDataChange) {
    const wanted = new Set(rooms)
    const data = JSON.stringify(change)
    for (const ws of this.ctx.getWebSockets(WATCH_TAG)) {
      const a = ws.deserializeAttachment() as Attachment
      if (!a || !('room' in a) || !wanted.has(a.room) || ws.readyState !== 1) continue
      try {
        ws.send(data)
      } catch {
        // closing: webSocketClose forgets it
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/publish' && request.method === 'POST') {
      await broadcast(this.room, (await request.json()) as LiveServerMessage)
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/ping' && request.method === 'POST') {
      const { siteId, rooms, change } = (await request.json()) as {
        siteId: string
        rooms: string[]
        change: SiteDataChange
      }
      await this.coalescer.offer(siteId, rooms, change)
      return new Response(null, { status: 204 })
    }
    const watch = request.headers.get(WATCH_HEADER)
    if (watch && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      return this.acceptWatcher(JSON.parse(watch) as WatchAdmission)
    }
    const header = request.headers.get(ADMISSION_HEADER)
    if (!header || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Not found', { status: 404 })
    }
    const peer = newPeer(JSON.parse(header) as Admission)
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment(peer)
    await joinRoom(this.room, peer)
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }

  /** A watcher, unless the site has its most already. */
  private acceptWatcher(w: WatchAdmission): Response {
    const watching = this.ctx
      .getWebSockets(WATCH_TAG)
      .filter(ws => ws.readyState === 1 && ws.deserializeAttachment() !== null).length
    if (watching >= w.max) return new Response('Too many watchers', { status: 429 })
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    this.ctx.acceptWebSocket(server, [WATCH_TAG])
    server.serializeAttachment({ room: w.room })
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer) {
    // A watcher's messages are ignored.
    const peer = peerOf(ws.deserializeAttachment() as Attachment)
    if (peer) await receive(this.room, ws, peer, message)
  }

  async webSocketClose(ws: CfWebSocket, code: number) {
    const peer = peerOf(ws.deserializeAttachment() as Attachment)
    ws.serializeAttachment(null)
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye')
    } catch {
      // already closed
    }
    if (peer) await leaveRoom(this.room, peer.id)
  }

  async webSocketError(ws: CfWebSocket) {
    await this.webSocketClose(ws, 1011)
  }
}
