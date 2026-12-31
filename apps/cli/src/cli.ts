/**
 * CLI entry point. Wires commander to the thin command modules; the ONE place that maps errors to
 * exit codes (0 ok · 1 error · 2 not logged in · 3 forbidden) and prints them. Global `--server`
 * and `--json` apply to every command. Bare `fling` prints help; `fling <path>` deploys when the
 * path exists (route.ts). After each command it says, on stderr, when the server runs a newer Fling
 * release than this CLI (update-check.ts).
 */
import {
  DEFAULT_SITE_SORT,
  DELETED_PAGE,
  DELETED_PAGE_MAX,
  FORM_TEMPLATE_NAMES,
  FORMS_FILE,
  REACTION_NAMES,
  REACTIONS,
  RESPONSE_EXPORT_FORMATS,
  SITE_LIST_PAGE_MAX,
  SITE_SORTS,
} from '@fling/shared'
import { METRIC_DAYS, METRIC_MONTHS } from '@fling/shared/metrics'
import { PATHS_TEMPLATE_DESCRIPTIONS, PATHS_TEMPLATE_NAMES } from '@fling/shared/paths-templates'
import chalk from 'chalk'
import { Command, InvalidArgumentError, Option } from 'commander'
import { runAdminArchivePolicy, runAdminDeleted } from './commands/admin.ts'
import { runLogin, runLogout, runUse, runWhoami } from './commands/auth.ts'
import { runComment, runComments, runReact, runResolve, runUncomment } from './commands/comments.ts'
import { type DataCommandOptions, runData } from './commands/data.ts'
import { runDeploy } from './commands/deploy.ts'
import { runDev } from './commands/dev.ts'
import { runDoctor } from './commands/doctor.ts'
import { runForms, runFormsCheck, runFormsInit, runResponses } from './commands/forms.ts'
import {
  runGroupCreate,
  runGroupDelete,
  runGroupMembers,
  runGroupRename,
  runGroupShow,
  runGroups,
} from './commands/groups.ts'
import {
  runNotifications,
  runNotificationsMute,
  runNotificationsSent,
  runNotificationsSet,
} from './commands/notifications.ts'
import {
  pathsHomeChoice,
  runPathArchive,
  runPathDelete,
  runPaths,
  runPathsCheck,
  runPathsInit,
} from './commands/paths.ts'
import { runPull } from './commands/pull.ts'
import { runLogs, runSecretsList, runSecretsRemove, runSecretsSet } from './commands/servers.ts'
import { runSetup } from './commands/setup.ts'
import {
  type ListOptions,
  runAccess,
  runArchive,
  runFiles,
  runInfo,
  runKeep,
  runList,
  runListShared,
  runRemove,
  runRoles,
  runRollback,
  runShare,
  runStats,
  runVersions,
  runVisibility,
} from './commands/sites.ts'
import { runSuggestions } from './commands/suggestions.ts'
import {
  runWebhookActive,
  runWebhookAdd,
  runWebhookDeliveries,
  runWebhookRemove,
  runWebhooks,
  runWebhookTest,
  WEBHOOK_EVENTS_HELP,
} from './commands/webhooks.ts'
import { ENV } from './config.ts'
import { type CommandContext, createContext } from './context.ts'
import { CliError, exitCodeFor } from './errors.ts'
import { runMcpServer } from './mcp.ts'
import { BIN_NAME, VERSION } from './package-info.ts'
import { routeArgs, routeOptionsFor } from './route.ts'
import { brand, logo } from './ui/theme.ts'
import { noticeAfterCommand } from './update-check.ts'
import { createLogger } from './utils/logger.ts'
import { formatJson } from './utils/output.ts'

interface GlobalOptions {
  server?: string
  json?: boolean
}

const program = new Command()
program
  .name(BIN_NAME)
  .description('Fling a folder of static files at Fling and get a link back')
  .version(VERSION)
  .option(
    '--server <url>',
    `server for this command: a URL, or the host of one you signed in to (default: $${ENV.url}, else the current one)`
  )
  .option('--json', 'print JSON instead of human output', false)
  .showHelpAfterError()
  .configureHelp({
    sortSubcommands: false,
    styleTitle: title => chalk.bold(brand.primary(title)),
    styleCommandText: text => chalk.bold(text),
    styleSubcommandText: text => brand.accent(text),
    styleOptionText: text => brand.accent(text),
    styleArgumentText: text => chalk.dim(text),
  })
  .addHelpText('before', () =>
    process.stdout.isTTY ? logo({ columns: process.stdout.columns }) : ''
  )
  .addHelpText(
    'after',
    () => `
${chalk.bold(brand.primary('Examples:'))}
  $ ${BIN_NAME} login https://fling.example.com  sign in to your Fling (once; there is no default)
  $ ${BIN_NAME} setup                      sign in and add Fling to Claude Code / Claude Desktop
  $ ${BIN_NAME} use                        list the Flings you signed in to; \`use <url>\` switches
  $ ${BIN_NAME} deploy ./dist --name my-app → https://my-app.<your sites domain>
  $ ${BIN_NAME} ./dist                     the same: an existing path deploys
  $ ${BIN_NAME} ./dist --yes               no prompts (CI): use the generated name, fail if it is taken
  $ ${BIN_NAME} "Pitch Deck.html"          a single page
  $ ${BIN_NAME} site.zip                   a zip of a site
  $ ${BIN_NAME} share my-app               public link for people who can't sign in

${chalk.dim(`Exit codes: 0 ok · 1 error · 2 not logged in · 3 forbidden
Env:        ${ENV.apiKey} · ${ENV.url} · ${ENV.configDir} · ${ENV.debug}`)}`
  )

/** An option's value as a whole number of at least 1 (commander's usage error otherwise). */
function positiveInt(flag: string) {
  return (value: string) => {
    const n = Number(value)
    if (!Number.isInteger(n) || n < 1) {
      throw new InvalidArgumentError(`${flag} takes a whole number of at least 1`)
    }
    return n
  }
}

/** Run a command with a context built from the global options; print + exit-code any error. */
function action<A extends unknown[]>(handler: (ctx: CommandContext, ...args: A) => Promise<void>) {
  return async (...args: unknown[]) => {
    const command = args.at(-1) as Command
    const globals = command.optsWithGlobals<GlobalOptions>()
    let ctx: CommandContext | undefined
    try {
      ctx = await createContext({ server: globals.server, json: globals.json })
      await handler(ctx, ...(args.slice(0, -1) as A))
    } catch (error) {
      report(error, ctx)
      process.exitCode = exitCodeFor(error)
    }
    if (ctx) await noticeAfterCommand(ctx, globals.server)
  }
}

function report(error: unknown, ctx: CommandContext | undefined): void {
  const log = ctx?.log ?? createLogger()
  const message = error instanceof Error ? error.message : String(error)
  log.error(message)
  if (error instanceof CliError && error.hint) log.hint(error.hint)
  if (ctx?.config.debug && error instanceof Error && error.stack) log.hint(error.stack)
  if (ctx?.json) {
    const { code, findings, paths, logs, secrets, imports } = error as {
      code?: unknown
      findings?: unknown
      paths?: unknown
      logs?: unknown
      secrets?: unknown
      imports?: unknown
    }
    process.stdout.write(
      `${formatJson({
        error: {
          message,
          exitCode: exitCodeFor(error),
          ...(typeof code === 'string' ? { code } : {}),
          ...(Array.isArray(findings) ? { findings } : {}),
          ...(Array.isArray(paths) ? { paths } : {}),
          ...(Array.isArray(logs) ? { logs } : {}),
          ...(Array.isArray(secrets) ? { secrets } : {}),
          ...(Array.isArray(imports) ? { imports } : {}),
        },
      })}\n`
    )
  }
}

// ---- deploy --------------------------------------------------------------------------------

program
  .command('deploy [path]')
  .helpGroup('Deploy:')
  .description(
    'deploy a folder (default: .), a single .html file, a .zip or any file. `fling <path>` is short for it'
  )
  .option(
    '-n, --name <name>',
    'site name — names are global, first come first served (default: generated from the project and folder, e.g. rocketpod-docs; you confirm it on a terminal)'
  )
  .option(
    '--path <folder>',
    'publish the folder as the Path at this top-level folder of the site (e.g. PAY-412, served at <site>/PAY-412/), with its own versions, owners and publishers; the rest of the site is untouched; one folder, not nested; needs --name (see `paths`)'
  )
  .option('--spa', 'single-page app: serve index.html for unknown paths')
  .option(
    '--access <level>',
    "who can open a new site: only_me, members (everyone signed in), groups, people or public (default: the Fling's, usually only_me). A deployed site keeps its access: see `access`"
  )
  .option('--add <emails...>', 'with --access people: the addresses that may open it')
  .option('--group <slugs...>', 'with --access groups: the groups whose members may open it')
  .option(
    '--public',
    'make the site public: anyone can open it, reviewing still needs sign-in (on every deploy; for a new site prefer --access public)'
  )
  .option(
    '-y, --yes',
    'never prompt: accept the generated name; without index.html, list the HTML pages (or fling anyway if there are none)'
  )
  .option('--list-html', 'no index.html at the root: generate one listing the HTML pages')
  .option('--no-list-html', 'no index.html at the root: fling anyway (the root will 404)')
  .option(
    '--force',
    'a pulled folder: publish it without a base, replacing whatever is live (even if someone published since you pulled)'
  )
  .option('-q, --quiet', `leave out the hint on adding a form (${FORMS_FILE})`)
  .action(
    action(
      (
        ctx,
        path: string | undefined,
        opts: {
          name?: string
          spa?: boolean
          access?: string
          add?: string[]
          group?: string[]
          public?: boolean
          yes?: boolean
          listHtml?: boolean
          path?: string
          force?: boolean
          quiet?: boolean
        }
      ) => runDeploy(ctx, path, opts)
    )
  )

program
  .command('pull <name> [dir]')
  .helpGroup('Deploy:')
  .description(
    "download a site's files into dir (default: ./<name>) to change them; `deploy` in that folder publishes on the version pulled"
  )
  .option(
    '--version-id <id>',
    'another version than the live one (owners and publishers; ids from `versions`)'
  )
  .option('--path <folder>', 'only this Path of the site (e.g. PAY-412), at the top of dir')
  .option('--force', 'write into dir even if it is not empty')
  .option(
    '--no-suggestions',
    "write the published files without the site's open suggested edits spliced in"
  )
  .action(
    action(
      (
        ctx,
        name: string,
        dir: string | undefined,
        opts: { versionId?: string; path?: string; force?: boolean; suggestions?: boolean }
      ) => runPull(ctx, name, dir, opts)
    )
  )

// ---- setup and auth ------------------------------------------------------------------------

program
  .command('setup [url]')
  .helpGroup('Setup:')
  .description(
    'sign in (to the Fling at url, which becomes current), then add the Fling plugin to Claude Code and the extension to Claude Desktop'
  )
  .option('-y, --yes', 'do every step without asking')
  .option('-s, --scope <scope>', 'Claude Code plugin scope: user, project or local', 'user')
  .action(
    action((ctx, url: string | undefined, opts: { yes?: boolean; scope?: string }) =>
      runSetup(ctx, { ...opts, url })
    )
  )
program
  .command('doctor')
  .helpGroup('Setup:')
  .description(
    'check this machine: the CLI, its config, each Fling, Claude Code and Claude Desktop (changes nothing)'
  )
  .action(action(ctx => runDoctor(ctx)))
program
  .command('login [url]')
  .helpGroup('Setup:')
  .description(
    'sign in through the browser to the Fling at url and store an API key; it becomes the current server (default: the current one)'
  )
  .action(
    action(async (ctx, url: string | undefined) => {
      await runLogin(ctx, url)
      ctx.log.hint(`Next: \`${BIN_NAME} setup\` adds Fling to Claude Code and Claude Desktop.`)
    })
  )
program
  .command('use [url]')
  .helpGroup('Setup:')
  .description(
    'switch to another Fling you signed in to (a URL or its host); without url, list them'
  )
  .action(action((ctx, url: string | undefined) => runUse(ctx, url)))
program
  .command('logout [url]')
  .helpGroup('Setup:')
  .description(
    "remove a server's API key (default: the current server's, which stays current); any other server is forgotten"
  )
  .action(action((ctx, url: string | undefined) => runLogout(ctx, url)))
program
  .command('whoami')
  .helpGroup('Setup:')
  .description('show the signed-in user and the current server')
  .action(action(ctx => runWhoami(ctx)))
// `help` sits with the setup commands instead of under its own "Commands:" heading.
program.commandsGroup('Setup:').helpCommand('help [command]', 'show help for a command')

// ---- sites ---------------------------------------------------------------------------------

program
  .command('ls')
  .helpGroup('Sites:')
  .alias('list')
  .description('list your sites')
  .option('--archived', 'list archived sites')
  .addOption(
    new Option(
      '--shared',
      'list the sites others have shared with you instead of your own'
    ).conflicts('archived')
  )
  .addOption(
    new Option('--sort <order>', 'updated (newest first), created (newest first) or name (A–Z)')
      .choices(SITE_SORTS)
      .default(DEFAULT_SITE_SORT)
  )
  .addOption(
    new Option(
      '--limit <n>',
      `list one page of at most n sites (up to ${SITE_LIST_PAGE_MAX}), then the command for the next`
    ).argParser(positiveInt('--limit'))
  )
  .addOption(
    new Option('--after <cursor>', 'with --limit: list the page after this one (from its command)')
  )
  .action(
    action((ctx, opts: { shared?: boolean } & ListOptions) => {
      if (opts.after && opts.limit === undefined) throw new CliError('--after needs --limit')
      return opts.shared ? runListShared(ctx, opts) : runList(ctx, opts)
    })
  )
program
  .command('info <name>')
  .helpGroup('Sites:')
  .description('show a site')
  .action(action((ctx, name: string) => runInfo(ctx, name)))
program
  .command('stats [name]')
  .helpGroup('Sites:')
  .description(
    `a site's views and pushes over the last ${METRIC_DAYS} days and ${METRIC_MONTHS} months, and when it was last viewed and pushed (counts only); without a name, all your live sites together`
  )
  .action(action((ctx, name: string | undefined) => runStats(ctx, name)))
program
  .command('versions <name>')
  .helpGroup('Sites:')
  .description("list a site's versions (* = live)")
  .option('--path <folder>', "one of the site's Paths (e.g. PAY-412): list its own versions")
  .action(action((ctx, name: string, opts: { path?: string }) => runVersions(ctx, name, opts)))
program
  .command('files <name> [versionId]')
  .helpGroup('Sites:')
  .description("list the files in a site's live version (or in versionId)")
  .option('--path <folder>', "one of the site's Paths (e.g. PAY-412): the files of its version")
  .action(
    action((ctx, name: string, versionId: string | undefined, opts: { path?: string }) =>
      runFiles(ctx, name, versionId, opts)
    )
  )
program
  .command('rollback <name> <versionId>')
  .helpGroup('Sites:')
  .description('serve an earlier version again')
  .option(
    '--path <folder>',
    "one of the site's Paths (e.g. PAY-412): roll back only it (ids from `versions --path`)"
  )
  .action(
    action((ctx, name: string, versionId: string, opts: { path?: string }) =>
      runRollback(ctx, name, versionId, opts)
    )
  )
program
  .command('share <name>')
  .helpGroup('Sites:')
  .description('print (or create) a public share link — anyone with it can view the site')
  .option('--refresh', 'replace the link; the old one stops working')
  .option('--revoke', 'remove the link')
  .action(
    action((ctx, name: string, opts: { refresh?: boolean; revoke?: boolean }) =>
      runShare(ctx, name, opts)
    )
  )
program
  .command('visibility <name> <visibility>')
  .helpGroup('Sites:')
  .description(
    'private (sign-in required) or public (anyone can open the site; reviewing it still needs sign-in)'
  )
  .option('-y, --yes', 'making public a site with a server: confirm that anyone may call it')
  .action(
    action((ctx, name: string, visibility: string, opts: { yes?: boolean }) =>
      runVisibility(ctx, name, visibility, opts)
    )
  )
program
  .command('access <name>')
  .helpGroup('Sites:')
  .description(
    'show who can open a site, or change it: only you, everyone signed in, listed people and groups, or anyone'
  )
  .addOption(new Option('--only-me', 'only you can open it').conflicts(['members', 'public']))
  .addOption(new Option('--members', 'everyone signed in can open it').conflicts('public'))
  .addOption(
    new Option('--public', 'anyone can open it; reviewing still needs sign-in').conflicts([
      'add',
      'group',
      'clear',
    ])
  )
  .option(
    '--add <emails...>',
    'let these addresses in (comma-separated or repeated); where the Fling invites by sharing, an address from outside is invited as a reviewer'
  )
  .option('--remove <emails...>', 'take these addresses out')
  .option('--group <slugs...>', 'let these groups in (see `fling groups`)')
  .option('--remove-group <slugs...>', 'take these groups out')
  .option('--clear', 'empty the audience: everyone signed in can open it again')
  .option('-y, --yes', 'with --public on a site with a server: confirm that anyone may call it')
  .action(
    action(
      (
        ctx,
        name: string,
        opts: {
          add?: string[]
          remove?: string[]
          group?: string[]
          removeGroup?: string[]
          clear?: boolean
          onlyMe?: boolean
          members?: boolean
          public?: boolean
          yes?: boolean
        }
      ) => runAccess(ctx, name, opts)
    )
  )
program
  .command('suggestions <name> [level]')
  .helpGroup('Sites:')
  .description(
    'show who can suggest edits to a site and the suggestions waiting, or set who can: off (nobody), people (with --email and --group) or everyone who can open it'
  )
  .option('--email <emails...>', 'with people: these addresses may suggest (replaces the list)')
  .option('--group <slugs...>', 'with people: these groups may suggest (see `fling groups`)')
  .option('--reject <id>', 'reject this suggestion (yours is dropped instead)')
  .option('--path <folder>', "only this Path's suggestions (e.g. PAY-412)")
  .action(
    action(
      (
        ctx,
        name: string,
        level: string | undefined,
        opts: { email?: string[]; group?: string[]; reject?: string; path?: string }
      ) => runSuggestions(ctx, name, level, opts)
    )
  )
for (const [which, does] of [
  [
    'owners',
    'own it: publish, change its access and settings, its owners and publishers, delete it',
  ],
  [
    'publishers',
    "publish it and roll it back, but can't change its access or settings or delete it",
  ],
] as const) {
  program
    .command(`${which} <name>`)
    .helpGroup('Sites:')
    .description(
      `show who ${which === 'owners' ? 'owns' : 'publishes'} a site, or change it (${which} ${does})`
    )
    .option('--add <emails...>', `add these addresses (members of this Fling only)`)
    .option('--remove <emails...>', 'take these addresses out')
    .option('--set <emails...>', `make these addresses the whole list (groups stay)`)
    .option(
      '--group <slugs...>',
      'add these groups (see `fling groups`); whoever manages a group decides who is in it'
    )
    .option('--remove-group <slugs...>', 'take these groups out')
    .option(
      '--path <folder>',
      `one of the site's Paths (e.g. PAY-412): its own ${which}, besides the site's owners`
    )
    .action(
      action(
        (
          ctx,
          name: string,
          opts: {
            add?: string[]
            remove?: string[]
            set?: string[]
            group?: string[]
            removeGroup?: string[]
            path?: string
          }
        ) => runRoles(ctx, which, name, opts)
      )
    )
}
program
  .command('archive <name>')
  .helpGroup('Sites:')
  .description('take a site offline (404) but keep its files; undo with unarchive')
  .action(action((ctx, name: string) => runArchive(ctx, name)))
program
  .command('unarchive <name>')
  .helpGroup('Sites:')
  .description('bring an archived site back')
  .action(action((ctx, name: string) => runArchive(ctx, name, true)))
program
  .command('keep <name>')
  .helpGroup('Sites:')
  .description(
    'keep a site from the archive policy, which archives sites nobody views or publishes (owners; where the Fling has the policy); --off: stop keeping it'
  )
  .option('--off', 'stop keeping it: archived like any site once nobody uses it')
  .action(action((ctx, name: string, opts: { off?: boolean }) => runKeep(ctx, name, opts)))

program
  .command('rm <name>')
  .helpGroup('Sites:')
  .alias('delete')
  .description(
    'delete a site and all its versions; says first whether an admin can recover it (asks unless --yes)'
  )
  .option('-y, --yes', 'do not ask for confirmation')
  .action(action((ctx, name: string, opts: { yes?: boolean }) => runRemove(ctx, name, opts)))

// ---- paths ---------------------------------------------------------------------------------

const paths = program
  .command('paths')
  .helpGroup('Paths:')
  .description(
    "a site's top-level folders published on their own (`deploy --path`), each with its own versions and owners (default: list)"
  )
paths
  .command('list <name>', { isDefault: true })
  .alias('ls')
  .description(
    "list a site's Paths (`paths <name>`): folder, title, version, state, whether you can publish, updated"
  )
  .action(action((ctx, name: string) => runPaths(ctx, name)))
paths
  .command('archive <name> <folder>')
  .description('take a Path off the site (404) but keep its versions; undo with `paths unarchive`')
  .action(action((ctx, name: string, folder: string) => runPathArchive(ctx, name, folder)))
paths
  .command('unarchive <name> <folder>')
  .description('bring an archived Path back')
  .action(action((ctx, name: string, folder: string) => runPathArchive(ctx, name, folder, true)))
paths
  .command('delete <name> <folder>')
  .alias('rm')
  .description(
    'delete a Path and all its versions; says first whether an admin can recover it (asks unless --yes)'
  )
  .option('-y, --yes', 'do not ask for confirmation')
  .action(
    action((ctx, name: string, folder: string, opts: { yes?: boolean }) =>
      runPathDelete(ctx, name, folder, opts)
    )
  )
paths
  .command('init [dir]')
  .description(
    'write a starter home page (index.html) listing the Paths into dir (default: .), to deploy as the site root'
  )
  .addOption(
    new Option('-t, --template <name>', 'how it lists them')
      .choices(PATHS_TEMPLATE_NAMES)
      .default('minimal')
  )
  .option('--title <title>', "the page's title and heading")
  .option('--force', 'replace an existing index.html')
  .addHelpText(
    'after',
    () =>
      `\nTemplates:\n${PATHS_TEMPLATE_NAMES.map(n => `  ${n.padEnd(8)} ${PATHS_TEMPLATE_DESCRIPTIONS[n]}`).join('\n')}\n\n${pathsHomeChoice(BIN_NAME).join('\n')}`
  )
  .action(
    action(
      (
        ctx,
        dir: string | undefined,
        opts: { template?: string; title?: string; force?: boolean }
      ) => runPathsInit(ctx, dir, opts)
    )
  )
paths
  .command('check [path]')
  .description("check a home page's Paths block: a folder's index.html (default: .) or a file")
  .action(action((ctx, path: string | undefined) => runPathsCheck(ctx, path)))

// ---- groups --------------------------------------------------------------------------------

const groups = program
  .command('groups')
  .helpGroup('Groups:')
  .description(
    'named lists of people anyone can use in an audience; only the owner changes one (default: list)'
  )
groups
  .command('list', { isDefault: true })
  .alias('ls')
  .description('list the groups on this Fling')
  .option('--mine', 'only the groups you own')
  .option('--members <emails...>', 'only the groups of exactly these people (a,b or a b)')
  .action(action((ctx, opts: { mine?: boolean; members?: string[] }) => runGroups(ctx, opts)))
groups
  .command('create <slug>')
  .description('create a group you own (slug: lowercase letters, digits and single hyphens)')
  .option('--name <name>', 'its display name (default: the slug)')
  .option('--add <emails...>', 'put these addresses in it')
  .action(
    action((ctx, slug: string, opts: { name?: string; add?: string[] }) =>
      runGroupCreate(ctx, slug, opts)
    )
  )
groups
  .command('show <slug>')
  .description('show a group and its members')
  .action(action((ctx, slug: string) => runGroupShow(ctx, slug)))
groups
  .command('add <slug> <emails...>')
  .description('add people to a group you own')
  .action(
    action((ctx, slug: string, emails: string[]) => runGroupMembers(ctx, slug, emails, 'add'))
  )
groups
  .command('remove <slug> <emails...>')
  .description('take people out of a group you own')
  .action(
    action((ctx, slug: string, emails: string[]) => runGroupMembers(ctx, slug, emails, 'remove'))
  )
groups
  .command('rename <slug> <name>')
  .description('change the display name of a group you own')
  .action(action((ctx, slug: string, name: string) => runGroupRename(ctx, slug, name)))
groups
  .command('delete <slug>')
  .alias('rm')
  .description(
    'delete a group you own; anyone it let into a site loses access (asks first unless --yes)'
  )
  .option('-y, --yes', 'do not ask for confirmation')
  .action(action((ctx, slug: string, opts: { yes?: boolean }) => runGroupDelete(ctx, slug, opts)))

// ---- comments ------------------------------------------------------------------------------

program
  .command('comments <name>')
  .helpGroup('Comments:')
  .description("list a site's open comment threads (people leave them on its review page)")
  .option('-p, --path <path>', 'only this page, e.g. / or /docs/')
  .option('-a, --all', 'include resolved threads')
  .action(
    action((ctx, name: string, opts: { path?: string; all?: boolean }) =>
      runComments(ctx, name, opts)
    )
  )
program
  .command('comment <name> <text>')
  .helpGroup('Comments:')
  .description(
    'comment on a page of a site (default: its home page), reply to a thread, or edit your own comment'
  )
  .option('-p, --path <path>', 'the page, e.g. /docs/ or about.html')
  .option('-r, --reply <id>', 'reply to this thread')
  .option('-e, --edit <id>', 'replace the text of a comment you wrote')
  .action(
    action(
      (ctx, name: string, text: string, opts: { path?: string; reply?: string; edit?: string }) =>
        runComment(ctx, name, text, opts)
    )
  )
program
  .command('react <name> <id> <emoji>')
  .helpGroup('Comments:')
  .description(
    `react to a comment with ${REACTIONS.join(' ')} (or their names: ${REACTIONS.map(r => REACTION_NAMES[r]).join(', ')})`
  )
  .option('--remove', 'take your reaction back')
  .action(
    action((ctx, name: string, id: string, emoji: string, opts: { remove?: boolean }) =>
      runReact(ctx, name, id, emoji, opts)
    )
  )
program
  .command('resolve <name> <id>')
  .helpGroup('Comments:')
  .description('mark a comment thread resolved')
  .option('--reopen', 'reopen it instead')
  .action(
    action((ctx, name: string, id: string, opts: { reopen?: boolean }) =>
      runResolve(ctx, name, id, opts)
    )
  )
program
  .command('uncomment <name> <id>')
  .helpGroup('Comments:')
  .alias('delete-comment')
  .description('delete a comment (a thread goes with its replies; asks first unless --yes)')
  .option('-y, --yes', 'do not ask for confirmation')
  .action(
    action((ctx, name: string, id: string, opts: { yes?: boolean }) =>
      runUncomment(ctx, name, id, opts)
    )
  )

// ---- forms ---------------------------------------------------------------------------------

const forms = program
  .command('forms')
  .helpGroup('Forms:')
  .description(
    `structured feedback on the review page: labels, ratings, scores, eval judgements (${FORMS_FILE})`
  )
forms
  .command('show <name>', { isDefault: true })
  .description("show a site's forms (`forms <name>`): a line per form, then the config as JSON")
  .option('-p, --path <path>', 'only the forms on this page, e.g. / or /docs/')
  .action(action((ctx, name: string, opts: { path?: string }) => runForms(ctx, name, opts)))
forms
  .command('init [dir]')
  .description(`write a starter ${FORMS_FILE} into dir (default: .), the folder you deploy`)
  .addOption(
    new Option('-t, --template <name>', 'what it collects')
      .choices(FORM_TEMPLATE_NAMES)
      .default('labels')
  )
  .option('--title <title>', 'what the review page calls the forms (e.g. Evals, Scores)')
  .option('--force', `replace an existing ${FORMS_FILE}`)
  .action(
    action(
      (
        ctx,
        dir: string | undefined,
        opts: { template?: string; title?: string; force?: boolean }
      ) => runFormsInit(ctx, dir, opts)
    )
  )
forms
  .command('check [path]')
  .description(
    `check a folder's ${FORMS_FILE} (or a file) as a deploy will, against the folder's pages`
  )
  .action(action((ctx, path: string | undefined) => runFormsCheck(ctx, path)))
program
  .command('responses <name>')
  .helpGroup('Forms:')
  .description("list the responses to a site's forms and how far each has got")
  .option('--form <id>', 'only this form')
  .option('-p, --path <path>', 'only this page')
  .addOption(
    new Option('--format <format>', 'print the export instead of the table').choices(
      RESPONSE_EXPORT_FORMATS
    )
  )
  .option('-o, --output <file>', 'write the export to a file (default format: json)')
  .action(
    action(
      (
        ctx,
        name: string,
        opts: { form?: string; path?: string; format?: string; output?: string }
      ) => runResponses(ctx, name, opts)
    )
  )

// ---- webhooks ------------------------------------------------------------------------------

const webhooks = program
  .command('webhooks')
  .helpGroup('Webhooks:')
  .description(
    'URLs Fling POSTs a signed message to for each change on a site and its Paths: responses, suggested edits, publishes, comments (site owners; default: list)'
  )
webhooks
  .command('list <name>', { isDefault: true })
  .alias('ls')
  .description(
    "list a site's webhooks (`webhooks <name>`): id, URL, events, on or off, last delivery"
  )
  .action(action((ctx, name: string) => runWebhooks(ctx, name)))
webhooks
  .command('add <name>')
  .description(
    'add a webhook; prints the page where you copy its signing secret (never the secret itself)'
  )
  .requiredOption('--url <url>', 'where Fling POSTs: an https URL')
  .option('--events <events>', `only these events, comma-separated (${WEBHOOK_EVENTS_HELP})`)
  .action(
    action((ctx, name: string, opts: { url: string; events?: string }) =>
      runWebhookAdd(ctx, name, opts)
    )
  )
webhooks
  .command('enable <name> <id>')
  .description('turn a webhook on, such as one Fling turned off after its deliveries kept failing')
  .action(action((ctx, name: string, id: string) => runWebhookActive(ctx, name, id, true)))
webhooks
  .command('disable <name> <id>')
  .description('turn a webhook off, keeping it and its secret')
  .action(action((ctx, name: string, id: string) => runWebhookActive(ctx, name, id, false)))
webhooks
  .command('remove <name> <id>')
  .alias('rm')
  .description('remove a webhook: Fling stops sending to it and its secret is gone')
  .action(action((ctx, name: string, id: string) => runWebhookRemove(ctx, name, id)))
webhooks
  .command('test <name> <id>')
  .description('send a webhook a signed webhook.test message, within a couple of minutes')
  .action(action((ctx, name: string, id: string) => runWebhookTest(ctx, name, id)))
webhooks
  .command('deliveries <name> <id>')
  .description("a webhook's recent delivery attempts: time, event, HTTP status, duration")
  .action(action((ctx, name: string, id: string) => runWebhookDeliveries(ctx, name, id)))

// ---- notifications -------------------------------------------------------------------------

const notifications = program
  .command('notifications')
  .helpGroup('Notifications:')
  .description('what this Fling tells you about, and how (default: show the table)')
notifications
  .command('show', { isDefault: true })
  .description('show each event and channel: on or off, * where you chose it')
  .action(action(ctx => runNotifications(ctx)))
notifications
  .command('set <event> <channel> <value>')
  .description('turn one event on or off on a channel, or back to its default (on|off|default)')
  .action(
    action((ctx, event: string, channel: string, value: string) =>
      runNotificationsSet(ctx, event, channel, value)
    )
  )
notifications
  .command('mute')
  .description('stop all notifications (your choices are kept)')
  .action(action(ctx => runNotificationsMute(ctx, true)))
notifications
  .command('unmute')
  .description('turn notifications back on')
  .action(action(ctx => runNotificationsMute(ctx, false)))
notifications
  .command('sent')
  .description('list what was sent to you in the last 30 days')
  .action(action(ctx => runNotificationsSent(ctx)))

// ---- agents --------------------------------------------------------------------------------

// ---- site servers --------------------------------------------------------------------------

program
  .command('dev [dir]')
  .helpGroup('Site servers:')
  .description(
    'serve a folder (default: .) as its site will be served, its server (server.ts, fling.json) running beside it and rebuilt on save, at http://localhost:47180'
  )
  .option(
    '--as <email>',
    'requests arrive as this signed-in viewer (default: none, as on a public site)'
  )
  .option('--guest', 'with --as: the viewer is a guest, invited from outside as a reviewer')
  .option('--port <port>', 'listen on this port (default: 47180, else a free one)')
  .option('--spa', 'single-page app: serve index.html for unknown paths')
  .option('--reset-data', "empty the server's site data and files (in .fling/) before starting")
  .action(
    action(
      (
        ctx,
        dir: string | undefined,
        opts: { as?: string; guest?: boolean; port?: string; spa?: boolean; resetData?: boolean }
      ) => runDev(ctx, dir, opts)
    )
  )

const secrets = program
  .command('secrets')
  .helpGroup('Site servers:')
  .description(
    "a site's secrets, which its server reads as process.env.NAME (owners and publishers)"
  )
secrets
  .command('set <name> <secrets...>')
  .description(
    'set a secret, its value from stdin (asked, not shown, on a terminal); with --from, the named keys of a file. Never a value on the command line'
  )
  .option(
    '--from <file>',
    'read the values of the named secrets from this env file (e.g. .env), nothing else of it'
  )
  .action(
    action((ctx, name: string, names: string[], opts: { from?: string }) =>
      runSecretsSet(ctx, name, names, opts)
    )
  )
secrets
  .command('ls <name>')
  .description(
    "list a site's secrets: names, who set each and when (never values), and any its server needs that aren't set"
  )
  .action(action((ctx, name: string) => runSecretsList(ctx, name)))
secrets
  .command('rm <name> <secret>')
  .description('remove a secret; the server restarts without it')
  .action(action((ctx, name: string, secret: string) => runSecretsRemove(ctx, name, secret)))

program
  .command('logs <name>')
  .helpGroup('Site servers:')
  .description(
    "a site server's log: a line per request (with the viewer id) and what it printed, kept 7 days"
  )
  .option('--since <when>', 'from this long ago (15m, 1h, 2d) or this time (ISO)', '1h')
  .option('-f, --follow', 'keep printing new lines (every 2 seconds) until Ctrl-C')
  .action(
    action((ctx, name: string, opts: { since?: string; follow?: boolean }) =>
      runLogs(ctx, name, opts)
    )
  )

program
  .command('data [args...]')
  .helpGroup('Site servers:')
  .description(
    "a site server's data and files (owners and admins): `data <site>` sums them up; then ls <collection>, get|rm <collection> <id>, put <collection> <id> [json], files [prefix], export, import <file>, clear --yes"
  )
  .option(
    '--where <field=value>',
    'ls: only documents whose field has this value (repeatable; a declared index answers it)',
    (value: string, list: string[] = []) => [...list, value]
  )
  .option('--limit <n>', 'ls, files: how many on a page', positiveInt('--limit'))
  .option('--cursor <cursor>', 'ls, files: the next page, from the cursor the last one printed')
  .option('--desc', 'ls: newest (or highest) first')
  .option('--out <file>', 'export: the zip to write (default: <site>-data-<date>.zip)')
  .option('--yes', 'clear: delete every document and file without asking')
  .option('--from-dev [dir]', "export: fling dev's data in the folder (default: .), not a site's")
  .option('--to-dev [dir]', "import: into fling dev's data in the folder (default: .)")
  .addHelpText(
    'after',
    `
Examples:
  $ fling data photo-board                        collections, documents, indexes, files, quotas
  $ fling data photo-board ls posts --where state=live --limit 20
  $ fling data photo-board get posts 01JF…
  $ fling data photo-board export --out board.zip
  $ fling data import board.zip --to-dev ./photo-board`
  )
  .action(action((ctx, args: string[], opts: DataCommandOptions) => runData(ctx, args ?? [], opts)))

// ---- admin ---------------------------------------------------------------------------------

const admin = program
  .command('admin')
  .helpGroup('Admin:')
  .description("this Fling's admins only: deleted sites, the archive policy")
admin
  .command('deleted [name]')
  .description(
    "list deleted sites and Paths, a page at a time, newest first (name: one site name's): owner, who deleted it and when, size kept, Paths; restore or delete one for good from Admin → Deleted in the app"
  )
  .option('--oldest', 'oldest first')
  .option(
    '--limit <n>',
    `how many on a page (default ${DELETED_PAGE}, at most ${DELETED_PAGE_MAX})`,
    positiveInt('--limit')
  )
  .option('--cursor <cursor>', 'the next page, from the cursor the last one printed')
  .option('--all', 'every page')
  .action(
    action(
      (
        ctx,
        name: string | undefined,
        opts: { oldest?: boolean; limit?: number; cursor?: string; all?: boolean }
      ) => runAdminDeleted(ctx, name, opts)
    )
  )
admin
  .command('archive-policy')
  .description(
    'the archive policy: its settings, live or dry run, why it is paused, what it would or will do in the next 7 days and what it did lately; turn it live or back to dry run from Admin → Archive policy in the app'
  )
  .action(action(ctx => runAdminArchivePolicy(ctx)))

program
  .command('mcp')
  .helpGroup('Agents:')
  .description('run the MCP server on stdio (used by the Claude Code plugin)')
  .action(async (_opts: unknown, command: Command) => {
    const globals = command.optsWithGlobals<GlobalOptions>()
    await runMcpServer({ server: globals.server })
  })

async function main(): Promise<void> {
  const route = await routeArgs(process.argv.slice(2), routeOptionsFor(program))
  if (route.kind === 'help') {
    program.outputHelp()
    return
  }
  if (route.kind === 'unknown') {
    const log = createLogger()
    log.error(`"${route.arg}" is not a command, file or folder`)
    log.hint(
      `Run \`${BIN_NAME} --help\` for the commands, or \`${BIN_NAME} deploy <path>\` to deploy.`
    )
    process.exitCode = 1
    return
  }
  await program.parseAsync(route.args, { from: 'user' })
}

await main()
