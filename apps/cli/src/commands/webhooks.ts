/**
 * A site's webhooks (the `webhooks` capability; webhooks.ts): URLs Fling POSTs a signed JSON
 * message to for each change on the site and its Paths. For the site's owners.
 *
 *   fling webhooks <site>                          list them: id, URL, events, state, last delivery
 *   fling webhooks add <site> --url <url> [--events a,b]
 *   fling webhooks enable|disable <site> <id>      turn one on (after Fling turned it off) or off
 *   fling webhooks remove <site> <id>
 *   fling webhooks test <site> <id>                queue a `webhook.test` message
 *   fling webhooks deliveries <site> <id>          its recent delivery attempts
 *
 * The signing secret never reaches the terminal: the API reveals and rotates it only for a browser
 * session, so `add` prints the settings page where the owner copies it.
 */
import {
  parseWebhookEvents,
  WEBHOOK_EVENTS,
  type Webhook,
  webhookEventsText,
  webhookOutcomeText,
  webhookSecretNote,
  webhookStateText,
} from '@fling/shared'
import chalk from 'chalk'
import type { ApiClient } from '../api.ts'
import { type CommandContext, requireClient } from '../context.ts'
import { CliError } from '../errors.ts'
import { loadInstanceWith } from '../instance.ts'
import { formatDate, renderTable } from '../utils/output.ts'
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  testWebhook,
  updateWebhook,
  webhookDeliveries,
  webhooksEnabled,
} from '../webhooks.ts'

/** The client, unless the instance says it has no webhooks (asked again if the copy predates them). */
async function webhooksClient(ctx: CommandContext): Promise<ApiClient> {
  const client = requireClient(ctx)
  const instance = await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, 'webhooks')
  if (instance && !webhooksEnabled(instance)) {
    throw new CliError(`${instance.name} has no webhooks`, {
      hint: 'Ask its operator to turn them on.',
    })
  }
  return client
}

const stateOf = (w: Webhook) => (w.active ? 'on' : chalk.yellow(webhookStateText(w)))

const lastOf = (w: Webhook) =>
  w.lastDelivery
    ? `${webhookOutcomeText(w.lastDelivery)} ${formatDate(w.lastDelivery.at)}`
    : chalk.dim('none yet')

const table = (webhooks: readonly Webhook[]) =>
  renderTable(webhooks, [
    { header: 'ID', value: w => w.id },
    { header: 'URL', value: w => w.url },
    { header: 'EVENTS', value: w => webhookEventsText(w.events) },
    { header: 'STATE', value: stateOf },
    { header: 'LAST DELIVERY', value: lastOf },
  ])

export async function runWebhooks(ctx: CommandContext, name: string): Promise<void> {
  const webhooks = await listWebhooks(await webhooksClient(ctx), name)
  if (!ctx.json && webhooks.some(w => !w.active && w.disabledReason === 'failing')) {
    ctx.log.hint(
      `Fling turned off a webhook whose deliveries kept failing: once its receiver answers 2xx, \`${ctx.binName} webhooks enable ${name} <id>\`.`
    )
  }
  ctx.out.data({ name, webhooks }, () =>
    webhooks.length === 0
      ? chalk.dim(
          `${name} has no webhooks. Add one: \`${ctx.binName} webhooks add ${name} --url https://…\`.`
        )
      : table(webhooks)
  )
}

export async function runWebhookAdd(
  ctx: CommandContext,
  name: string,
  opts: { url: string; events?: string }
): Promise<void> {
  const parsed = parseWebhookEvents(opts.events ?? '*')
  if ('error' in parsed) {
    throw new CliError(parsed.error, { hint: 'Pass --events as a comma-separated list.' })
  }
  const client = await webhooksClient(ctx)
  const made = await createWebhook(client, name, { url: opts.url, events: parsed.events })
  ctx.log.success(`Webhook ${made.id} added to ${name}`)
  ctx.out.data(made, () =>
    [
      table([made]),
      '',
      webhookSecretNote(made.secretUrl),
      chalk.dim(`Then send a test message: \`${ctx.binName} webhooks test ${name} ${made.id}\`.`),
    ].join('\n')
  )
}

export async function runWebhookActive(
  ctx: CommandContext,
  name: string,
  id: string,
  active: boolean
): Promise<void> {
  const changed = await updateWebhook(await webhooksClient(ctx), name, id, { active })
  ctx.log.success(
    active
      ? `Webhook ${id} of ${name} is on`
      : `Webhook ${id} of ${name} is off: Fling sends it nothing until \`${ctx.binName} webhooks enable ${name} ${id}\``
  )
  if (ctx.json) ctx.out.data(changed, () => '')
}

export async function runWebhookRemove(
  ctx: CommandContext,
  name: string,
  id: string
): Promise<void> {
  await deleteWebhook(await webhooksClient(ctx), name, id)
  ctx.log.success(`Webhook ${id} removed from ${name}`)
  if (ctx.json) ctx.out.data({ name, id, removed: true }, () => '')
}

export async function runWebhookTest(ctx: CommandContext, name: string, id: string): Promise<void> {
  const { eventId } = await testWebhook(await webhooksClient(ctx), name, id)
  ctx.log.success(
    `Test message queued for webhook ${id} of ${name}: sent within a couple of minutes`
  )
  ctx.log.hint(`See how it went: \`${ctx.binName} webhooks deliveries ${name} ${id}\`.`)
  if (ctx.json) ctx.out.data({ name, id, eventId }, () => '')
  else ctx.out.text(`webhook-id: ${eventId}`)
}

export async function runWebhookDeliveries(
  ctx: CommandContext,
  name: string,
  id: string
): Promise<void> {
  const deliveries = await webhookDeliveries(await webhooksClient(ctx), name, id)
  ctx.out.data({ name, id, deliveries }, () =>
    deliveries.length === 0
      ? chalk.dim('No deliveries yet.')
      : renderTable(deliveries, [
          { header: 'TIME', value: d => formatDate(d.at) },
          { header: 'EVENT', value: d => d.type },
          {
            header: 'STATUS',
            value: d => (d.ok ? webhookOutcomeText(d) : chalk.red(webhookOutcomeText(d))),
          },
          { header: 'DURATION', value: d => `${d.durationMs} ms` },
          { header: 'ATTEMPT', value: d => d.attempt },
        ])
  )
}

/** For `--events`' help. */
export const WEBHOOK_EVENTS_HELP = `${WEBHOOK_EVENTS.join(', ')}; default all`
