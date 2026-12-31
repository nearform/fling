/**
 * The platform runtime (@fling/api/runtime): a tick's budget, its log lines, its extras run on
 * their own, the views written after it; the migration job once and until done; the instance file.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MailConfig } from '../src/config.ts'
import { MAINTAIN_BUDGET_MS } from '../src/maintenance.ts'
import { MIGRATIONS } from '../src/migrations/index.ts'
import { DRAIN_BUDGET_MS } from '../src/notifications/index.ts'
import {
  purgeExpiredExtra,
  runMigrationJob,
  runTick,
  TICK_MARGIN_MS,
  type TickExtra,
} from '../src/runtime/index.ts'
import { instanceFileEnv } from '../src/runtime/node.ts'
import { MemoryTable } from '../src/table/memory.ts'
import type { Deps } from '../src/types.ts'
import { setup } from './helpers.ts'

const MAIL: MailConfig = { driver: 'memory', from: 'fling@mail.example.test', fromName: 'Fling' }

/** Every JSON log line written, parsed. */
function logLines() {
  const lines: Record<string, unknown>[] = []
  const take = (line: unknown) => {
    if (typeof line === 'string' && line.startsWith('{')) lines.push(JSON.parse(line))
  }
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(take)
  }
  return lines
}

/** Deps whose views flush is recorded. */
function withViews(deps: Deps) {
  const flush = vi.fn(async () => {})
  return { deps: { ...deps, views: { flush } } as unknown as Deps, flush }
}

const extra = (name: string, run: TickExtra['run']): TickExtra => ({
  name,
  msg: `${name} done`,
  failedMsg: `${name} failed`,
  run,
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('runTick', () => {
  it('works for the core budget, or for what the trigger has left less the margin', async () => {
    logLines()
    const { deps } = setup({ mail: MAIL })
    const deadlines: number[] = []
    const seen = extra('seen', async deadline => {
      deadlines.push(deadline - Date.now())
      return null
    })
    for (const [kind, remainingMs] of [
      ['notify', undefined],
      ['notify', 15 * 60_000],
      ['notify', TICK_MARGIN_MS + 7_000],
      ['notify', 1_000],
      ['maintain', undefined],
      ['maintain', 60_000],
    ] as const) {
      await runTick(deps, kind, { remainingMs, extras: [seen] })
    }
    const expected = [
      DRAIN_BUDGET_MS,
      DRAIN_BUDGET_MS,
      7_000,
      0,
      MAINTAIN_BUDGET_MS,
      60_000 - TICK_MARGIN_MS,
    ]
    deadlines.forEach((left, i) => {
      expect(left).toBeLessThanOrEqual(expected[i] as number)
      expect(left).toBeGreaterThan((expected[i] as number) - 1_000)
    })
  })

  it('logs the drain and maintenance results under their msg', async () => {
    const lines = logLines()
    const { deps } = setup({ mail: MAIL })
    const notify = await runTick(deps, 'notify')
    expect(notify.result).toMatchObject({ mail: { complete: true, sent: 0 }, webhooks: false })
    const maintain = await runTick(deps, 'maintain')
    expect(maintain.result).toMatchObject({ partial: false, revocations: 0 })
    expect(lines).toContainEqual(expect.objectContaining({ level: 'info', msg: 'notify drain' }))
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 'info', msg: 'maintenance', partial: false })
    )
  })

  it('skips notify with neither mail nor webhooks, and runs maintain on every instance', async () => {
    const lines = logLines()
    const { deps } = setup()
    expect((await runTick(deps, 'notify')).result).toBeNull()
    expect(lines.some(l => l.msg === 'notify drain')).toBe(false)
    expect((await runTick(deps, 'maintain')).result).toMatchObject({ partial: false })
  })

  it('drains webhooks on notify without a mailer, logged under their own msg', async () => {
    const lines = logLines()
    const { deps } = setup({ webhooks: true })
    const notify = await runTick(deps, 'notify')
    expect(notify.result).toMatchObject({ mail: false, webhooks: { complete: true, sent: 0 } })
    expect(lines).toContainEqual(expect.objectContaining({ level: 'info', msg: 'webhook drain' }))
    expect(lines.some(l => l.msg === 'notify drain')).toBe(false)
  })

  it('runs both drains when one fails, then fails', async () => {
    const lines = logLines()
    const { deps } = setup({ mail: MAIL, webhooks: true })
    vi.spyOn(deps.store, 'getWebhookCursor').mockRejectedValue(new RangeError('down'))
    await expect(runTick(deps, 'notify')).rejects.toThrow('down')
    expect(lines).toContainEqual(expect.objectContaining({ level: 'info', msg: 'notify drain' }))
    expect(lines).toContainEqual({ level: 'error', msg: 'webhook drain failed', err: 'RangeError' })
  })

  it('runs each extra on its own: one that fails hides neither the others nor the result', async () => {
    const lines = logLines()
    const { deps } = setup()
    const report = await runTick(deps, 'maintain', {
      extras: [
        extra('broken', async () => {
          throw new TypeError('boom')
        }),
        extra('fine', async () => ({ count: 3 })),
        extra('idle', async () => null),
        purgeExpiredExtra({ purgeExpired: async () => 2 }),
      ],
    })
    expect(report.result).toMatchObject({ partial: false })
    expect(report.extras).toEqual({
      broken: { failed: 'TypeError' },
      fine: { count: 3 },
      idle: {},
      purge: { count: 2 },
    })
    expect(lines).toContainEqual({ level: 'warn', msg: 'broken failed', err: 'TypeError' })
    expect(lines).toContainEqual({ level: 'info', msg: 'fine done', count: 3 })
    expect(lines).toContainEqual({ level: 'info', msg: 'purged expired items', count: 2 })
    expect(lines.some(l => l.msg === 'idle done')).toBe(false)
  })

  it("fails when the core's work fails, after the extras and the views", async () => {
    const lines = logLines()
    const base = setup({ mail: MAIL })
    const { deps, flush } = withViews(base.deps)
    vi.spyOn(deps.store, 'getNotifyCursor').mockRejectedValue(new RangeError('down'))
    const ran = vi.fn(async () => ({ ok: true }))
    await expect(runTick(deps, 'notify', { extras: [extra('other', ran)] })).rejects.toThrow('down')
    expect(ran).toHaveBeenCalled()
    expect(flush).toHaveBeenCalledTimes(1)
    expect(lines).toContainEqual({ level: 'error', msg: 'notify drain failed', err: 'RangeError' })

    const stopped = {
      ...deps,
      clock: {
        now: () => {
          throw new RangeError('down')
        },
      },
    }
    await expect(runTick(stopped, 'maintain')).rejects.toThrow('down')
    expect(lines).toContainEqual({ level: 'warn', msg: 'maintenance failed', err: 'RangeError' })
  })

  it('writes the views the runtime holds after every tick', async () => {
    logLines()
    const { deps, flush } = withViews(setup().deps)
    await runTick(deps, 'notify')
    await runTick(deps, 'maintain')
    expect(flush).toHaveBeenCalledTimes(2)
  })
})

describe('runMigrationJob', () => {
  it('runs once within its budget, logging one migrations line, then runs to done', async () => {
    const lines = logLines()
    const table = new MemoryTable()
    const late = await runMigrationJob(table, { budgetMs: -1 })
    expect(late.done).toBe(false)
    const report = await runMigrationJob(table)
    expect(report.done).toBe(true)
    const logged = lines.filter(l => l.msg === 'migrations')
    expect(logged).toHaveLength(2)
    expect(logged[1]).toMatchObject({ level: 'info', done: true, dryRun: false })
    expect(logged[1]?.data).toEqual(report.migrations.map(m => `${m.id} ${m.status}`))
    expect(lines.some(l => l.msg === 'migrate' && typeof l.line === 'string')).toBe(true)
  })

  it('until done: waits when another run holds a lock, then finishes', async () => {
    const lines = logLines()
    const table = new MemoryTable()
    const first = MIGRATIONS.find(m => m.auto)?.id as string
    await table.put({
      pk: `MIGRATION#${first}`,
      sk: 'LOCK',
      type: 'migration-lock',
      owner: 'another run',
      expiresAt: new Date(Date.now() + 200).toISOString(),
    })
    const report = await runMigrationJob(table, { untilDone: { runs: 5, busyWaitMs: 300 } })
    expect(report.done).toBe(true)
    const runs = lines.filter(l => l.msg === 'migrations')
    expect(runs).toHaveLength(2)
    expect(runs[0]?.data).toContain(`${first} busy`)
  })

  it('until done: stops after its runs with work left', async () => {
    logLines()
    const report = await runMigrationJob(new MemoryTable(), {
      budgetMs: -1,
      untilDone: { runs: 2 },
    })
    expect(report.done).toBe(false)
  })
})

describe('instanceFileEnv (instance.json beside a Node bundle)', () => {
  const file = (content: string) => {
    const path = join(mkdtempSync(join(tmpdir(), 'fling-instance-')), 'instance.json')
    writeFileSync(path, content)
    return pathToFileURL(path)
  }

  it('reads a flat object as env strings; no file is no values', () => {
    expect(instanceFileEnv(file('{"INSTANCE_NAME":"Acme","INVITES_PER_DAY":5}'))).toEqual({
      INSTANCE_NAME: 'Acme',
      INVITES_PER_DAY: '5',
    })
    expect(instanceFileEnv(new URL('file:///nonexistent/instance.json'))).toEqual({})
  })

  it('refuses anything but an object', () => {
    expect(() => instanceFileEnv(file('["x"]'))).toThrow(/JSON object/)
    expect(() => instanceFileEnv(file('nope'))).toThrow()
  })
})
