/**
 * Live rooms on Cloudflare: the `LiveRoom` Durable Object with hibernatable sockets and the
 * Worker's ticket check, in workerd (Miniflare), over real WebSockets. The room's behaviour is the
 * live hub conformance suite's; the ticket check is the Worker's own.
 */
import { join } from 'node:path'
import { type Admission, signTicket, signWatchTicket } from '@fling/api/live'
import { type Heard, type LiveHubClient, liveHubConformance } from '@fling/conformance'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundle, COMPATIBILITY } from './miniflare.ts'

const SECRET = 'x'.repeat(40)
let mf: Miniflare

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: await bundle(join(import.meta.dirname, 'live-worker.ts')),
    ...COMPATIBILITY,
    bindings: { SECRET },
    durableObjects: { LIVE_ROOMS: 'LiveRoom' },
  })
}, 60_000)
afterAll(() => mf?.dispose())

const admission = (siteId: string, name: string): Admission => ({
  siteId,
  siteName: 'hello',
  name,
  colour: 'red',
})

/** A real socket to the Worker's `GET /api/live`, recording what the room sends it. */
async function connect(
  ticket: string,
  headers: Record<string, string> = {}
): Promise<LiveHubClient> {
  const res = await mf.dispatchFetch(
    `https://app.example.test/api/live?ticket=${encodeURIComponent(ticket)}`,
    { headers: { ...headers, upgrade: 'websocket' } }
  )
  const ws = res.webSocket
  if (!ws) throw new Error(`no socket: ${res.status}`)
  ws.accept()
  const got: Heard[] = []
  ws.addEventListener('message', e => void got.push(JSON.parse(String(e.data))))
  let closed = false
  return {
    got,
    send: async m => ws.send(JSON.stringify(m)),
    close: async () => {
      // a socket closes once; the suite closes twice to check the room says one leave
      if (!closed) ws.close(1000)
      closed = true
    },
  }
}

const ticketFor = (a: Admission, secondsLeft = 60) =>
  signTicket(SECRET, a, new Date(Date.now() + secondsLeft * 1000))

describe('LiveRoom (Durable Object)', () => {
  it('refuses a bad or expired ticket, and a request that is not an upgrade', async () => {
    const url = 'https://app.example.test/api/live?ticket='
    const bad = await mf.dispatchFetch(`${url}nope`, { headers: { upgrade: 'websocket' } })
    expect(bad.status).toBe(401)
    const expired = ticketFor(admission('S0', 'A'), -1)
    const late = await mf.dispatchFetch(`${url}${expired}`, { headers: { upgrade: 'websocket' } })
    expect(late.status).toBe(401)
    expect((await mf.dispatchFetch(`${url}${ticketFor(admission('S0', 'A'))}`)).status).toBe(426)
  })

  it('admits a socket only as its ticket says, whatever headers the client sends', async () => {
    const room = 'sd:S9:notes'
    const forged = { room, siteId: 'S9', max: 1e9 }
    const socket = await connect(ticketFor(admission('S9', 'A')), {
      'x-fling-live-watch': JSON.stringify(forged),
      'x-fling-live-admission': JSON.stringify(admission('S9', 'Mallory')),
    })
    const res = await mf.dispatchFetch('https://app.example.test/ping/S9', {
      method: 'POST',
      body: JSON.stringify({
        rooms: [room],
        change: { type: 'change', op: 'put', collection: 'notes', id: 'n1' },
      }),
    })
    expect(res.status).toBe(204)
    await socket.send({ type: 'hello' })
    await new Promise(r => setTimeout(r, 400))
    expect(socket.got).toEqual([
      expect.objectContaining({ type: 'welcome', you: expect.objectContaining({ name: 'A' }) }),
    ])
    await socket.close()
  })
})

liveHubConformance('DurableObjectLiveHub', () => ({
  async publish(siteId, message) {
    const res = await mf.dispatchFetch(`https://app.example.test/publish/${siteId}`, {
      method: 'POST',
      body: JSON.stringify(message),
    })
    if (!res.ok) throw new Error(`publish answered ${res.status}`)
  },
  async ping(siteId, rooms, change) {
    const res = await mf.dispatchFetch(`https://app.example.test/ping/${siteId}`, {
      method: 'POST',
      body: JSON.stringify({ rooms, change }),
    })
    if (!res.ok) throw new Error(`ping answered ${res.status}`)
  },
  connect: a => connect(ticketFor(a)),
  watch: w => connect(signWatchTicket(SECRET, w, new Date(Date.now() + 60_000))),
}))
