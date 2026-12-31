import type { IdentityProvider } from './auth/identity.ts'
import type { SessionClaims } from './auth/session.ts'
import type { Blobs } from './blobs/types.ts'
import type { Config } from './config.ts'
import type { DocLog } from './doc-log/types.ts'
import type { LiveHub } from './live.ts'
import type { Mailer } from './mail/types.ts'
import type { RouteTable } from './route-table/types.ts'
import type { ServerLogs, SiteServers } from './servers/types.ts'
import type { SlackClient } from './slack/client.ts'
import type { Store, User } from './store/types.ts'
import type { Table } from './table/types.ts'
import type { ViewCounter } from './views.ts'

export interface Clock {
  now(): Date
}

export interface Deps {
  config: Config
  store: Store
  blobs: Blobs
  routeTable: RouteTable
  /**
   * The docs' logs (doc-log/types.ts): where a site's suggested edits are kept. Every platform's is
   * the one Table adapter (`TableDocLog`) over its Table.
   */
  docLog: DocLog
  clock: Clock
  /**
   * The instance's sign-in providers (generic OIDC, from config), in the order the login page
   * offers them; empty or absent → none (dev-login only).
   */
  identities?: IdentityProvider[]
  /**
   * The live rooms' hub (live.ts): what the core publishes to a site's room through. Absent: an
   * instance without live rooms, where publishing does nothing.
   */
  live?: LiveHub
  /**
   * The provider email goes out through (mail/types.ts), when the instance has a mail driver
   * (`config.mail`). Absent: no email channel.
   */
  mailer?: Mailer
  /**
   * Runs site servers (servers/types.ts): the platform's adapter. Absent, or with `SERVERS=off`,
   * the instance runs none (the `servers` capability is off).
   */
  servers?: SiteServers
  /** Site servers' logs (servers/types.ts); with servers on, buildDeps keeps them in memory by default. */
  serverLogs?: ServerLogs
  /**
   * How site servers reach site data and site files (servers/data-route.ts), where the platform
   * gives them a way in. Absent: none, and the `siteData` and `siteFiles` capabilities are off.
   */
  serverData?: ServerDataWay
  /**
   * Where the views a page's beacon reports are counted (views.ts), held in memory and written in
   * batches; one per runtime instance. Absent: SITE_VIEW_COUNTS is off.
   */
  views?: ViewCounter
  /**
   * The instance's Slack app (slack/client.ts), when it has one (`slackUnfurls`): previews for
   * links posted in its workspace. Absent: no Slack app, and no events route.
   */
  slack?: SlackClient
  /**
   * How webhooks are sent (webhooks/drain.ts); default: global fetch. The Node platforms pass one
   * that refuses to connect to private and metadata addresses (platforms/node `webhookFetchFor`).
   */
  webhookFetch?: typeof fetch
  /** outbound fetch (OAuth Client ID Metadata Documents); defaults to global fetch */
  fetch?: typeof fetch
  /**
   * Remote MCP: wait until a new site / share link is routed by the edge (`url` with the served
   * version's `paths`). Default: poll for up to READY_TIMEOUT_LAMBDA_MS, skipped by FLING_NO_WAIT
   * and in tests.
   */
  waitReady?: (url: string, paths: readonly string[]) => Promise<{ ready: boolean }>
}

/** A platform's way in for site servers to site data and site files (`Deps.serverData`). */
export interface ServerDataWay {
  /** the instance's Table, where site data and the site files' usage are kept */
  table: Table
  /**
   * The origin a server reaches the site-data route on over HTTP, with its per-site token
   * (`FLING_DATA_URL`, `FLING_DATA_TOKEN`: AWS with egress open, the Node runtimes). Absent: the
   * platform hands each server the handler itself, bound to its site (Cloudflare's `SiteData`
   * entrypoint, `env.FLING_DATA`).
   */
  origin?: string
  /**
   * Keeps a call's background work (site data's change pings) alive past its answer: what it
   * returns is awaited before the call answers. Absent: the work runs on its own, as it may in a
   * process that outlives the answer.
   */
  later?: (work: Promise<unknown>) => unknown
}

export type AuthVia = 'session' | 'api_key' | 'oauth' | 'embed'

export interface AppEnv {
  Variables: {
    deps: Deps
    user: User
    via: AuthVia
    /** the session's claims (session auth only) */
    session: SessionClaims | undefined
    /** the admin acting as `user`, while impersonating (session auth only) */
    impersonator: string | undefined
    /** the grant of a connected app's token; null for an outside server's (oauth only) */
    grantId: string | null | undefined
    /** the response may be framed as its own Content-Security-Policy says (auth/embed.ts) */
    framed: boolean | undefined
  }
}

export const systemClock: Clock = { now: () => new Date() }
