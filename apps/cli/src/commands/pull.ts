/**
 * `fling pull <name> [dir] [--version-id <id>] [--path <folder>] [--force] [--no-suggestions]`: download a site's files
 * into `dir` (default `./<name>`) to change them and deploy again (pull.ts; the `pull`
 * capability). Anyone who can open the site may pull its current version; another version needs
 * an owner, publisher or admin. `--path` pulls one folder of the site, its files at the top of
 * `dir`. A folder that isn't empty needs `--force`.
 *
 * The site's open suggested edits are spliced into the html files and listed, for someone who takes
 * them in (pull.ts); `--no-suggestions` writes the published bytes.
 *
 * `fling deploy` in the folder then publishes on the version pulled (commands/deploy.ts), taking in
 * the suggestions the pull spliced. A version
 * with a server comes as its built bundle and its `fling.json`, never its source: the pull says so.
 */
import { relative, resolve } from 'node:path'
import {
  describeTakenIn,
  normalizePathFolder,
  PULLED_SERVER_NOTE,
  SERVER_CONFIG_FILE,
} from '@fling/shared'
import chalk from 'chalk'
import { type CommandContext, requireClient } from '../context.ts'
import { CliError } from '../errors.ts'
import { loadInstanceWith } from '../instance.ts'
import { pullSite } from '../pull.ts'
import { pullEnabled } from '../sites.ts'
import { formatBytes } from '../utils/output.ts'

export interface PullCommandOptions {
  versionId?: string
  path?: string
  force?: boolean
  /** false: `--no-suggestions` */
  suggestions?: boolean
}

export async function runPull(
  ctx: CommandContext,
  name: string,
  dir: string | undefined,
  opts: PullCommandOptions
): Promise<void> {
  const client = requireClient(ctx)
  const instance = await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, 'pull')
  if (instance && !pullEnabled(instance)) {
    throw new CliError(`${instance.name} can't pull sites yet`, {
      hint: 'Ask its operator to update it.',
    })
  }
  let path: string | undefined
  if (opts.path !== undefined) {
    const folder = normalizePathFolder(opts.path)
    if (folder === null) {
      throw new CliError(`Invalid --path "${opts.path}"`, {
        hint: 'Use one of the site’s Paths, like PAY-412: `fling paths <site>` lists them.',
      })
    }
    path = folder
  }
  const target = resolve(dir ?? name)
  let progressShown = false
  const pulled = await pullSite(
    { client, fetch: ctx.fetch },
    {
      name,
      dir: target,
      ...(opts.versionId ? { versionId: opts.versionId } : {}),
      ...(path === undefined ? {} : { path }),
      force: opts.force,
      suggestions: opts.suggestions !== false,
      onProgress: p => {
        if (p.total === 0) return
        progressShown = true
        ctx.progress(
          `downloading ${p.done}/${p.total} files · ${formatBytes(p.bytes)}/${formatBytes(p.totalBytes)}`
        )
      },
    }
  ).finally(() => {
    if (progressShown) ctx.progress(null)
  })
  const shown = relative(process.cwd(), pulled.dir) || '.'
  ctx.log.success(
    `Pulled ${name}${path ? ` /${path}/` : ''} into ${shown} ${chalk.dim(`(${pulled.fileCount} files, ${formatBytes(pulled.totalBytes)}, version ${pulled.versionId})`)}`
  )
  const taken = pulled.suggestions
    ? describeTakenIn(pulled.suggestions.took, pulled.suggestions.stale.length)
    : null
  if (taken && pulled.suggestions) {
    ctx.log.info(taken)
    for (const s of pulled.suggestions.took) {
      ctx.log.info(
        chalk.dim(
          `  ${s.id} ${s.path} by ${s.byName ?? s.by}: "${s.beforeText}" → "${s.afterText}"`
        )
      )
    }
    ctx.log.info(
      chalk.dim(
        `Check them against your source; \`${ctx.binName} suggestions ${name} --reject <id>\` rejects one (undo its change in the folder first).`
      )
    )
  }
  if (pulled.serverConfig) {
    ctx.log.info(`Its server's config is in ${SERVER_CONFIG_FILE}. ${PULLED_SERVER_NOTE}`)
  }
  ctx.out.data(pulled, () =>
    chalk.dim(
      `Change what you need, then \`${ctx.binName} deploy ${shown}\`: it publishes on version ${pulled.versionId}, and stops if someone publishes ${name} before you do.`
    )
  )
}
