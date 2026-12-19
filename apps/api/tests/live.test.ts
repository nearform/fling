/**
 * Live rooms (live.ts, live-memory.ts): tickets (signed, short-lived, tamper-proof), who gets one
 * (policy, through POST /api/sites/:name/live), what a room does with each client message, the
 * in-process hub end to end over fake sockets, and comments telling the room they changed.
 */
import type { LiveServerMessage } from '@fling/shared'
import { LIVE_CARET_INTERVAL_MS, LIVE_MESSAGE_MAX_BYTES } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import {
  type Admission,
  admitTicket,
  CaretThrottle,
  LIVE_TICKET_TTL_SECONDS,
  type LiveHub,
  relay,
  signTicket,
} from '../src/live.ts'
import { api, createUser, type Env, file, json, setup, upload } from './helpers.ts'

const SECRET = 's'.repeat(40)
const NOW = new Date('2026-01-01T00:00:00Z')
const LIVE = { live: true, liveUrl: 'wss://live.fling.test/live' }
const admission: Admission = {
  siteId: 'S1',
  siteName: 'hello',
  name: 'Alice',
  colour: 'hsl(1 75% 45%)',
}
const later = (s: number) => new Date(NOW.getTime() + s * 1000)

describe('tickets', () => {
  const ticket = signTicket(SECRET, admission, later(60))

  it('admit what they were signed for, until they expire', () => {
    expect(admitTicket(SECRET, ticket, NOW)).toEqual(admission)
    expect(admitTicket(SECRET, ticket, later(59))).toEqual(admission)
    expect(admitTicket(SECRET, ticket, later(60))).toBeNull()
  })

  it('refuse another key, a changed payload or signature, and junk', () => {
    expect(admitTicket('t'.repeat(40), ticket, NOW)).toBeNull()
    const [body, mac] = ticket.split('.') as [string, string]
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), s: 'S2' })
    ).toString('base64url')
    expect(admitTicket(SECRET, `${forged}.${mac}`, NOW)).toBeNull()
    expect(admitTicket(SECRET, `${body}.${mac.slice(1)}x`, NOW)).toBeNull()
    for (const junk of [null, undefined, '', 'x', 'a.b.c', `${body}.`, `.${mac}`]) {
      expect(admitTicket(SECRET, junk, NOW)).toBeNull()
    }
  })

  it('carry a profile picture when there is an https one', () => {
    const picture = 'https://img.example.test/a.png'
    const withPicture = signTicket(SECRET, { ...admission, picture }, later(60))
    expect(admitTicket(SECRET, withPicture, NOW)).toEqual({ ...admission, picture })
    const insecure = signTicket(SECRET, { ...admission, picture: 'http://x.test/a' }, later(60))
    expect(admitTicket(SECRET, insecure, NOW)).toEqual(admission)
  })

  it('carry whether the peer may suggest edits, and nothing when they may not', () => {
    const suggester = { ...admission, suggest: true }
    expect(admitTicket(SECRET, signTicket(SECRET, suggester, later(60)), NOW)).toEqual(suggester)
    expect(admitTicket(SECRET, ticket, NOW)).not.toHaveProperty('suggest')
  })

  it('carry no email', () => {
    const t = signTicket(SECRET, { ...admission, name: 'alice' }, later(60))
    expect(Buffer.from(t.split('.')[0] as string, 'base64url').toString()).not.toContain('@')
  })
})

describe('relay', () => {
  const peer = { id: 'p1', name: 'Alice', colour: 'red' }
  const cursor = { type: 'cursor', path: '/docs/', hash: '#a', anchor: { x: 1, y: 2 } }

  it('answers ping, welcomes hello, passes pointers on stamped with the sender', () => {
    expect(relay(peer, '{"type":"ping"}')).toEqual({ to: 'sender', message: { type: 'pong' } })
    expect(relay(peer, '{"type":"hello"}')).toEqual({ to: 'welcome' })
    expect(relay(peer, JSON.stringify({ ...cursor, peerId: 'someone-else' }))).toEqual({
      to: 'others',
      message: { ...cursor, peerId: 'p1' },
    })
    expect(relay(peer, new TextEncoder().encode('{"type":"ping"}'))).toMatchObject({ to: 'sender' })
  })

  it('ignores what is too large, not JSON, unknown or malformed', () => {
    const big = JSON.stringify({ ...cursor, hash: 'x'.repeat(LIVE_MESSAGE_MAX_BYTES) })
    for (const raw of [
      big,
      'not json',
      '{"type":"shout"}',
      '{"type":"cursor"}',
      '[]',
      'null',
      JSON.stringify({ ...cursor, anchor: { x: 'left' } }),
    ]) {
      expect(relay(peer, raw)).toBeNull()
    }
  })
})

describe('relay: suggesting with others', () => {
  const suggester = { id: 'p1', name: 'Alice', colour: 'red', suggest: true }
  const reader = { id: 'p2', name: 'Bob', colour: 'blue' }
  const editing = { type: 'editing', path: '/', file: 'index.html', block: 'main:1>p:2' }
  const caret = (c: object) =>
    JSON.stringify({ type: 'caret', caret: { block: 'main:1>p:2', ...c } })

  it('passes editing and caret on from a peer that may suggest, stamped with the sender', () => {
    const throttle = new CaretThrottle()
    expect(relay(suggester, JSON.stringify({ ...editing, from: 'someone-else' }))).toEqual({
      to: 'others',
      message: { ...editing, from: 'p1' },
    })
    expect(relay(suggester, JSON.stringify({ ...editing, block: null }))).toEqual({
      to: 'others',
      message: { ...editing, block: null, from: 'p1' },
    })
    expect(relay(suggester, caret({ at: 3 }), { now: 0, throttle })).toEqual({
      to: 'others',
      message: { type: 'caret', from: 'p1', caret: { block: 'main:1>p:2', at: 3 } },
    })
    expect(
      relay(suggester, caret({ start: 1, end: 4 }), { now: LIVE_CARET_INTERVAL_MS, throttle })
    ).toMatchObject({ message: { caret: { start: 1, end: 4 } } })
  })

  it('drops editing and caret from a peer whose ticket does not say it may suggest', () => {
    expect(relay(reader, JSON.stringify(editing))).toBeNull()
    expect(relay(reader, caret({ at: 3 }), { throttle: new CaretThrottle() })).toBeNull()
    expect(relay({ ...reader, suggest: false }, JSON.stringify(editing))).toBeNull()
  })

  it('drops a caret that comes sooner than LIVE_CARET_INTERVAL_MS after the last, per peer', () => {
    const throttle = new CaretThrottle()
    const at = (peer: typeof suggester, now: number) =>
      relay(peer, caret({ at: 1 }), { now, throttle }) !== null
    expect(at(suggester, 1000)).toBe(true)
    expect(at(suggester, 1000 + LIVE_CARET_INTERVAL_MS - 1)).toBe(false)
    expect(at({ ...suggester, id: 'p3' }, 1001)).toBe(true)
    expect(at(suggester, 1000 + LIVE_CARET_INTERVAL_MS)).toBe(true)
    // at most ten a second
    let passed = 0
    for (let t = 5000; t < 6000; t += 10) if (at(suggester, t)) passed++
    expect(passed).toBeLessThanOrEqual(1000 / LIVE_CARET_INTERVAL_MS)
  })

  it('ignores a malformed caret or editing, or one past the size limits', () => {
    for (const raw of [
      caret({ at: -1 }),
      caret({ at: 1.5 }),
      caret({ start: 4, end: 1 }),
      caret({ at: 1, start: 0, end: 2 }),
      caret({ block: '', at: 1 }),
      caret({ block: 'x'.repeat(2000), at: 1 }),
      JSON.stringify({ ...editing, file: 'x'.repeat(2000) }),
      JSON.stringify({ type: 'editing', path: '/' }),
    ]) {
      expect(relay(suggester, raw, { throttle: new CaretThrottle() })).toBeNull()
    }
  })
})

async function deploy(env: Env, key: string, name: string, access = 'members') {
  const files = [file('index.html', '<h1>hi</h1>')]
  const res = await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
    manifest: { files: files.map(f => f.meta) },
    access,
  })
  const body = await json(res)
  await upload(env, body.uploads, files)
  await api(env, key, 'POST', `/api/sites/${name}/deploys/${body.versionId}/finalize`)
}

describe('POST /api/sites/:name/live', () => {
  async function twoUsers(overrides = {}) {
    const env = setup(overrides)
    const alice = await createUser(env, 'alice@example.test')
    const bob = await createUser(env, 'bob@example.test')
    await deploy(env, alice.key, 'hello')
    return { env, alice, bob }
  }

  it('gives a member of the instance a ticket into the site’s room', async () => {
    const { env, bob } = await twoUsers(LIVE)
    const res = await api(env, bob.key, 'POST', '/api/sites/hello/live')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body).toEqual({
      url: LIVE.liveUrl,
      ticket: expect.any(String),
      expiresIn: LIVE_TICKET_TTL_SECONDS,
    })
    const site = await env.store.findSite('hello')
    expect(
      admitTicket(env.config.secrets.sessionSecret, body.ticket, env.deps.clock.now())
    ).toEqual({ siteId: site?.id, siteName: 'hello', name: 'Alice', colour: expect.any(String) })
  })

  it('says the peer may suggest only when policy lets them suggest edits to the site', async () => {
    const { env, alice, bob } = await twoUsers(LIVE)
    const admitted = async (key: string) => {
      const body = await json(await api(env, key, 'POST', '/api/sites/hello/live'))
      return admitTicket(env.config.secrets.sessionSecret, body.ticket, env.deps.clock.now())
    }
    expect(await admitted(bob.key)).not.toHaveProperty('suggest')
    expect(await admitted(alice.key)).not.toHaveProperty('suggest')
    const patched = await api(env, alice.key, 'PATCH', '/api/sites/hello', {
      suggest: { level: 'people', emails: ['bob@example.test'] },
    })
    expect(patched.status).toBe(200)
    expect(await admitted(bob.key)).toMatchObject({ suggest: true })
    const off = await twoUsers({ ...LIVE, suggestions: false })
    await api(off.env, off.alice.key, 'PATCH', '/api/sites/hello', {
      suggest: { level: 'everyone' },
    })
    const body = await json(await api(off.env, off.bob.key, 'POST', '/api/sites/hello/live'))
    expect(
      admitTicket(off.env.config.secrets.sessionSecret, body.ticket, off.env.deps.clock.now())
    ).not.toHaveProperty('suggest')
  })

  it('is a 404 for a site nobody holds, and when live rooms are off; 401 signed out', async () => {
    const { env, bob } = await twoUsers(LIVE)
    expect((await api(env, bob.key, 'POST', '/api/sites/nope/live')).status).toBe(404)
    expect((await api(env, bob.key, 'POST', '/api/sites/NOT_A_NAME/live')).status).toBe(404)
    expect((await env.app.request('/api/sites/hello/live', { method: 'POST' })).status).toBe(401)
    const off = await twoUsers()
    expect((await api(off.env, off.bob.key, 'POST', '/api/sites/hello/live')).status).toBe(404)
    const noComments = await twoUsers({ ...LIVE, comments: false })
    const res = await api(noComments.env, noComments.bob.key, 'POST', '/api/sites/hello/live')
    expect(res.status).toBe(404)
  })
})

describe('comments tell the live room', () => {
  it('after adding, editing, reacting, resolving, reopening and deleting', async () => {
    const env = setup(LIVE)
    const alice = await createUser(env)
    await deploy(env, alice.key, 'hello')
    const site = await env.store.findSite('hello')
    const published: [string, LiveServerMessage][] = []
    const hub: LiveHub = {
      publish: async (id, m) => void published.push([id, m]),
      ping: async () => {},
    }
    env.deps.live = hub
    const thread = await json(
      await api(env, alice.key, 'POST', '/api/sites/hello/comments', { body: 'Hi', path: '/' })
    )
    await api(env, alice.key, 'PATCH', `/api/sites/hello/comments/${thread.id}`, { body: 'Hello' })
    const eyes = `/api/sites/hello/comments/${thread.id}/reactions/eyes`
    await api(env, alice.key, 'PUT', eyes)
    // Reacting again, or taking back what isn't there, changes nothing and says nothing.
    await api(env, alice.key, 'PUT', eyes)
    await api(env, alice.key, 'DELETE', eyes)
    await api(env, alice.key, 'DELETE', eyes)
    await api(env, alice.key, 'PATCH', `/api/sites/hello/comments/${thread.id}`, { resolved: true })
    await api(env, alice.key, 'PATCH', `/api/sites/hello/comments/${thread.id}`, {
      resolved: false,
    })
    await api(env, alice.key, 'DELETE', `/api/sites/hello/comments/${thread.id}`)
    expect(published).toEqual(Array(7).fill([site?.id, { type: 'comments' }]))
  })

  it('a hub that fails does not fail the change', async () => {
    const env = setup(LIVE)
    const alice = await createUser(env)
    await deploy(env, alice.key, 'hello')
    env.deps.live = {
      publish: async () => {
        throw new Error('room unreachable')
      },
      ping: async () => {},
    }
    const res = await api(env, alice.key, 'POST', '/api/sites/hello/comments', { body: 'Hi' })
    expect(res.status).toBe(201)
  })
})
