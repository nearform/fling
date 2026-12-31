/**
 * What an app connected by OAuth may do with its user's token besides `/mcp`: the routes it opens
 * and those it doesn't, cards (`POST /api/cards`), searching the lists, and embedding
 * (`EMBED_ORIGINS`): the ticket, the embed session and what each refuses.
 */
import { createSiteRouter, isResponse, toCloudFrontEvent } from '@fling/edge'
import { SITE_HMAC_KVS_KEY } from '@fling/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { uiHeaders } from '../src/app-host.ts'
import { loadBaseConfig } from '../src/config.ts'
import { instanceMetadata } from '../src/instance.ts'
import { siteLinkOf } from '../src/site-cards.ts'
import {
  APP_ORIGIN,
  api,
  createUser,
  type Env,
  file,
  json,
  setup,
  testConfig,
  upload,
} from './helpers.ts'
import { connect } from './oauth-helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const ADMIN = 'root@example.test'
const CHAT = 'https://chat.example.test'
const EMBED = '__Host-fling_embed'

let env: Env
let alice: Awaited<ReturnType<typeof connect>> & { key: string }
let bob: Awaited<ReturnType<typeof connect>>

async function deploy(key: string, name: string, access: string) {
  const files = [file('index.html', `<title>${name} deck</title><h1>${name}</h1>`)]
  const res = await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
    manifest: { files: files.map(f => f.meta) },
    access,
  })
  const body = await json(res)
  await upload(env, body.uploads, files)
  const live = await api(env, key, 'POST', `/api/sites/${name}/deploys/${body.versionId}/finalize`)
  expect(live.status).toBe(200)
}

/** Alice owns `team` (members), `secret` (only her), `open` (public) and `gone` (archived). */
beforeEach(async () => {
  env = setup({ embedOrigins: [CHAT], adminEmails: [ADMIN] })
  const { key } = await createUser(env, ALICE)
  alice = { ...(await connect(env, ALICE)), key }
  bob = await connect(env, BOB)
  await deploy(key, 'team', 'members')
  await deploy(key, 'secret', 'only_me')
  await deploy(key, 'open', 'public')
  await deploy(key, 'gone', 'members')
  await api(env, key, 'POST', '/api/sites/gone/archive')
})

const urlOf = (name: string, path = '/') => `https://${name}.fling.test${path}`
const cards = async (token: string, urls: string[]) => {
  const res = await api(env, token, 'POST', '/api/cards', { urls })
  expect(res.status).toBe(200)
  return (await json(res)).cards
}

describe("a connected app's token", () => {
  it('reads its user’s lists', async () => {
    const mine = await json(await api(env, alice.accessToken, 'GET', '/api/sites'))
    expect(mine.sites.map((s: { name: string }) => s.name).sort()).toEqual([
      'open',
      'secret',
      'team',
    ])
    expect((await api(env, bob.accessToken, 'GET', '/api/shared')).status).toBe(200)
  })

  it('is refused on every other route', async () => {
    // Every route the API has, so one added later is refused until it is allowed on purpose.
    const allowed = new Set([
      'GET /api/sites',
      'GET /api/shared',
      'GET /api/sites/:name/thumbnail',
      'POST /api/cards',
      'POST /api/embed',
    ])
    const routes = env.app.routes.filter(
      r =>
        r.method !== 'ALL' &&
        r.path.startsWith('/api/') &&
        // Proven by their own signatures, not by who asks.
        !['/api/uploads/:id/archive'].includes(r.path) &&
        !r.path.startsWith('/api/_site-data/')
    )
    expect(routes.length).toBeGreaterThan(50)
    for (const r of routes) {
      const name = `${r.method} ${r.path}`
      if (allowed.has(name)) continue
      const path = r.path.replace(':name', 'team').replace(/:[a-zA-Z]+/g, 'x')
      const res = await api(
        env,
        alice.accessToken,
        r.method,
        path,
        r.method === 'GET' ? undefined : {}
      )
      expect([name, res.status]).toEqual([name, 401])
    }
  })

  it('stops with its grant', async () => {
    const [grant] = await env.store.listGrants(ALICE)
    await env.store.deleteGrant(ALICE, grant?.id as string)
    expect((await api(env, alice.accessToken, 'GET', '/api/sites')).status).toBe(401)
    expect((await api(env, alice.accessToken, 'POST', '/api/cards', { urls: ['x'] })).status).toBe(
      401
    )
  })
})

describe('cards', () => {
  it('show a site to someone who can open it', async () => {
    const [site, review, page] = await cards(bob.accessToken, [
      urlOf('team'),
      `${APP_ORIGIN}/review/team?path=%2Fdocs%2F`,
      urlOf('team', '/docs/?a=1#top'),
    ])
    expect(site).toMatchObject({
      name: 'team',
      title: 'team deck',
      url: urlOf('team'),
      reviewUrl: `${APP_ORIGIN}/review/team`,
      access: 'members',
      path: '/',
      review: false,
    })
    expect(site.publishedBy).toBeTruthy()
    expect(review).toMatchObject({ name: 'team', path: '/docs/', review: true })
    expect(page).toMatchObject({ path: '/docs/?a=1#top', review: false })
  })

  it('say the same nothing for forbidden, missing, archived and foreign addresses', async () => {
    expect(
      await cards(bob.accessToken, [
        urlOf('secret'),
        urlOf('no-such-site'),
        urlOf('gone'),
        'https://elsewhere.test/',
        'not a url',
        `${APP_ORIGIN}/review/%zz`,
      ])
    ).toEqual([null, null, null, null, null, null])
  })

  it('give an admin no card for a site they could not open as a member', async () => {
    const admin = await connect(env, ADMIN)
    const { key } = await createUser(env, ADMIN)
    for (const token of [admin.accessToken, key]) {
      const [secret, team] = await cards(token, [urlOf('secret'), urlOf('team')])
      expect(secret).toBeNull()
      expect(team).toMatchObject({ name: 'team' })
    }
  })

  it('reads the site an address names, and no other', () => {
    const config = env.config
    expect(siteLinkOf(config, `${APP_ORIGIN}/sites/deck/`)?.name).toBe('deck')
    expect(siteLinkOf(config, 'https://s--abcdefabcdefabcdefabcdef.fling.test/')).toBeNull()
    expect(siteLinkOf(config, `${APP_ORIGIN}/guide`)).toBeNull()
  })
})

describe('searching the lists', () => {
  it('q finds by name, and shared sites by owner too', async () => {
    const names = async (token: string, path: string) =>
      (await json(await api(env, token, 'GET', path))).sites.map((s: { name: string }) => s.name)
    expect(await names(alice.accessToken, '/api/sites?q=EC')).toEqual(['secret'])
    expect(await names(alice.accessToken, '/api/sites?q=nothing')).toEqual([])
    await api(env, alice.key, 'PATCH', '/api/sites/secret', {
      access: 'people',
      audience: { emails: [BOB] },
    })
    expect(await names(bob.accessToken, '/api/shared?q=secr')).toEqual(['secret'])
    // `team` is open to every member, so it is shared with him too.
    expect(await names(bob.accessToken, '/api/shared?q=alice')).toEqual(['secret', 'team'])
    expect(await names(bob.accessToken, '/api/shared?q=carol')).toEqual([])
  })
})

describe('embedding', () => {
  const ask = (token: string, body: object) => api(env, token, 'POST', '/api/embed', body)
  const open = (url: string, headers: Record<string, string> = {}) =>
    env.app.request(url, { headers: { 'sec-fetch-dest': 'iframe', ...headers } })
  /** The frame's cookie after opening an address, and where it was sent. */
  async function framed(token: string, body: object) {
    const res = await ask(token, body)
    expect(res.status).toBe(201)
    const started = await open((await json(res)).url)
    expect(started.status).toBe(302)
    const set = started.headers.get('set-cookie') ?? ''
    return { set, cookie: set.split(';')[0] ?? '', to: started.headers.get('location') ?? '' }
  }
  const asFrame = (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
    origin = APP_ORIGIN
  ) =>
    env.app.request(path, {
      method,
      headers: {
        cookie,
        ...(method === 'GET' ? {} : { origin }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  it('starts a session of its own, kept for frames alone', async () => {
    const { set, to } = await framed(bob.accessToken, { site: 'team', mode: 'review' })
    expect(set).toMatch(new RegExp(`^${EMBED}=`))
    for (const part of ['HttpOnly', 'Secure', 'SameSite=None', 'Partitioned', 'Path=/']) {
      expect(set).toContain(part)
    }
    expect(set).not.toContain('fling_session')
    expect(set).not.toContain('fling_site')
    expect(to).toBe(`${APP_ORIGIN}/embed/review/team`)
  })

  it('an address works once, within a minute, and only in a frame', async () => {
    const address = async () =>
      (await json(await ask(bob.accessToken, { site: 'team', mode: 'review' }))).url as string
    const once = await address()
    const top = await open(once, { 'sec-fetch-dest': 'document' })
    expect(top.headers.get('location')).toBe('/')
    expect(top.headers.get('set-cookie')).toBeNull()
    expect((await open(once)).status).toBe(302)
    expect((await open(once)).status).toBe(401)
    const late = await address()
    env.advance(61_000)
    expect((await open(late)).status).toBe(401)
  })

  it('is only for a site its user can open, asked for by an app', async () => {
    for (const site of ['secret', 'no-such-site', 'gone']) {
      expect((await ask(bob.accessToken, { site, mode: 'site' })).status).toBe(404)
    }
    expect((await ask(alice.key, { site: 'team', mode: 'site' })).status).toBe(403)
    for (const path of ['//evil.test/', 'docs', '/\\evil.test']) {
      expect((await ask(bob.accessToken, { site: 'team', mode: 'site', path })).status).toBe(400)
    }
    const off = setup()
    const { accessToken } = await connect(off, ALICE)
    expect(
      (await api(off, accessToken, 'POST', '/api/embed', { site: 'x', mode: 'site' })).status
    ).toBe(404)
  })

  it('reviews as its user, and manages nothing, on sites they own too', async () => {
    const { cookie } = await framed(alice.accessToken, { site: 'team', mode: 'review' })
    expect(await json(await asFrame(cookie, 'GET', '/api/me'))).toMatchObject({ email: ALICE })
    const made = await asFrame(cookie, 'POST', '/api/sites/team/comments', {
      body: 'From the chat',
      path: '/',
    })
    expect(made.status).toBe(201)
    const elsewhere = await asFrame(
      cookie,
      'POST',
      '/api/sites/team/comments',
      { body: 'x', path: '/' },
      CHAT
    )
    expect(elsewhere.status).toBe(403)
    const theirs = await json(
      await api(env, (await createUser(env, BOB)).key, 'POST', '/api/sites/team/comments', {
        body: 'Mine',
        path: '/',
      })
    )
    // An owner deletes anyone's comment in Fling itself, never from a frame.
    expect(
      (await asFrame(cookie, 'DELETE', `/api/sites/team/comments/${theirs.id}`)).status
    ).not.toBe(204)
    for (const [method, path] of [
      ['GET', '/api/sites'],
      ['GET', '/api/keys'],
      ['GET', '/api/sites/team'],
      ['PATCH', '/api/sites/team'],
      ['DELETE', '/api/sites/team'],
      ['POST', '/api/sites/team/share'],
      ['POST', '/api/sites/team/suggestions/publish'],
      ['POST', '/api/embed'],
      ['GET', '/api/admin/users'],
      ['POST', '/api/oauth/requests/x/approve'],
    ] as const) {
      const res = await asFrame(cookie, method, path, method === 'GET' ? undefined : {})
      expect([path, res.status]).toEqual([path, 403])
    }
  })

  it('never passes for a session, nor gives an admin their rights', async () => {
    const { cookie } = await framed(alice.accessToken, { site: 'team', mode: 'review' })
    const value = cookie.slice(EMBED.length + 1)
    expect((await asFrame(`__Host-fling_session=${value}`, 'GET', '/api/me')).status).toBe(401)
    const session = alice.cookie.split('=')[1]
    expect((await asFrame(`${EMBED}=${session}`, 'GET', '/api/me')).status).toBe(401)
    const cli = await env.app.request('/auth/cli?redirect_uri=http://127.0.0.1:1/callback', {
      headers: { cookie },
    })
    expect(cli.headers.get('location')).not.toContain('key=')

    const admin = await connect(env, ADMIN)
    const root = await framed(admin.accessToken, { site: 'team', mode: 'review' })
    expect((await json(await asFrame(root.cookie, 'GET', '/api/me'))).admin).toBe(false)
    expect((await asFrame(root.cookie, 'GET', '/api/sites/secret/comments')).status).toBe(404)
  })

  it('ends when the app is disconnected, when access ends, and after its lifetime', async () => {
    const { cookie } = await framed(bob.accessToken, { site: 'team', mode: 'review' })
    const status = async () => (await asFrame(cookie, 'GET', '/api/me')).status
    expect(await status()).toBe(200)
    const other = await framed(alice.accessToken, { site: 'team', mode: 'review' })
    const [grant] = await env.store.listGrants(BOB)
    await env.store.deleteGrant(BOB, grant?.id as string)
    expect(await status()).toBe(401)
    env.advance(12 * 60 * 60 * 1000 + 1000)
    expect((await asFrame(other.cookie, 'GET', '/api/me')).status).toBe(401)
  })

  it('opens a site of any access through a pass the edge keeps for the frame', async () => {
    await env.routeTable.put(SITE_HMAC_KVS_KEY, env.config.secrets.siteHmacKey)
    const router = createSiteRouter({
      kvs: env.routeTable,
      appOrigin: APP_ORIGIN,
      now: () => env.deps.clock.now().getTime(),
    })
    const visit = (to: string, cookieHeader?: string) => {
      const { host, pathname, search } = new URL(to)
      return router(
        toCloudFrontEvent({ host, path: pathname, query: search.slice(1), cookieHeader })
      )
    }
    for (const site of ['team', 'secret']) {
      const { cookie, to } = await framed(alice.accessToken, {
        site,
        mode: 'site',
        path: '/?a=1#b',
      })
      expect(to).toMatch(/&p=1#b$/)
      const passed = await visit(to.split('#')[0] as string)
      if (!isResponse(passed)) throw new Error('no redirect')
      const pass = passed.cookies?.fling_pass
      expect(pass?.attributes).toBe(
        'Secure; HttpOnly; SameSite=None; Partitioned; Path=/; Max-Age=300'
      )
      const served = await visit(urlOf(site), `fling_pass=${pass?.value}`)
      expect(isResponse(served)).toBe(false)

      // When the pass lapses the edge asks the app again, which answers from the embed session.
      const lapsed = await visit(urlOf(site))
      if (!isResponse(lapsed)) throw new Error('served without a pass')
      const again = await open(lapsed.headers?.location?.value as string, { cookie })
      expect(again.headers.get('location')).toMatch(/_fling-pass\?t=.*&p=1$/)
      expect(again.headers.get('set-cookie')).toBeNull()
    }
    // A site its user can't open: the frame is told so, and does not go round again.
    const { cookie } = await framed(bob.accessToken, { site: 'team', mode: 'site' })
    const refused = await open(`/auth/login?return=${encodeURIComponent(urlOf('secret'))}`, {
      cookie,
    })
    const denial = await visit(refused.headers.get('location') as string)
    if (!isResponse(denial)) throw new Error('no redirect')
    expect(denial.cookies?.fling_pass?.attributes).toContain('Partitioned; Path=/; Max-Age=10')
    const missing = await visit(urlOf('secret'), `fling_pass=${denial.cookies?.fling_pass?.value}`)
    expect(!isResponse(missing) && missing.uri).toBe('/_fling/missing')
  })

  it('a frame with no sign-in says so to the app around it, which alone may show it', async () => {
    const res = await open(`/auth/login?return=${encodeURIComponent(urlOf('team'))}`)
    expect(res.status).toBe(401)
    expect(await res.text()).toContain('signed_out')
    expect(res.headers.get('x-frame-options')).toBeNull()
    expect(res.headers.get('content-security-policy')).toContain(`frame-ancestors 'self' ${CHAT}`)
    // Outside a frame, signing in is as ever.
    const top = await env.app.request('/auth/login')
    expect(top.status).toBe(302)
  })

  it('only the review page made for it may be framed', () => {
    const headers = (path: string, origins: string[]) => uiHeaders(path, 'text/html', true, origins)
    const page = headers('/embed/review/team', [CHAT])
    expect(page.get('x-frame-options')).toBeNull()
    expect(page.get('content-security-policy')).toBe(`frame-ancestors 'self' ${CHAT}`)
    for (const h of [
      headers('/review/team', [CHAT]),
      headers('/', [CHAT]),
      headers('/authorize', [CHAT]),
      headers('/embed/review/team', []),
    ]) {
      expect(h.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(h.get('content-security-policy')).toBeNull()
    }
  })

  it('EMBED_ORIGINS takes origins only, and turns the capability on', () => {
    const load = (EMBED_ORIGINS: string) =>
      loadBaseConfig({ ALLOWED_EMAIL_DOMAINS: 'example.test', EMBED_ORIGINS }).embedOrigins
    expect(load(`${CHAT}, http://localhost:3140`)).toEqual([CHAT, 'http://localhost:3140'])
    expect(load('')).toEqual([])
    for (const bad of [
      '*',
      'https://*.example.test',
      `${CHAT}/`,
      'chat.example.test',
      'http://chat.example.test',
    ]) {
      expect(() => load(bad)).toThrow()
    }
    expect(instanceMetadata(testConfig()).capabilities).toMatchObject({
      connectedApps: true,
      embed: false,
    })
    expect(instanceMetadata(env.config).capabilities.embed).toBe(true)
  })
})
