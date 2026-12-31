/**
 * The platform runtime: what every platform's entry point runs when its trigger fires, so the entry
 * point only adapts the trigger (a Lambda event, a cron, a job's command line, an HTTP endpoint).
 *
 * - **Ticks** (`runTick`): `notify` (every minute, with mail or webhooks) drains the
 *   notifications outbox (@fling/api/notifications) and the webhook outbox (webhooks/drain.ts)
 *   side by side, each until the tick's deadline (the webhook drain starts no send it couldn't
 *   finish by then); `maintain` (every MAINTAIN_EVERY_MS) runs maintenance
 *   (@fling/api/maintenance). The core decides each tick's budget, logs its result, runs the
 *   platform's own work for the tick beside it (`extras`) and writes the views the runtime holds
 *   (deps.views) at the end.
 * - **The data-migration job** (`runMigrationJob`): the pending data migrations
 *   (@fling/api/migrations), once within a budget, or run after run until they are done.
 *
 * Budgets: a tick runs for the core's budget (DRAIN_BUDGET_MS, MAINTAIN_BUDGET_MS), or for the
 * time the trigger has left (`remainingMs`) less TICK_MARGIN_MS when that is shorter, so a drain
 * never takes the whole of a long timeout and stays well inside the batch leases it takes.
 *
 * Failures: the tick's core work failing is logged (`notify drain failed`, `webhook drain failed`,
 * `maintenance failed`) and thrown (a notify tick's after both drains are done), so the trigger sees it fail as before. Each extra runs on its own: one that fails is
 * logged under its own message and hides neither the others nor the core's result.
 *
 * The log lines (`notify drain`, `webhook drain`, `maintenance`, `migrate`, `migrations` and the extras' own) are
 * matched by saved log queries: keep their `msg` strings.
 *
 * Runs on every runtime, Workers included; reading the instance file is Node-only
 * (@fling/api/runtime/node).
 */
import { MAINTAIN_BUDGET_MS, type MaintainResult, maintain } from '../maintenance.ts'
import { MIGRATIONS, type RunReport, runMigrations } from '../migrations/index.ts'
import { DRAIN_BUDGET_MS, type DrainResult, drain } from '../notifications/index.ts'
import { errorName } from '../notifications/log.ts'
import type { Table } from '../table/types.ts'
import type { Deps } from '../types.ts'
import { drainWebhooks, type WebhookDrainResult } from '../webhooks/drain.ts'
import { webhooksOn } from '../webhooks/sign.ts'

export type TickKind = 'notify' | 'maintain'

/** A notify tick's drains: each one's result, false for one the instance doesn't have. */
export interface NotifyResult {
  mail: DrainResult | false
  webhooks: WebhookDrainResult | false
}

/** What each tick's core work returns: notify with neither mail nor webhooks returns null. */
export interface TickResults {
  notify: NotifyResult | null
  maintain: MaintainResult
}

/** Whether the instance has anything for a notify tick to do: mail, or webhooks. */
export const notifyTickOn = (deps: Pick<Deps, 'mailer' | 'config'>) =>
  deps.mailer !== undefined || webhooksOn(deps.config)

/**
 * A platform's own work on a tick (purging a store's expired items, sweeping site servers). It runs
 * beside the core's work, until `deadline` at most. What it returns is logged as `msg`'s fields;
 * nothing (undefined or null) logs nothing, for work that found nothing to do.
 */
export interface TickExtra {
  /** its key in the tick's report */
  name: string
  /** the log line's `msg` when it has done something */
  msg: string
  /** the log line's `msg` when it fails */
  failedMsg: string
  run(deadline: number): Promise<Record<string, unknown> | null | undefined>
}

/** A platform's extras for each tick. */
export type TickExtras = Partial<Record<TickKind, readonly TickExtra[]>>

export interface TickOptions {
  /** how long the trigger has left (a Lambda's remaining time, a request's budget), in ms */
  remainingMs?: number
  extras?: readonly TickExtra[]
}

export interface TickReport<K extends TickKind> {
  result: TickResults[K]
  /** each extra's fields by name, `{ failed: <error name> }` for one that failed */
  extras: Record<string, Record<string, unknown>>
}

/** How much of the trigger's remaining time a tick leaves unused, for its response. */
export const TICK_MARGIN_MS = 5_000

const CORE_BUDGET_MS: Record<TickKind, number> = {
  notify: DRAIN_BUDGET_MS,
  maintain: MAINTAIN_BUDGET_MS,
}

/** How long a tick works: the core's budget, or what the trigger has left less the margin. */
export function tickBudget(kind: TickKind, remainingMs?: number): number {
  const core = CORE_BUDGET_MS[kind]
  if (remainingMs === undefined) return core
  return Math.max(0, Math.min(core, remainingMs - TICK_MARGIN_MS))
}

function log(level: 'info' | 'warn' | 'error', msg: string, fields: object = {}) {
  const line = JSON.stringify({ level, msg, ...fields })
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

async function coreWork<K extends TickKind>(
  deps: Deps,
  kind: K,
  deadline: number
): Promise<TickResults[K]> {
  if (kind === 'notify') return (await notifyWork(deps, deadline)) as TickResults[K]
  try {
    const result = await maintain(deps, { deadline })
    log('info', 'maintenance', result)
    return result as TickResults[K]
  } catch (err) {
    log('warn', 'maintenance failed', { err: errorName(err) })
    throw err
  }
}

/** The mail drain and the webhook drain, side by side; rejects after both when either fails. */
async function notifyWork(deps: Deps, deadline: number): Promise<NotifyResult | null> {
  if (!notifyTickOn(deps)) return null
  const [mail, webhooks] = await Promise.allSettled([
    deps.mailer
      ? drain(deps, { deadline }).then(
          result => {
            log('info', 'notify drain', result)
            return result
          },
          err => {
            log('error', 'notify drain failed', { err: errorName(err) })
            throw err
          }
        )
      : (false as const),
    webhooksOn(deps.config)
      ? drainWebhooks(deps, { deadline }).then(
          result => {
            log('info', 'webhook drain', result)
            return result
          },
          err => {
            log('error', 'webhook drain failed', { err: errorName(err) })
            throw err
          }
        )
      : (false as const),
  ])
  if (mail.status === 'rejected') throw mail.reason
  if (webhooks.status === 'rejected') throw webhooks.reason
  return { mail: mail.value, webhooks: webhooks.value }
}

async function runExtra(extra: TickExtra, deadline: number): Promise<Record<string, unknown>> {
  try {
    const fields = await extra.run(deadline)
    if (fields) log('info', extra.msg, fields)
    return fields ?? {}
  } catch (err) {
    log('warn', extra.failedMsg, { err: errorName(err) })
    return { failed: errorName(err) }
  }
}

/**
 * One tick: the core's work and the platform's extras side by side, then the views written.
 * Rejects when the core's work fails (after the extras and the views are done).
 */
export async function runTick<K extends TickKind>(
  deps: Deps,
  kind: K,
  opts: TickOptions = {}
): Promise<TickReport<K>> {
  const deadline = Date.now() + tickBudget(kind, opts.remainingMs)
  const extras = opts.extras ?? []
  const [core, ...done] = await Promise.allSettled([
    coreWork(deps, kind, deadline),
    ...extras.map(e => runExtra(e, deadline)),
  ])
  await deps.views?.flush().catch(err => log('warn', 'views flush failed', { err: errorName(err) }))
  if (core.status === 'rejected') throw core.reason
  const report: TickReport<K> = { result: core.value as TickResults[K], extras: {} }
  extras.forEach((e, i) => {
    const outcome = done[i]
    if (outcome?.status === 'fulfilled') report.extras[e.name] = outcome.value
  })
  return report
}

/** The extra for a Table that keeps its expired items until purged (D1, Postgres). */
export function purgeExpiredExtra(table: { purgeExpired(): Promise<number> }): TickExtra {
  return {
    name: 'purge',
    msg: 'purged expired items',
    failedMsg: 'purge of expired items failed',
    run: async () => ({ count: await table.purgeExpired() }),
  }
}

export interface MigrationJobOptions {
  /** how long each run may work before it stops cleanly between pages (default: no limit) */
  budgetMs?: number
  /** run only these ids, opt-in ones included */
  only?: readonly string[]
  /** read everything, write nothing */
  dryRun?: boolean
  /**
   * Run again until the migrations are done, at most `runs` times (default: no limit). When a run
   * finds a migration locked by another, the next waits `busyWaitMs`, or until the lock's lease
   * ends when that is not given.
   */
  untilDone?: { runs?: number; busyWaitMs?: number }
  /** the runner's progress lines (default: a `migrate` log line each) */
  log?: (line: string) => void
}

/** Time to wait past a lock's lease before running again, so the lease has surely ended. */
const LEASE_SLACK_MS = 1_000

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * The data-migration job: the pending migrations, logged as one `migrations` line a run. Returns
 * the last run's report; `done` false means there is work left (the budget ran out, another run
 * holds a lock, or `untilDone` ran out of runs).
 */
export async function runMigrationJob(
  table: Table,
  opts: MigrationJobOptions = {}
): Promise<RunReport> {
  const maxRuns = opts.untilDone ? (opts.untilDone.runs ?? Number.POSITIVE_INFINITY) : 1
  for (let run = 1; ; run++) {
    const report = await runMigrations(table, {
      migrations: MIGRATIONS,
      ...(opts.only ? { only: opts.only } : {}),
      dryRun: opts.dryRun === true,
      ...(opts.budgetMs === undefined ? {} : { deadline: Date.now() + opts.budgetMs }),
      log: opts.log ?? (line => log('info', 'migrate', { line })),
    })
    log('info', 'migrations', {
      ...report,
      data: report.migrations.map(m => `${m.id} ${m.status}`),
    })
    if (report.done || run >= maxRuns) return report
    const busy = report.migrations.find(m => m.status === 'busy')
    if (busy) {
      const untilLease = Math.max(Date.parse(busy.lockedUntil ?? '') - Date.now(), 0)
      await sleep(
        opts.untilDone?.busyWaitMs ?? (Number.isNaN(untilLease) ? 0 : untilLease) + LEASE_SLACK_MS
      )
    }
  }
}
