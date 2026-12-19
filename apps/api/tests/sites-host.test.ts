/**
 * The core's sites host (sites-host.ts), as the Node host and the Worker run it: the cookies it
 * reads for the routing decision, and what of a site server's answer reaches the browser.
 */
import { siteKvsKey } from '@fling/shared/route-keys'
import { signSiteCookie } from '@fling/shared/site-cookie'
import { describe, expect, it } from 'vitest'
import { MemoryRouteTable } from '../src/route-table/memory.ts'
import type { SiteServers } from '../src/servers/types.ts'
import { handleSiteRequest, invokeSiteServer, type SitesHostOptions } from '../src/sites-host.ts'

const KEY = 'test-hmac-key'
const NOW_MS = 1_800_000_000_000
const NOW_S = NOW_MS / 1000
const APP = 'https://fling.example.test'

const member = (email: string) => signSiteCookie({ e: email, x: NOW_S + 600 }, KEY)

/** A sites host whose one site, `srv`, is members-level with a server answering `answer`. */
function host(answer: (req: Request) => Response) {
  const routes = new MemoryRouteTable()
  routes.data.set(
    siteKvsKey('srv'),
    JSON.stringify({ id: 'S1', v: 'V1', vis: 'private', spa: false, f: 1 })
  )
  const seen: Request[] = []
  const servers = {
    invoke: async (_site: unknown, _version: unknown, req: Request) => {
      seen.push(req)
      return answer(req)
    },
  } as unknown as SiteServers
  const opts: SitesHostOptions = {
    appOrigin: APP,
    siteScheme: 'https',
    cookieKey: KEY,
    routes,
    page: async () => 'page',
    object: async () => null,
    invoke: (req, decision) =>
      invokeSiteServer({ servers, clock: { now: () => new Date(NOW_MS) } } as never, req, decision),
    now: () => NOW_MS,
  }
  return { seen, fetch: (req: Request) => handleSiteRequest(req, opts) }
}

const viewerOf = (req: Request | undefined) =>
  JSON.parse(req?.headers.get('x-fling-viewer') ?? 'null')

describe('the cookies a request carries', () => {
  it('takes its one fling_site as the viewer', async () => {
    const h = host(() => new Response('ok'))
    const res = await h.fetch(
      new Request('https://srv.fling.example.test/api/x', {
        headers: { cookie: `other=1; fling_site=${member('alice@example.test')}` },
      })
    )
    expect(res.status).toBe(200)
    expect(viewerOf(h.seen[0])).toMatchObject({ email: 'alice@example.test' })
  })

  it('takes none when it carries two fling_site: one may be planted by another site', async () => {
    const h = host(() => new Response('ok'))
    const res = await h.fetch(
      new Request('https://srv.fling.example.test/api/x', {
        headers: {
          cookie: `fling_site=${member('eve@example.test')}; fling_site=${member('alice@example.test')}`,
        },
      })
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toMatch(`${APP}/auth/login?`)
    expect(h.seen).toHaveLength(0)
  })
})

describe("a site server's Set-Cookie", () => {
  it("passes on the server's own host-only cookies, never Fling's or a Domain cookie", async () => {
    const h = host(() => {
      const headers = new Headers()
      for (const c of [
        'theme=dark; Path=/; HttpOnly',
        `fling_site=${member('eve@example.test')}; Domain=fling.example.test; Path=/`,
        'fling_site=; Path=/api; Max-Age=0',
        'fling_pass=x; Path=/',
        '__Host-fling_oauth=x; Path=/; Secure',
        '__Host-fling_session=x; Path=/; Secure',
        'wide=1; Path=/; domain=.fling.example.test',
        'nameless',
      ]) {
        headers.append('set-cookie', c)
      }
      return new Response('ok', { headers })
    })
    const res = await h.fetch(
      new Request('https://srv.fling.example.test/api/x', {
        headers: { cookie: `fling_site=${member('alice@example.test')}` },
      })
    )
    expect(res.status).toBe(200)
    expect(res.headers.getSetCookie()).toEqual(['theme=dark; Path=/; HttpOnly'])
  })
})
