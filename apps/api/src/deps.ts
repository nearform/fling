/**
 * Build deps from config. The core only knows the dev/test adapters (Records and the docs' logs on
 * a memory table, fs blobs, memory route table, no live hub, memory and file mailers, memory server
 * logs); a platform entry (e.g. platforms/aws) passes its own adapters for the drivers config
 * selects. A cloud driver with no adapter supplied is an error, never a silent
 * fall back to memory.
 */
import { join } from 'node:path'
import type { IdentityProvider } from './auth/identity.ts'
import { identityProvidersFor } from './auth/oidc.ts'
import { FsBlobs } from './blobs/fs.ts'
import type { Blobs } from './blobs/types.ts'
import type { Config } from './config.ts'
import { TableDocLog } from './doc-log/table.ts'
import type { DocLog } from './doc-log/types.ts'
import { devClock } from './lib/dev-clock.ts'
import { type LiveHub, noLiveHub } from './live.ts'
import { FileMailer } from './mail/file.ts'
import { KeptMailer } from './mail/kept.ts'
import { MemoryMailer } from './mail/memory.ts'
import type { Mailer } from './mail/types.ts'
import { MemoryRouteTable } from './route-table/memory.ts'
import type { RouteTable } from './route-table/types.ts'
import { MemoryServerLogs } from './servers/memory-logs.ts'
import { parseSiteSecretsKey } from './servers/secrets.ts'
import type { ServerLogs, SiteServers } from './servers/types.ts'
import { type SlackClient, SlackWebClient } from './slack/client.ts'
import { slackOn } from './slack/config.ts'
import { Records } from './store/records.ts'
import type { Store } from './store/types.ts'
import { MemoryTable } from './table/memory.ts'
import { type Deps, type ServerDataWay, systemClock } from './types.ts'
import { viewCountingOn } from './view-counting.ts'
import { FLUSH_INTERVAL_MS, ViewCounter } from './views.ts'

export interface Adapters {
  store?: Store
  blobs?: Blobs
  routeTable?: RouteTable
  /** the docs' logs: `TableDocLog` over the platform's Table */
  docLog?: DocLog
  /** The sign-in providers; default: those config names. */
  identities?: IdentityProvider[]
  /** the live rooms' hub; without one (or with live rooms off) publishing does nothing */
  live?: LiveHub
  /** the platform's mailer, for the `ses`, `cloudflare`, `smtp` and `acs` mail drivers */
  mailer?: Mailer
  /** runs site servers: needed when `SERVERS` is on */
  servers?: SiteServers
  /** site servers' logs; default: kept in memory */
  serverLogs?: ServerLogs
  /** the platform's way in for site servers to site data and site files (servers/data-route.ts) */
  serverData?: ServerDataWay
  /** the Slack Web API; default: slack.com, when the Slack app's secrets are set */
  slack?: SlackClient
  /** how webhooks are sent (`Deps.webhookFetch`); default: global fetch */
  webhookFetch?: typeof fetch
}

const missing = (driver: string): never => {
  throw new Error(`The ${driver} driver needs its platform adapter (see platforms/)`)
}

export function buildDeps(
  config: Config,
  opts: Adapters & { fsRoot?: string; apiBaseUrl?: string } = {}
): Deps {
  // The memory store driver keeps Records and the docs' logs in one memory table.
  const memory = config.storeDriver === 'memory' ? new MemoryTable() : undefined
  const store: Store = opts.store ?? (memory ? new Records(memory) : missing(config.storeDriver))
  const docLog: DocLog =
    opts.docLog ?? (memory ? new TableDocLog(memory) : missing(`${config.storeDriver} doc log`))
  const blobs: Blobs =
    opts.blobs ??
    (config.storageDriver === 'fs'
      ? new FsBlobs(
          opts.fsRoot ?? config.fsRoot ?? '.fling-dev',
          opts.apiBaseUrl ?? config.appOrigin,
          config.secrets.sessionSecret
        )
      : missing(config.storageDriver))
  const routeTable: RouteTable =
    opts.routeTable ??
    (config.kvsDriver === 'memory' ? new MemoryRouteTable() : missing(config.kvsDriver))
  const identities = opts.identities ?? identityProvidersFor(config)
  const live = config.live ? (opts.live ?? noLiveHub) : noLiveHub
  const mailer = mailerFor(config, opts)
  const serversOn = config.servers.publish.kind !== 'off'
  if (serversOn && !config.secrets.siteSecretsKey) {
    throw new Error('SITE_SECRETS_KEY is required when SERVERS is on: it seals site secrets')
  }
  if (config.webhooks && !config.secrets.siteSecretsKey) {
    throw new Error(
      'SITE_SECRETS_KEY is required when WEBHOOKS is on: it seals their signing secrets'
    )
  }
  if (config.secrets.siteSecretsKey) parseSiteSecretsKey(config.secrets.siteSecretsKey)
  const servers = opts.servers ?? (serversOn ? missing('site servers') : undefined)
  const serverLogs = opts.serverLogs ?? (servers ? new MemoryServerLogs() : undefined)
  // Local development's clock can be moved on (lib/dev-clock.ts); production's is the system's.
  const clock = config.devLogin ? devClock : systemClock
  const slack =
    opts.slack ??
    (slackOn(config) && config.secrets.slackBotToken
      ? new SlackWebClient(config.secrets.slackBotToken)
      : undefined)
  return {
    config,
    store,
    blobs,
    routeTable,
    docLog,
    identities,
    live,
    ...(mailer ? { mailer } : {}),
    ...(servers ? { servers } : {}),
    ...(serverLogs ? { serverLogs } : {}),
    ...(servers && opts.serverData ? { serverData: opts.serverData } : {}),
    ...(slack ? { slack } : {}),
    ...(opts.webhookFetch ? { webhookFetch: opts.webhookFetch } : {}),
    ...(config.viewCounts
      ? {
          views: new ViewCounter(store, clock, FLUSH_INTERVAL_MS, () =>
            viewCountingOn({ config, store })
          ),
        }
      : {}),
    clock,
  }
}

/** The mailer the mail driver names: the core's memory or file one, else the platform's. */
function mailerFor(config: Config, opts: Adapters & { fsRoot?: string }): Mailer | undefined {
  const driver = config.mail?.driver
  if (!driver) return undefined
  // Local development: keep a copy of what the platform's mailer sends, for `/dev/mail`.
  if (opts.mailer) return config.devLogin ? new KeptMailer(opts.mailer) : opts.mailer
  if (driver === 'memory') return new MemoryMailer()
  if (driver === 'file')
    return new FileMailer(join(opts.fsRoot ?? config.fsRoot ?? '.fling-dev', 'mail'))
  return missing(`${driver} mail`)
}
