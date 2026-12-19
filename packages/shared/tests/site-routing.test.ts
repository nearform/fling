// The routing decision itself, without a runtime shell. Every shell (edge/ for CloudFront, the
// Cloudflare Worker) gets the full behaviour suite against its own wiring; these pin the
// function's contract: lookups made, decisions returned.
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  MISSING_KEY,
  NOT_FOUND_PAGE,
  PATHS_JSON_PATH,
  pathKvsKey,
  REVIEW_SHELL,
  ROBOTS_TXT,
  revokedKvsKey,
  SITE_HMAC_KVS_KEY,
  SITE_VERSION_PATH,
} from '../src/route-keys.ts'
import {
  revocationMac,
  SITE_COOKIE_TTL_SECONDS,
  signDenyHandoff,
  signPassHandoff,
  signSiteCookie,
  signSiteDenied,
  signSitePass,
  verifySiteCookie,
  verifySiteDenial,
  verifySitePass,
} from '../src/site-cookie.ts'
import {
  normalizeQuery,
  requestCookie,
  routeKeyForHost,
  routeSiteRequest,
  type SiteRequest,
  siteCookieOf,
  siteResponseHeaders,
  validSiteCookie,
  validSiteDenial,
  validSitePass,
} from '../src/site-routing.ts'

const KEY = 'k'.repeat(40)
const NOW = 1_800_000_000
const routes = new Map([
  ['site:pub', JSON.stringify({ id: 'S1', v: 'V1', vis: 'public', spa: false })],
  ['site:priv', JSON.stringify({ id: 'S2', v: 'V2', vis: 'private', spa: true })],
  [`share:${'t'.repeat(20)}`, JSON.stringify({ id: 'S2', v: 'V2', vis: 'private', spa: false })],
  ['site:team', JSON.stringify({ id: 'S5', v: 'V5', vis: 'public', spa: false, p: 1, i: 'R5' })],
  [
    `share:${'u'.repeat(20)}`,
    JSON.stringify({ id: 'S5', v: 'V5', vis: 'public', spa: false, p: 1 }),
  ],
  ['site:teamspa', JSON.stringify({ id: 'S6', v: 'V6', vis: 'public', spa: true, p: 1, i: 'R6' })],
  [pathKvsKey('S5', 'PAY-1'), JSON.stringify({ id: 'P1', v: 'W1', m: 1 })],
  ['site:docs', JSON.stringify({ id: 'S4', v: 'V4', vis: 'public', spa: false, m: 1 })],
  [pathKvsKey('S5', 'my docs'), JSON.stringify({ id: 'P2', v: 'W2' })],
  [pathKvsKey('S6', 'PAY-1'), JSON.stringify({ id: 'P3', v: 'W3' })],
  // A Path's key on a site without `p` is never read.
  [pathKvsKey('S1', 'PAY-1'), JSON.stringify({ id: 'P9', v: 'W9' })],
])
const SHARE = `s--${'t'.repeat(20)}.sites.example.test`
const NOINDEX = { 'x-robots-tag': 'noindex' }
/** A version rewrite's headers: the host's, and the version it serves. */
const served = (v: string) => ({ ...NOINDEX, 'x-fling-version': v })

function ctx(lookups: string[] = [], revocations = new Map<string, string>()) {
  return {
    appOrigin: 'https://app.example.test',
    siteScheme: 'https',
    nowSeconds: NOW,
    getRoute: async (key: string) => {
      lookups.push(key)
      return routes.get(key) ?? null
    },
    getCookieKey: async () => {
      lookups.push(SITE_HMAC_KVS_KEY)
      return KEY
    },
    getRevocation: async (key: string) => {
      lookups.push(key)
      return revocations.get(key) ?? null
    },
    hmac: (key: string, data: string) => createHmac('sha256', key).update(data).digest('base64url'),
  }
}

const req = (over: Partial<SiteRequest>): SiteRequest => ({
  method: 'GET',
  host: 'pub.sites.example.test',
  uri: '/',
  query: '',
  cookie: null,
  pass: null,
  ...over,
})

describe('routeSiteRequest', () => {
  it('serves the 404 page and the review shell on any host without a lookup', async () => {
    for (const uri of [NOT_FOUND_PAGE, REVIEW_SHELL]) {
      for (const host of ['priv.sites.example.test', 'nope.sites.example.test', '']) {
        const lookups: string[] = []
        expect(await routeSiteRequest(req({ host, uri }), ctx(lookups))).toEqual({
          action: 'rewrite',
          uri,
          headers: NOINDEX,
        })
        expect(lookups).toEqual([])
      }
    }
  })

  it('rewrites a public site to its object key', async () => {
    expect(await routeSiteRequest(req({ uri: '/a/' }), ctx())).toEqual({
      action: 'rewrite',
      uri: '/sites/S1/V1/a/index.html',
      headers: served('V1'),
    })
  })

  it('sends a private site without a cookie to sign in, without reading the cookie key', async () => {
    const lookups: string[] = []
    const d = await routeSiteRequest(
      req({ host: 'priv.sites.example.test', uri: '/x', query: '?q=1' }),
      ctx(lookups)
    )
    expect(d).toEqual({
      action: 'respond',
      status: 302,
      statusDescription: 'Found',
      headers: {
        location: `https://app.example.test/auth/login?return=${encodeURIComponent('https://priv.sites.example.test/x?q=1')}`,
        'cache-control': 'no-store',
        ...NOINDEX,
      },
    })
    expect(lookups).toEqual(['site:priv'])
  })

  it('serves a private SPA with a valid cookie', async () => {
    const cookie = signSiteCookie({ e: 'a@example.test', x: NOW + 1 }, KEY)
    expect(
      await routeSiteRequest(req({ host: 'priv.sites.example.test', uri: '/u/1', cookie }), ctx())
    ).toEqual({
      action: 'rewrite',
      uri: '/sites/S2/V2/index.html',
      headers: served('V2'),
      private: true,
    })
  })

  it("sends a guest's cookie on a members-level site through the site pass, and serves them public ones", async () => {
    const cookie = signSiteCookie({ e: 'g@outside.test', x: NOW + 1, g: 1 }, KEY)
    const host = 'priv.sites.example.test'
    // No pass: to sign in, where the app refreshes the cookie and asks policy.
    expect(await routeSiteRequest(req({ host, uri: '/u/1', cookie }), ctx())).toEqual({
      action: 'respond',
      status: 302,
      statusDescription: 'Found',
      headers: {
        location: `https://app.example.test/auth/login?return=${encodeURIComponent(`https://${host}/u/1`)}`,
        'cache-control': 'no-store',
        ...NOINDEX,
      },
    })
    // The app's refusal: the site answers as a missing one while it lasts.
    const denied = signSiteDenied({ s: 'S2', x: NOW + 1 }, KEY)
    expect(await routeSiteRequest(req({ host, uri: '/u/1', cookie, pass: denied }), ctx())).toEqual(
      { action: 'rewrite', uri: MISSING_KEY, headers: NOINDEX }
    )
    // The handoff path takes the deny handoff, as on a restricted site.
    const handoff = signDenyHandoff({ s: 'S2', x: NOW + 1 }, KEY)
    const taken = await routeSiteRequest(
      req({ host, uri: '/_fling-pass', query: `?t=${handoff}&r=%2Fu%2F1`, cookie }),
      ctx()
    )
    expect(taken.action === 'respond' && taken.cookies?.fling_pass).toBeTruthy()
    // A member's cookie needs no pass.
    const member = signSiteCookie({ e: 'a@example.test', x: NOW + 1 }, KEY)
    expect((await routeSiteRequest(req({ host, uri: '/', cookie: member }), ctx())).action).toBe(
      'rewrite'
    )
    expect(
      await routeSiteRequest(req({ host: 'pub.sites.example.test', uri: '/', cookie }), ctx())
    ).toEqual({ action: 'rewrite', uri: '/sites/S1/V1/index.html', headers: served('V1') })
    expect(validSiteCookie(cookie, KEY, NOW, ctx().hmac)).toBe(true)
    expect(siteCookieOf(cookie, KEY, NOW, ctx().hmac)).toBe('guest')
  })

  it("sends a member's cookie issued before a revocation of their email to sign in", async () => {
    const host = 'priv.sites.example.test'
    const email = 'm@outside.test'
    const listKey = revokedKvsKey(revocationMac(email, KEY))
    const issuedAt = (at: number) =>
      signSiteCookie({ e: email, x: at + SITE_COOKIE_TTL_SECONDS }, KEY)
    // Revoked a minute ago: the list holds the expiry a cookie issued then has.
    const revoked = new Map([[listKey, String(NOW - 60 + SITE_COOKIE_TTL_SECONDS)]])
    const toSignIn = {
      action: 'respond',
      status: 302,
      statusDescription: 'Found',
      headers: {
        location: `https://app.example.test/auth/login?return=${encodeURIComponent(`https://${host}/`)}`,
        'cache-control': 'no-store',
        ...NOINDEX,
      },
    }
    const lookups: string[] = []
    expect(
      await routeSiteRequest(req({ host, cookie: issuedAt(NOW - 120) }), ctx(lookups, revoked))
    ).toEqual(toSignIn)
    expect(lookups).toEqual(['site:priv', SITE_HMAC_KVS_KEY, listKey])
    // Issued in the same second as the revocation: stopped too. A second later (a fresh sign-in):
    // served.
    expect(
      (await routeSiteRequest(req({ host, cookie: issuedAt(NOW - 60) }), ctx([], revoked))).action
    ).toBe('respond')
    const d = await routeSiteRequest(req({ host, cookie: issuedAt(NOW - 59) }), ctx([], revoked))
    expect(d.action).toBe('rewrite')
    // Someone else's revocation stops no one but them.
    const other = signSiteCookie({ e: 'a@example.test', x: NOW + 1 }, KEY)
    expect((await routeSiteRequest(req({ host, cookie: other }), ctx([], revoked))).action).toBe(
      'rewrite'
    )
    // A public site reads no revocation.
    const pub: string[] = []
    await routeSiteRequest(
      req({ host: 'pub.sites.example.test', cookie: issuedAt(NOW - 120) }),
      ctx(pub, revoked)
    )
    expect(pub).toEqual(['site:pub'])
  })

  it('rewrites unknown hosts to the missing key without a lookup for malformed labels', async () => {
    const lookups: string[] = []
    expect(await routeSiteRequest(req({ host: 'a--b.sites.example.test' }), ctx(lookups))).toEqual({
      action: 'rewrite',
      uri: MISSING_KEY,
      headers: NOINDEX,
    })
    expect(lookups).toEqual([])
  })

  it('answers 405 to anything but GET and HEAD', async () => {
    const d = await routeSiteRequest(req({ method: 'PUT' }), ctx())
    expect(d).toMatchObject({ action: 'respond', status: 405, headers: { allow: 'GET, HEAD' } })
  })
})

describe('the version a host serves', () => {
  const VERSION = 'x-fling-version'

  it('answers /_fling-version with the version, uncached, once the access checks pass', async () => {
    const cookie = signSiteCookie({ e: 'a@example.test', x: NOW + 1 }, KEY)
    for (const [r, v] of [
      [req({ uri: SITE_VERSION_PATH }), 'V1'],
      [req({ uri: SITE_VERSION_PATH, method: 'HEAD' }), 'V1'],
      [req({ host: 'priv.sites.example.test', uri: SITE_VERSION_PATH, cookie }), 'V2'],
      [req({ host: SHARE, uri: SITE_VERSION_PATH }), 'V2'],
    ] as const) {
      expect(await routeSiteRequest(r, ctx())).toMatchObject({
        action: 'respond',
        status: 204,
        headers: { [VERSION]: v, 'cache-control': 'no-store', ...NOINDEX },
      })
    }
    // A private site without a cookie: to sign in, as for its pages.
    const held = await routeSiteRequest(
      req({ host: 'priv.sites.example.test', uri: SITE_VERSION_PATH }),
      ctx()
    )
    expect(held).toMatchObject({ action: 'respond', status: 302 })
    expect(held.headers[VERSION]).toBeUndefined()
  })

  it('says the version on every rewrite to it, a file the version lacks included', async () => {
    for (const uri of ['/', '/a.html', '/no/such/file.css']) {
      const d = await routeSiteRequest(req({ uri }), ctx())
      expect(d).toMatchObject({ action: 'rewrite', headers: { [VERSION]: 'V1' } })
    }
  })

  it('says no version where none is served: unknown hosts, Fling pages, redirects, 405', async () => {
    for (const r of [
      req({ host: 'nope.sites.example.test' }),
      req({ host: 'a--b.sites.example.test', uri: SITE_VERSION_PATH }),
      req({ uri: '/.env' }),
      req({ uri: NOT_FOUND_PAGE }),
      req({ uri: REVIEW_SHELL }),
      req({ uri: '/robots.txt' }),
      req({ uri: '/docs' }),
      req({ method: 'POST' }),
    ]) {
      expect((await routeSiteRequest(r, ctx())).headers[VERSION]).toBeUndefined()
    }
  })
})

describe('Paths', () => {
  const TEAM = 'team.sites.example.test'
  const at = (uri: string, host = TEAM) => routeSiteRequest(req({ host, uri }), ctx())

  it("serves a Path's files from its own version, saying that version", async () => {
    expect(await at('/PAY-1/')).toEqual({
      action: 'rewrite',
      uri: '/sites/P1/W1/index.html',
      headers: served('W1'),
    })
    expect(await at('/PAY-1/plan/notes.css')).toMatchObject({ uri: '/sites/P1/W1/plan/notes.css' })
    expect(await at('/PAY-1/plan/')).toMatchObject({ uri: '/sites/P1/W1/plan/index.html' })
  })

  it('matches the folder decoded, and passes the rest on as received', async () => {
    expect(await at('/PAY%2D1/a%20b.html')).toMatchObject({ uri: '/sites/P1/W1/a%20b.html' })
    expect(await at('/my%20docs/')).toMatchObject({ uri: '/sites/P2/W2/index.html' })
    expect(await at('/%E0%A4%A/x.html')).toEqual({
      action: 'rewrite',
      uri: MISSING_KEY,
      headers: NOINDEX,
    })
  })

  it('adds the slash to a Path and its extensionless folders', async () => {
    for (const uri of ['/PAY-1', '/PAY-1/plan']) {
      expect(await at(uri)).toMatchObject({ status: 301, headers: { location: `${uri}/` } })
    }
  })

  it("serves the site's own files outside its Paths", async () => {
    expect(await at('/other/a.html')).toMatchObject({ uri: '/sites/S5/V5/other/a.html' })
    expect(await at('/style.css')).toMatchObject({ uri: '/sites/S5/V5/style.css' })
  })

  it("looks up only the request's first folder, and only on a site with Paths", async () => {
    const lookups: string[] = []
    await routeSiteRequest(req({ host: TEAM, uri: '/PAY-1/a/b.html' }), ctx(lookups))
    expect(lookups).toEqual(['site:team', pathKvsKey('S5', 'PAY-1')])
    const none: string[] = []
    await routeSiteRequest(req({ uri: '/PAY-1/a.html' }), ctx(none))
    expect(none).toEqual(['site:pub'])
    const file: string[] = []
    await routeSiteRequest(req({ host: TEAM, uri: '/app.js' }), ctx(file))
    expect(file).toEqual(['site:team'])
  })

  it('serves Paths on a share host of the site', async () => {
    const share = `s--${'u'.repeat(20)}.sites.example.test`
    expect(await at('/PAY-1/', share)).toMatchObject({ uri: '/sites/P1/W1/index.html' })
  })

  it("serves the rendered home page and Paths listing in place of the version's own", async () => {
    for (const uri of ['/', '/index.html']) {
      expect(await at(uri)).toEqual({
        action: 'rewrite',
        uri: '/sites/S5/_rendered/R5.html',
        headers: served('V5'),
      })
    }
    expect(await at(PATHS_JSON_PATH)).toMatchObject({ uri: '/sites/S5/_rendered/R5.json' })
    // Without a rendered page, the version's own.
    const share = `s--${'u'.repeat(20)}.sites.example.test`
    expect(await at('/', share)).toMatchObject({ uri: '/sites/S5/V5/index.html' })
    expect(await at(PATHS_JSON_PATH, share)).toMatchObject({
      uri: `/sites/S5/V5${PATHS_JSON_PATH}`,
    })
  })

  it('falls back to the rendered home page on an SPA, and serves its Paths first', async () => {
    const host = 'teamspa.sites.example.test'
    expect(await at('/some/route', host)).toMatchObject({ uri: '/sites/S6/_rendered/R6.html' })
    expect(await at('/PAY-1/', host)).toMatchObject({ uri: '/sites/P3/W3/index.html' })
  })
})

describe('Markdown', () => {
  const at = (uri: string, host = 'docs.sites.example.test', query = '') =>
    routeSiteRequest(req({ host, uri, query }), ctx())

  it('serves a Markdown file as its rendered page, and the source with ?raw=1', async () => {
    expect(await at('/plan.md')).toEqual({
      action: 'rewrite',
      uri: '/sites/S4/V4/.rendered/plan.md.html',
      headers: served('V4'),
    })
    expect(await at('/a/Notes.MARKDOWN')).toMatchObject({
      uri: '/sites/S4/V4/.rendered/a/Notes.MARKDOWN.html',
    })
    expect(await at('/plan.md', undefined, '?raw=1')).toMatchObject({ uri: '/sites/S4/V4/plan.md' })
  })

  it('serves the source where the version has no rendered pages', async () => {
    expect(await at('/plan.md', 'pub.sites.example.test')).toMatchObject({
      uri: '/sites/S1/V1/plan.md',
    })
  })

  it("renders a Path's Markdown by the Path's own version", async () => {
    expect(await at('/PAY-1/plan.md', 'team.sites.example.test')).toMatchObject({
      uri: '/sites/P1/W1/.rendered/plan.md.html',
    })
  })
})

describe('indexing', () => {
  it("answers /robots.txt with Fling's on every host, before any lookup", async () => {
    for (const host of ['pub.sites.example.test', SHARE, 'nope.sites.example.test', '']) {
      const lookups: string[] = []
      const d = await routeSiteRequest(req({ host, uri: '/robots.txt' }), ctx(lookups))
      expect(d).toMatchObject({ action: 'rewrite', uri: ROBOTS_TXT, headers: NOINDEX })
      expect(lookups).toEqual([])
    }
    const head = await routeSiteRequest(req({ method: 'HEAD', uri: '/robots.txt' }), ctx())
    expect(head).toMatchObject({ action: 'rewrite', uri: ROBOTS_TXT })
    // only the root's: elsewhere it is the site's own file
    expect(await routeSiteRequest(req({ uri: '/a/robots.txt' }), ctx())).toMatchObject({
      uri: '/sites/S1/V1/a/robots.txt',
    })
  })

  it('says noindex on every decision, on every host', async () => {
    for (const r of [
      req({}),
      req({ uri: '/docs' }),
      req({ method: 'POST' }),
      req({ host: 'priv.sites.example.test' }),
      req({ host: SHARE }),
      req({ host: 'a--b.sites.example.test' }),
      req({ uri: NOT_FOUND_PAGE }),
    ]) {
      expect((await routeSiteRequest(r, ctx())).headers).toMatchObject(NOINDEX)
    }
  })
})

describe('the referrer policy', () => {
  const NO_REFERRER = { 'referrer-policy': 'no-referrer' }

  it('says no-referrer on every decision for a share host: rewrites and answers alike', async () => {
    const decisions = await Promise.all(
      [
        req({ host: SHARE, uri: '/a.html' }),
        req({ host: SHARE.toUpperCase(), uri: '/' }),
        req({ host: `${SHARE}:8443`, uri: '/missing/' }),
        req({ host: SHARE, uri: NOT_FOUND_PAGE }),
        req({ host: SHARE, uri: REVIEW_SHELL }),
        req({ host: SHARE, uri: '/.env' }),
        req({ host: `s--${'z'.repeat(20)}.sites.example.test` }), // unknown or revoked
        req({ host: SHARE, uri: '/docs' }), // 301
        req({ host: SHARE, method: 'POST' }), // 405
      ].map(r => routeSiteRequest(r, ctx()))
    )
    expect(decisions.map(d => (d.action === 'respond' ? d.status : d.action))).toEqual([
      'rewrite',
      'rewrite',
      'rewrite',
      'rewrite',
      'rewrite',
      'rewrite',
      'rewrite',
      301,
      405,
    ])
    for (const d of decisions) expect(d.headers).toMatchObject(NO_REFERRER)
  })

  it('leaves site-name hosts and other hosts the browser default', async () => {
    for (const r of [
      req({}),
      req({ uri: '/docs' }),
      req({ method: 'POST' }),
      req({ host: 'priv.sites.example.test' }),
      req({ uri: REVIEW_SHELL }),
      req({ host: 'a--b.sites.example.test' }),
      req({ host: '' }),
    ]) {
      const d = await routeSiteRequest(r, ctx())
      expect(d.headers['referrer-policy']).toBeUndefined()
    }
    expect(siteResponseHeaders('pub.sites.example.test')).toEqual(NOINDEX)
    expect(siteResponseHeaders(SHARE)).toEqual({ ...NOINDEX, ...NO_REFERRER })
  })
})

describe('signed token kinds', () => {
  const hmac = ctx().hmac
  const x = NOW + 60
  const tokens: Record<string, string> = {
    site: signSiteCookie({ e: 'a@example.test', x }, KEY),
    pass: signSitePass({ s: 'S2', e: 'a@example.test', x }, KEY),
    handoff: signPassHandoff({ s: 'S2', e: 'a@example.test', x }, KEY),
    deny: signDenyHandoff({ s: 'S2', x }, KEY),
    denied: signSiteDenied({ s: 'S2', x }, KEY),
  }
  // What each check accepts, at the edge (site-routing.ts) and in Node (site-cookie.ts).
  const checks: Record<string, (t: string) => boolean> = {
    site: t => validSiteCookie(t, KEY, NOW, hmac) && verifySiteCookie(t, KEY, NOW) !== null,
    pass: t =>
      validSitePass(t, KEY, 'pass', 'S2', NOW, hmac) !== null &&
      verifySitePass(t, KEY, 'pass', NOW) !== null,
    handoff: t =>
      validSitePass(t, KEY, 'handoff', 'S2', NOW, hmac) !== null &&
      verifySitePass(t, KEY, 'handoff', NOW) !== null,
    deny: t =>
      validSiteDenial(t, KEY, 'deny', 'S2', NOW, hmac) &&
      verifySiteDenial(t, KEY, 'deny', NOW) !== null,
    denied: t =>
      validSiteDenial(t, KEY, 'denied', 'S2', NOW, hmac) &&
      verifySiteDenial(t, KEY, 'denied', NOW) !== null,
  }
  const either: Record<string, (t: string) => boolean> = {
    site: t => validSiteCookie(t, KEY, NOW, hmac) || verifySiteCookie(t, KEY, NOW) !== null,
    pass: t =>
      validSitePass(t, KEY, 'pass', 'S2', NOW, hmac) !== null ||
      verifySitePass(t, KEY, 'pass', NOW) !== null,
    handoff: t =>
      validSitePass(t, KEY, 'handoff', 'S2', NOW, hmac) !== null ||
      verifySitePass(t, KEY, 'handoff', NOW) !== null,
    deny: t =>
      validSiteDenial(t, KEY, 'deny', 'S2', NOW, hmac) ||
      verifySiteDenial(t, KEY, 'deny', NOW) !== null,
    denied: t =>
      validSiteDenial(t, KEY, 'denied', 'S2', NOW, hmac) ||
      verifySiteDenial(t, KEY, 'denied', NOW) !== null,
  }

  it('each check takes its own kind, at the edge and in Node alike', () => {
    for (const kind of Object.keys(tokens)) {
      expect({ kind, ok: checks[kind]?.(tokens[kind] as string) }).toEqual({ kind, ok: true })
    }
  })

  it('no check takes any other kind', () => {
    for (const [kind, token] of Object.entries(tokens)) {
      for (const [check, ok] of Object.entries(either)) {
        if (check !== kind)
          expect({ kind, check, ok: ok(token) }).toEqual({ kind, check, ok: false })
      }
    }
  })

  it('a refusal holds no email', () => {
    const body = (tokens.deny as string).split('.')[0] as string
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({ k: 'deny', s: 'S2', x })
  })
})

describe('routeKeyForHost', () => {
  it('maps the first label, ignoring case and port', () => {
    expect(routeKeyForHost('My-App.sites.example.test:8787')).toEqual({
      key: 'site:my-app',
      share: false,
    })
    expect(routeKeyForHost(`s--${'a'.repeat(20)}.x`)).toEqual({
      key: `share:${'a'.repeat(20)}`,
      share: true,
    })
    expect(routeKeyForHost('www.x')).toBeNull()
  })
})

describe('normalizeQuery', () => {
  it('repeats the query as the CloudFront Function does', () => {
    expect(normalizeQuery('')).toBe('')
    expect(normalizeQuery('?')).toBe('')
    expect(normalizeQuery('a=1&b&c=%20')).toBe('?a=1&b=&c=%20')
  })
})

describe('requestCookie', () => {
  it("takes a cookie's one value, and none when the header carries it more than once", () => {
    expect(requestCookie('a=1; fling_site=v.m; b=2', 'fling_site')).toBe('v.m')
    expect(requestCookie('fling_site=', 'fling_site')).toBe('')
    expect(requestCookie('fling_sites=x; xfling_site=y', 'fling_site')).toBeNull()
    expect(requestCookie(null, 'fling_site')).toBeNull()
    expect(requestCookie('fling_site=planted; fling_site=mine', 'fling_site')).toBeNull()
    expect(requestCookie('fling_pass=a;fling_pass=a', 'fling_pass')).toBeNull()
  })
})
