/**
 * The Cloudflare Worker: all of a Fling instance in one Worker.
 *
 * - The app origin (APP_ORIGIN's host): the API core (Hono: /api, /auth, /mcp, /oauth,
 *   /.well-known, /healthz), the signed routes R2Blobs presigns (`PUT /blob-upload/<key>`,
 *   `GET /blob-download/<key>`), and the web UI from Static Assets (index.html for client-side routes; hashed files immutable).
 * - The live rooms (src/live.ts): `GET /api/live?ticket=` WebSocket upgrades on the app origin go
 *   to the site's `LiveRoom` Durable Object, exported from here for the LIVE_ROOMS binding.
 * - The sites host (`*.<SITES_DOMAIN>`): the shared routing decision over the route table and R2
 *   (sites.ts), the views pages' beacons report (counted per isolate, written after the response
 *   at most every FLUSH_INTERVAL_MS, @fling/api/views), and site servers' `/api/*` through the
 *   Worker Loader (src/servers/), whose isolates are handed the `SiteFiles`, `SiteData` and
 *   `ServerTail` entrypoints exported from here.
 * - `scheduled` (the crons in wrangler.jsonc), each a tick of the core's platform runtime
 *   (@fling/api/runtime) inside `ctx.waitUntil`: every minute (`* * * * *`, with mail or webhooks)
 *   the notifications outbox and the webhook deliveries are drained; every 15 minutes
 *   maintenance runs (@fling/api/maintenance: version retention, replaced rendered pages, due
 *   revocations off the edge's revocation list) beside this platform's own work: deleting expired items from D1
 *   (reads already ignore them; that reclaims the space) and, with site servers, folding the past
 *   hours' log pieces into hourly chunks (src/servers/logs.ts).
 *
 * Data migrations are not run here: scripts/migrate.ts runs them from the deploy, through a
 * remote binding to the same D1 database, so the Worker has no admin surface (DEPLOY.md).
 *
 * Config is the env: vars for the instance's values, secrets for SESSION_SECRET, SITE_HMAC_KEY
 * and OIDC_CLIENT_SECRET, read by the same @fling/api/config every platform uses. Deps are built
 * once per isolate (instance.ts).
 */
import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types'
import { isApiPath, MCPB_PATH, uiHeaders } from '@fling/api/app-host'
import { purgeExpiredExtra, runTick, type TickExtra } from '@fling/api/runtime'
import type { Deps } from '@fling/api/types'
import { DOWNLOAD_ROUTE, R2Blobs, UPLOAD_ROUTE } from './blobs/r2.ts'
import type { Env } from './env.ts'
import { instanceOf } from './instance.ts'
import { handleLiveUpgrade, LIVE_PATH } from './live.ts'
import { CachedRouteTable } from './route-table/cached.ts'
import { R2ServerLogs, serverLogsIn } from './servers/logs.ts'
import { CloudflareSiteServers } from './servers/runtime.ts'
import { handleSiteRequest } from './sites.ts'
import { D1Table } from './table/d1.ts'

export { LiveRoom } from './live.ts'
export { ServerTail, SiteData, SiteFiles } from './servers/entrypoints.ts'

/** The every-minute cron: the outboxes' tick (mail, webhooks). Any other cron is maintenance. */
const NOTIFY_CRON = '* * * * *'
/** How long server-log compaction runs on a maintenance cron; the next one carries on. */
const COMPACT_BUDGET_MS = 20_000

/** The maintain tick's folding of server log pieces into hourly chunks. */
function compactExtra(logs: R2ServerLogs): TickExtra {
  return {
    name: 'serverLogs',
    msg: 'server logs compacted',
    failedMsg: 'server log compaction failed',
    run: async deadline => {
      const count = await logs.compact(Math.min(deadline, Date.now() + COMPACT_BUDGET_MS))
      return count ? { count } : null
    },
  }
}

/** The web UI from Static Assets, with the headers the AWS app distribution gives it. */
async function serveUi(
  request: Request,
  env: Env,
  https: boolean,
  embedOrigins: readonly string[]
): Promise<Response> {
  const res = await env.ASSETS.fetch(request as never)
  const path = new URL(request.url).pathname
  // A Worker deployed without the extension would answer with index.html (the SPA's fallback).
  if (path === MCPB_PATH && (res.headers.get('content-type') ?? '').startsWith('text/html')) {
    return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-cache' } })
  }
  const out = new Response(res.body as never, res as never)
  const headers = uiHeaders(path, out.headers.get('content-type') ?? '', https, embedOrigins)
  for (const [name, value] of headers) {
    if (res.ok || !['cache-control', 'content-type', 'content-disposition'].includes(name)) {
      out.headers.set(name, value)
    }
  }
  return out
}

/**
 * A view counted in the isolate's ViewCounter (built once with the deps, so views batch across
 * the isolate's requests), written after the response at most every FLUSH_INTERVAL_MS.
 */
function seenIn(views: NonNullable<Deps['views']>, ctx: ExecutionContext) {
  return (siteId: string) => {
    views.count(siteId)
    ctx.waitUntil(views.flushDue())
  }
}

/** The request's host (port included): in Workers the URL's host is the Host header's. */
function hostOf(request: Request) {
  return new URL(request.url).host.toLowerCase()
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { config, deps, app, appHost } = instanceOf(env)
    const host = hostOf(request)

    if (host === appHost) {
      const path = new URL(request.url).pathname
      if (path.startsWith(`${UPLOAD_ROUTE}/`) && deps.blobs instanceof R2Blobs) {
        return deps.blobs.handleUpload(request)
      }
      if (path.startsWith(`${DOWNLOAD_ROUTE}/`) && deps.blobs instanceof R2Blobs) {
        return deps.blobs.handleDownload(request)
      }
      if (path === LIVE_PATH && config.live) {
        return handleLiveUpgrade(
          request,
          env.LIVE_ROOMS,
          config.secrets.sessionSecret,
          deps.clock.now()
        )
      }
      if (isApiPath(path)) return app.fetch(request, env, ctx as never)
      return serveUi(request, env, config.secureCookies, config.embedOrigins)
    }

    if (host.endsWith(`.${config.sitesDomain}`)) {
      return handleSiteRequest(request, {
        appOrigin: config.appOrigin,
        siteScheme: config.siteScheme,
        cookieKey: config.secrets.siteHmacKey,
        routeTable: deps.routeTable,
        revocations:
          deps.routeTable instanceof CachedRouteTable ? deps.routeTable.cache : deps.routeTable,
        bucket: env.BUCKET,
        assets: env.ASSETS,
        ...(deps.views ? { seen: seenIn(deps.views, ctx) } : {}),
        ...(deps.servers instanceof CloudflareSiteServers
          ? {
              servers: {
                runtime: deps.servers,
                logs: serverLogsIn(env.BUCKET).later(p => ctx.waitUntil(p as never)),
                clock: deps.clock,
              },
            }
          : {}),
      })
    }

    return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const { deps } = instanceOf(env)
    // The runtime logs a failed tick; there is no one else to tell.
    if (controller.cron === NOTIFY_CRON) {
      ctx.waitUntil(runTick(deps, 'notify').catch(() => {}))
      return
    }
    const extras = [
      purgeExpiredExtra(new D1Table(env.DB)),
      ...(deps.serverLogs instanceof R2ServerLogs ? [compactExtra(deps.serverLogs)] : []),
    ]
    ctx.waitUntil(runTick(deps, 'maintain', { extras }).catch(() => {}))
  },
}
