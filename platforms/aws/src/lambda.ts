/**
 * Lambda entry (function URL behind CloudFront). Deps are built once per cold start: config from
 * env and secrets from SSM, timed in one `cold start` log line. The KVS `cfg:site-hmac` key is
 * brought in line with the SSM site-hmac-key so the edge verifies the same `fling_site` cookies we
 * mint. That runs beside the first request, not before it: the KVS endpoint is global (us-east-1,
 * SigV4A) and slow from a cold function, and the key differs only after the SSM key is rotated.
 * A failed sync is retried on the next invocation; the notify tick waits for it.
 *
 * API Gateway WebSocket events (the live rooms' `$connect`, `$default`, `$disconnect`, infra/live.tf)
 * go to live.ts with the same deps.
 *
 * The ticks and the migrate event run the core's platform runtime (@fling/api/runtime), which owns
 * their budgets, logs and the views flush; this entry point gives it the invocation's remaining
 * time and, with site servers on, the maintain tick's sweep of them (`sweepServersExtra`).
 *
 * Views pages' beacons report reach the core's SITE_SEEN_PATH route through the sites
 * distribution (infra/edge.tf) and are counted in the instance's ViewCounter (@fling/api/views),
 * written after a view at most every FLUSH_INTERVAL_MS. Each tick writes what the instance that
 * runs it still holds.
 *
 * One non-HTTP event: `{"fling":"migrate"}` runs the pending data migrations (deploy.yml invokes it
 * after updating the code; see @fling/api/migrations) until shortly before the invocation's
 * timeout and returns the runner's report; invoke again until `done`. Optional `only: ["NNNN"]`
 * runs those migrations (opt-in ones included), `dryRun: true` writes nothing. Only callers with
 * lambda:InvokeFunction can send it: a function URL request is always an HTTP event whose body is
 * a string, so no visitor can. The same holds for `{"fling":"notify"}`, the scheduler's one-minute
 * tick (with mail), which drains the notifications outbox (@fling/api/notifications) and returns its
 * result, and for `{"fling":"maintain"}`, the one every 15 minutes (@fling/api/maintenance, which
 * also takes due revocations off the edge's revocation list).
 *
 * Instance values (INSTANCE_NAME, ALLOWED_EMAIL_DOMAINS, BRAND_*, …) can also ship inside the zip as
 * `instance.json` (a flat object of env-style keys, written by scripts/build.mjs from
 * FLING_INSTANCE_CONFIG): the deploy supplies them without touching the function's configuration.
 * The function's own environment wins over the file.
 */
import { createApp } from '@fling/api/app'
import { type Config, loadBaseConfig, secretsFromEnv } from '@fling/api/config'
import type { RunReport } from '@fling/api/migrations'
import type { RouteTable } from '@fling/api/route-table'
import { runMigrationJob, runTick, type TickExtra } from '@fling/api/runtime'
import { instanceFileEnv } from '@fling/api/runtime/node'
import type { Deps } from '@fling/api/types'
import { SITE_HMAC_KVS_KEY } from '@fling/shared'
import type { LambdaContext, LambdaEvent } from 'hono/aws-lambda'
import { handle } from 'hono/aws-lambda'
import { buildAwsDeps } from './deps.ts'
import { handleLiveEvent, isLiveEvent, type LiveEvent } from './live.ts'
import { loadFromSsm } from './secrets.ts'
import type { AwsSiteServers } from './servers/site-servers.ts'
import { DynamoTable } from './table/dynamo.ts'

const runtimeEnv = () => ({
  ...instanceFileEnv(new URL('./instance.json', import.meta.url)),
  ...process.env,
})

const info = (msg: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ level: 'info', msg, ...fields }))

async function init() {
  const start = Date.now()
  const runtime = runtimeEnv()
  const base = loadBaseConfig(runtime)
  const ssm = base.ssmPrefix ? await loadFromSsm(base.ssmPrefix) : null
  const secrets = ssm ? ssm.secrets : secretsFromEnv(runtime)
  const secretsMs = Date.now() - start
  const config: Config = { ...base, secrets }
  // The function's own environment wins over a setting from SSM.
  const env = { ...ssm?.settings, ...runtime }
  const { deps, live, servers } = buildAwsDeps(config, { env })
  const http = handle(createApp(deps, { viewsFromEdge: true }))
  info('cold start', { secretsMs, appMs: Date.now() - start - secretsMs })
  return { http, deps, live, servers, siteHmacKey: secrets.siteHmacKey }
}

/** Puts the SSM site-hmac-key in the KVS when the edge holds another (or none). */
export async function syncEdgeKey(routeTable: RouteTable, siteHmacKey: string) {
  const start = Date.now()
  const changed = (await routeTable.get(SITE_HMAC_KVS_KEY)) !== siteHmacKey
  if (changed) await routeTable.put(SITE_HMAC_KVS_KEY, siteHmacKey)
  info('edge key', { changed, ms: Date.now() - start })
}

export interface MigrateEvent {
  fling: 'migrate'
  only?: string[]
  dryRun?: boolean
}

/** The scheduler's one-minute tick: drain the notifications outbox. */
export interface NotifyEvent {
  fling: 'notify'
}

const isFlingEvent = (event: unknown, name: string) =>
  typeof event === 'object' &&
  event !== null &&
  (event as { fling?: unknown }).fling === name &&
  !('requestContext' in event)

const isNotify = (event: unknown): event is NotifyEvent => isFlingEvent(event, 'notify')

/** The scheduler's tick every 15 minutes: retention, rendered pages' tidying (maintenance.ts). */
export interface MaintainEvent {
  fling: 'maintain'
}

const isMaintain = (event: unknown): event is MaintainEvent => isFlingEvent(event, 'maintain')

/**
 * The maintain tick's sweep of site servers (servers/site-servers.ts `sweep`): functions whose site
 * is gone, log groups whose function is. A failure is logged and waits for the next tick.
 */
export function sweepServersExtra(deps: Deps, servers: Pick<AwsSiteServers, 'sweep'>): TickExtra {
  return {
    name: 'servers',
    msg: 'servers swept',
    failedMsg: 'servers sweep failed',
    run: async () => ({
      ...(await servers.sweep(async (siteId, name) => {
        const site = await deps.store.findSite(name)
        return site?.id === siteId
      })),
    }),
  }
}

const isMigrate = (event: unknown): event is MigrateEvent => isFlingEvent(event, 'migrate')

/** Leave this much of the invocation for the last page and the response. */
const MIGRATE_MARGIN_MS = 20_000

export async function migrate(event: MigrateEvent, context: LambdaContext): Promise<RunReport> {
  const base = loadBaseConfig(runtimeEnv())
  if (base.storeDriver !== 'dynamo' || !base.tableName) {
    throw new Error('Migrations need the dynamo store driver and TABLE_NAME')
  }
  const remaining = context.getRemainingTimeInMillis()
  return runMigrationJob(new DynamoTable(base.tableName), {
    ...(event.only ? { only: event.only } : {}),
    dryRun: event.dryRun === true,
    budgetMs: Math.max(remaining - MIGRATE_MARGIN_MS, remaining / 2),
  })
}

let ready: ReturnType<typeof init> | undefined
let edgeKeySynced: Promise<void> | undefined

export const handler = async (
  event: LambdaEvent | MigrateEvent | NotifyEvent | MaintainEvent | LiveEvent,
  context: LambdaContext
) => {
  if (isMigrate(event)) return migrate(event, context)
  ready ??= init().catch(err => {
    ready = undefined // retry the cold start on the next invocation
    throw err
  })
  const { http, deps, live, servers, siteHmacKey } = await ready
  edgeKeySynced ??= syncEdgeKey(deps.routeTable, siteHmacKey).catch(err => {
    edgeKeySynced = undefined
    console.warn(JSON.stringify({ level: 'warn', msg: 'edge key sync failed', err: String(err) }))
  })
  // The sync runs beside the invocation that started it and ends before it does: Lambda freezes
  // the environment once a response is sent, and a request left in flight then resumes at the next
  // invocation, minutes later, past its signature's five minutes.
  try {
    return await dispatch(event, context, { http, deps, live, servers })
  } finally {
    await edgeKeySynced
  }
}

async function dispatch(
  event: LambdaEvent | MaintainEvent | NotifyEvent | LiveEvent,
  context: LambdaContext,
  { http, deps, live, servers }: Omit<Awaited<ReturnType<typeof init>>, 'siteHmacKey'>
) {
  if (isNotify(event)) {
    await edgeKeySynced
    const { result } = await runTick(deps, 'notify', {
      remainingMs: context.getRemainingTimeInMillis(),
    })
    return result ?? { mail: false, webhooks: false }
  }
  if (isMaintain(event)) {
    const { result } = await runTick(deps, 'maintain', {
      remainingMs: context.getRemainingTimeInMillis(),
      ...(servers ? { extras: [sweepServersExtra(deps, servers)] } : {}),
    })
    return result
  }
  if (isLiveEvent(event)) return live ? handleLiveEvent(event, deps, live) : { statusCode: 404 }
  return http(event as LambdaEvent, context)
}
