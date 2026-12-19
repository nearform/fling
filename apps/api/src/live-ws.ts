/**
 * Live rooms' WebSockets on a Node HTTP server (the `ws` library): `GET /api/live?ticket=` upgrades
 * on the app host, admitted by the ticket (live.ts `admitLive`) and handed to an in-process hub
 * (live-memory.ts): a review ticket's socket joins its site's room, a watch ticket's watches its
 * named room (receive-only). Any other upgrade, a bad or expired ticket, or live rooms off is
 * refused with 401 before the handshake; a watcher past the site's cap (SITE_WATCHERS) with 429.
 * A frame larger than a room message (LIVE_MESSAGE_MAX_BYTES) closes the socket (1009) as it
 * arrives, so no socket makes the process buffer more than that.
 * dev.ts and the Node host (platforms/node) both accept sockets this way.
 */
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { LIVE_MESSAGE_MAX_BYTES } from '@fling/shared'
import { WebSocketServer } from 'ws'
import { admitLive, isWatch } from './live.ts'
import type { MemoryLiveHub } from './live-memory.ts'

/** The path live sockets connect to (LIVE_URL is `ws(s)://<host>/api/live`). */
export const LIVE_PATH = '/api/live'

export interface LiveSocketsOptions {
  hub: MemoryLiveHub
  /** the tickets' key (SESSION_SECRET) */
  secret: string
  /** whether live rooms are on (`config.live`) */
  live: boolean
  now: () => Date
  /** the request's host must have this name, when given (the app host's; the port aside) */
  host?: string
}

const refuse = (socket: Duplex, status = '401 Unauthorized') =>
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)

/** Accept live sockets on `server`; returns a function that closes them all. */
export function acceptLiveSockets(server: Server, opts: LiveSocketsOptions): () => void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: LIVE_MESSAGE_MAX_BYTES })
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const name = (host: string | undefined) => host?.toLowerCase().replace(/:\d+$/, '')
    const hostOk = !opts.host || name(req.headers.host) === name(opts.host)
    const admission =
      url.pathname === LIVE_PATH && opts.live && hostOk
        ? admitLive(opts.secret, url.searchParams.get('ticket'), opts.now())
        : null
    if (!admission) return refuse(socket)
    if (isWatch(admission)) {
      const watch = admission
      if (opts.hub.watcherCount(watch.siteId) >= watch.max) {
        return refuse(socket, '429 Too Many Requests')
      }
      sockets.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => {}) // a too-large frame; 'close' follows
        const conn = opts.hub.watch(watch, ws)
        if (!conn) return ws.close(1013, 'Too many watchers')
        ws.on('close', () => void conn.close())
      })
      return
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {}) // a too-large frame; 'close' follows
      // Listen at once: the client says hello as soon as it is open.
      const conn = opts.hub.connect(admission, ws)
      ws.on('message', (data, binary) => {
        const raw = binary ? new Uint8Array(data as Buffer) : (data as Buffer).toString('utf8')
        conn.then(c => c.message(raw)).catch(() => {})
      })
      ws.on('close', () => {
        conn.then(c => c.close()).catch(() => {})
      })
    })
  })
  return () => {
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
  }
}
