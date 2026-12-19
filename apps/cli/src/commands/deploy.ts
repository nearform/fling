/**
 * `fling [path] [--name x] [--path <folder>] [--spa] [--access <level> [--add …] [--group …]]
 * [--public] [--yes] [--[no-]list-html]` — the default command.
 *
 * `path` is a folder, a single .html file, a .zip or any other file (inputs.ts). It must exist as
 * given: the CLI never goes looking for it elsewhere (the MCP server does, see locate.ts).
 *
 * On a terminal (and without `--yes`) it asks before flinging: it confirms the generated site name
 * (checked against GET /api/names/:name; a taken name defaults to the first free suggestion) and,
 * when there is no root index.html, whether to list the HTML pages on a generated index page,
 * fling anyway or abort. Without a terminal (CI, agents) or with `--yes` it never asks: with no
 * index.html it generates the listing when there are HTML pages (else warns), and a taken name
 * fails with suggestions (it never silently picks another name). `--list-html` / `--no-list-html`
 * decide the listing up front.
 *
 * `--access` (access.ts in @fling/shared) is who can open a new site; without it the site gets the
 * instance's default, and the CLI says who that is. A site that has been live keeps its access
 * (`fling access` changes it).
 *
 * `--path <folder>` (a path publish, `pathPublish` capability) publishes the folder as the Path at
 * that top-level folder of the site named by `--name` (the rest of the site untouched): `fling
 * ./plan --name payments-plans --path PAY-412` serves the plan at `<payments-plans>/PAY-412/`. It
 * needs `--name`, so a folder never
 * lands in a site picked from the directory's name, and refuses an instance without the
 * capability (an older server would ignore `path` and replace the whole site). A generated listing
 * is the folder's own index.html.
 *
 * A folder pulled with `fling pull` (its site link, `.fling-site.json`; pull.ts) deploys to the
 * site (or the Path) and the Fling it was pulled from, on the version pulled: only what changed is uploaded, the
 * summary says what changed against the pull, and the link then names the new version. If someone
 * published the site since, it stops (`base_changed`) rather than replace their work; `--force`
 * publishes the folder without a base, over whatever is live. `--name` naming another site, a
 * `--path`, or `--server`/FLING_URL naming another Fling deploy it as a plain folder instead.
 *
 * Dotfiles, gitignored files, secret files and files containing secrets are never flung (see
 * manifest.ts); there is no flag to include them. Skipped files are listed (`skipped` in --json).
 *
 * Forms (the `forms` capability; forms.ts): a `fling.forms.json` at the top of the folder is never
 * flung as a file. It is checked against the folder's pages, stopping on errors, and sent as the
 * version's forms; the result lists each form and the pages it applies to (`forms` in --json).
 * Without it, the result ends with one line on how to add a form (`formsHint`; `--quiet` hides
 * it). What a deploy without the file sends is in forms.ts.
 */

import { stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import {
  ACCESS_LABELS,
  type AccessLevel,
  type AudienceInput,
  accessChangeHint,
  checkFormsConfig,
  describeDataAfterDeploy,
  describeDeployTakeIn,
  describeIndexChanges,
  describeSiteAccess,
  FORMS_FILE,
  type FormsSummary,
  formsSummaryLines,
  type InstanceMetadata,
  isValidSiteName,
  MAX_PATH_FOLDER_LENGTH,
  needsAudience,
  normalizePathFolder,
  parseAccessLevel,
  privateAudience,
  responsesPageUrl,
  reviewUrl,
  SITE_NAME_MAX,
  siteAccessLevel,
  splitEmails,
  splitGroups,
} from '@fling/shared'
import chalk from 'chalk'
import type { ApiClient } from '../api.ts'
import { type CommandContext, requireClient } from '../context.ts'
import { BaseChangedError, deploy, resolveSiteName } from '../deploy.ts'
import { CliError, EXIT_NOT_LOGGED_IN } from '../errors.ts'
import { formsEnabled, formsHint, getForms, planForms } from '../forms.ts'
import { type PreparedInput, prepareInput } from '../inputs.ts'
import { loadInstance, loadInstanceWith } from '../instance.ts'
import {
  describeSkipped,
  hasRootIndex,
  htmlPages,
  NO_INDEX_WARNING,
  withHtmlListing,
} from '../manifest.ts'
import {
  describeChanges,
  type LinkChanges,
  linkAfter,
  onLink,
  readSiteLink,
  type SiteLink,
  writeSiteLink,
} from '../pull.ts'
import { waitWithSpinner } from '../ready.ts'
import {
  buildSiteManifest,
  describeBundle,
  findServer,
  type ServerPlan,
  type SiteBuild,
  serverRequest,
} from '../server-build.ts'
import { getDataSummary } from '../site-data.ts'
import { egressOf, serverErrorOf, serverLine, serversEnabled } from '../site-server.ts'
import {
  accessLevelsEnabled,
  checkName,
  commentsEnabled,
  pathPublishEnabled,
  pullEnabled,
  type SitesBase,
  sitesBaseOf,
  siteUrlFor,
} from '../sites.ts'
import { box, brand } from '../ui/theme.ts'
import { formatBytes } from '../utils/output.ts'

export interface DeployCommandOptions {
  name?: string
  spa?: boolean
  public?: boolean
  /** who can open a new site: an access level (or one of its aliases, `parseAccessLevel`) */
  access?: string
  /** with `access` people (or groups): the addresses that may open it */
  add?: string[]
  /** with `access` groups (or people): the groups, by slug */
  group?: string[]
  /** never prompt */
  yes?: boolean
  /** No root index.html: true → generate a listing of the HTML pages; false → fling anyway. */
  listHtml?: boolean
  /** a path publish: the folder of the site to publish into */
  path?: string
  /** a pulled folder: publish without a base, over whatever is live */
  force?: boolean
  /** leave out the hint on adding a form */
  quiet?: boolean
}

export type NoIndexChoice = 'list' | 'fling'

/** Who can open a new site, from `--access`, `--add` and `--group`; checked before anything runs. */
export function accessChoice(
  opts: Pick<DeployCommandOptions, 'access' | 'add' | 'group' | 'public'>,
  bin = 'fling'
): { access?: AccessLevel; audience?: AudienceInput } {
  const emails = splitEmails(opts.add ?? [])
  const groups = splitGroups(opts.group ?? [])
  const named = emails.length + groups.length > 0
  let level: AccessLevel | undefined
  if (opts.access !== undefined) {
    const parsed = parseAccessLevel(opts.access)
    if (!parsed) {
      throw new CliError(`Unknown access "${opts.access}"`, {
        hint: 'Use only_me, members, groups, people or public.',
      })
    }
    level = parsed
  } else if (named) level = emails.length ? 'people' : 'groups'
  if (!level) return {}
  if (opts.public) throw new CliError('Use --access or --public, not both')
  if (needsAudience(level) && !named) {
    throw new CliError(`--access ${level} needs someone to let in`, {
      hint: `Add --add <emails> or --group <slugs> (\`${bin} groups\` lists them).`,
    })
  }
  if (!needsAudience(level) && named) {
    throw new CliError(`--access ${level} lets no one else in: leave out --add and --group`)
  }
  return { access: level, ...(needsAudience(level) ? { audience: { emails, groups } } : {}) }
}

export async function runDeploy(
  ctx: CommandContext,
  input: string | undefined,
  opts: DeployCommandOptions
): Promise<void> {
  const path = resolve(input ?? '.')
  const found = await stat(path).catch(() => null)
  if (!found)
    throw new CliError(`No such file or folder: ${input ?? '.'}`, {
      hint: `Give the path to a folder, .html, .zip or other file, e.g. \`${ctx.binName} deploy ./dist\`.`,
    })
  const linked = found.isDirectory() ? await linkedTo(ctx, await readSiteLink(path), opts) : null
  if (linked) ctx = linked.ctx
  const link = linked?.link ?? null
  const client = requireClient(ctx)
  const ask = ctx.interactive && !opts.yes
  const choice = accessChoice(opts, ctx.binName)
  const folder = publishFolder(ctx, opts)
  // Where the site will be served and who can see it: from the instance stored at login.
  // (Asked for an access level, a path or a base: fetched again if the stored copy predates them.)
  const needs =
    folder !== undefined
      ? 'pathPublish'
      : link && !opts.force
        ? 'pull'
        : choice.access
          ? 'accessLevels'
          : null
  let instance = needs
    ? await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, needs)
    : await loadInstance(ctx.store, ctx.config, ctx.fetch)
  // A folder with a forms file needs a Fling with forms: asked again if the stored copy predates them.
  const hasFormsFile =
    found.isDirectory() && (await stat(join(path, FORMS_FILE)).catch(() => null)) !== null
  if (hasFormsFile && !formsEnabled(instance)) {
    instance = await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, 'forms')
  }
  const base = sitesBaseOf(instance)
  if (folder !== undefined && !pathPublishEnabled(instance)) {
    throw new CliError(`${instance?.name ?? 'This Fling'} can't publish to a path yet`, {
      hint: 'Leave out --path to publish the whole site, or ask its operator to update it.',
    })
  }
  if (link && !opts.force && !pullEnabled(instance)) {
    throw new CliError(`${instance?.name ?? 'This Fling'} can't publish on a pulled version yet`, {
      hint: 'Deploy with --force to replace the whole site with the folder, or ask its operator to update it.',
    })
  }
  if (choice.access && instance && !accessLevelsEnabled(instance)) {
    throw new CliError(`${instance.name} can't take --access yet`, {
      hint: `Leave it out, then use \`${ctx.binName} access\` or \`${ctx.binName} visibility\`.`,
    })
  }

  const prepared = await prepareInput(path, {
    markdown: instance?.capabilities.markdown === true,
    configDir: ctx.store.dir,
  })
  try {
    const { access: _asked, path: _path, ...rest } = opts
    await deployPrepared(
      ctx,
      client,
      instance,
      base,
      prepared,
      { ...rest, ...choice, folder, link },
      ask
    )
  } finally {
    await prepared.cleanup()
  }
}

/**
 * The folder's site link and the context to deploy it in (the Fling it was pulled from), when the
 * deploy builds on it; null to deploy it as a plain folder.
 */
async function linkedTo(
  ctx: CommandContext,
  link: SiteLink | null,
  opts: DeployCommandOptions
): Promise<{ link: SiteLink; ctx: CommandContext } | null> {
  if (!link) return null
  const plain = (why: string) => {
    ctx.log.info(`The folder was pulled from ${link.name} on ${link.server}; ${why}`)
    return null
  }
  if (opts.name !== undefined && opts.name !== link.name) {
    return plain(`deploying it to ${opts.name} as a plain folder.`)
  }
  if (opts.path !== undefined) return plain('--path deploys it as a plain folder.')
  if (ctx.config.serverUrl === link.server) return { link, ctx }
  if (ctx.config.serverUrlSource === 'flag' || ctx.config.serverUrlSource === 'env') {
    return plain(`deploying it to ${ctx.config.serverUrl} as a plain folder.`)
  }
  const config = await ctx.store.resolve({ serverUrl: link.server })
  if (!config.apiKey) {
    throw new CliError(`Not signed in to ${link.server}, where the folder was pulled from`, {
      exitCode: EXIT_NOT_LOGGED_IN,
      hint: `Run \`${ctx.binName} login ${link.server}\` first.`,
    })
  }
  return { link, ctx: { ...ctx, config } }
}

/** `--path`, normalised; it needs `--name`. */
function publishFolder(ctx: CommandContext, opts: DeployCommandOptions): string | undefined {
  if (opts.path === undefined) return undefined
  const folder = normalizePathFolder(opts.path)
  if (folder === null) {
    throw new CliError(`Invalid --path "${opts.path}"`, {
      hint: `Use one top-level folder of the site, like PAY-412 (no dotfiles, at most ${MAX_PATH_FOLDER_LENGTH} characters): it becomes that folder's Path. Nested folders go inside it.`,
    })
  }
  if (opts.name === undefined) {
    throw new CliError('--path needs --name: the site to publish into', {
      hint: `e.g. \`${ctx.binName} deploy ./report --name changelog --path ${folder}\`.`,
    })
  }
  return folder
}

async function deployPrepared(
  ctx: CommandContext,
  client: ApiClient,
  instance: InstanceMetadata | null,
  base: SitesBase | null,
  prepared: PreparedInput,
  opts: Omit<DeployCommandOptions, 'access' | 'path'> &
    ReturnType<typeof accessChoice> & { folder?: string; link: SiteLink | null },
  ask: boolean
): Promise<void> {
  const { link } = opts
  // Where the folder lands in the site: a path publish's folder, or the folder a pull was of.
  const folder = opts.folder ?? link?.path
  const inFolder = (file: string) => (folder === undefined ? file : `${folder}/${file}`)
  const built = await buildFolder(ctx, prepared.dir, instance, folder)
  instance = built.instance
  let local = built.local
  const server = built.server
  for (const note of built.notes) ctx.log.warn(note)
  if (server) ctx.log.info(describeBundle(server))
  local.skipped.dotfiles.unshift(...prepared.skippedDotfiles)
  // Never flung, whatever the flags: say so, so nobody wonders where .env went.
  for (const line of describeSkipped(local.skipped)) ctx.log.info(line)
  let name = link
    ? link.name
    : opts.name !== undefined
      ? resolveSiteName(prepared.dir, opts.name)
      : prepared.defaultName
  if (!link && opts.name === undefined && ask) {
    name = await confirmSiteName(ctx, client, name, base)
  }

  // A pulled site is published as it is: no listing page is added to it.
  if (!link && !hasRootIndex(local, instance?.capabilities.markdown === true)) {
    const pages = htmlPages(local).length
    const root = base ? siteUrlFor(name, base) + (folder ? `${folder}/` : '') : 'the site root'
    const warning = `No index.html ${folder ? `in ${folder}/` : 'at the root'} — ${root} will show a 404.`
    const choice: NoIndexChoice =
      opts.listHtml === true
        ? 'list'
        : opts.listHtml === false
          ? 'fling'
          : ask
            ? await askNoIndex(ctx, pages)
            : pages > 0
              ? 'list'
              : 'fling'
    if (choice === 'list') {
      local = await withHtmlListing(local, name)
      ctx.log.info(`Generated index.html listing ${pages} HTML page${pages === 1 ? '' : 's'}`)
    } else ctx.log.warn(warning)
  }

  const onBase = link && !opts.force ? onLink(link, local) : null
  const changes: LinkChanges | null = link ? onLink(link, local).changes : null
  const forms = await planForms({
    dir: prepared.dir,
    pages: local.files.map(f => inFolder(f.path)),
    layered: onBase !== null,
    pulledWithForms: onBase !== null && link?.forms !== undefined,
    instance,
    bin: ctx.binName,
    ...(folder === undefined ? {} : { path: folder }),
  })
  let progressShown = false
  let starting = 0
  const run = (confirmPublicServer: boolean) =>
    deploy(
      { client, fetch: ctx.fetch },
      {
        dir: prepared.dir,
        name,
        manifest: local,
        path: opts.folder ?? onBase?.path,
        ...(onBase
          ? {
              base: onBase.base,
              ...(link?.suggestions?.length ? { suggestions: link.suggestions } : {}),
            }
          : {}),
        spa: opts.spa ? true : undefined,
        public: opts.public,
        access: opts.access,
        audience: opts.audience,
        forms: forms.send,
        ...(server
          ? {
              ...serverRequest(server),
              ...(confirmPublicServer ? { confirmPublicServer: true } : {}),
              onFinalize: () => {
                starting = performance.now()
                progressShown = true
                ctx.progress('starting server…')
              },
            }
          : {}),
        onProgress: p => {
          if (p.total === 0) return
          progressShown = true
          ctx.progress(
            `${progressBar(p.totalBytes ? p.bytes / p.totalBytes : p.uploaded / p.total)} uploading ${p.uploaded}/${p.total} files · ${formatBytes(p.bytes)}/${formatBytes(p.totalBytes)}`
          )
        },
      }
    )
      .catch((error: unknown) => {
        if (server) throw serverRefusal(ctx, name, prepared.dir, server, error)
        if (!(error instanceof BaseChangedError)) throw error
        const dir = relative(process.cwd(), prepared.dir) || '.'
        throw new BaseChangedError(
          error.siteName,
          error.base,
          `Pull it again into another folder (\`${ctx.binName} pull ${name} ${dir}-latest\`), redo your changes there and deploy that; or \`${ctx.binName} deploy ${dir} --force\` to replace what they published with this folder.`
        )
      })
      .finally(() => {
        if (progressShown) ctx.progress(null)
      })
  const result = await run(server !== null && opts.yes === true).catch(async (error: unknown) => {
    if (!(error instanceof PublicServerError)) throw error
    if (!ask) throw error
    ctx.log.warn(error.message)
    if (!(await ctx.confirm(`Publish ${name} with its server, callable by anyone?`))) {
      throw new CliError('Not flung: the site is public and has a server', {
        hint: 'Deploy it with --access members (or another level), or confirm with --yes.',
      })
    }
    return run(true)
  })
  // A pulled folder now stands for the version it made current.
  if (link) {
    await writeSiteLink(
      prepared.dir,
      linkAfter({ ...link, server: client.serverUrl }, result.versionId, local, forms.sha256)
    )
  }

  for (const warning of result.warnings) if (warning !== NO_INDEX_WARNING) ctx.log.warn(warning)
  for (const hint of result.hints) ctx.log.info(hint.message)
  if (result.suggestions) ctx.log.info(describeDeployTakeIn(result.suggestions))
  for (const line of describeIndexChanges(result.indexes)) ctx.log.info(line)
  if (server && starting > 0) {
    const secs = ((performance.now() - starting) / 1000).toFixed(1)
    const probe = server.config.health ? `GET ${server.config.health} answered` : 'started'
    ctx.log.info(`starting server… ${probe} in ${secs} s`)
  }
  const summary = changes
    ? `${describeChanges(changes)} since ${link?.versionId}`
    : `${result.fileCount} files, ${formatBytes(result.totalBytes)}`
  if (result.status === 'unchanged') ctx.log.info(`Unchanged ${chalk.dim(`(${summary})`)}`)
  else if (result.status === 'repointed')
    ctx.log.success(`Restored version ${result.versionId} ${chalk.dim(`(${summary})`)}`)
  else
    ctx.log.success(
      `Deployed ${result.name}${folder ? ` to /${folder}/` : ''} ${chalk.dim(`(${summary}; uploaded ${result.uploaded}, version ${result.versionId})`)}`
    )
  // A path publish's link is its folder.
  const url = folder ? new URL(`${folder}/`, result.url).href : result.url

  // A new or re-pointed version takes a few seconds to reach every edge: don't hand out a URL
  // that 404s. (`unchanged` was already live.)
  const ready =
    result.status === 'unchanged'
      ? true
      : // From the site's root, as the files are named there: a Path's are under its folder.
        (
          await waitWithSpinner(
            ctx.waitReady,
            result.url,
            local.files.map(f => inFolder(f.path)),
            { progress: ctx.progress, warn: m => ctx.log.warn(m) }
          )
        ).ready

  // Who can open it: a new site's access (asked for, or the instance's default) and how to
  // change it; an existing one's, which a deploy never changes.
  const members = instance ? privateAudience(instance) : 'anyone signed in to this Fling'
  const level = siteAccessLevel(result.site)
  const who = describeSiteAccess(result.site, members)
  if (!result.first && opts.access) {
    ctx.log.warn(
      `--access only applies to a new site: ${result.name} keeps its access. Change it with \`${ctx.binName} access ${result.name}\`.`
    )
  }
  // A server that keeps data: how much it holds now and its indexes' states (the owners' view).
  const usesData =
    server !== null &&
    (server.data.db || server.data.files) &&
    instance?.capabilities.siteData === true
  const dataSummary = usesData
    ? await getDataSummary(client, result.name).catch(() => null)
    : undefined
  const dataLines =
    dataSummary === undefined
      ? []
      : describeDataAfterDeploy(dataSummary, `\`${ctx.binName} data ${result.name}\``)
  const serverNotes = server
    ? [
        dataSummary
          ? `${serverLine(level, instance, server.config)} · ${dataLines[0]}`
          : serverLine(level, instance, server.config),
        ...(dataSummary ? dataLines.slice(1) : dataLines),
        `logs: \`${ctx.binName} logs ${result.name}\``,
      ]
    : []
  const accessNotes = result.first
    ? [
        `Who can open it: ${who}`,
        accessChangeHint('cli', result.name, {
          bin: ctx.binName,
          invites: instance?.capabilities.invites === true,
        }),
      ]
    : level === 'public'
      ? []
      : [`${who} Share it with a link: \`${ctx.binName} share ${result.name}\`.`]
  // With comments on, the review page is the link to share for feedback; the site URL follows.
  const review =
    instance && commentsEnabled(instance) ? reviewUrl(instance.appOrigin, result.name) : undefined
  const reviewNote = instance
    ? `Share for feedback (reviewers sign in to ${instance.name}):`
    : 'Share for feedback:'
  // The forms the version has: the ones sent, or (sending none on a layered deploy) the site's.
  // A Path has none of its own, so its deploy says nothing about forms.
  let formsSummary: FormsSummary | null = forms.check?.summary ?? null
  if (!formsSummary && folder === undefined && forms.send === undefined && formsEnabled(instance)) {
    const live = await getForms(client, result.name).catch(() => null)
    if (live?.config) formsSummary = checkFormsConfig(live.config).summary
  }
  const responsesUrl =
    formsSummary && instance ? responsesPageUrl(instance.appOrigin, result.name) : undefined
  const hint =
    formsEnabled(instance) && !formsSummary && folder === undefined
      ? formsHint(ctx.binName)
      : undefined
  const data = {
    status: result.status,
    site: result.site,
    ...(folder ? { path: folder, url } : {}),
    versionId: result.versionId,
    ...(result.hints.length ? { hints: result.hints } : {}),
    ...(result.indexes ? { indexes: result.indexes } : {}),
    ...(changes && link ? { base: opts.force ? null : link.versionId, changes } : {}),
    access: level,
    ...(result.first ? { created: true } : {}),
    ...(review ? { reviewUrl: review } : {}),
    ready,
    skipped: local.skipped,
    ...(server
      ? {
          server: {
            entry: server.entry,
            bundleBytes: server.size,
            ...(server.gzipped === undefined ? {} : { gzippedBytes: server.gzipped }),
            secrets: server.config.secrets,
            ...(server.config.health ? { health: server.config.health } : {}),
            egress: egressOf(instance),
            buildInputs: server.buildInputs,
            logs: `${ctx.binName} logs ${result.name}`,
            ...(dataSummary ? { data: dataSummary } : {}),
          },
        }
      : {}),
    ...(formsSummary
      ? {
          forms: {
            title: formsSummary.title,
            forms: formsSummary.forms,
            summary: formsSummaryLines(formsSummary),
            ...(responsesUrl ? { responsesUrl } : {}),
          },
        }
      : {}),
    ...(hint ? { formsHint: hint } : {}),
  }
  if (formsSummary && !ctx.json) {
    for (const line of formsSummaryLines(formsSummary)) ctx.log.info(line)
    if (responsesUrl) ctx.log.hint(`Responses and progress: ${responsesUrl}`)
  }
  ctx.out.data(data, () => {
    // On a terminal the URLs get a box; piped, the site URL stays the first line on its own so
    // `fling deploy … | pbcopy` works.
    if (ctx.out.tty)
      return box(
        [
          ...(review ? [chalk.dim(reviewNote), brand.url(review), '', chalk.dim('Site:')] : []),
          brand.url(url),
          ...serverNotes.map(n => chalk.dim(n)),
          ...accessNotes.map(n => chalk.dim(n)),
        ],
        chalk.bold(`flung · ${ACCESS_LABELS[level].toLowerCase()}`)
      )
    const lines = [chalk.bold(url)]
    if (review) lines.push(chalk.dim(`${reviewNote} ${review}`))
    for (const n of [...serverNotes, ...accessNotes]) lines.push(chalk.dim(n))
    return lines.join('\n')
  })
  if (hint && !opts.quiet && !ctx.json) ctx.log.hint(hint)
}

/** The folder's manifest with its server (server-build.ts), and the instance as it says. */
async function buildFolder(
  ctx: CommandContext,
  dir: string,
  instance: InstanceMetadata | null,
  folder: string | undefined
): Promise<SiteBuild & { instance: InstanceMetadata | null }> {
  const source = await findServer(dir)
  if (source && folder !== undefined) {
    throw new CliError(
      `A Path can't have a server: ${source.entry ?? '_fling/server.mjs'} runs at the site's root only`,
      {
        hint: 'Deploy the server to the site itself, without --path, or leave it out of the folder.',
      }
    )
  }
  // A folder with a server needs a Fling with servers: asked again if the stored copy predates them.
  if (source && serversEnabled(instance) !== true) {
    instance = await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, 'servers')
  }
  const built = await buildSiteManifest(dir, {
    servers: serversEnabled(instance),
    ...(instance ? { instanceName: instance.name } : {}),
  })
  return { ...built, instance }
}

/** A server on a public site, not yet confirmed (409 `public_server`). */
export class PublicServerError extends CliError {
  readonly code = 'public_server'
  constructor(message: string) {
    super(message, {
      hint: 'Confirm with --yes, or deploy with --access members (or another level).',
    })
    this.name = 'PublicServerError'
  }
}

/** A refusal of a deploy with a server, in words that say what to do next. */
export function serverRefusal(
  ctx: Pick<CommandContext, 'binName'>,
  name: string,
  dir: string,
  server: ServerPlan,
  error: unknown
): unknown {
  const details = serverErrorOf(error)
  if (!details || !(error instanceof Error)) return error
  if (details.code === 'public_server') return new PublicServerError(error.message)
  if (details.code === 'secrets_missing') {
    const names = details.secrets?.length ? details.secrets : server.config.secrets
    return new SecretsMissingError(ctx.binName, name, names, error.message, dir)
  }
  return error
}

/**
 * The version waits for its secrets (409 `secrets_missing`): it goes live as soon as they are set.
 * The hint names the command, with `--from` when the folder's .env has them.
 */
export class SecretsMissingError extends CliError {
  readonly code = 'secrets_missing'
  constructor(
    bin: string,
    readonly siteName: string,
    readonly secrets: string[],
    message: string,
    readonly dir: string
  ) {
    super(message, {
      hint: `Set ${secrets.length === 1 ? 'it' : 'them'}: \`${bin} secrets set ${siteName} ${secrets[0] ?? 'NAME'} < file\`, or \`${bin} secrets set ${siteName} --from .env ${secrets.join(' ')}\`. The version goes live as soon as the last is set; there is nothing to deploy again.`,
    })
    this.name = 'SecretsMissingError'
  }
}

const BAR_WIDTH = 20

/** `━━━━━━━━──────` for a fraction 0…1. */
function progressBar(fraction: number): string {
  const done = Math.round(Math.min(Math.max(fraction, 0), 1) * BAR_WIDTH)
  return brand.primary('━'.repeat(done)) + chalk.dim('─'.repeat(BAR_WIDTH - done))
}

/**
 * No root index.html, on a terminal: list the HTML pages on a generated index (the default when
 * there are any), fling anyway, or abort (the default when there are none).
 */
export async function askNoIndex(ctx: CommandContext, pages: number): Promise<NoIndexChoice> {
  const question =
    pages > 0
      ? 'No index.html at the root. [L]ist the HTML pages on a generated index page / [f]ling anyway (the root will 404) / [a]bort '
      : 'No index.html at the root (and no HTML pages to list). [f]ling anyway (the root will 404) / [A]bort '
  for (;;) {
    const answer = (await ctx.prompt(question)).trim().toLowerCase()
    if (pages > 0 && (answer === '' || answer === 'l' || answer === 'list')) return 'list'
    if (answer === 'f' || answer === 'fling') return 'fling'
    if (answer === 'a' || answer === 'abort' || answer === 'n' || answer === 'no' || answer === '')
      throw new CliError('Not flung: no index.html at the root', {
        hint: 'Fling the folder that contains index.html (your build output, e.g. ./dist), or pass --list-html / --no-list-html.',
      })
  }
}

/**
 * Show the generated name (and whether it is new, yours or taken) and let the user accept it,
 * type another, or abort. Loops until a usable name is accepted.
 */
export async function confirmSiteName(
  ctx: CommandContext,
  client: ApiClient,
  generated: string,
  base: SitesBase | null
): Promise<string> {
  const where = (n: string) => (base ? ` → ${siteUrlFor(n, base)}` : '')
  const describe = (n: string, note: string) =>
    ctx.log.info(`Site name: ${chalk.bold(n)}${where(n)}  ${chalk.dim(`(${note})`)}`)

  let candidate = generated
  for (;;) {
    const check = await checkName(client, candidate)
    let proposal: string | undefined
    if (check.status === 'available' || check.status === 'yours') {
      proposal = candidate
      describe(candidate, check.status === 'yours' ? 'updates your existing site' : 'new')
    } else {
      const why = check.status === 'taken' ? 'is taken' : 'is not a valid site name'
      const alternatives = check.suggestions.length
        ? ` Suggestions: ${check.suggestions.join(', ')}`
        : ''
      ctx.log.warn(`${candidate} ${why}.${alternatives}`)
      proposal = check.suggestions[0]
      if (proposal) describe(proposal, 'new')
    }

    for (;;) {
      const question = proposal
        ? `Use "${proposal}"? [Y/n or type another name] `
        : 'Type a site name (or n to abort): '
      const answer = (await ctx.prompt(question)).trim()
      if (proposal && (answer === '' || /^y(es)?$/i.test(answer))) return proposal
      if (/^no?$/i.test(answer))
        throw new CliError('Aborted — nothing was flung', {
          hint: 'Pass --name <name> to choose the site name up front.',
        })
      if (answer === '') continue
      if (!isValidSiteName(answer)) {
        ctx.log.warn(
          `"${answer}" is not a valid site name: use lowercase letters, digits and single hyphens (max ${SITE_NAME_MAX}); some names are reserved.`
        )
        continue
      }
      candidate = answer
      break
    }
  }
}
