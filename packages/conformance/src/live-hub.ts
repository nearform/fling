/**
 * Live hub conformance: what review mode's live rooms rely on from every hub, whatever keeps its
 * connections (sockets in memory, a Durable Object's hibernatable sockets, stored records behind
 * API Gateway). What a room does is the core's (`@fling/api/live`); this proves each hub carries
 * it out the same way:
 *
 * - `hello` is answered with `welcome`: the connection's own peer and everyone else in its room;
 * - a newcomer is announced to the others (`join`), never to itself, and a close to the rest
 *   (`leave`);
 * - pointers reach the room's others stamped with the sender's peer id, never the sender;
 *   `ping` is answered with `pong`;
 * - a suggester's `editing` and `caret` (suggesting with others) reach the room's others stamped
 *   with the sender (`from`); a peer whose ticket does not say it may suggest is not heard; the
 *   `suggestions` ping reaches the room;
 * - `publish` reaches every connection in the site's room and none in another room, and a room
 *   nobody is in is not an error;
 * - a connection that closed, or whose transport is gone, gets nothing more, does not stop the
 *   others hearing, and is no longer one of the room's peers.
 *
 * And site data's named rooms (watchers, admitted by a watch ticket):
 *
 * - `ping` reaches each watcher of any room it names once, and no watcher of another room, of
 *   this site or another; review peers never hear it;
 * - a watcher is no peer: the review room never hears it join or leave, it is in no `welcome`, it
 *   hears nothing the review room says, and what it sends is ignored;
 * - pings of one document in quick succession end with its last change (a hub may coalesce them);
 * - the site's watchers are capped (the ticket's `max`): one more is refused until one closes.
 *
 * Adapters run it from their own test files with a harness that drives the hub as its platform
 * does: the WebSocket server's events, the Durable Object over real sockets, API Gateway's
 * `$connect`, `$default` and `$disconnect` events with the management API faked.
 */
import type { Admission, WatchAdmission } from '@fling/api/live'
import type { LivePeer, LiveServerMessage, SiteDataChange } from '@fling/shared'
import { describe, expect, it } from 'vitest'

/** What a client may hear: the review room's messages, or a watcher's pings. */
export type Heard = LiveServerMessage | SiteDataChange

/** One connection, as its client sees it. */
export interface LiveHubClient {
  /** every message the client received, in order */
  readonly got: readonly Heard[]
  send(message: object): Promise<void>
  /** the client closes its connection (the hub hears the close) */
  close(): Promise<void>
}

export interface LiveHubHarness {
  /** an admitted connection to `admission.siteId`'s room */
  connect(admission: Admission): Promise<LiveHubClient>
  /** the port: what the core calls after a change */
  publish(siteId: string, message: LiveServerMessage): Promise<void>
  /** a watcher of a named room, admitted as its platform does; rejects when the hub refuses it */
  watch(watch: WatchAdmission): Promise<LiveHubClient>
  /** the port: what site data calls after a write */
  ping(siteId: string, rooms: readonly string[], change: SiteDataChange): Promise<void>
  /**
   * The client's transport goes without a close reaching the hub (a send to it fails from now
   * on). Leave it out where the platform can't stage that; the case is skipped.
   */
  drop?(client: LiveHubClient): Promise<void>
}

/** How long a message the hub sends may take to arrive. */
const ARRIVAL_MS = 5_000

/** The first message of `type` after the first `skip` of that type, waiting for it to arrive. */
async function next(client: LiveHubClient, type: Heard['type'], skip = 0): Promise<Heard> {
  const deadline = Date.now() + ARRIVAL_MS
  for (;;) {
    const found = client.got.filter(m => m.type === type)[skip]
    if (found) return found
    if (Date.now() > deadline) {
      throw new Error(`no ${type} arrived (got ${JSON.stringify(client.got.map(m => m.type))})`)
    }
    await new Promise(r => setTimeout(r, 5))
  }
}

/**
 * Wait until the hub has dealt with everything sent to `client` so far: one ping's pong comes
 * back on the same connection, after whatever the hub sent it before. A short pause then covers
 * hubs whose rooms deliver independently of each other.
 */
async function settled(client: LiveHubClient) {
  const pongs = client.got.filter(m => m.type === 'pong').length
  await client.send({ type: 'ping' })
  await next(client, 'pong', pongs)
  await new Promise(r => setTimeout(r, 25))
}

const admission = (siteId: string, name: string, suggest = false): Admission => ({
  siteId,
  siteName: 'hello',
  name,
  colour: 'red',
  ...(suggest && { suggest }),
})

/** A room of its own for each case, so hubs that keep state across cases stay apart. */
const room = () => `S-${Math.random().toString(36).slice(2)}`

/** Connect and learn the connection's own peer. */
async function join(h: LiveHubHarness, siteId: string, name: string, suggest = false) {
  const client = await h.connect(admission(siteId, name, suggest))
  await client.send({ type: 'hello' })
  const welcome = (await next(client, 'welcome')) as Extract<Heard, { type: 'welcome' }>
  return { client, peer: welcome.you, welcome }
}

const ids = (peers: LivePeer[]) => peers.map(p => p.id).sort()

const change = (id: string, op: SiteDataChange['op'] = 'put'): SiteDataChange => ({
  type: 'change',
  collection: 'notes',
  id,
  op,
})

/** A change of `id` reached the watcher (once it has, after any before it). */
async function heard(client: LiveHubClient, id: string, op: SiteDataChange['op'] = 'put') {
  const deadline = Date.now() + ARRIVAL_MS
  for (;;) {
    if (client.got.some(m => m.type === 'change' && m.id === id && m.op === op)) return
    if (Date.now() > deadline) {
      throw new Error(`no change of ${id} (${op}) arrived (got ${JSON.stringify(client.got)})`)
    }
    await new Promise(r => setTimeout(r, 5))
  }
}

const changesOf = (client: LiveHubClient, id: string) =>
  client.got.filter(m => m.type === 'change' && m.id === id)

export function liveHubConformance(
  name: string,
  make: () => LiveHubHarness | Promise<LiveHubHarness>
) {
  describe(`${name} (live hub conformance)`, () => {
    it('welcomes a connection with its own peer and the others in its room only', async () => {
      const h = await make()
      const site = room()
      const alice = await join(h, site, 'Alice')
      expect(alice.peer).toMatchObject({ name: 'Alice', colour: 'red' })
      expect(alice.welcome.peers).toEqual([])
      await join(h, room(), 'Elsewhere')
      const bob = await join(h, site, 'Bob')
      expect(ids(bob.welcome.peers)).toEqual([alice.peer.id])
      expect(bob.peer.id).not.toBe(alice.peer.id)
      await Promise.all([alice.client.close(), bob.client.close()])
    })

    it('announces a newcomer to the others, never to itself, and a close to the rest', async () => {
      const h = await make()
      const site = room()
      const alice = await join(h, site, 'Alice')
      const other = await join(h, room(), 'Elsewhere')
      const bob = await join(h, site, 'Bob')
      expect(await next(alice.client, 'join')).toEqual({ type: 'join', peer: bob.peer })
      await settled(bob.client)
      expect(bob.client.got.some(m => m.type === 'join')).toBe(false)
      await bob.client.close()
      expect(await next(alice.client, 'leave')).toEqual({ type: 'leave', peerId: bob.peer.id })
      await settled(other.client)
      expect(other.client.got.some(m => m.type === 'join' || m.type === 'leave')).toBe(false)
      await Promise.all([alice.client.close(), other.client.close()])
    })

    it("relays a pointer to the room's others, stamped with the sender, and answers ping", async () => {
      const h = await make()
      const site = room()
      const alice = await join(h, site, 'Alice')
      const bob = await join(h, site, 'Bob')
      const other = await join(h, room(), 'Elsewhere')
      const cursor = { type: 'cursor', path: '/', hash: '', anchor: null }
      await alice.client.send({ ...cursor, peerId: 'someone-else' })
      expect(await next(bob.client, 'cursor')).toEqual({ ...cursor, peerId: alice.peer.id })
      await Promise.all([settled(alice.client), settled(other.client)])
      expect(alice.client.got.some(m => m.type === 'cursor')).toBe(false)
      expect(other.client.got.some(m => m.type === 'cursor')).toBe(false)
      await Promise.all([alice.client.close(), bob.client.close(), other.client.close()])
    })

    it("relays a suggester's editing and caret to the room's others, stamped with the sender", async () => {
      const h = await make()
      const site = room()
      const ana = await join(h, site, 'Ana', true)
      const bob = await join(h, site, 'Bob')
      const other = await join(h, room(), 'Elsewhere')
      expect(ana.peer.suggest).toBe(true)
      const editing = { type: 'editing', path: '/', file: 'index.html', block: 'main:1>p:2' }
      await ana.client.send({ ...editing, from: 'someone-else' })
      expect(await next(bob.client, 'editing')).toEqual({ ...editing, from: ana.peer.id })
      const caret = { block: 'main:1>p:2', start: 2, end: 6 }
      await ana.client.send({ type: 'caret', caret })
      expect(await next(bob.client, 'caret')).toEqual({ type: 'caret', from: ana.peer.id, caret })
      await ana.client.send({ ...editing, block: null })
      expect(await next(bob.client, 'editing', 1)).toEqual({
        ...editing,
        block: null,
        from: ana.peer.id,
      })
      await Promise.all([settled(ana.client), settled(other.client)])
      for (const c of [ana.client, other.client]) {
        expect(c.got.some(m => m.type === 'editing' || m.type === 'caret')).toBe(false)
      }
      await Promise.all([ana.client.close(), bob.client.close(), other.client.close()])
    })

    it('drops editing and caret from a peer that may not suggest, and pings suggestions', async () => {
      const h = await make()
      const site = room()
      const ana = await join(h, site, 'Ana', true)
      const bob = await join(h, site, 'Bob')
      await bob.client.send({ type: 'editing', path: '/', file: 'index.html', block: 'main:1>p:2' })
      await bob.client.send({ type: 'caret', caret: { block: 'main:1>p:2', at: 1 } })
      await settled(bob.client)
      await settled(ana.client)
      expect(ana.client.got.some(m => m.type === 'editing' || m.type === 'caret')).toBe(false)
      await h.publish(site, { type: 'suggestions' })
      await next(ana.client, 'suggestions')
      await next(bob.client, 'suggestions')
      await Promise.all([ana.client.close(), bob.client.close()])
    })

    it('ignores what is not in the protocol', async () => {
      const h = await make()
      const alice = await join(h, room(), 'Alice')
      const before = alice.client.got.length
      await alice.client.send({ type: 'shout', text: 'hi' })
      await settled(alice.client)
      expect(alice.client.got.slice(before).map(m => m.type)).toEqual(['pong'])
      await alice.client.close()
    })

    it("publishes to every connection in the site's room and none in another", async () => {
      const h = await make()
      const site = room()
      const alice = await join(h, site, 'Alice')
      const bob = await join(h, site, 'Bob')
      const other = await join(h, room(), 'Elsewhere')
      await h.publish(site, { type: 'comments' })
      await next(alice.client, 'comments')
      await next(bob.client, 'comments')
      await settled(other.client)
      expect(other.client.got.some(m => m.type === 'comments')).toBe(false)
      await h.publish(room(), { type: 'comments' })
      await Promise.all([alice.client.close(), bob.client.close(), other.client.close()])
    })

    it('sends nothing more to a closed connection, and leaves it out of the room', async () => {
      const h = await make()
      const site = room()
      const alice = await join(h, site, 'Alice')
      const bob = await join(h, site, 'Bob')
      await bob.client.close()
      await next(alice.client, 'leave')
      await bob.client.close() // twice is once
      const seen = bob.client.got.length
      await h.publish(site, { type: 'comments' })
      await next(alice.client, 'comments')
      const carol = await join(h, site, 'Carol')
      expect(ids(carol.welcome.peers)).toEqual([alice.peer.id])
      expect(bob.client.got.length).toBe(seen)
      await settled(alice.client)
      expect(alice.client.got.filter(m => m.type === 'leave')).toHaveLength(1)
      await Promise.all([alice.client.close(), carol.client.close()])
    })

    it('pings each watcher of the rooms it names once, and nobody else', async () => {
      const h = await make()
      const site = room()
      const other = room()
      const all = `sd:${site}:notes`
      const tagged = `sd:${site}:notes:tag=YQ`
      const a = await h.watch({ siteId: site, room: all, max: 10 })
      const b = await h.watch({ siteId: site, room: tagged, max: 10 })
      const c = await h.watch({ siteId: site, room: `sd:${site}:other`, max: 10 })
      const d = await h.watch({ siteId: other, room: `sd:${other}:notes`, max: 10 })
      const peer = await join(h, site, 'Alice')
      await h.ping(site, [all, tagged, all], change('n1'))
      await Promise.all([heard(a, 'n1'), heard(b, 'n1')])
      await h.ping(site, [`sd:${site}:other`], change('n2'))
      await h.ping(other, [`sd:${other}:notes`], change('n3'))
      await Promise.all([heard(c, 'n2'), heard(d, 'n3')])
      await settled(peer.client)
      expect(changesOf(a, 'n1')).toHaveLength(1)
      expect(changesOf(b, 'n1')).toHaveLength(1)
      expect([...a.got, ...b.got].map(m => m.type === 'change' && m.id)).toEqual(['n1', 'n1'])
      expect(c.got).toEqual([change('n2')])
      expect(d.got).toEqual([change('n3')])
      expect(peer.client.got.some(m => m.type === 'change')).toBe(false)
      await Promise.all([a, b, c, d, peer.client].map(x => x.close()))
    })

    it('a watcher is no peer: unannounced, in no welcome, deaf to the review room, ignored', async () => {
      const h = await make()
      const site = room()
      const alice = await join(h, site, 'Alice')
      const w = await h.watch({ siteId: site, room: `sd:${site}:notes`, max: 10 })
      await w.send({ type: 'hello' })
      await w.send({ type: 'ping' })
      await w.send({ type: 'cursor', path: '/', hash: '', anchor: null })
      const bob = await join(h, site, 'Bob')
      expect(ids(bob.welcome.peers)).toEqual([alice.peer.id])
      await h.publish(site, { type: 'comments' })
      await next(alice.client, 'comments')
      await w.close()
      await bob.client.close()
      await next(alice.client, 'leave')
      await settled(alice.client)
      expect(alice.client.got.filter(m => m.type === 'join')).toHaveLength(1)
      expect(alice.client.got.filter(m => m.type === 'leave')).toHaveLength(1)
      expect(alice.client.got.some(m => m.type === 'cursor')).toBe(false)
      const w2 = await h.watch({ siteId: site, room: `sd:${site}:notes`, max: 10 })
      await h.publish(site, { type: 'comments' })
      await h.ping(site, [`sd:${site}:notes`], change('n1'))
      await heard(w2, 'n1')
      expect(w2.got).toEqual([change('n1')])
      expect(w.got).toEqual([])
      await Promise.all([alice.client.close(), w2.close()])
    })

    it("ends a document's quick pings with its last change", async () => {
      const h = await make()
      const site = room()
      const notes = `sd:${site}:notes`
      const w = await h.watch({ siteId: site, room: notes, max: 10 })
      await h.ping(site, [notes], change('n1', 'put'))
      await h.ping(site, [notes], change('n1', 'update'))
      await h.ping(site, [notes], change('n1', 'delete'))
      await heard(w, 'n1', 'delete')
      expect(w.got[0]).toEqual(change('n1', 'put'))
      expect(w.got.at(-1)).toEqual(change('n1', 'delete'))
      await w.close()
    })

    it("caps the site's watchers, and a closed one makes room", async () => {
      const h = await make()
      const site = room()
      const watch = (r: string) => h.watch({ siteId: site, room: `sd:${site}:${r}`, max: 2 })
      const a = await watch('a')
      const b = await watch('b')
      await expect(watch('a')).rejects.toThrow()
      const elsewhere = room()
      const other = await h.watch({ siteId: elsewhere, room: `sd:${elsewhere}:a`, max: 2 })
      await a.close()
      const deadline = Date.now() + ARRIVAL_MS
      let c: LiveHubClient | undefined
      while (!c) {
        c = await watch('c').catch(err => {
          if (Date.now() > deadline) throw err
          return new Promise<undefined>(r => setTimeout(() => r(undefined), 20))
        })
      }
      await h.ping(site, [`sd:${site}:c`], change('n1'))
      await heard(c, 'n1')
      await Promise.all([b.close(), c.close(), other.close()])
    })

    it('forgets a connection whose transport is gone, and the others still hear', async ctx => {
      const h = await make()
      if (!h.drop) return ctx.skip()
      const site = room()
      const alice = await join(h, site, 'Alice')
      const bob = await join(h, site, 'Bob')
      await h.drop(bob.client)
      await h.publish(site, { type: 'comments' })
      await next(alice.client, 'comments')
      await h.publish(site, { type: 'comments' })
      await next(alice.client, 'comments', 1)
      const carol = await join(h, site, 'Carol')
      expect(ids(carol.welcome.peers)).toEqual([alice.peer.id])
      await Promise.all([alice.client.close(), carol.client.close()])
    })
  })
}
