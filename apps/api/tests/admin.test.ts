/**
 * Admins (ADMIN_EMAILS): the users list, every site's listing and the audit log, impersonation
 * (its rules, what it may not do, its expiry, stopping it), and administering other people's
 * sites (reading with any credential, changing from the browser session, on the record).
 */
import { revokedKvsKey } from '@fling/shared'
import { revocationMac, SITE_COOKIE_NAME, verifySiteCookie } from '@fling/shared/site-cookie'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import * as admin from '../src/admin.ts'
import type { SiteRecord } from '../src/store/types.ts'
import {
  APP_ORIGIN,
  api,
  cookiesOf,
  createUser,
  type Env,
  file,
  json,
  setup,
  upload,
} from './helpers.ts'
import {
  authorizeUrl,
  CLAUDE_CALLBACK,
  connect,
  pkce,
  RESOURCE,
  register,
  rpc,
  SESSION,
  token,
} from './oauth-helpers.ts'

const BOSS = 'boss@example.test'
const OTHER_ADMIN = 'other-boss@example.test'
const MEMBER = 'member@example.test'

let env: Env
let info: MockInstance<typeof console.info>
beforeEach(() => {
  env = setup({ adminEmails: [BOSS, OTHER_ADMIN] })
  info = vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => info.mockRestore())

/** Cookie-authenticated request, from the app's origin unless told otherwise. */
function browser(
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  origin: string | null = APP_ORIGIN
) {
  return env.app.request(path, {
    method,
    headers: {
      cookie,
      ...(origin ? { origin } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
}

const cookieOf = (session: string) => `${SESSION}=${session}`

/** The session cookie a response set, as a Cookie header. */
function setSession(res: Response): string {
  const set = cookiesOf(res)[SESSION]
  if (!set) throw new Error('no session cookie set')
  return cookieOf(set.value)
}

function site(owner: string, name: string): SiteRecord {
  const now = env.deps.clock.now().toISOString()
  return {
    id: `id-${name}`,
    email: owner,
    name,
    visibility: 'private',
    spa: false,
    archived: false,
    currentVersionId: 'v1',
    shareToken: null,
    audience: { emails: [], groups: [] },
    owners: { emails: [owner], groups: [] },
    publishers: { emails: [], groups: [] },
    createdAt: now,
    updatedAt: now,
  }
}

async function world() {
  const boss = await createUser(env, BOSS)
  const other = await createUser(env, OTHER_ADMIN)
  const member = await createUser(env, MEMBER)
  await env.store.createSite(site(MEMBER, 'member-site'))
  await env.store.createSite(site(MEMBER, 'member-docs'))
  return { boss, other, member, bossCookie: cookieOf(boss.session) }
}

/** Whom the `fling_site` a response set is for (null: none set, or not valid). */
function siteCookieFor(res: Response): string | null {
  const set = cookiesOf(res)[SITE_COOKIE_NAME]
  if (!set) return null
  const now = Math.floor(env.deps.clock.now().getTime() / 1000)
  return verifySiteCookie(set.value, env.config.secrets.siteHmacKey, now)?.e ?? null
}

async function impersonate(cookie: string, email = MEMBER) {
  const res = await browser(cookie, 'POST', '/api/admin/impersonate', { email })
  expect(res.status).toBe(200)
  return { res, cookie: setSession(res) }
}

describe('the users list', () => {
  it('is a 404 to anyone who is not an admin, by session or key', async () => {
    const { member } = await world()
    for (const path of ['/api/admin/users', '/api/admin/sites', '/api/admin/audit']) {
      expect((await browser(cookieOf(member.session), 'GET', path)).status).toBe(404)
      expect((await api(env, member.key, 'GET', path)).status).toBe(404)
    }
  })

  it('lists every user for an admin: last sign-in, admin badge', async () => {
    const { bossCookie, boss } = await world()
    env.advance(60_000)
    await env.store.upsertUser(
      { email: MEMBER, name: 'Member', picture: null, preferredSlug: 'member' },
      env.deps.clock.now().toISOString()
    )
    const res = await browser(bossCookie, 'GET', '/api/admin/users')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.cursor).toBeNull()
    expect(body.users).toEqual([
      expect.objectContaining({ email: BOSS, admin: true }),
      {
        email: MEMBER,
        name: 'Member',
        picture: null,
        userSlug: 'member',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSignInAt: '2026-01-01T00:01:00.000Z',
        admin: false,
        guest: false,
        denied: false,
      },
      expect.objectContaining({ email: OTHER_ADMIN, admin: true }),
    ])
    // An admin's API key may list, not impersonate.
    expect((await api(env, boss.key, 'GET', '/api/admin/users')).status).toBe(200)
  })

  it('pages with a cursor and searches by email prefix', async () => {
    const { bossCookie } = await world()
    const first = await json(await browser(bossCookie, 'GET', '/api/admin/users?limit=2'))
    expect(first.users.map((u: { email: string }) => u.email)).toEqual([BOSS, MEMBER])
    expect(first.cursor).toEqual(expect.any(String))
    const next = await json(
      await browser(
        bossCookie,
        'GET',
        `/api/admin/users?limit=2&cursor=${encodeURIComponent(first.cursor)}`
      )
    )
    expect(next.users.map((u: { email: string }) => u.email)).toEqual([OTHER_ADMIN])
    const found = await json(await browser(bossCookie, 'GET', '/api/admin/users?q=Mem'))
    expect(found.users.map((u: { email: string }) => u.email)).toEqual([MEMBER])
  })
})

describe('the sites list', () => {
  it("lists every site's listing for an admin", async () => {
    const { bossCookie, boss } = await world()
    await env.store.createSite({
      ...site(MEMBER, 'member-secret'),
      restricted: true,
      audience: { emails: ['friend@example.test'], groups: [] },
      currentVersionId: null,
    })
    await env.store.createSite({ ...site(BOSS, 'boss-site'), visibility: 'public', archived: true })
    const res = await browser(bossCookie, 'GET', '/api/admin/sites')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.cursor).toBeNull()
    expect(body.sites.map((s: { name: string }) => s.name)).toEqual([
      'boss-site',
      'member-docs',
      'member-secret',
      'member-site',
    ])
    const secret = body.sites[2]
    expect(secret).toEqual({
      name: 'member-secret',
      url: expect.stringContaining('member-secret'),
      owner: MEMBER,
      access: 'people',
      archived: false,
      live: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(body.sites[0]).toMatchObject({ owner: BOSS, access: 'public', archived: true })
    expect(body.sites[1]).toMatchObject({ access: 'members', live: true })
    // An admin's API key may list too.
    expect((await api(env, boss.key, 'GET', '/api/admin/sites')).status).toBe(200)
  })

  it('pages by name with a cursor, and searches by name prefix', async () => {
    const { bossCookie } = await world()
    await env.store.createSite(site(BOSS, 'boss-site'))
    const get = async (query: string) =>
      json(await browser(bossCookie, 'GET', `/api/admin/sites?${query}`))
    const names = (body: { sites: { name: string }[] }) => body.sites.map(s => s.name)
    const first = await get('limit=2')
    expect(names(first)).toEqual(['boss-site', 'member-docs'])
    expect(first.cursor).toEqual(expect.any(String))
    // The site the cursor names going away doesn't move the next page.
    await env.store.deleteSite((await env.store.findSite('member-docs')) as SiteRecord)
    const next = await get(`limit=2&after=${encodeURIComponent(first.cursor)}`)
    expect(names(next)).toEqual(['member-site'])
    expect(next.cursor).toBeNull()
    const found = await get('q=MEMBER')
    expect([names(found), found.cursor]).toEqual([['member-site'], null])
    // At most SITES_PAGE_MAX a page, whatever the limit asked.
    const p = { email: BOSS, admin: true, via: 'session' as const, guest: false }
    for (let i = 0; i <= admin.SITES_PAGE_MAX; i++) {
      await env.store.createSite(site(BOSS, `bulk-${String(i).padStart(3, '0')}`))
    }
    const capped = await admin.listSites(env.deps, p, { limit: admin.SITES_PAGE_MAX * 2 })
    expect(capped.sites).toHaveLength(admin.SITES_PAGE_MAX)
    expect(capped.cursor).toEqual(expect.any(String))
    expect((await admin.listSites(env.deps, p)).sites).toHaveLength(admin.SITES_PAGE)
  })

  it('filters to the sites an address owns or publishes, through a group too, by name', async () => {
    const { bossCookie } = await world()
    const now = env.deps.clock.now().toISOString()
    await env.store.createGroup(
      {
        id: 'g1',
        slug: 'team',
        name: 'Team',
        owner: BOSS,
        size: 1,
        createdAt: now,
        updatedAt: now,
      },
      [MEMBER]
    )
    // Roles others hold are written by a save (putSite), as a change of roles is.
    const team = site(BOSS, 'boss-team')
    await env.store.createSite(team)
    await env.store.putSite({ ...team, publishers: { emails: [], groups: ['g1'] } })
    await env.store.createSite({ ...site(BOSS, 'boss-archive'), archived: true })
    const alone = site(BOSS, 'boss-alone')
    await env.store.createSite(alone)
    await env.store.putSite({ ...alone, publishers: { emails: [MEMBER], groups: [] } })
    const get = async (query: string) =>
      json(await browser(bossCookie, 'GET', `/api/admin/sites?${query}`))
    const names = (body: { sites: { name: string }[] }) => body.sites.map(s => s.name)
    const owner = `owner=${encodeURIComponent(MEMBER.toUpperCase())}`
    const all = await get(owner)
    expect(names(all)).toEqual(['boss-alone', 'boss-team', 'member-docs', 'member-site'])
    expect(all.sites[1]).toMatchObject({ owner: BOSS, access: 'members' })
    const first = await get(`${owner}&limit=3`)
    expect(names(first)).toEqual(['boss-alone', 'boss-team', 'member-docs'])
    const rest = await get(`${owner}&limit=3&after=${encodeURIComponent(first.cursor)}`)
    expect([names(rest), rest.cursor]).toEqual([['member-site'], null])
    expect(names(await get(`${owner}&q=member`))).toEqual(['member-docs', 'member-site'])
    expect(names(await get('owner=nobody%40example.test'))).toEqual([])
  })

  it('is not for an admin while impersonating', async () => {
    const { bossCookie } = await world()
    const { cookie } = await impersonate(bossCookie)
    const res = await browser(cookie, 'GET', '/api/admin/sites')
    expect([res.status, (await json(res)).error.code]).toEqual([403, 'impersonating'])
  })
})

describe('impersonation', () => {
  it('acts as the user: /api/me says so, and their sites are listed', async () => {
    const { bossCookie } = await world()
    const { res, cookie } = await impersonate(bossCookie)
    expect(await json(res)).toEqual({
      email: MEMBER,
      name: 'Alice',
      picture: null,
      userSlug: 'member',
      admin: false,
      guest: false,
      impersonator: BOSS,
      impersonationEndsAt: '2026-01-01T01:00:00.000Z',
    })
    const me = await json(await browser(cookie, 'GET', '/api/me'))
    expect(me).toMatchObject({ email: MEMBER, admin: false, impersonator: BOSS })
    const sites = await json(await browser(cookie, 'GET', '/api/sites'))
    expect(sites.sites.map((s: { name: string }) => s.name)).toEqual(['member-docs', 'member-site'])
    // The token is still the admin's session (sub, exp), so code that doesn't know `imp` reads
    // it as the admin's own, never as the member's.
    const claims = (token: string) =>
      JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())
    const before = claims(bossCookie.split('=')[1] ?? '')
    const after = claims(cookie.split('=')[1] ?? '')
    expect(after).toEqual({ ...before, imp: MEMBER, impx: before.iat + 3600 })
    // The admin's own session is untouched: the same cookie as before still works as the admin.
    expect((await json(await browser(bossCookie, 'GET', '/api/me'))).email).toBe(BOSS)
  })

  it('refuses yourself, another admin, a user that does not exist, and non-admins', async () => {
    const { bossCookie, member } = await world()
    const start = (cookie: string, email: string) =>
      browser(cookie, 'POST', '/api/admin/impersonate', { email })
    const self = await start(bossCookie, BOSS)
    expect([self.status, (await json(self)).error.code]).toEqual([400, 'impersonate_self'])
    const admin = await start(bossCookie, OTHER_ADMIN.toUpperCase())
    expect([admin.status, (await json(admin)).error.code]).toEqual([403, 'impersonate_admin'])
    const nobody = await start(bossCookie, 'nobody@example.test')
    expect(nobody.status).toBe(404)
    expect((await start(cookieOf(member.session), BOSS)).status).toBe(404)
    for (const res of [self, admin, nobody]) expect(cookiesOf(res)[SESSION]).toBeUndefined()
    expect(await env.store.listAuditEntries(10)).toEqual([])
  })

  it('needs the browser session and its Origin: never an API key, never cross-site', async () => {
    const { boss, bossCookie } = await world()
    const viaKey = await api(env, boss.key, 'POST', '/api/admin/impersonate', { email: MEMBER })
    expect([viaKey.status, (await json(viaKey)).error.code]).toEqual([403, 'session_required'])
    const csrf = await browser(
      bossCookie,
      'POST',
      '/api/admin/impersonate',
      { email: MEMBER },
      null
    )
    expect([csrf.status, (await json(csrf)).error.code]).toEqual([403, 'csrf'])
    const evil = await browser(
      bossCookie,
      'POST',
      '/api/admin/impersonate',
      { email: MEMBER },
      'https://evil.example'
    )
    expect(evil.status).toBe(403)
    expect(await env.store.listAuditEntries(10)).toEqual([])
  })

  it('creates nothing that outlives it: no API keys, app approvals, revocations or new impersonation', async () => {
    const { bossCookie, member } = await world()
    const { cookie } = await impersonate(bossCookie)
    const keysBefore = await env.store.listApiKeys(MEMBER)

    // fling login: the CLI is sent back with an error, and no key is minted.
    const cli = await browser(
      cookie,
      'GET',
      `/auth/cli?redirect_uri=${encodeURIComponent('http://127.0.0.1:9/callback')}&hostname=x&state=s`
    )
    expect(cli.status).toBe(302)
    const back = new URL(cli.headers.get('location') ?? '')
    expect(back.searchParams.get('error')).toBe('impersonating')
    expect(back.searchParams.get('key')).toBeNull()
    expect(await env.store.listApiKeys(MEMBER)).toEqual(keysBefore)
    expect(await env.store.listApiKeys(BOSS)).toHaveLength(1)

    // Connecting an app: the authorize step shows an error, the consent API refuses.
    const reg = await json(await register(env))
    const auth = await browser(
      cookie,
      'GET',
      authorizeUrl({
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
        state: 's',
        scope: 'fling',
        resource: RESOURCE,
      })
    )
    expect(auth.status).toBe(302)
    const page = new URL(auth.headers.get('location') ?? '', APP_ORIGIN)
    expect(page.pathname).toBe('/authorize')
    expect(page.searchParams.get('error')).toBe('access_denied')
    for (const path of ['/api/oauth/requests/r1/approve', '/api/oauth/requests/r1/deny']) {
      const res = await browser(cookie, 'POST', path)
      expect([res.status, (await json(res)).error.code]).toEqual([403, 'impersonating'])
    }
    expect((await browser(cookie, 'GET', '/api/oauth/requests/r1')).status).toBe(403)

    // Nor undoing what the user set up.
    const [key] = await env.store.listApiKeys(MEMBER)
    const revoke = await browser(cookie, 'DELETE', `/api/keys/${key?.id}`)
    expect([revoke.status, (await json(revoke)).error.code]).toEqual([403, 'impersonating'])
    expect((await browser(cookie, 'DELETE', '/api/connections/c1')).status).toBe(403)
    expect(await env.store.listApiKeys(MEMBER)).toEqual(keysBefore)

    // No impersonation from an impersonation, and no admin pages either.
    const again = await browser(cookie, 'POST', '/api/admin/impersonate', { email: MEMBER })
    expect([again.status, (await json(again)).error.code]).toEqual([403, 'impersonating'])
    expect((await browser(cookie, 'GET', '/api/admin/users')).status).toBe(403)
    // Listing is reading: allowed.
    expect((await browser(cookie, 'GET', '/api/keys')).status).toBe(200)
    // The user's own sessions and keys are unaffected throughout.
    expect((await api(env, member.key, 'GET', '/api/me')).status).toBe(200)
  })

  it('stops back to the admin, without signing in; both ends are audited and logged', async () => {
    const { bossCookie } = await world()
    const { cookie } = await impersonate(bossCookie)
    env.advance(5 * 60_000)
    const stop = await browser(cookie, 'POST', '/api/admin/impersonate/stop')
    expect(stop.status).toBe(200)
    const back = await json(stop)
    expect(back).toMatchObject({ email: BOSS, admin: true })
    expect(back).not.toHaveProperty('impersonator')
    const own = setSession(stop)
    expect(await json(await browser(own, 'GET', '/api/me'))).toMatchObject({
      email: BOSS,
      admin: true,
    })
    // Stopping again is a 404: nothing to stop.
    expect((await browser(own, 'POST', '/api/admin/impersonate/stop')).status).toBe(404)

    const audit = await json(await browser(own, 'GET', '/api/admin/audit'))
    expect(audit.entries).toEqual([
      {
        id: expect.any(String),
        at: '2026-01-01T00:05:00.000Z',
        action: 'impersonation.stop',
        actor: BOSS,
        target: MEMBER,
      },
      {
        id: expect.any(String),
        at: '2026-01-01T00:00:00.000Z',
        action: 'impersonation.start',
        actor: BOSS,
        target: MEMBER,
        until: '2026-01-01T01:00:00.000Z',
      },
    ])
    const lines = info.mock.calls.map(([line]) => JSON.parse(String(line)))
    expect(lines).toEqual([
      {
        level: 'info',
        msg: 'audit',
        action: 'impersonation.start',
        actor: BOSS,
        target: MEMBER,
        until: '2026-01-01T01:00:00.000Z',
      },
      { level: 'info', msg: 'audit', action: 'impersonation.stop', actor: BOSS, target: MEMBER },
    ])
    // Audit records expire after 180 days.
    const [latest] = await env.store.listAuditEntries(1)
    expect(latest?.expiresAt).toBe('2026-06-30T00:05:00.000Z')
  })

  it("starting and stopping leave the admin's own site cookie, never the user's", async () => {
    const { bossCookie } = await world()
    const { res, cookie } = await impersonate(bossCookie)
    expect(siteCookieFor(res)).toBe(BOSS)
    const stop = await browser(cookie, 'POST', '/api/admin/impersonate/stop')
    expect(stop.status).toBe(200)
    expect(siteCookieFor(stop)).toBe(BOSS)
  })

  it('lapses after 60 minutes, back to the admin; never extends the session', async () => {
    const { bossCookie } = await world()
    const { cookie } = await impersonate(bossCookie)
    env.advance(59 * 60_000)
    expect((await json(await browser(cookie, 'GET', '/api/me'))).email).toBe(MEMBER)
    env.advance(60_000)
    const me = await json(await browser(cookie, 'GET', '/api/me'))
    expect(me).toMatchObject({ email: BOSS, admin: true })
    expect(me).not.toHaveProperty('impersonator')
    // Stopping clears the leftover claim and records that it had lapsed.
    const stop = await browser(cookie, 'POST', '/api/admin/impersonate/stop')
    expect(stop.status).toBe(200)
    const [entry] = await env.store.listAuditEntries(1)
    expect(entry).toMatchObject({ action: 'impersonation.stop', lapsed: true })
    // The admin's session ends when it always would have: 7 days after signing in.
    const own = setSession(stop)
    env.advance(7 * 24 * 3600_000 - 60 * 60_000 - 1000)
    expect((await browser(own, 'GET', '/api/me')).status).toBe(200)
    env.advance(2000)
    expect((await browser(own, 'GET', '/api/me')).status).toBe(401)
    expect((await browser(cookie, 'GET', '/api/me')).status).toBe(401)
  })

  it('ends at once when the admin is no longer one', async () => {
    const { bossCookie } = await world()
    const { cookie } = await impersonate(bossCookie)
    env.config.adminEmails = [OTHER_ADMIN]
    const me = await json(await browser(cookie, 'GET', '/api/me'))
    expect(me).toMatchObject({ email: BOSS, admin: false })
    expect(me).not.toHaveProperty('impersonator')
  })

  it('sign-out ends both the impersonation and the admin session', async () => {
    const { bossCookie } = await world()
    const { cookie } = await impersonate(bossCookie)
    const out = await browser(cookie, 'POST', '/auth/logout')
    expect(out.status).toBe(200)
    expect(cookiesOf(out)[SESSION]?.raw).toMatch(/Max-Age=0/)
  })

  it('does not happen if it cannot be put on the record', async () => {
    const { bossCookie } = await world()
    vi.spyOn(env.store, 'addAuditEntry').mockRejectedValueOnce(new Error('table down'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await browser(bossCookie, 'POST', '/api/admin/impersonate', { email: MEMBER })
    error.mockRestore()
    expect(res.status).toBe(500)
    expect(cookiesOf(res)[SESSION]).toBeUndefined()
  })
})

const page = [file('index.html', '<h1>hi</h1>')]

/** Deploy `name` live with the given key; its version id. */
async function deploy(key: string, name: string, extra = {}): Promise<string> {
  const res = await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
    manifest: { files: page.map(f => f.meta) },
    ...extra,
  })
  const body = await json(res)
  if (body.status !== 'upload') return body.versionId
  await upload(env, body.uploads, page)
  await api(env, key, 'POST', `/api/sites/${name}/deploys/${body.versionId}/finalize`)
  return body.versionId
}

/**
 * The audit log's site entries as [action, change, actor, target, owner], sorted: the test clock
 * stands still, so entries share a time and their ids don't order them.
 */
async function siteAudit() {
  const entries = await env.store.listAuditEntries(100)
  return entries
    .filter(e => e.action === 'site.change' || e.action === 'site.open')
    .map(e => [e.action, e.change ?? null, e.actor, e.target, e.owner])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
}

describe("administering other people's sites", () => {
  it('an admin session reads, changes and deletes a site only its owner sees; each change on the record', async () => {
    const { bossCookie, member } = await world()
    const first = await deploy(member.key, 'secret')
    await deploy(member.key, 'secret')
    const detail = await browser(bossCookie, 'GET', '/api/sites/secret')
    expect(detail.status).toBe(200)
    expect(await json(detail)).toMatchObject({ name: 'secret', owner: MEMBER, access: 'only_me' })
    expect(
      (await browser(bossCookie, 'GET', `/api/sites/secret/versions/${first}/files`)).status
    ).toBe(200)
    // Reading is not audited.
    expect(await siteAudit()).toEqual([])

    const steps: [string, string, unknown?][] = [
      ['PATCH', '/api/sites/secret', { access: 'members' }],
      ['POST', '/api/sites/secret/archive'],
      ['POST', '/api/sites/secret/unarchive'],
      ['POST', '/api/sites/secret/current', { versionId: first }],
      ['POST', '/api/sites/secret/share'],
      ['DELETE', '/api/sites/secret/share'],
    ]
    for (const [method, path, body] of steps) {
      const res = await browser(bossCookie, method, path, body)
      expect({ method, path, ok: res.ok }).toEqual({ method, path, ok: true })
    }
    const site = await env.store.findSite('secret')
    expect(site).toMatchObject({ visibility: 'private', archived: false, currentVersionId: first })
    expect(site?.restricted).toBe(false)

    expect((await browser(bossCookie, 'DELETE', '/api/sites/secret')).status).toBe(204)
    expect(await env.store.findSite('secret')).toBeNull()

    const expected = [
      ['site.visibility'],
      ['site.audience'],
      ['site.archive'],
      ['site.archive'],
      ['site.rollback'],
      ['share.create'],
      ['share.revoke'],
    ]
      .map(([change]) => ['site.change', change, BOSS, 'secret', MEMBER])
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
    expect(await siteAudit()).toEqual(expected)
    // The delete is on the record once, as every delete is (deletion.ts), with the site's id.
    const deletes = (await env.store.listAuditEntries(100)).filter(e => e.action === 'site.delete')
    expect(deletes).toMatchObject([
      { actor: BOSS, target: 'secret', owner: MEMBER, siteId: site?.id, change: 'soft' },
    ])
  })

  it('an admin key reads any site but changes none of them', async () => {
    const { boss, member } = await world()
    const version = await deploy(member.key, 'secret')
    expect((await api(env, boss.key, 'GET', '/api/sites/secret')).status).toBe(200)
    expect(
      (await api(env, boss.key, 'GET', `/api/sites/secret/versions/${version}/files`)).status
    ).toBe(200)
    for (const [method, path, body] of [
      ['PATCH', '/api/sites/secret', { access: 'public' }],
      ['POST', '/api/sites/secret/archive'],
      ['POST', '/api/sites/secret/share'],
      ['DELETE', '/api/sites/secret'],
    ] as [string, string, unknown?][]) {
      const res = await api(env, boss.key, method, path, body)
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 })
    }
    expect(await env.store.findSite('secret')).toMatchObject({ archived: false })
    expect(await siteAudit()).toEqual([])
  })

  it("nobody publishes in the owner's name, admin or not", async () => {
    const { bossCookie, boss, member } = await world()
    await deploy(member.key, 'secret')
    const res = await api(env, boss.key, 'POST', '/api/sites/secret/deploys', {
      manifest: { files: page.map(f => f.meta) },
    })
    expect(res.status).toBe(409)
    const session = await browser(bossCookie, 'POST', '/api/sites/secret/deploys', {
      manifest: { files: page.map(f => f.meta) },
    })
    expect(session.status).toBe(409)
  })

  it("impersonating gives only the user's rights", async () => {
    const { bossCookie } = await world()
    const third = await createUser(env, 'third@example.test')
    await deploy(third.key, 'theirs')
    const { cookie } = await impersonate(bossCookie)
    expect((await browser(cookie, 'GET', '/api/sites/theirs')).status).toBe(404)
    expect((await browser(cookie, 'POST', '/api/sites/theirs/archive')).status).toBe(404)
  })

  it("an admin deletes anyone's comment, on the record", async () => {
    const { bossCookie, member } = await world()
    await deploy(member.key, 'secret', { access: 'members' })
    const posted = await json(
      await api(env, member.key, 'POST', '/api/sites/secret/comments', { body: 'mine' })
    )
    const list = await json(await browser(bossCookie, 'GET', '/api/sites/secret/comments'))
    expect(list.comments[0].canDelete).toBe(true)
    const res = await browser(bossCookie, 'DELETE', `/api/sites/secret/comments/${posted.id}`)
    expect(res.status).toBe(204)
    expect(await siteAudit()).toEqual([['site.change', 'comment.delete', BOSS, 'secret', MEMBER]])
  })

  it('/auth/login hands an admin a pass to a restricted site, on the record; never for a site they could open anyway', async () => {
    const { bossCookie, member } = await world()
    await deploy(member.key, 'secret')
    await deploy(member.key, 'open', { access: 'members' })
    const login = (ret: string) =>
      browser(bossCookie, 'GET', `/auth/login?return=${encodeURIComponent(ret)}`, undefined, null)
    const to = new URL((await login('https://secret.fling.test/')).headers.get('location') ?? '')
    expect(`${to.origin}${to.pathname}`).toBe('https://secret.fling.test/_fling-pass')
    expect(await siteAudit()).toEqual([['site.open', null, BOSS, 'secret', MEMBER]])
    expect((await login('https://open.fling.test/')).headers.get('location')).toBe(
      'https://open.fling.test/'
    )
    expect(await siteAudit()).toHaveLength(1)
  })
})

describe("ending someone's access", () => {
  const endAccess = (cookie: string, email = MEMBER) =>
    browser(cookie, 'POST', `/api/admin/users/${encodeURIComponent(email)}/end-access`)

  it('ends their sessions, API keys, app connections and site cookies; keeps their sites', async () => {
    const { bossCookie, member } = await world()
    const app = await connect(env, MEMBER)
    const memberCookie = cookieOf(member.session)
    expect((await api(env, member.key, 'GET', '/api/me')).status).toBe(200)
    expect((await rpc(env, app.accessToken, 'tools/list')).status).toBe(200)

    env.advance(60_000)
    const res = await endAccess(bossCookie, MEMBER.toUpperCase())
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({
      email: MEMBER,
      endedAt: '2026-01-01T00:01:00.000Z',
      keys: 2,
      connections: 1,
    })

    expect((await api(env, member.key, 'GET', '/api/me')).status).toBe(401)
    expect((await browser(memberCookie, 'GET', '/api/me')).status).toBe(401)
    expect((await rpc(env, app.accessToken, 'tools/list')).status).toBe(401)
    const refresh = await token(env, {
      grant_type: 'refresh_token',
      refresh_token: app.refreshToken,
      client_id: app.clientId,
    })
    expect([refresh.status, (await json(refresh)).error]).toEqual([400, 'invalid_grant'])
    expect(await env.store.listApiKeys(MEMBER)).toEqual([])
    expect(await env.store.listGrants(MEMBER)).toEqual([])
    // Their site cookies: on the revocation list from now.
    const mac = revocationMac(MEMBER, env.config.secrets.siteHmacKey)
    expect(await env.routeTable.get(revokedKvsKey(mac))).toBeTruthy()
    // Their sites stay, and so does their account.
    expect(await env.store.findSite('member-site')).not.toBeNull()
    expect(await env.store.getUser(MEMBER)).not.toBeNull()

    const [entry] = await env.store.listAuditEntries(1)
    expect(entry).toMatchObject({ action: 'access.end', actor: BOSS, target: MEMBER })

    // Denied: though the email policy admits them, nothing they hold or get later works, and the
    // users list says so.
    env.advance(1000)
    const later = await createUser(env, MEMBER)
    expect((await api(env, later.key, 'GET', '/api/me')).status).toBe(401)
    expect((await browser(cookieOf(later.session), 'GET', '/api/me')).status).toBe(401)
    const list = await json(await browser(bossCookie, 'GET', '/api/admin/users'))
    const denied = (email: string) =>
      list.users.find((u: { email: string }) => u.email === email)?.denied
    expect([denied(MEMBER), denied(OTHER_ADMIN)]).toEqual([true, false])
  })

  it('restoring lets them sign in afresh; what was ended stays ended', async () => {
    const { bossCookie, member } = await world()
    await endAccess(bossCookie)
    env.advance(1000)
    const restore = await browser(bossCookie, 'POST', `/api/admin/users/${MEMBER}/restore-access`)
    expect(restore.status).toBe(204)
    expect((await api(env, member.key, 'GET', '/api/me')).status).toBe(401)
    expect((await browser(cookieOf(member.session), 'GET', '/api/me')).status).toBe(401)
    env.advance(1000)
    const again = await createUser(env, MEMBER)
    expect((await api(env, again.key, 'GET', '/api/me')).status).toBe(200)
    expect((await browser(cookieOf(again.session), 'GET', '/api/me')).status).toBe(200)
    const users = await json(await browser(bossCookie, 'GET', '/api/admin/users'))
    expect(users.users.find((u: { email: string }) => u.email === MEMBER).denied).toBe(false)
    expect((await env.store.listAuditEntries(2)).map(e => e.action).sort()).toEqual([
      'access.end',
      'access.restore',
    ])
    // Nothing to restore now; and only from an admin's browser session.
    const twice = await browser(bossCookie, 'POST', `/api/admin/users/${MEMBER}/restore-access`)
    expect([twice.status, (await json(twice)).error.code]).toEqual([409, 'not_denied'])
    const boss = await createUser(env, BOSS)
    const viaKey = await api(env, boss.key, 'POST', `/api/admin/users/${MEMBER}/restore-access`)
    expect(viaKey.status).toBe(403)
  })

  it('denies an admin too, whatever ADMIN_EMAILS says', async () => {
    const { bossCookie, other } = await world()
    expect((await endAccess(bossCookie, OTHER_ADMIN)).status).toBe(200)
    env.advance(1000)
    const later = await createUser(env, OTHER_ADMIN)
    expect((await api(env, later.key, 'GET', '/api/admin/users')).status).toBe(401)
    expect((await api(env, other.key, 'GET', '/api/me')).status).toBe(401)
  })

  it('is on the record before anything changes', async () => {
    const { bossCookie, member } = await world()
    vi.spyOn(env.store, 'addAuditEntry').mockRejectedValueOnce(new Error('table down'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await endAccess(bossCookie)
    error.mockRestore()
    expect(res.status).toBe(500)
    expect((await api(env, member.key, 'GET', '/api/me')).status).toBe(200)
  })

  it("needs an admin's browser session: never a key, an impersonation or a non-admin", async () => {
    const { boss, bossCookie, member } = await world()
    const viaKey = await api(env, boss.key, 'POST', `/api/admin/users/${MEMBER}/end-access`)
    expect([viaKey.status, (await json(viaKey)).error.code]).toEqual([403, 'session_required'])
    const csrf = await browser(
      bossCookie,
      'POST',
      `/api/admin/users/${MEMBER}/end-access`,
      undefined,
      null
    )
    expect(csrf.status).toBe(403)
    const { cookie } = await impersonate(bossCookie)
    expect((await endAccess(cookie, OTHER_ADMIN)).status).toBe(403)
    expect((await endAccess(cookieOf(member.session), BOSS)).status).toBe(404)
    const self = await endAccess(bossCookie, BOSS)
    expect([self.status, (await json(self)).error.code]).toEqual([400, 'end_access_self'])
    expect((await endAccess(bossCookie, 'nobody@example.test')).status).toBe(404)
    expect((await env.store.listAuditEntries(10)).map(e => e.action)).toEqual([
      'impersonation.start',
    ])
    expect((await api(env, member.key, 'GET', '/api/me')).status).toBe(200)
  })
})
