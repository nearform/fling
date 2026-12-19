/**
 * `fling suggestions <name> [off|people|everyone] [--email …] [--group …] [--reject <id>]`: who can
 * suggest edits to a site's pages on its review page (suggest.ts in @fling/shared), and the
 * suggestions waiting to be taken in (the `suggestEdits` capability). With no level it shows both;
 * a level sets who can (`people` with the addresses and groups named, replacing the list);
 * `--reject` rejects one (or drops it, when it is yours). Suggestions are taken in by `fling pull`
 * then `fling deploy` in that folder, or with Publish accepted on the review page.
 */
import {
  describeSuggest,
  describeSuggestions,
  parseSuggestLevel,
  reviewUrl,
  SiteWithAudienceSchema,
  splitEmails,
  splitGroups,
} from '@fling/shared'
import { GATES, gateOn } from '@fling/shared/mcp'
import { type CommandContext, requireClient } from '../context.ts'
import { CliError } from '../errors.ts'
import { loadInstanceWith } from '../instance.ts'
import { deleteSuggestion, getSite, listSuggestions } from '../sites.ts'

export interface SuggestionsOptions {
  email?: string[]
  group?: string[]
  reject?: string
  /** only one of the site's Paths */
  path?: string
}

/**
 * The client, unless the instance has no suggested edits (its metadata read again when the stored
 * copy predates them).
 */
async function suggestClient(ctx: CommandContext) {
  const client = requireClient(ctx)
  const instance = await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, 'suggestEdits')
  if (instance && !gateOn(GATES.suggestEdits, instance)) {
    throw new CliError(`${instance.name} ${GATES.suggestEdits.off}`)
  }
  return client
}

const reviewPage = (ctx: CommandContext, name: string) =>
  reviewUrl(ctx.config.instance?.appOrigin ?? ctx.config.serverUrl ?? '', name)

export async function runSuggestions(
  ctx: CommandContext,
  name: string,
  levelArg: string | undefined,
  opts: SuggestionsOptions
): Promise<void> {
  const client = await suggestClient(ctx)
  if (opts.reject !== undefined) {
    if (levelArg !== undefined) throw new CliError('Pass a level or --reject, not both')
    const list = await listSuggestions(client, name)
    const own = list.suggestions.find(s => s.id === opts.reject)?.canDrop === true
    await deleteSuggestion(client, name, opts.reject)
    const status = own ? 'dropped' : 'rejected'
    ctx.log.success(
      own
        ? `Dropped your suggestion ${opts.reject} on ${name}`
        : `Rejected suggestion ${opts.reject} on ${name}: the next version credits it as rejected`
    )
    if (ctx.out.json) ctx.out.data({ name, id: opts.reject, status }, () => '')
    return
  }
  const emails = splitEmails(opts.email ?? [])
  const groups = splitGroups(opts.group ?? [])
  if (levelArg !== undefined) {
    const level = parseSuggestLevel(levelArg)
    if (!level) {
      throw new CliError(`Unknown level "${levelArg}"`, {
        hint: 'Use off (nobody), people (with --email and --group) or everyone.',
      })
    }
    if (level !== 'people' && (emails.length || groups.length)) {
      throw new CliError(`--email and --group go with "people", not "${level}"`)
    }
    const site = await client.request('PATCH', `/api/sites/${encodeURIComponent(name)}`, {
      schema: SiteWithAudienceSchema,
      body: { suggest: { level, ...(level === 'people' ? { emails, groups } : {}) } },
    })
    const setting = site.suggest ?? { level }
    ctx.log.success(`${site.name}: ${describeSuggest(setting)}`)
    if (ctx.out.json) ctx.out.data({ name: site.name, suggest: setting }, () => '')
    return
  }
  if (emails.length || groups.length) {
    throw new CliError('--email and --group set who can suggest: pass the level "people" too')
  }
  const [site, list] = await Promise.all([
    getSite(client, name),
    listSuggestions(client, name, opts.path === undefined ? {} : { path: opts.path }),
  ])
  ctx.out.data({ ...(site.suggest ? { suggest: site.suggest } : {}), ...list }, () =>
    [
      ...(site.suggest ? [describeSuggest(site.suggest)] : []),
      describeSuggestions(list, { reviewUrl: reviewPage(ctx, name) }),
    ].join('\n')
  )
}
