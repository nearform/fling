/**
 * `fling mcp` (and the Claude Desktop extension, mcp-entry.ts) — a stdio MCP server exposing the
 * same operations as the CLI, for agents. It knows every Fling the CLI remembers
 * (`~/.fling/config.json`), re-read on every call so a `fling login` or `fling use` in another
 * terminal takes effect without a restart. Each call goes to the Fling its `server` argument names,
 * with that Fling's stored key; mcp-servers.ts decides what happens without one (the only Fling, the
 * pinned one, or, with several, a request to settle which). `fling_servers` lists them and switches
 * the current one; `fling_login` signs in to a known or new Fling.
 *
 * Tools shared with the remote connector (fling_publish, fling_list, …) take their names,
 * descriptions and schemas from `@fling/shared` mcp-tools, plus `server`. Descriptions and
 * instructions are written when the server starts: with one Fling they name it (its stored
 * `/.well-known/fling`), with none they stay generic, and with several they list them by host.
 * Local extras: fling_deploy (a file, zip or folder on this computer, found by name in Downloads
 * etc. — see locate.ts / inputs.ts), fling_pull (a site's files into a folder here, by default
 * ~/Documents/Claude/fling/<name>, which fling_deploy then publishes on the version pulled; pull.ts),
 * fling_find_files, fling_servers, fling_login and fling_doctor (doctor.ts, read-only). Never relies on Claude's sandbox paths or
 * network.
 *
 * When a known Fling runs a newer release than this server, the instructions say so, and so does
 * the first fling_publish or fling_deploy result of the session on such a Fling: Claude passes on
 * the update command, as the user never sees the CLI's own update line in Claude.
 *
 * stdout carries only the MCP protocol: nothing here logs, and errors become tool results.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import {
  ACCESS_NOTE,
  type AccessLevel,
  accessChangeHint,
  adminArchivePolicyUrl,
  archivePolicyOf,
  archivePolicyOnOf,
  COMMENTS_NOTE,
  changesAudience,
  checkFormsConfig,
  commentThreads,
  deletedText,
  describeArchivePolicy,
  describeAudience,
  describeComments,
  describeFormsSummary,
  describeGroup,
  describeGroups,
  describeMoreSites,
  describeNotificationSettings,
  describePathDetail,
  describePaths,
  describePathsCheck,
  describePublishHints,
  describeReadFiles,
  describeResponses,
  describeRoles,
  describeServerError,
  describeServerLive,
  describeSharedSite,
  describeSiteAccess,
  describeSiteArchive,
  describeSiteMetrics,
  describeUploadBegun,
  describeVersionFiles,
  encodeForAgent,
  FORMS_FILE,
  FORMS_HINT,
  FORMS_NOTE,
  type FormsSummary,
  formatLogLine,
  formsSummaryLines,
  formsTemplate,
  GUIDE_NOTE,
  INLINE_LARGE,
  type InstanceMetadata,
  isPathsLimitError,
  isSecretPath,
  isValidSitePath,
  MAX_DEPLOY_BYTES,
  MAX_PATH_FOLDER_LENGTH,
  MCP_READ_MAX_BYTES,
  type McpToolDef,
  type McpWording,
  mcpToolsFor,
  mcpWording,
  NEVER_PUBLISHED,
  NOT_READY_NOTE,
  NOTIFICATIONS_NOTE,
  needsAudience,
  normalizePathFolder,
  PATH_PUBLISH_NOTE,
  PATHS_LIMIT_NOTE,
  PULLED_SERVER_NOTE,
  PullResponseSchema,
  pageOfFiles,
  privateAudience,
  recoverableDeletesOf,
  responsesPageUrl,
  reviewUrl,
  SANDBOX_BLOCKED_NOTE,
  SERVER_BUNDLE,
  SERVER_CONFIG_FILE,
  SERVER_TEMPLATE,
  SERVER_TEMPLATE_CONFIG,
  SERVERS_NOTE,
  shareForFeedback,
  UploadBeginResponseSchema,
  UploadFinishResponseSchema,
} from '@fling/shared'
import { checkPathsIndex } from '@fling/shared/paths-index'
import { pathsTemplate } from '@fling/shared/paths-templates'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { type ApiClient, CliApiError, createApiClient, type FetchLike } from './api.ts'
import { getArchivePolicy, requireArchivePolicy, setKeep } from './archive-policy.ts'
import { type LoginResult, loginFlow } from './auth.ts'
import { findClaudeDesktop, runClaude } from './claude.ts'
import {
  type ConfigStore,
  createConfigStore,
  matchServer,
  type ResolvedConfig,
  serverToAdd,
  systemLocateOptions,
} from './config.ts'
import type { OpenLike } from './context.ts'
import { adminDeletedUrl, describeDeleted, listDeleted, restoreLine } from './deleted.ts'
import { BaseChangedError, deploy, NameTakenError, resolveSiteName } from './deploy.ts'
import { type DevServer, startDevServer } from './dev-server.ts'
import {
  type DoctorDeps,
  describeChecks,
  doctorExitCode,
  runChecks,
  systemDoctorDeps,
} from './doctor.ts'
import { CliError, EXIT_NOT_LOGGED_IN, NoServerError } from './errors.ts'
import { formsEnabled, getForms, getResponses, planForms, submitResponse } from './forms.ts'
import { defaultNameFor, prepareInput } from './inputs.ts'
import { loadFreshInstance, loadInstance, loadInstanceWith, releaseTracking } from './instance.ts'
import {
  FOUND_AS_GIVEN,
  findFiles,
  type LocateOptions,
  type Resolved,
  resolveInput,
} from './locate.ts'
import {
  describeSkipped,
  hasRootIndex,
  htmlPages,
  SecretFilesError,
  withHtmlListing,
} from './manifest.ts'
import {
  addServerOnStart,
  describeServer,
  isPinned,
  type KnownServer,
  knownServers,
  knownServersOf,
  rememberedServer,
  ServerNeededError,
  serverArgDescription,
  serverLabel,
  serversInstructions,
  serverToolNote,
} from './mcp-servers.ts'
import { NPX_COMMAND, VERSION } from './package-info.ts'
import {
  describeChanges,
  linkAfter,
  onLink,
  pullSite,
  readSiteLink,
  type SiteLink,
  writeSiteLink,
} from './pull.ts'
import { createReadyWaiter, type ReadyWaiter } from './ready.ts'
import { buildSiteManifest, findServer, serverRequest } from './server-build.ts'
import { checkSince, egressOf, readLogs, serverErrorOf, serversEnabled } from './site-server.ts'
import {
  accessLevelsEnabled,
  addComment,
  archiveSite,
  audiencesEnabled,
  changeGroupMembers,
  checkName,
  commentsEnabled,
  createGroup,
  deleteComment,
  deleteGroup,
  deleteSite,
  getGroup,
  getNotifications,
  getPath,
  getSite,
  groupsEnabled,
  listComments,
  listGroups,
  listPaths,
  listShared,
  listSharedPage,
  listSites,
  listSitesPage,
  notificationsEnabled,
  pathPublishEnabled,
  pathsEnabled,
  pathVersionFiles,
  pullEnabled,
  renameGroup,
  resolveComment,
  rollback,
  rollbackPath,
  setAccess,
  setAudience,
  setNotifications,
  setRoles,
  setVisibility,
  share,
  siteRolesEnabled,
  sitesBaseOf,
  sitesPattern,
  siteUrlFor,
  versionFiles,
  whoami,
} from './sites.ts'
import { getSiteMetrics, getYourSitesMetrics, metricsEnabled } from './stats.ts'
import { mcpUpdateNote, newerRelease } from './update-check.ts'
import { silentLogger } from './utils/logger.ts'
import { formatBytes } from './utils/output.ts'

export interface McpDeps {
  store?: ConfigStore
  fetch?: FetchLike
  /** Base for relative `path` arguments (default: process.cwd()). */
  cwd?: string
  /** `--server` given to `fling mcp`. */
  server?: string
  /** Where file names are looked up (default: this machine, with `cwd`). */
  locate?: LocateOptions
  /** Opens the sign-in page (default: the `open` package). */
  open?: OpenLike
  /** How long fling_login waits for the browser before returning (default 30 s). */
  loginWaitMs?: number
  /** How long the login listener stays up in the background (default 5 min). */
  loginTimeoutMs?: number
  /** Waits for a new site / share link to reach the edge (default: real polling, skipped by FLING_NO_WAIT and in tests). */
  waitReady?: ReadyWaiter
  /**
   * The Flings the descriptions name (runMcpServer reads them at start): one → its instance, none →
   * generic wording, several → listed by host.
   */
  servers?: KnownServer[]
  /** What fling_doctor checks with (default: this machine). */
  doctor?: Partial<DoctorDeps>
}

export const LOGIN_HINT = `Not logged in to Fling. Call fling_login (it opens the browser to sign in), or ask the user to run \`${NPX_COMMAND} login\` in a terminal (in Claude Code: \`! ${NPX_COMMAND} login\`), then try again.`

/** No server configured: only the user knows their Fling's address. */
export const NO_SERVER_HINT = `No Fling server is set up on this computer. Ask the user for their Fling's address, then call fling_login with it as \`server\` (or ask them to run \`${NPX_COMMAND} login <url>\` in a terminal; in Claude Code: \`! ${NPX_COMMAND} login <url>\`), then try again.`

/** Sent at `initialize`: how to use this (local) server. */
export const mcpLocalInstructions = (
  w: McpWording,
  opts: {
    comments?: boolean
    forms?: boolean
    notifications?: boolean
    /** some known Fling runs site servers */
    siteServers?: boolean
    servers?: readonly KnownServer[]
    /** A newer Fling release a known server runs (`newestRelease`). */
    newerRelease?: string | null
  } = {}
) =>
  [
    `${w.name} publishes static sites (HTML/CSS/JS, images, documents) at ${w.sitesPattern}. This server runs on the user's computer.`,
    ...(opts.newerRelease ? [mcpUpdateNote(opts.newerRelease)] : []),
    ...[serversInstructions(opts.servers ?? [])].filter(p => p !== undefined),
    'Content you created in this conversation (an HTML page, a report, a small app) that you wrote to files: never re-send their contents. ' +
      'Call fling_deploy with the path you wrote them to, even a sandbox path (/sessions/…/mnt/outputs/…): when Claude runs on this computer (Cowork) the file is here and is published from disk. ' +
      'If fling_deploy says the file is in your cloud sandbox, not on this computer, upload it from the sandbox: fling_upload_begin, run the `script` it returns there, then fling_upload_finish. ' +
      `If that script says your sandbox can't reach the Fling: ${SANDBOX_BLOCKED_NOTE} ` +
      `Content that is not in a file (no code execution): fling_publish with every file inline (text as utf8, binary as base64); if it is large (${INLINE_LARGE}), first suggest turning code execution on, and say why: inline means re-typing every file, which is slow, costly and can corrupt it.`,
    'A file or folder the user has on this computer (a downloaded .html, a .zip, a build folder): call fling_deploy with its path, or just its file name (e.g. "Pitch Deck.html") — ' +
      'it is looked up in Downloads, Desktop, Documents/Claude and Claude Desktop output folders. Use fling_find_files to see recent candidates when unsure which file the user means.',
    'To change a site that is already published, start from what is live: fling_pull downloads its files into a folder on this computer; edit them there, then fling_deploy that folder publishes on the version pulled, sending only what changed. ' +
      'If it says base_changed, someone published in between: pull again into another folder and redo the changes, rather than force over their work. ' +
      '(fling_read_files and fling_publish with `base` do the same inline, for content you edit in this conversation.)',
    'Confirm the site name with the user before publishing (fling_check_name shows whether it is free and, for a path, the generated name). Names are global, first come first served; when one is taken, offer the suggestions.',
    'When there is no home page (no index.html, nor a Markdown index.md, README.md or lone .md file) but there are HTML pages, fling_deploy and fling_publish do not publish: ask the user whether to generate an index page listing the pages (`listHtml: true`) or publish without one (`listHtml: false`, the root URL 404s), then retry.',
    NEVER_PUBLISHED,
    'Not logged in? Call fling_login, let the user finish signing in in the browser, then retry.',
    `${ACCESS_NOTE(w)} Use fling_share for a link people who cannot sign in can open. ${opts.comments ? 'Always give the user the links that come back: the review link first, as the one to share for feedback, then the site URL.' : 'Always give the user the URL that comes back.'}`,
    ...(opts.comments ? [COMMENTS_NOTE(w, { forms: opts.forms })] : []),
    ...(opts.comments && opts.forms
      ? [
          `${FORMS_NOTE(w)} A folder deployed with fling_deploy takes its forms from a ${FORMS_FILE} at its top.`,
        ]
      : []),
    ...(opts.notifications ? [NOTIFICATIONS_NOTE(w)] : []),
    ...(opts.siteServers ? [SERVERS_NOTE(w, { local: true })] : []),
    ...[GUIDE_NOTE(w)].filter(p => p !== undefined),
  ].join('\n\n')

type DeployOutcome =
  | { kind: 'needs_decision'; summary: string; data: unknown }
  | { kind: 'deployed'; summary: string; data: unknown }

/** The Fling a call goes to. */
interface Target {
  client: ApiClient
  url: string
  config: ResolvedConfig
  /** Its `/.well-known/fling` (stored; fetched once if missing). Null when it can't be had. */
  instance(): Promise<InstanceMetadata | null>
}

/** The tools whose results carry the update note (`mcpUpdateNote`). */
const PUBLISHING_TOOLS: ReadonlySet<string> = new Set(['fling_publish', 'fling_deploy'])

/** The newest release among the known Flings when it is newer than this server, else null. */
export function newestRelease(servers: readonly KnownServer[]): string | null {
  const newer = servers
    .map(s => newerRelease(s.instance?.release))
    .filter((r): r is string => r !== null)
  return newer.reduce<string | null>(
    (best, r) => (best && newerRelease(r, best) === null ? best : r),
    null
  )
}

/** The line a result naming URLs ends with: which Fling it went to. */
const onFling = (url: string, instance: InstanceMetadata | null) =>
  `\nFling: ${serverLabel(url)}${instance ? ` (${instance.name})` : ''}`

export function createMcpServer(deps: McpDeps = {}): McpServer {
  const store = deps.store ?? createConfigStore()
  const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))
  const cwd = deps.cwd ?? process.cwd()
  const locate: LocateOptions = deps.locate ?? { ...systemLocateOptions(), cwd }
  const waitReady: ReadyWaiter = deps.waitReady ?? createReadyWaiter()
  const servers = deps.servers ?? []
  const several = servers.length > 1
  const wording = mcpWording(several ? null : servers[0]?.instance)
  const mcpTools = mcpToolsFor(wording)
  const serverArg = z.string().min(1).max(500).optional().describe(serverArgDescription(servers))
  const note = serverToolNote(servers)

  /** A shared tool definition, with `server` and the note on choosing one. */
  const serverTool = <S extends z.ZodRawShape>(
    def: McpToolDef<S>,
    description = def.description
  ) => ({
    title: def.title,
    description: `${description}${note}`,
    inputSchema: { ...def.inputSchema, server: serverArg },
    annotations: def.annotations,
  })

  /** Wait for the edge; never throws. `ready: false` → append the "reload" note. */
  async function edgeReady(url: string, paths: readonly string[]) {
    const r = await waitReady(url, paths).catch(() => ({ ready: false, waitedMs: 0 }))
    return {
      ready: r.ready,
      note: r.ready ? '' : `\nNot reachable yet at ${url}: ${NOT_READY_NOTE}.`,
    }
  }

  /**
   * The resolved config for a call: the Fling `server` names, else the pinned one, else the only
   * one. With several and no `server`, the call is refused with the list (ServerNeededError).
   */
  async function choose(server: string | undefined, tool: string): Promise<ResolvedConfig> {
    if (server !== undefined)
      return store.resolve({ serverUrl: rememberedServer(await store.load(), server) })
    const resolved = await store.resolve({ serverUrl: deps.server })
    if (isPinned(resolved)) return resolved
    const config = await store.load()
    const known = knownServersOf(config)
    if (known.length > 1) throw new ServerNeededError(known, tool)
    const only = known[0]
    return !resolved.serverUrl && only ? store.resolve({ serverUrl: only.url }) : resolved
  }

  async function target(server: string | undefined, tool: string): Promise<Target> {
    const config = await choose(server, tool)
    if (!config.serverUrl) throw new NoServerError('fling')
    if (!config.apiKey) throw new CliError('Not logged in', { exitCode: EXIT_NOT_LOGGED_IN })
    const url = config.serverUrl
    let instance: Promise<InstanceMetadata | null> | undefined
    return {
      client: createApiClient({
        serverUrl: url,
        apiKey: config.apiKey,
        fetch: fetchImpl,
        ...releaseTracking(store, config),
      }),
      url,
      config,
      instance: () => {
        instance ??= loadInstance(store, config, fetchImpl)
        return instance
      },
    }
  }

  /** Who may open a private site on the call's Fling, for copy. */
  async function membersOn(target: Target) {
    const instance = await target.instance()
    return instance ? privateAudience(instance) : 'anyone signed in to this Fling'
  }

  /**
   * Refuse an access level the call's Fling doesn't know (an older server would ignore it), its
   * metadata fetched again when the stored copy predates them.
   */
  async function requireAccessLevels(target: Target) {
    const instance = await loadInstanceWith(store, target.config, fetchImpl, 'accessLevels')
    if (instance && !accessLevelsEnabled(instance)) {
      throw new CliError(
        `${instance.name} (${serverLabel(target.url)}) has no access levels yet: leave out \`access\`, then use fling_set_visibility or fling_set_audience`
      )
    }
  }

  /**
   * Refuse to change owners or publishers on a Fling without them, its metadata fetched again when
   * the stored copy predates them.
   */
  async function requireSiteRoles(target: Target) {
    const instance = await loadInstanceWith(store, target.config, fetchImpl, 'siteRoles')
    if (instance && !siteRolesEnabled(instance)) {
      throw new CliError(
        `${instance.name} (${serverLabel(target.url)}) has no site owners and publishers yet`
      )
    }
    return instance
  }

  /**
   * A path publish's folder, normalised, on a Fling that takes it (its metadata fetched again when
   * the stored copy predates it). Refused without it: an older server would ignore the path and
   * replace the whole site with the folder.
   */
  async function publishFolder(target: Target, raw: string) {
    const folder = normalizePathFolder(raw)
    if (folder === null) {
      throw new CliError(
        `Invalid path "${raw}": use one top-level folder of the site, like "PAY-412" (no dotfiles, at most ${MAX_PATH_FOLDER_LENGTH} characters)`
      )
    }
    const instance = await loadInstanceWith(store, target.config, fetchImpl, 'pathPublish')
    if (!pathPublishEnabled(instance)) {
      throw new CliError(
        `${instance?.name ?? 'This Fling'} (${serverLabel(target.url)}) can't publish to a path yet: publish the whole site instead`
      )
    }
    return folder
  }

  /**
   * Refuse to pull from, or publish on a base to, a Fling without it (its metadata fetched again
   * when the stored copy predates it): an older server would ignore `base` and replace the site.
   */
  async function requirePull(target: Target) {
    const instance = await loadInstanceWith(store, target.config, fetchImpl, 'pull')
    if (!pullEnabled(instance)) {
      throw new CliError(
        `${instance?.name ?? 'This Fling'} (${serverLabel(target.url)}) can't pull sites or publish on a pulled version yet`
      )
    }
  }

  /**
   * A Path's folder, normalised, on a Fling with Paths (its metadata fetched again when the stored
   * copy predates them).
   */
  async function pathOn(target: Target, raw: string) {
    const folder = normalizePathFolder(raw)
    if (folder === null) {
      throw new CliError(
        `"${raw}" is not a Path: give one top-level folder of the site, like "PAY-412"`
      )
    }
    await requirePaths(target)
    return folder
  }

  /** Refuse a Paths call to a Fling without them; returns its metadata. */
  async function requirePaths(target: Target) {
    const instance = await loadInstanceWith(store, target.config, fetchImpl, 'paths')
    if (instance && !pathsEnabled(instance)) {
      throw new CliError(`${instance.name} (${serverLabel(target.url)}) has no Paths`)
    }
    return instance
  }

  /** The Fling a pulled folder came from (its site link), to deploy it there; else undefined. */
  async function linkedServer(path: string): Promise<string | undefined> {
    try {
      const located = await resolveInput(path, locate)
      return located.isDirectory ? (await readSiteLink(located.path))?.server : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The update note a publishing result ends with, the first time in this session that the call's
   * Fling runs a newer release than this server.
   */
  let updateNoted = false
  async function updateNoteFor(t: Target): Promise<string> {
    if (updateNoted) return ''
    // Read again: the call's responses may have stored a newer release (Fling-Release).
    const stored = await store.resolve({ serverUrl: t.url }).catch(() => null)
    const release = newerRelease(
      (stored?.instance ?? (await t.instance().catch(() => null)))?.release
    )
    if (!release) return ''
    updateNoted = true
    return `\n${mcpUpdateNote(release)}`
  }

  /** Run an operation on the Fling the call chose, and shape its outcome as a tool result. */
  async function run(
    tool: string,
    server: string | undefined,
    op: (t: Target) => Promise<{ summary: string; data: unknown }>
  ): Promise<CallToolResult> {
    try {
      const t = await target(server, tool)
      const { summary, data } = await op(t)
      const update = PUBLISHING_TOOLS.has(tool) ? await updateNoteFor(t) : ''
      return textResult(`${summary}${update}\n\n${JSON.stringify(data, null, 2)}`)
    } catch (error) {
      return failure(error)
    }
  }

  /** Deploy a prepared folder: the listing decision, the deploy, and the name-taken message. */
  async function deployFolder(
    t: Target,
    dir: string,
    opts: {
      name: string
      nameGiven: boolean
      /** e.g. "the folder" — what a generated name came from. */
      nameFrom?: string
      spa?: boolean
      public?: boolean
      /** who can open the site if this creates it, with the audience for groups and people */
      access?: AccessLevel
      emails?: string[]
      groups?: string[]
      listHtml?: boolean
      /** a path publish: the folder of the site, as the agent wrote it */
      folder?: string
      retryWith: string
      /** Dotfiles already left out (from a zip or the inline files). */
      skippedDotfiles?: string[]
      /** A pulled folder's site link: publish on the version pulled, and update it after. */
      link?: SiteLink | null
      /** With `link`: publish without a base, over whatever is live. */
      force?: boolean
      /** The files are only those changed or added on this version; `remove` those to delete. */
      base?: string
      remove?: string[]
      /** a forms config given inline (null: none), instead of the folder's fling.forms.json */
      forms?: unknown
      /** the user said yes to a server on a public site */
      confirmPublicServer?: boolean
    }
  ): Promise<DeployOutcome> {
    if (opts.access) await requireAccessLevels(t)
    const link = opts.link ?? null
    if ((link && !opts.force) || opts.base !== undefined) await requirePull(t)
    const folder = opts.folder === undefined ? undefined : await publishFolder(t, opts.folder)
    // Where the files land in the site: a path publish's Path, or the Path a pull was of.
    const shownFolder = folder ?? link?.path
    const inFolder = (file: string) => (shownFolder === undefined ? file : `${shownFolder}/${file}`)
    const top = folder === undefined ? 'at the root' : `in /${folder}/`
    const source = await findServer(dir)
    if (source && shownFolder !== undefined) {
      throw new CliError(
        `A Path can't have a server: ${source.entry ?? SERVER_BUNDLE} runs at the site's root only. Publish the server to the site itself, without a path`
      )
    }
    const serversNow = source
      ? await loadInstanceWith(store, t.config, fetchImpl, 'servers')
      : await t.instance()
    const built = await buildSiteManifest(dir, {
      servers: serversEnabled(serversNow),
      ...(serversNow ? { instanceName: serversNow.name } : {}),
    })
    let local = built.local
    const siteServer = built.server
    local.skipped.dotfiles.unshift(...(opts.skippedDotfiles ?? []))
    const skippedNote = describeSkipped(local.skipped)
      .map(l => `\n${l}.`)
      .join('')
    let generatedIndex = false
    // A pulled site, or part of one, is published as it is: no listing page is added to it.
    const asItIs = link !== null || opts.base !== undefined
    if (!asItIs && !hasRootIndex(local, (await t.instance())?.capabilities.markdown === true)) {
      const pages = htmlPages(local).map(f => f.path)
      if (pages.length > 0 && opts.listHtml === undefined) {
        const shown = pages.slice(0, 20)
        return {
          kind: 'needs_decision',
          summary:
            `Not published yet: there is no index.html ${top}, but there ${pages.length === 1 ? 'is 1 HTML page' : `are ${pages.length} HTML pages`}. ` +
            'Ask the user whether to generate an index.html listing them (call again with `listHtml: true`) or to publish ' +
            `without one (\`listHtml: false\` — the root URL will 404, the pages still work at their own paths). Then call ${opts.retryWith} again with the same arguments plus \`listHtml\`.`,
          data: {
            status: 'needs_decision',
            htmlPages: shown,
            ...(pages.length > shown.length ? { moreHtmlPages: pages.length - shown.length } : {}),
            fileCount: local.files.length,
          },
        }
      }
      if (opts.listHtml) {
        local = await withHtmlListing(local, opts.name)
        generatedIndex = true
      }
    }
    const onBase = link && !opts.force ? onLink(link, local) : null
    const changes = link ? onLink(link, local).changes : null
    const layered = onBase !== null || opts.base !== undefined
    let instance = await t.instance()
    const forms = await planForms({
      dir,
      pages: local.files.map(f => inFolder(f.path)),
      layered,
      pulledWithForms: onBase !== null && link?.forms !== undefined,
      // A Fling whose stored metadata predates forms is asked again before a forms file is refused.
      instance: formsEnabled(instance)
        ? instance
        : await loadInstanceWith(store, t.config, fetchImpl, 'forms'),
      bin: 'fling',
      ...(opts.forms === undefined ? {} : { inline: opts.forms }),
      ...(shownFolder === undefined ? {} : { path: shownFolder }),
    })
    const result = await deploy(
      { client: t.client, fetch: fetchImpl },
      {
        dir,
        name: opts.name,
        manifest: local,
        path: folder ?? onBase?.path,
        ...(onBase
          ? {
              base: onBase.base,
            }
          : opts.base !== undefined
            ? { base: opts.base, partial: true, remove: opts.remove ?? [] }
            : {}),
        spa: opts.spa,
        ...(opts.access
          ? {
              access: opts.access,
              ...(needsAudience(opts.access)
                ? { audience: { emails: opts.emails ?? [], groups: opts.groups ?? [] } }
                : {}),
            }
          : { public: opts.public }),
        forms: forms.send,
        ...(siteServer
          ? {
              ...serverRequest(siteServer),
              ...(opts.confirmPublicServer ? { confirmPublicServer: true } : {}),
            }
          : {}),
      }
    ).catch((error: unknown) => {
      const refusal = serverErrorOf(error)
      const said =
        refusal && error instanceof Error
          ? describeServerError(refusal.code, error.message, refusal, {
              site: opts.name,
              retryWith: opts.retryWith,
              local: true,
            })
          : undefined
      if (said) throw new CliError(said)
      if (error instanceof BaseChangedError) {
        throw new CliError(
          `Not published: ${error.message}. ` +
            (link
              ? `Pull it again with fling_pull into another folder, redo the changes there and deploy that; or call ${opts.retryWith} again with \`force: true\` to replace what they published, only if the user says so.`
              : 'Read the files again with fling_read_files and redo the changes on the new version.')
        )
      }
      if (!(error instanceof NameTakenError)) throw error
      const how = opts.nameGiven ? '' : ` (generated from ${opts.nameFrom ?? 'the folder'})`
      const pick = error.suggestions.length
        ? ` Free alternatives: ${error.suggestions.join(', ')}.`
        : ''
      throw new CliError(
        `Not deployed: the site name "${error.siteName}"${how} is taken by someone else on ${serverLabel(t.url)}.${pick} ` +
          `Ask the user which name to use (one of these or their own), then call ${opts.retryWith} again with \`name\`.`
      )
    })
    if (link) await writeSiteLink(dir, linkAfter(link, result.versionId, local, forms.sha256))
    const what =
      result.status === 'unchanged'
        ? 'Unchanged — already live'
        : result.status === 'repointed'
          ? `Restored version ${result.versionId}`
          : changes && link
            ? `Deployed ${describeChanges(changes)} since version ${link.versionId}${link.path === undefined ? '' : ` in /${link.path}/`} (uploaded ${result.uploaded})`
            : opts.base !== undefined
              ? `Published ${result.fileCount} changed or added file${result.fileCount === 1 ? '' : 's'} on version ${opts.base} (the rest kept as it was)`
              : `Deployed ${result.fileCount} files${folder === undefined ? '' : ` to the Path /${folder}/ (the rest of the site untouched)`} (uploaded ${result.uploaded})`
    const warnings = result.warnings.length ? `\nWarnings:\n- ${result.warnings.join('\n- ')}` : ''
    const edge =
      result.status === 'unchanged'
        ? { ready: true, note: '' }
        : await edgeReady(
            result.url,
            local.files.map(f => inFolder(f.path))
          )
    const url = shownFolder === undefined ? result.url : new URL(`${shownFolder}/`, result.url).href
    instance = await t.instance()
    const review =
      instance && commentsEnabled(instance) ? reviewUrl(instance.appOrigin, result.name) : undefined
    // The version's forms: the ones sent, or (sending none on a layered deploy) the site's.
    // A Path has none of its own, so its deploy says nothing about forms.
    const onPath = shownFolder !== undefined
    let formsSummary: FormsSummary | null = forms.check?.summary ?? null
    if (!formsSummary && !onPath && forms.send === undefined && formsEnabled(instance)) {
      const live = await getForms(t.client, result.name).catch(() => null)
      if (live?.config) formsSummary = checkFormsConfig(live.config).summary
    }
    const responsesPage =
      formsSummary && instance ? responsesPageUrl(instance.appOrigin, result.name) : undefined
    const formsHint = formsEnabled(instance) && !formsSummary && !onPath ? FORMS_HINT : undefined
    const formsText =
      formsSummary && responsesPage ? `\n${describeFormsSummary(formsSummary, responsesPage)}` : ''
    const listing = generatedIndex ? ' — with a generated index.html listing the HTML pages' : ''
    const level = result.site.access ?? result.site.visibility
    const head = review
      ? `${what}${listing}.\n${shareForFeedback(review, instance?.name ?? 'Fling', formsSummary !== null)}\nSite: ${url} (${level})${formsText}`
      : `${what}: ${url} (${level})${listing}${formsText}`
    // A new site says who can open it (asked for, or the Fling's default) and how to change it; an
    // existing one asked for an access level says it kept its own.
    const who = describeSiteAccess(result.site, await membersOn(t))
    const access = result.first
      ? `\nWho can open it: ${who} ${accessChangeHint('mcp', result.name, { invites: instance?.capabilities.invites === true })}`
      : opts.access
        ? `\nIts access is unchanged (deploying never changes it for an existing site): ${who} ${accessChangeHint('mcp', result.name, { invites: instance?.capabilities.invites === true })}`
        : ''
    const serverText =
      siteServer && result.status !== 'unchanged'
        ? describeServerLive({
            name: result.name,
            secrets: siteServer.config.secrets,
            egress: egressOf(serversNow),
          })
        : ''
    const notes = built.notes.map(n => `\n${n}`).join('')
    return {
      kind: 'deployed',
      summary:
        `${head}${serverText}${access}${warnings}${notes}${describePublishHints(result.hints)}${skippedNote}${edge.note}${onFling(t.url, instance)}` +
        `\nTo check exactly which files the site has, call fling_files with name "${result.name}".` +
        (formsHint ? `\n${formsHint}` : ''),
      data: {
        status: result.status,
        ready: edge.ready,
        server: t.url,
        name: result.name,
        nameGenerated: !opts.nameGiven,
        versionId: result.versionId,
        site: result.site,
        ...(shownFolder === undefined ? {} : { path: shownFolder, url }),
        ...(changes && link ? { base: opts.force ? null : link.versionId, changes } : {}),
        ...(result.first ? { created: true } : {}),
        ...(review ? { reviewUrl: review } : {}),
        generatedIndex,
        warnings: result.warnings,
        skipped: local.skipped,
        ...(siteServer
          ? {
              server: {
                entry: siteServer.entry,
                bundleBytes: siteServer.size,
                secrets: siteServer.config.secrets,
                ...(siteServer.config.health ? { health: siteServer.config.health } : {}),
                egress: egressOf(serversNow),
                buildInputs: siteServer.buildInputs,
              },
            }
          : {}),
        ...(formsSummary
          ? {
              forms: {
                title: formsSummary.title,
                forms: formsSummary.forms,
                summary: formsSummaryLines(formsSummary),
                ...(responsesPage ? { responsesUrl: responsesPage } : {}),
              },
            }
          : {}),
        ...(formsHint ? { formsHint } : {}),
      },
    }
  }

  const server = new McpServer(
    { name: 'fling', version: VERSION },
    {
      instructions: mcpLocalInstructions(wording, {
        comments: servers.some(s => commentsEnabled(s.instance)),
        forms: servers.some(s => formsEnabled(s.instance)),
        notifications: servers.some(s => notificationsEnabled(s.instance)),
        siteServers: servers.some(s => serversEnabled(s.instance) === true),
        servers,
        newerRelease: newestRelease(servers),
      }),
    }
  )
  const {
    listHtml,
    spa,
    public: isPublic,
    access,
    emails,
    groups,
    forms: formsArg,
    confirmPublicServer,
  } = mcpTools.publish.inputSchema

  server.registerTool(
    'fling_deploy',
    {
      title: 'Deploy a file or folder from this computer',
      description:
        `Fling something that is on the user's computer and return its stable URL (${wording.sitesPattern}): ` +
        "a folder of static files (e.g. a build output like dist/), a single .html file (served as the site's index.html), " +
        'a .zip of a site (extracted; a single top-level folder is unwrapped), or any other single file (.pdf, .svg, .png…, ' +
        'served next to a generated page that shows it). `path` can be absolute, relative to the working directory, or just ' +
        'a file name ("Pitch Deck.html"): names are looked up, newest first, in Downloads, Desktop, Documents/Claude and ' +
        'Claude Desktop output folders, and the result says where the file was found. A Claude sandbox path ' +
        '(/sessions/<vm>/mnt/outputs/…) is mapped to the session folder on this computer when Claude runs here ' +
        '(Cowork); when the file is in a cloud sandbox instead, it says so: upload it from the sandbox with ' +
        'fling_upload_begin. ' +
        'Without `name`, a name is generated: from the file name for files ("Pitch Deck (1).html" → pitch-deck), from the ' +
        'project and folder for folders (~/work/rocketpod/docs → rocketpod-docs). Site names are one global namespace, first ' +
        'come first served — confirm the name with the user first (fling_check_name with `path` shows the generated one). ' +
        'If the name is taken it fails with free suggestions — ask the user to pick one, then retry with `name`. ' +
        'If there is no index.html but there are HTML pages, it does not deploy: ask the user whether to generate an index ' +
        'page listing them (`listHtml: true`) or deploy without one (`listHtml: false`), then retry. ' +
        `Re-deploying identical content is a no-op. ${ACCESS_NOTE(wording)} ` +
        `${PATH_PUBLISH_NOTE.replace('With `path`', 'With `sitePath`')} ` +
        'A folder made by fling_pull publishes to the site and Fling it was pulled from, on the version pulled: ' +
        'only what changed is sent, and if someone published the site since, it stops (base_changed) rather than ' +
        'replace their work; `force: true` replaces it anyway (only when the user says so). ' +
        `A ${FORMS_FILE} at the top of the folder is never published: it is the site's forms, for structured ` +
        'feedback (labels, ratings, scores, eval judgements) on the review page; `forms` passes one inline instead ' +
        '(fling_forms_template). ' +
        `A server.ts or server.js at the top of a folder (or the entry its ${SERVER_CONFIG_FILE} names) is its site server, ` +
        `where the Fling runs them: it is bundled with its dependencies into ${SERVER_BUNDLE} and run for /api/*; the ` +
        `entry, server/, ${SERVER_CONFIG_FILE}, package.json and lockfiles are build inputs, never published. ` +
        `${NEVER_PUBLISHED}${note}`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'File or folder on this computer: absolute, relative to the working directory, or just its name (looked up in Downloads, Desktop and Claude output folders)'
          ),
        name: z
          .string()
          .optional()
          .describe(
            'Site name (lowercase letters, digits, single hyphens; max 50). Defaults to a name generated from the file or folder'
          ),
        sitePath: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe(
            'Publish as the Path at this top-level folder of the site, e.g. "PAY-412" (served at <site>/PAY-412/); the rest of the site is untouched. Needs `name`. Omit to publish the site itself'
          ),
        spa,
        access,
        emails,
        groups,
        public: isPublic,
        listHtml,
        force: z
          .boolean()
          .optional()
          .describe(
            'A folder made by fling_pull: publish it without a base, replacing whatever is live even if someone published since. Only when the user says so'
          ),
        forms: formsArg.describe(
          `The site's forms config, instead of the folder's ${FORMS_FILE} (null: none). Omitted: the file, if any; without one, deploying a whole site removes its forms and a \`sitePath\` or pulled folder keeps them`
        ),
        confirmPublicServer,
        server: serverArg,
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async args =>
      run('fling_deploy', args.server ?? (await linkedServer(args.path)), async t => {
        const located = await resolveInput(args.path, locate)
        if (args.sitePath !== undefined && args.name === undefined) {
          throw new CliError(
            '`sitePath` needs `name`: the site to publish into. Ask the user which site, then call fling_deploy again'
          )
        }
        const prepared = await prepareInput(located.path, {
          markdown: (await t.instance())?.capabilities.markdown === true,
        })
        try {
          // A pulled folder builds on its pull, unless the call names another site, path or Fling.
          const found = prepared.kind === 'folder' ? await readSiteLink(prepared.dir) : null
          const link =
            found &&
            (args.name === undefined || args.name === found.name) &&
            args.sitePath === undefined &&
            found.server === t.url
              ? found
              : null
          const name = link
            ? link.name
            : args.name !== undefined
              ? resolveSiteName(prepared.dir, args.name)
              : prepared.defaultName
          const outcome = await deployFolder(t, prepared.dir, {
            link,
            force: args.force,
            name,
            nameGiven: args.name !== undefined || link !== null,
            nameFrom: prepared.kind === 'folder' ? 'the folder' : 'the file name',
            spa: args.spa,
            public: args.public,
            access: args.access,
            emails: args.emails,
            groups: args.groups,
            listHtml: args.listHtml,
            folder: args.sitePath,
            retryWith: 'fling_deploy',
            confirmPublicServer: args.confirmPublicServer,
            skippedDotfiles: prepared.skippedDotfiles,
            ...(args.forms === undefined ? {} : { forms: args.forms }),
          })
          const where =
            located.foundIn === FOUND_AS_GIVEN
              ? ''
              : `Found "${basename(located.path)}" in ${located.foundIn}: ${located.path}\n`
          return {
            summary: `${where}${outcome.summary}`,
            data: {
              ...(outcome.data as object),
              source: {
                path: located.path,
                foundIn: located.foundIn,
                kind: prepared.kind,
                ...(located.alternatives.length ? { alternatives: located.alternatives } : {}),
              },
            },
          }
        } finally {
          await prepared.cleanup()
        }
      })
  )

  server.registerTool(
    'fling_pull',
    {
      title: "Download a site's files to change them",
      description:
        "Download a site's files into a folder on this computer, to change some or all of them and publish again: " +
        `by default ~/Documents/Claude/fling/<name>. Then edit the files there and call fling_deploy with the folder: it publishes on the version pulled, sending only what changed. Anyone who can open the site may pull it; publishing needs an owner or publisher. \`path\` pulls one folder of the site (its files at the top of the folder); deploying it keeps the rest of the site. ` +
        'If the folder is not empty it stops, unless `force` (it then writes over what is there). When fling_deploy ' +
        'says base_changed, someone published in between: pull again into another folder and redo the changes there.' +
        note,
      inputSchema: {
        name: z.string().min(1).max(200).describe('Site name'),
        dir: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Folder to write the files to (absolute, or relative to the working directory). Default ~/Documents/Claude/fling/<name>'
          ),
        versionId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            'Another version than the live one (owners and publishers; ids from fling_info)'
          ),
        path: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe('Only this Path of the site, e.g. "PAY-412"'),
        force: z.boolean().optional().describe('Write into the folder even if it is not empty'),
        server: serverArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    args =>
      run('fling_pull', args.server, async t => {
        await requirePull(t)
        const path = args.path === undefined ? undefined : normalizePathFolder(args.path)
        if (path === null) {
          throw new CliError(
            `Invalid path "${args.path}": use one of the site's Paths, like "PAY-412"`
          )
        }
        const dir =
          args.dir === undefined
            ? join(locate.home, 'Documents', 'Claude', 'fling', args.name)
            : resolvePath(cwd, args.dir)
        const pulled = await pullSite(
          { client: t.client, fetch: fetchImpl },
          {
            name: args.name,
            dir,
            ...(args.versionId ? { versionId: args.versionId } : {}),
            ...(path === undefined ? {} : { path }),
            force: args.force,
          }
        )
        return {
          summary:
            `Pulled ${pulled.fileCount} file(s) of ${pulled.name}${path ? ` /${path}/` : ''} (version ${pulled.versionId}, ${formatBytes(pulled.totalBytes)}) into ${pulled.dir}. ` +
            (pulled.forms ? `Its forms are in ${FORMS_FILE} there. ` : '') +
            (pulled.serverConfig
              ? `Its server's config is in ${SERVER_CONFIG_FILE} there. ${PULLED_SERVER_NOTE} `
              : '') +
            `Edit the files there, then call fling_deploy with path "${pulled.dir}": it publishes on version ${pulled.versionId}.`,
          data: pulled,
        }
      })
  )

  server.registerTool(mcpTools.readFiles.name, serverTool(mcpTools.readFiles), args =>
    run(mcpTools.readFiles.name, args.server, async t => {
      await requirePull(t)
      const path = args.path === undefined ? undefined : normalizePathFolder(args.path)
      if (path === null)
        throw new CliError(`Invalid path "${args.path}": use one of the site's Paths`)
      const pulled = await t.client.request(
        'GET',
        `/api/sites/${encodeURIComponent(args.name)}/pull`,
        { schema: PullResponseSchema, query: { version: args.versionId, path } }
      )
      // A Path's files, named within it as fling_publish with `path` takes them.
      const prefix = path === undefined ? '' : `${path}/`
      const within = pulled.files.map(f => ({ ...f, path: f.path.slice(prefix.length) }))
      const { page, tooLarge, missing, nextCursor } = pageOfFiles(within, {
        paths: args.paths,
        cursor: args.cursor,
        budget: MCP_READ_MAX_BYTES,
      })
      const read = await Promise.all(
        page.map(async ({ url, ...f }) => {
          const res = await fetchImpl(url)
          if (!res.ok) throw new CliError(`Could not read ${f.path}: HTTP ${res.status}`)
          return { ...f, ...encodeForAgent(f.path, new Uint8Array(await res.arrayBuffer())) }
        })
      )
      const files = [
        ...read,
        ...tooLarge.map(({ url: _url, ...f }) => ({ ...f, tooLarge: true as const })),
      ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const result = {
        name: args.name,
        versionId: pulled.versionId,
        ...(path === undefined ? {} : { path }),
        files,
        missing,
        ...(nextCursor ? { nextCursor } : {}),
        ...(pulled.server ? { server: pulled.server } : {}),
      }
      return { summary: describeReadFiles(args.name, result), data: result }
    })
  )

  server.registerTool(
    'fling_find_files',
    {
      title: 'Find files to fling',
      description:
        'List recent things on this computer that could be flung, newest first: .html/.htm and .zip files, and folders ' +
        'containing an index.html, from the working directory, Downloads, Desktop, Documents/Claude, ~/Claude and Claude ' +
        'Desktop output folders. Each has its path, where it was found, size and modified time. Use it when the user ' +
        'refers to a file they downloaded or that Claude Desktop saved, then pass the chosen path (or name) to fling_deploy.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Only names containing this text (case-insensitive), e.g. "deck"'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results (default 20)'),
        days: z
          .number()
          .int()
          .min(1)
          .max(3650)
          .optional()
          .describe('Only things modified in the last N days (default 14)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      try {
        const { files, searched, complete } = await findFiles(locate, args)
        const lines = files.map(
          f =>
            `- ${f.path} (${f.kind}, ${f.foundIn}, ${formatBytes(f.size)}, modified ${f.modified})`
        )
        const summary = files.length
          ? `${files.length} recent item(s), newest first:\n${lines.join('\n')}`
          : `Nothing found from the last ${args.days ?? 14} days${args.query ? ` matching "${args.query}"` : ''}.`
        const data = {
          files,
          searched: searched.map(r => ({ label: r.label, path: r.path })),
          ...(complete ? {} : { truncated: true }),
        }
        return textResult(`${summary}\n\n${JSON.stringify(data, null, 2)}`)
      } catch (error) {
        return failure(error)
      }
    }
  )

  const publishDef = mcpTools.publish
  server.registerTool(
    publishDef.name,
    serverTool(
      publishDef,
      // This server has no chunked upload tools; big sites go through fling_deploy instead.
      publishDef.description.replace(
        /\(whole site, up to [^;]*; bigger sites: fling_upload_begin \/ fling_upload_file \/ fling_upload_finish\)/,
        '(whole site; for a big site that is already on this computer, use fling_deploy with its folder)'
      )
    ),
    args =>
      run(publishDef.name, args.server, async t => {
        const name = resolveSiteName('.', args.name)
        if (args.remove?.length && args.base === undefined) {
          throw new CliError('`remove` needs `base`: the versionId fling_read_files returned')
        }
        if (args.files.length === 0 && !args.remove?.length)
          throw new CliError('No files to publish')
        const tmp = await mkdtemp(join(tmpdir(), 'fling-publish-'))
        try {
          const { skippedDotfiles } = await writeInlineFiles(tmp, args.files)
          if (args.siteServer !== undefined) {
            if (args.files.some(f => f.path.replace(/^\.?\//, '') === SERVER_CONFIG_FILE)) {
              throw new CliError(`Pass \`siteServer\` or a ${SERVER_CONFIG_FILE} file, not both`)
            }
            await writeFile(join(tmp, SERVER_CONFIG_FILE), JSON.stringify(args.siteServer))
          }
          return await deployFolder(t, tmp, {
            confirmPublicServer: args.confirmPublicServer,
            skippedDotfiles,
            name,
            nameGiven: true,
            spa: args.spa,
            public: args.public,
            access: args.access,
            emails: args.emails,
            groups: args.groups,
            listHtml: args.listHtml,
            folder: args.path,
            ...(args.base === undefined ? {} : { base: args.base, remove: args.remove }),
            ...(args.forms === undefined ? {} : { forms: args.forms }),
            retryWith: 'fling_publish',
          })
        } finally {
          await rm(tmp, { recursive: true, force: true })
        }
      })
  )

  // A sandbox upload (sandbox-upload.ts in @fling/shared): files Claude made in its own sandbox go
  // up from there, zipped, to a URL the Fling signs; nothing passes through this computer. Only
  // the sandbox route: this server has no fling_upload_file, files on this computer go through
  // fling_deploy.
  const beginDef = mcpTools.uploadBegin
  server.registerTool(
    beginDef.name,
    serverTool(
      beginDef,
      beginDef.description.replace(
        /Without a sandbox, send the files with fling_upload_file instead[^.]*\. /,
        'Files on this computer go through fling_deploy instead. '
      )
    ),
    args =>
      run(beginDef.name, args.server, async t => {
        if ((await t.instance())?.capabilities.sandboxUpload !== true) {
          throw new CliError(
            `${t.url} has no sandbox uploads yet (it runs an older Fling): publish with fling_publish instead`
          )
        }
        if (args.access) await requireAccessLevels(t)
        const access = args.access ?? (args.public ? 'public' : undefined)
        const begun = await t.client.request(
          'POST',
          `/api/sites/${encodeURIComponent(args.name)}/uploads`,
          {
            schema: UploadBeginResponseSchema,
            body: {
              ...(args.path === undefined ? {} : { path: args.path }),
              ...(args.base === undefined ? {} : { base: args.base, remove: args.remove }),
              ...(args.spa === undefined ? {} : { spa: args.spa }),
              ...(access ? { access } : {}),
              ...(access && needsAudience(access)
                ? { audience: { emails: args.emails ?? [], groups: args.groups ?? [] } }
                : {}),
            },
          }
        )
        return {
          summary: describeUploadBegun(
            { id: begun.uploadId, name: begun.name, path: begun.path, expiresAt: begun.expiresAt },
            begun,
            { fileTool: false }
          ),
          data: begun,
        }
      })
  )

  const finishDef = mcpTools.uploadFinish
  server.registerTool(
    finishDef.name,
    serverTool(
      finishDef,
      finishDef.description.replace(
        ' (by the sandbox script or with fling_upload_file)',
        ' by the sandbox script'
      )
    ),
    args =>
      run(finishDef.name, args.server, async t => {
        const outcome = await t.client.request(
          'POST',
          `/api/uploads/${encodeURIComponent(args.uploadId)}/finish`,
          {
            schema: UploadFinishResponseSchema,
            body: {
              ...(args.listHtml === undefined ? {} : { listHtml: args.listHtml }),
              ...(args.confirmPublicServer ? { confirmPublicServer: true } : {}),
            },
          }
        )
        if (outcome.kind === 'needs_decision') {
          const n = outcome.htmlPages.length
          return {
            summary:
              `Not published yet: the upload has no index.html but ${n === 1 ? '1 HTML page' : `${n} HTML pages`}. ` +
              'Ask the user whether to generate an index.html listing them (`listHtml: true`) or to publish without ' +
              'one (`listHtml: false`, the root URL will 404), then call fling_upload_finish again with `listHtml`.',
            data: {
              status: 'needs_decision',
              htmlPages: outcome.htmlPages.slice(0, 20),
              fileCount: outcome.fileCount,
            },
          }
        }
        const instance = await t.instance()
        const review =
          instance && commentsEnabled(instance)
            ? reviewUrl(instance.appOrigin, outcome.site.name)
            : undefined
        const warnings = outcome.warnings.map(w => `\n${w}`).join('')
        const where = outcome.path === undefined ? '' : ` to the Path /${outcome.path}/`
        return {
          summary:
            `Published ${outcome.fileCount} files${where} (${formatBytes(outcome.totalBytes)}): ${outcome.site.url}` +
            `${review ? `\nReview link (share this for feedback): ${review}` : ''}${warnings}` +
            `${describePublishHints(outcome.hints)}${onFling(t.url, instance)}`,
          data: {
            status: outcome.status,
            name: outcome.site.name,
            url: outcome.site.url,
            ...(review ? { reviewUrl: review } : {}),
            fileCount: outcome.fileCount,
            totalBytes: outcome.totalBytes,
            warnings: outcome.warnings,
          },
        }
      })
  )

  server.registerTool(
    'fling_check_name',
    {
      ...serverTool(mcpTools.checkName),
      description:
        `${mcpTools.checkName.description} Pass \`path\` instead of \`name\` to see the name fling_deploy would ` +
        `generate for a file or folder on this computer (same lookup as fling_deploy), so you can confirm it with the user.${note}`,
      inputSchema: {
        name: z.string().min(1).max(200).optional().describe('Site name to check'),
        path: z
          .string()
          .optional()
          .describe('File or folder whose generated default name to check (path or file name)'),
        server: serverArg,
      },
    },
    args =>
      run('fling_check_name', args.server, async t => {
        if (args.name === undefined && args.path === undefined)
          throw new CliError('Pass `name` or `path`')
        let name = args.name
        let source: Resolved | undefined
        if (name === undefined) {
          source = await resolveInput(args.path as string, locate)
          name = defaultNameFor(source.path, source.isDirectory)
        }
        const check = await checkName(t.client, name)
        const base = check.status === 'invalid' ? null : sitesBaseOf(await t.instance())
        const url = base ? siteUrlFor(name, base) : null
        const suggestions = check.suggestions.length
          ? ` Suggestions: ${check.suggestions.join(', ')}.`
          : ''
        const summary = {
          available: `"${name}" is available${url ? ` → ${url}` : ''}.`,
          yours: `"${name}" is the user's existing site${url ? ` (${url})` : ''} — deploying updates it.`,
          taken: `"${name}" is taken by someone else.${suggestions}`,
          invalid: `"${name}" is not a valid site name.${suggestions}`,
        }[check.status]
        return {
          summary,
          data: {
            ...check,
            url,
            server: t.url,
            ...(source
              ? { generated: true, source: { path: source.path, foundIn: source.foundIn } }
              : {}),
          },
        }
      })
  )

  /** Sign-ins waiting for the browser, by server. */
  const pendingLogins = new Map<string, { url?: string; done: Promise<LoginResult> }>()

  server.registerTool(
    'fling_login',
    {
      title: 'Sign in to Fling',
      description:
        `Sign the user in to ${several ? 'a Fling' : wording.name}: opens their browser to sign in with ${wording.signIn} and stores ` +
        'the key on this computer (shared with the fling CLI). Waits up to ~30 seconds; if sign-in is not finished by ' +
        'then, it keeps waiting in the background for up to 5 minutes — tell the user to finish signing in in the ' +
        'browser, then retry what you were doing. Call it when another tool says the user is not logged in. ' +
        'Pass `server` (its address) to sign in to another Fling, including one not set up on this computer yet: it is ' +
        'remembered, and becomes the current one only when none is.' +
        note,
      inputSchema: {
        server: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe(
            `The Fling to sign in to: its address (e.g. "https://fling.example.com"), or the host of one set up on this computer. ${
              several
                ? `Required while several Flings are set up (${servers.map(s => serverLabel(s.url)).join(', ')})`
                : `Omit it to use ${servers[0] ? serverLabel(servers[0].url) : 'the one this computer knows'}`
            }`
          ),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async args => {
      try {
        let serverUrl: string | undefined
        if (args.server !== undefined) {
          const config = await store.load()
          try {
            serverUrl = matchServer(Object.keys(config.servers), args.server, { loose: true }).url
          } catch (error) {
            const known = knownServersOf(config).map(s => `- ${describeServer(s)}`)
            throw new CliError((error as Error).message, {
              hint: known.length ? `The Flings set up on this computer:\n${known.join('\n')}` : '',
            })
          }
        } else {
          serverUrl = (await choose(undefined, 'fling_login')).serverUrl
        }
        if (!serverUrl) throw new NoServerError('fling')
        const config = await store.resolve({ serverUrl })
        let login = pendingLogins.get(serverUrl)
        if (config.apiKey && !login) {
          const me = await whoami(
            createApiClient({ serverUrl, apiKey: config.apiKey, fetch: fetchImpl })
          ).catch(() => null)
          if (me) return textResult(`Already signed in to ${serverUrl} as ${me.email}.`)
        }
        if (!login) {
          const started: { url?: string; done: Promise<LoginResult> } = {
            done: Promise.resolve() as unknown as Promise<LoginResult>,
          }
          started.done = loginFlow({
            serverUrl,
            store,
            log: silentLogger,
            open: deps.open ?? (async url => (await import('open')).default(url)),
            fetch: fetchImpl,
            timeoutMs: deps.loginTimeoutMs,
            // Signing in to another Fling leaves the CLI's current server as it is.
            makeCurrent: !config.current || config.current === serverUrl,
            onAuthUrl: url => {
              started.url = url
            },
          })
          const key = serverUrl
          started.done
            .catch(() => {})
            .finally(() => {
              if (pendingLogins.get(key) === started) pendingLogins.delete(key)
            })
          pendingLogins.set(serverUrl, started)
          login = started
        }
        const current = login
        const waited = await Promise.race([
          current.done.then(
            r => ({ ok: true as const, r }),
            (e: unknown) => ({ ok: false as const, e })
          ),
          new Promise<null>(r => setTimeout(() => r(null), deps.loginWaitMs ?? 30_000).unref?.()),
        ])
        if (waited === null)
          return textResult(
            'Finish signing in in your browser, then try again. ' +
              `(The sign-in page is open; if it did not open, visit: ${current.url ?? 'the Fling site'} — this stays valid for 5 minutes.)`
          )
        if (!waited.ok) throw waited.e
        return textResult(
          `Signed in as ${waited.r.user.email} (${waited.r.serverUrl}, ${waited.r.instance.name}).`
        )
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    'fling_doctor',
    {
      title: "Check this computer's Fling setup",
      description:
        "Diagnose Fling on the user's computer, read-only: the CLI's version (and the latest on npm), Node.js, " +
        'the config, each Fling set up here (reachable, its release, whether the sign-in still works, its features), ' +
        'the Claude Code plugin and the Claude Desktop extension. One line per check (✔ ok, ▲ warning, ✖ problem), ' +
        'each warning and problem with its fix. Call it when something about Fling does not work (sign-in, tools ' +
        'missing, versions), then tell the user the fixes; never run them for the user without asking.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const checks = await runChecks({
          ...systemDoctorDeps(store, fetchImpl, runClaude, () => findClaudeDesktop()),
          ...deps.doctor,
        })
        const ok = doctorExitCode(checks) === 0
        return textResult(`${describeChecks(checks)}\n\n${JSON.stringify({ ok, checks }, null, 2)}`)
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    'fling_servers',
    {
      title: 'List the Flings on this computer',
      description:
        'List the Flings set up on this computer, read now: each one\'s address, name, who is signed in (or "signed ' +
        'out") and which is current, the user\'s usual one. Call it when unsure which Fling the user means or which ' +
        'exist; the list may have changed since this conversation started. Pass `use` to make one the current Fling, the ' +
        `same as running \`${NPX_COMMAND} use <server>\`: it changes the default of the fling CLI too, so only do it when ` +
        'the user asks. It does not replace passing `server` to the other tools while several Flings are set up.',
      inputSchema: {
        use: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe(
            'Make this Fling current (address, host or unique part of it), like `fling use`'
          ),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      try {
        let switched = ''
        if (args.use !== undefined) {
          const url = rememberedServer(await store.load(), args.use)
          await store.setCurrent(url)
          switched = `Now using ${serverLabel(url)} as the current Fling (as \`fling use\` does).\n`
        }
        const config = await store.load()
        const known = knownServersOf(config)
        const pinned = await store.resolve({ serverUrl: deps.server })
        const summary = known.length
          ? `${switched}${known.length} Fling(s) set up on this computer:\n${known.map(s => `- ${describeServer(s)}`).join('\n')}` +
            (isPinned(pinned) && pinned.serverUrl
              ? `\nCalls without \`server\` go to ${serverLabel(pinned.serverUrl)} (set by this server's configuration).`
              : known.length > 1
                ? '\nPass `server` on every call: the Fling settled on for this conversation.'
                : '')
          : NO_SERVER_HINT
        const data = {
          current: config.current ?? null,
          servers: known.map(s => ({
            url: s.url,
            host: serverLabel(s.url),
            instance: s.instance?.name ?? null,
            signedIn: s.signedIn,
            email: s.email ?? null,
            current: s.current,
          })),
        }
        return textResult(`${summary}\n\n${JSON.stringify(data, null, 2)}`)
      } catch (error) {
        return failure(error)
      }
    }
  )

  const t = mcpTools
  server.registerTool(t.list.name, serverTool(t.list), args =>
    run(t.list.name, args.server, async target => {
      const { client, url } = target
      // With `limit`, one page after `cursor`; without it, every site.
      const paged = args.limit
      const page = { sort: args.sort, ...(args.cursor ? { cursor: args.cursor } : {}) }
      if (args.shared) {
        const instance = await target.instance()
        if (instance && !audiencesEnabled(instance)) {
          throw new CliError(
            `${instance.name} (${serverLabel(url)}) can't limit a site to listed people, so nothing is shared`
          )
        }
        const { sites, cursor } = paged
          ? await listSharedPage(client, { ...page, limit: paged })
          : { sites: await listShared(client, { sort: args.sort }), cursor: undefined }
        const lines = sites.map(describeSharedSite).join('\n')
        return {
          summary: `${sites.length} site(s) shared with you on ${serverLabel(url)}${lines ? `:\n${lines}` : ''}${describeMoreSites(cursor)}`,
          data: { sites, ...(paged ? { cursor } : {}) },
        }
      }
      const { sites, cursor } = paged
        ? await listSitesPage(client, { ...page, archived: args.archived, limit: paged })
        : {
            sites: await listSites(client, { archived: args.archived, sort: args.sort }),
            cursor: undefined,
          }
      return {
        summary: `${sites.length} site(s) on ${serverLabel(url)}${describeMoreSites(cursor)}`,
        data: { sites, ...(paged ? { cursor } : {}) },
      }
    })
  )

  server.registerTool(t.info.name, serverTool(t.info), args =>
    run(t.info.name, args.server, async target => {
      if (args.path !== undefined) {
        const path = await getPath(target.client, args.name, await pathOn(target, args.path))
        return { summary: describePathDetail(args.name, path), data: { name: args.name, ...path } }
      }
      const site = await getSite(target.client, args.name)
      const access = site.audience ? `\n${describeAudience(site, await membersOn(target))}` : ''
      const current = site.versions.find(v => v.id === site.currentVersionId)
      const by = current?.publishedBy ? ` by ${current.publishedBy}` : ''
      const to = current?.path ? ` to /${current.path}/` : ''
      const published = by || to ? `\nCurrent version published${by}${to}` : ''
      const roles = site.owners ? `\n${describeRoles(site)}` : ''
      const archiving = describeSiteArchive(site)
        .map(line => `\n${line}`)
        .join('')
      return {
        summary: `${site.name}: ${site.url}${access}${roles}${published}${archiving}`,
        data: site,
      }
    })
  )

  server.registerTool(t.files.name, serverTool(t.files), args =>
    run(t.files.name, args.server, async target => {
      if (args.path !== undefined) {
        const folder = await pathOn(target, args.path)
        const result = await pathVersionFiles(target.client, args.name, folder, args.versionId)
        return {
          summary: describeVersionFiles(`${args.name} /${folder}/`, result, {
            current: result.current,
            url: result.url,
          }),
          data: result,
        }
      }
      const result = await versionFiles(target.client, args.name, args.versionId)
      return {
        summary: describeVersionFiles(result.name, result, {
          current: result.current,
          url: result.url,
        }),
        data: result,
      }
    })
  )

  server.registerTool(t.share.name, serverTool(t.share), args =>
    run(t.share.name, args.server, async ({ client }) => {
      if (args.refresh && args.revoke) throw new CliError('Use either refresh or revoke, not both')
      const result = await share(client, args.name, args)
      if (result.action === 'revoked')
        return { summary: `Share link for ${args.name} revoked`, data: result }
      let edge = { ready: true, note: '' }
      if (result.action !== 'existing') {
        const files = await versionFiles(client, args.name).catch(() => null)
        edge = await edgeReady(result.shareUrl, files?.files.map(f => f.path) ?? [])
      }
      return {
        summary: `Share link (${result.action}): ${result.shareUrl} — anyone with it can view the site${edge.note}`,
        data: { ...result, ready: edge.ready },
      }
    })
  )

  server.registerTool(t.setAccess.name, serverTool(t.setAccess), args =>
    run(t.setAccess.name, args.server, async target => {
      await requireAccessLevels(target)
      const site = await setAccess(
        target.client,
        args.name,
        args.access,
        needsAudience(args.access)
          ? { emails: args.emails ?? [], groups: args.groups ?? [] }
          : undefined
      )
      const instance = await target.instance()
      return {
        summary: `${site.name}: ${describeAudience(site, await membersOn(target))}${onFling(target.url, instance)}`,
        data: site,
      }
    })
  )

  server.registerTool(t.setVisibility.name, serverTool(t.setVisibility), args =>
    run(t.setVisibility.name, args.server, async ({ client }) => {
      const site = await setVisibility(client, args.name, args.visibility)
      return { summary: `${site.name} is now ${site.visibility}: ${site.url}`, data: site }
    })
  )

  // Audiences: offered when a Fling known at start has them; each call checks the Fling it goes to.
  if (servers.some(s => audiencesEnabled(s.instance))) {
    server.registerTool(t.setAudience.name, serverTool(t.setAudience), args =>
      run(t.setAudience.name, args.server, async target => {
        const instance = await target.instance()
        if (instance && !audiencesEnabled(instance)) {
          throw new CliError(
            `${instance.name} (${serverLabel(target.url)}) can't limit a site to listed people`
          )
        }
        const change = {
          add: args.add,
          remove: args.remove,
          set: args.set,
          addGroups: args.addGroups,
          removeGroups: args.removeGroups,
          setGroups: args.setGroups,
          clear: args.clear,
        }
        if (!changesAudience(change)) {
          throw new CliError(
            'Pass `add`, `remove`, `set`, `addGroups`, `removeGroups`, `setGroups` or `clear`'
          )
        }
        const site = await setAudience(target.client, args.name, change)
        return {
          summary: `${site.name}: ${describeAudience(site, await membersOn(target))}${onFling(target.url, instance)}`,
          data: site,
        }
      })
    )
  }

  // Owners and publishers: each call checks the Fling it goes to.
  for (const [def, which] of [
    [t.setOwners, 'owners'],
    [t.setPublishers, 'publishers'],
  ] as const) {
    server.registerTool(def.name, serverTool(def), args =>
      run(def.name, args.server, async target => {
        const instance = await requireSiteRoles(target)
        const change = {
          add: args.add,
          remove: args.remove,
          set: args.set,
          addGroups: args.addGroups,
          removeGroups: args.removeGroups,
          setGroups: args.setGroups,
        }
        if (!changesAudience(change)) {
          throw new CliError(
            'Pass `add`, `remove`, `set`, `addGroups`, `removeGroups` or `setGroups`'
          )
        }
        const site = await setRoles(target.client, args.name, which, change)
        return {
          summary: `${site.name}: ${describeRoles(site)}${onFling(target.url, instance)}`,
          data: site,
        }
      })
    )
  }

  // Groups: offered when a Fling known at start has them; each call checks the Fling it goes to.
  if (servers.some(s => groupsEnabled(s.instance))) {
    /** The call's Fling, refused when it has no groups. */
    const withGroups = async (target: Target) => {
      const instance = await target.instance()
      if (instance && !groupsEnabled(instance)) {
        throw new CliError(`${instance.name} (${serverLabel(target.url)}) has no groups`)
      }
      return instance
    }

    server.registerTool(t.groups.name, serverTool(t.groups), args =>
      run(t.groups.name, args.server, async target => {
        const instance = await withGroups(target)
        const [groups, me] = await Promise.all([
          listGroups(target.client, { mine: args.mine, members: args.members }),
          whoami(target.client),
        ])
        const which = args.members ? ' of exactly those people' : ''
        return {
          summary:
            args.members && groups.length === 0
              ? `No group has exactly those people${onFling(target.url, instance)}`
              : `${groups.length} ${args.mine ? 'of your ' : ''}group(s)${which}${onFling(target.url, instance)}\n${describeGroups(groups, me.email)}`,
          data: { groups },
        }
      })
    )

    server.registerTool(t.groupShow.name, serverTool(t.groupShow), args =>
      run(t.groupShow.name, args.server, async target => {
        await withGroups(target)
        const group = await getGroup(target.client, args.slug)
        return { summary: describeGroup(group), data: group }
      })
    )

    server.registerTool(t.groupCreate.name, serverTool(t.groupCreate), args =>
      run(t.groupCreate.name, args.server, async target => {
        const instance = await withGroups(target)
        const group = await createGroup(target.client, {
          slug: args.slug,
          name: args.name,
          members: args.members,
        })
        return {
          summary: `Created ${describeGroup(group)}${onFling(target.url, instance)}`,
          data: group,
        }
      })
    )

    server.registerTool(t.groupMembers.name, serverTool(t.groupMembers), args =>
      run(t.groupMembers.name, args.server, async target => {
        await withGroups(target)
        if (!args.add?.length && !args.remove?.length) {
          throw new CliError('Pass `add` or `remove`')
        }
        const group = await changeGroupMembers(target.client, args.slug, {
          add: args.add,
          remove: args.remove,
        })
        return { summary: describeGroup(group), data: group }
      })
    )

    server.registerTool(t.groupRename.name, serverTool(t.groupRename), args =>
      run(t.groupRename.name, args.server, async target => {
        await withGroups(target)
        const group = await renameGroup(target.client, args.slug, args.name)
        return { summary: describeGroup(group), data: group }
      })
    )

    server.registerTool(t.groupDelete.name, serverTool(t.groupDelete), args =>
      run(t.groupDelete.name, args.server, async target => {
        await withGroups(target)
        const result = await deleteGroup(target.client, args.slug)
        return {
          summary: `Group ${args.slug} deleted. Sites whose audience named it keep their restriction: anyone it let in has lost access`,
          data: result,
        }
      })
    )
  }

  server.registerTool(t.archive.name, serverTool(t.archive), args =>
    run(t.archive.name, args.server, async ({ client }) => {
      const site = await archiveSite(client, args.name, { unarchive: args.unarchive })
      return { summary: `${site.name} ${args.unarchive ? 'restored' : 'archived'}`, data: site }
    })
  )

  server.registerTool(t.delete.name, serverTool(t.delete), args =>
    run(t.delete.name, args.server, async target => {
      const instance = await loadFreshInstance(store, target.config, fetchImpl)
      const recoverable = recoverableDeletesOf(instance)
      const result = await deleteSite(target.client, args.name)
      return {
        summary: `${deletedText(recoverable, args.name)}${onFling(target.url, instance)}`,
        data: { ...result, recoverable },
      }
    })
  )

  // The archive policy: fling_keep is offered when a Fling known at start archives sites, and
  // checks the Fling each call goes to; the status when one has the policy in any form (archiving,
  // or purging only), the server's to refuse (admins only, any credential).
  if (servers.some(s => archivePolicyOf(s.instance))) {
    server.registerTool(t.keep.name, serverTool(t.keep), args =>
      run(t.keep.name, args.server, async target => {
        const instance = await loadInstanceWith(store, target.config, fetchImpl, 'archivePolicy')
        requireArchivePolicy(instance, ` (${serverLabel(target.url)})`)
        const site = await setKeep(target.client, args.name, args.keep, {
          appOrigin: instance?.appOrigin,
        })
        return {
          summary: `${
            args.keep
              ? `${site.name} is kept: the archive policy never archives it for disuse (undo with fling_keep keep: false).`
              : `${site.name} is no longer kept: it is archived like any site once nobody views or publishes it for a while.`
          }${onFling(target.url, instance)}`,
          data: site,
        }
      })
    )
  }

  if (servers.some(s => archivePolicyOnOf(s.instance))) {
    server.registerTool(t.adminArchivePolicy.name, serverTool(t.adminArchivePolicy), args =>
      run(t.adminArchivePolicy.name, args.server, async target => {
        const instance = await target.instance()
        const status = await getArchivePolicy(target.client, { instanceName: instance?.name })
        const appOrigin = instance?.appOrigin ?? target.url
        return {
          summary: `${describeArchivePolicy(status, { fling: instance?.name ?? serverLabel(target.url), appOrigin })}${onFling(target.url, instance)}`,
          data: { ...status, switchUrl: adminArchivePolicyUrl(appOrigin) },
        }
      })
    )
  }

  const adminDeleted = t.adminDeleted
  server.registerTool(adminDeleted.name, serverTool(adminDeleted), args =>
    run(adminDeleted.name, args.server, async target => {
      const instance = await target.instance()
      const { deleted, cursor } = await listDeleted(target.client, {
        name: args.name,
        order: args.order,
        limit: args.limit,
        cursor: args.cursor,
        instanceName: instance?.name,
      })
      const appOrigin = instance?.appOrigin ?? target.url
      const more = cursor ? `\nThere are more: pass cursor "${cursor}" for the next page.` : ''
      return {
        summary: `${describeDeleted(deleted, instance, args)}${more}\n${restoreLine(appOrigin)} (an admin's browser session; there is no tool for either)${onFling(target.url, instance)}`,
        data: { deleted, cursor, restoreUrl: adminDeletedUrl(appOrigin) },
      }
    })
  )

  server.registerTool(t.rollback.name, serverTool(t.rollback), args =>
    run(t.rollback.name, args.server, async target => {
      if (args.path !== undefined) {
        const folder = await pathOn(target, args.path)
        const path = await rollbackPath(target.client, args.name, folder, args.versionId)
        return {
          summary: `/${folder}/ of ${args.name} now serves version ${path.currentVersionId}: ${path.url} (the rest of the site untouched)`,
          data: { name: args.name, ...path },
        }
      }
      const site = await rollback(target.client, args.name, args.versionId)
      return {
        summary: `${site.name} now serves version ${site.currentVersionId}: ${site.url}`,
        data: site,
      }
    })
  )

  // Metrics: offered when a Fling known at start has them; each call checks the Fling it goes to.
  if (servers.some(s => metricsEnabled(s.instance) === true)) {
    server.registerTool(t.stats.name, serverTool(t.stats), args =>
      run(t.stats.name, args.server, async target => {
        const instance = await loadInstanceWith(store, target.config, fetchImpl, 'metrics')
        if (metricsEnabled(instance) === false) {
          throw new CliError(
            `${instance?.name ?? 'This Fling'} (${serverLabel(target.url)}) has no site metrics`
          )
        }
        const metrics =
          args.name === undefined
            ? await getYourSitesMetrics(target.client, instance?.name)
            : await getSiteMetrics(target.client, args.name, instance?.name)
        return {
          summary: `${describeSiteMetrics(metrics, instance?.name)}${onFling(target.url, instance)}`,
          data: metrics,
        }
      })
    )
  }

  // Paths: the list is offered when a Fling known at start has them, and each call checks the
  // Fling it goes to; the template and the check are local, no Fling asked.
  if (servers.some(s => pathsEnabled(s.instance))) {
    server.registerTool(t.paths.name, serverTool(t.paths), args =>
      run(t.paths.name, args.server, async target => {
        const instance = await requirePaths(target)
        const paths = await listPaths(target.client, args.name)
        return {
          summary: `${describePaths(args.name, paths)}${onFling(target.url, instance)}`,
          data: { name: args.name, paths },
        }
      })
    )
  }

  server.registerTool(
    t.pathsTemplate.name,
    {
      title: t.pathsTemplate.title,
      description: `${t.pathsTemplate.description} To deploy a folder with it, save it as the folder's index.html.`,
      inputSchema: t.pathsTemplate.inputSchema,
      annotations: t.pathsTemplate.annotations,
    },
    async args => {
      try {
        const html = pathsTemplate(args.template, { title: args.title })
        return textResult(
          `A starter "${args.template}" home page with its Paths block in place. Adapt it to what the user wants ` +
            "while keeping the block, check it with fling_paths_check, then publish it as the site's root " +
            'index.html (without `path`), or save it as index.html at the top of a folder to deploy.\n\n' +
            html
        )
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    t.pathsCheck.name,
    {
      title: t.pathsCheck.title,
      description: t.pathsCheck.description,
      inputSchema: t.pathsCheck.inputSchema,
      annotations: t.pathsCheck.annotations,
    },
    async args => {
      try {
        const check = checkPathsIndex(args.html)
        return textResult(`${describePathsCheck(check)}\n\n${JSON.stringify(check, null, 2)}`)
      } catch (error) {
        return failure(error)
      }
    }
  )

  // Comments: offered when a Fling known at start has them; each call checks the Fling it goes to.
  if (servers.some(s => commentsEnabled(s.instance))) {
    /** The review page of `name` on the call's Fling; refuses when that Fling has no comments. */
    async function reviewOn(target: Target) {
      const instance = await target.instance()
      if (instance?.capabilities.comments === false)
        throw new CliError(`${instance.name} (${serverLabel(target.url)}) has comments turned off`)
      const appOrigin = instance?.appOrigin ?? target.url
      return {
        review: (name: string) => reviewUrl(appOrigin, name),
        fling: onFling(target.url, instance),
      }
    }

    server.registerTool(t.commentsList.name, serverTool(t.commentsList), args =>
      run(t.commentsList.name, args.server, async target => {
        const { review, fling } = await reviewOn(target)
        const list = await listComments(target.client, args.name, { path: args.path })
        const reviewPage = review(list.site.name)
        // Only worth a look when the threads could be coded labels and the site has no forms to use.
        const suggestForms =
          formsEnabled(await target.instance()) &&
          commentThreads(list.comments).length >= 5 &&
          (await getForms(target.client, args.name).then(
            f => f.config === null,
            () => false
          ))
        return {
          summary: `${describeComments(list, { includeResolved: args.includeResolved, reviewUrl: reviewPage, suggestForms })}${fling}`,
          data: { ...list, reviewUrl: reviewPage },
        }
      })
    )

    server.registerTool(t.commentAdd.name, serverTool(t.commentAdd), args =>
      run(t.commentAdd.name, args.server, async target => {
        const { review, fling } = await reviewOn(target)
        const comment = await addComment(target.client, args.name, {
          body: args.body,
          path: args.path,
          parentId: args.replyTo,
        })
        const what = comment.parentId ? `Replied to thread ${comment.parentId}` : 'Comment added'
        return {
          summary: `${what} on ${args.name} (${comment.path}, id ${comment.id}). Review page: ${review(args.name)}${fling}`,
          data: comment,
        }
      })
    )

    server.registerTool(t.commentResolve.name, serverTool(t.commentResolve), args =>
      run(t.commentResolve.name, args.server, async target => {
        await reviewOn(target)
        const comment = await resolveComment(target.client, args.name, args.id, !args.reopen)
        return {
          summary: `Thread ${comment.id} on ${args.name} ${args.reopen ? 'reopened' : 'resolved'}`,
          data: comment,
        }
      })
    )

    server.registerTool(t.commentDelete.name, serverTool(t.commentDelete), args =>
      run(t.commentDelete.name, args.server, async target => {
        await reviewOn(target)
        const result = await deleteComment(target.client, args.name, args.id)
        return { summary: `Comment ${args.id} on ${args.name} deleted`, data: result }
      })
    )
  }

  // Forms: offered when a Fling known at start has them; each call checks the Fling it goes to.
  if (servers.some(s => formsEnabled(s.instance))) {
    /** The call's Fling, refused when it has no forms; and its review and responses pages. */
    const withForms = async (target: Target) => {
      const instance = await loadInstanceWith(store, target.config, fetchImpl, 'forms')
      if (instance && !formsEnabled(instance)) {
        throw new CliError(`${instance.name} (${serverLabel(target.url)}) has no forms`)
      }
      const appOrigin = instance?.appOrigin ?? target.url
      return {
        review: (name: string, path?: string) => reviewUrl(appOrigin, name, path),
        responses: (name: string) => responsesPageUrl(appOrigin, name),
        fling: onFling(target.url, instance),
      }
    }

    server.registerTool(t.forms.name, serverTool(t.forms), args =>
      run(t.forms.name, args.server, async target => {
        const { responses, fling } = await withForms(target)
        const forms = await getForms(target.client, args.name, args.path)
        if (!forms.config) {
          return {
            summary: `${args.name} has no forms on its live version. ${FORMS_HINT}${fling}`,
            data: { name: args.name, ...forms },
          }
        }
        const summary = checkFormsConfig(forms.config).summary
        const lines = summary ? formsSummaryLines(summary).map(l => `- ${l}`) : []
        return {
          summary:
            `${forms.config.title} on ${args.name}${forms.path ? ` (forms on ${forms.path}: ${forms.forms.map(f => f.id).join(', ') || 'none'})` : ''}:\n` +
            `${lines.join('\n')}\nResponses and progress: ${responses(args.name)}${fling}`,
          data: { name: args.name, ...forms, responsesUrl: responses(args.name) },
        }
      })
    )

    // Templates and checks are local: no Fling is asked.
    server.registerTool(
      t.formsTemplate.name,
      {
        title: t.formsTemplate.title,
        description: `${t.formsTemplate.description} To deploy a folder with it, save it as ${FORMS_FILE} at the folder's top.`,
        inputSchema: t.formsTemplate.inputSchema,
        annotations: t.formsTemplate.annotations,
      },
      async args => {
        try {
          const config = formsTemplate(args.template, args.title)
          return textResult(
            `A starter "${args.template}" config. Adapt its options, wording and \`paths\` to what the user wants ` +
              `collected, check it with fling_forms_check, then publish it as \`forms\` (or save it as ${FORMS_FILE} at the top of a folder to deploy).\n\n` +
              JSON.stringify(config, null, 2)
          )
        } catch (error) {
          return failure(error)
        }
      }
    )

    server.registerTool(
      t.formsCheck.name,
      {
        title: t.formsCheck.title,
        description: t.formsCheck.description,
        inputSchema: t.formsCheck.inputSchema,
        annotations: t.formsCheck.annotations,
      },
      async args => {
        try {
          const check = checkFormsConfig(args.forms, args.paths)
          const lines = check.summary ? formsSummaryLines(check.summary).map(l => `- ${l}`) : []
          const summary = check.ok
            ? `The forms config is valid.${lines.length ? `\n${lines.join('\n')}` : ''}`
            : `The forms config is not valid:\n${check.errors.map(e => `- ${e}`).join('\n')}`
          return textResult(`${summary}\n\n${JSON.stringify(check, null, 2)}`)
        } catch (error) {
          return failure(error)
        }
      }
    )

    server.registerTool(t.responsesList.name, serverTool(t.responsesList), args =>
      run(t.responsesList.name, args.server, async target => {
        const { responses, fling } = await withForms(target)
        const exported = await getResponses(target.client, args.name, {
          form: args.form,
          path: args.path,
        })
        return {
          summary: `${describeResponses(exported, { responsesPage: responses(args.name) })}${fling}`,
          data: { ...exported, responsesUrl: responses(args.name) },
        }
      })
    )

    server.registerTool(t.responseSubmit.name, serverTool(t.responseSubmit), args =>
      run(t.responseSubmit.name, args.server, async target => {
        const { review, fling } = await withForms(target)
        const comment = await submitResponse(target.client, args.name, {
          path: args.path,
          formId: args.formId,
          data: args.data,
          quote: args.quote,
        })
        return {
          summary: `Answered "${args.formId}" on ${args.name} ${comment.path} (id ${comment.id}).\n${comment.body}\nReview page: ${review(args.name, comment.path)}${fling}`,
          data: comment,
        }
      })
    )
  }

  // Notifications: offered when a Fling known at start has them; each call checks the Fling it goes to.
  if (servers.some(s => serversEnabled(s.instance) === true)) {
    /** The call's Fling, refused when it doesn't run site servers. */
    const withServers = async (target: Target) => {
      const instance = await loadInstanceWith(store, target.config, fetchImpl, 'servers')
      if (serversEnabled(instance) === false) {
        throw new CliError(
          `${instance?.name ?? 'This Fling'} (${serverLabel(target.url)}) doesn't run site servers`
        )
      }
      return instance
    }

    server.registerTool(t.logs.name, serverTool(t.logs), args =>
      run(t.logs.name, args.server, async target => {
        const instance = await withServers(target)
        const since = checkSince(args.since ?? '1h')
        const lines = await readLogs(target.client, args.name, { since }, instance?.name)
        return {
          summary: lines.length
            ? `${args.name}'s server log since ${since} ago (${lines.length} line${lines.length === 1 ? '' : 's'}, oldest first):\n${lines.map(formatLogLine).join('\n')}`
            : `No log lines for ${args.name} since ${since} ago.`,
          data: { name: args.name, lines },
        }
      })
    )

    // The template is local: no Fling is asked.
    server.registerTool(
      t.serverTemplate.name,
      {
        title: t.serverTemplate.title,
        description: `${t.serverTemplate.description} On this computer a folder's server can also be a server.ts with npm dependencies: fling_deploy bundles it.`,
        inputSchema: t.serverTemplate.inputSchema,
        annotations: t.serverTemplate.annotations,
      },
      async () =>
        textResult(
          "A dependency-free site server to start from. Save it in the site's folder as _fling/server.mjs " +
            `(or as server.js at the top, which fling_deploy bundles), with this ${SERVER_CONFIG_FILE} beside the pages; ` +
            'add the routes the site needs, and the names of any site secrets it reads to "secrets" (the user sets ' +
            'their values: never the conversation). fling_dev runs it locally.\n\n' +
            `_fling/server.mjs:\n${SERVER_TEMPLATE}\n${SERVER_CONFIG_FILE}:\n${JSON.stringify(SERVER_TEMPLATE_CONFIG, null, 2)}`
        )
    )

    /** The dev servers this MCP server runs, by folder. */
    const devServers = new Map<string, DevServer>()
    process.once('exit', () => {
      for (const dev of devServers.values()) void dev.close()
    })
    server.registerTool(
      'fling_dev',
      {
        title: 'Run a site with its server locally',
        description:
          'Serve a folder on this computer the way its site will be served, with its site server running beside it ' +
          `(its server.ts, server.js or ${SERVER_BUNDLE}, bundled as fling_deploy bundles it) and rebuilt when a file ` +
          'changes: at http://localhost:47180 (or a free port). Call it again with the same folder to rebuild now and ' +
          'read what the server printed and the requests it took; `stop: true` stops it. Then try it with curl or the ' +
          'page, and deploy with fling_deploy. `as` makes requests arrive as that signed-in viewer (without it, none, as ' +
          `on a public site). Secrets come from the folder's .env and .env.local, only those ${SERVER_CONFIG_FILE} declares: ` +
          'never ask for their values; the user puts them there. Nothing leaves the computer.',
        inputSchema: {
          path: z
            .string()
            .min(1)
            .describe('The site folder (absolute, or relative to the working directory)'),
          as: z.string().email().optional().describe('Requests arrive as this signed-in viewer'),
          guest: z.boolean().optional().describe('With `as`: the viewer is a guest'),
          stop: z.boolean().optional().describe('Stop the dev server for this folder'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async args => {
        try {
          const dir = resolvePath(cwd, args.path)
          const running = devServers.get(dir)
          if (args.stop) {
            if (!running) return textResult(`No dev server is running for ${dir}.`)
            devServers.delete(dir)
            await running.close()
            return textResult(`Stopped the dev server for ${dir}.`)
          }
          const viewerChanged =
            running &&
            (running.status().viewer?.email ?? undefined) !== (args.as?.toLowerCase() ?? undefined)
          if (running && viewerChanged) {
            devServers.delete(dir)
            await running.close()
          }
          let dev = viewerChanged ? undefined : running
          if (dev) await dev.rebuild()
          else {
            dev = await startDevServer({
              dir,
              ...(args.as ? { as: args.as } : {}),
              guest: args.guest,
            })
            devServers.set(dir, dev)
          }
          const status = dev.status()
          const logs = dev.recentLogs().slice(-50).map(formatLogLine)
          const build =
            status.build && !status.build.ok
              ? `\nThe server didn't build: ${status.build.error}`
              : status.probe?.error
                ? `\nThe server didn't start (${status.probe.error}).${status.probe.logs.length ? `\n${status.probe.logs.join('\n')}` : ''}`
                : status.server
                  ? `\nIts server (${status.server}) answered GET ${status.probe?.path} with ${status.probe?.status}.`
                  : '\nThe folder has no server: static files only.'
          const missing = status.missing.length
            ? `\nDeclared secrets not in .env or .env.local: ${status.missing.join(', ')} (ask the user to add them; never their values here).`
            : ''
          return textResult(
            `${running && !viewerChanged ? 'Rebuilt' : 'Serving'} ${dir} at ${status.url}${status.viewer ? `, as ${status.viewer.email}` : ''}.` +
              `${build}${missing}${logs.length ? `\nRecent log:\n${logs.join('\n')}` : ''}\n\n${JSON.stringify(status, null, 2)}`
          )
        } catch (error) {
          return failure(error)
        }
      }
    )
  }

  if (servers.some(s => notificationsEnabled(s.instance))) {
    /** The call's Fling and its name, refused when it has no notifications. */
    const withNotifications = async (target: Target) => {
      const instance = await target.instance()
      const name = `${instance?.name ?? 'This Fling'} (${serverLabel(target.url)})`
      if (instance && !notificationsEnabled(instance)) {
        throw new CliError(`${name} has no notifications`)
      }
      return { name, fling: onFling(target.url, instance) }
    }

    server.registerTool(t.notifications.name, serverTool(t.notifications), args =>
      run(t.notifications.name, args.server, async target => {
        const { name, fling } = await withNotifications(target)
        const settings = await getNotifications(target.client, name)
        return { summary: `${describeNotificationSettings(settings)}${fling}`, data: settings }
      })
    )

    server.registerTool(t.notificationsSet.name, serverTool(t.notificationsSet), args =>
      run(t.notificationsSet.name, args.server, async target => {
        const { name, fling } = await withNotifications(target)
        if (args.muted === undefined && !args.cells?.length) {
          throw new CliError('Pass `muted` or `cells`')
        }
        const settings = await setNotifications(
          target.client,
          { muted: args.muted, cells: args.cells },
          name
        )
        return {
          summary: `Saved.\n${describeNotificationSettings(settings)}${fling}`,
          data: settings,
        }
      })
    )
  }

  server.registerTool(t.whoami.name, serverTool(t.whoami), args =>
    run(t.whoami.name, args.server, async target => {
      const me = await whoami(target.client)
      const instance = await target.instance()
      const base = sitesBaseOf(instance)
      return {
        summary: `Signed in to ${serverLabel(target.url)}${instance ? ` (${instance.name})` : ''} as ${me.email} (sites are served at ${sitesPattern(base)})`,
        data: { ...me, server: target.url },
      }
    })
  )

  return server
}

const textResult = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] })

/**
 * Inline files (fling_publish) → a folder: `./a` and `/a` mean `a`; no traversal, no duplicates.
 * Dotfiles (`.env`, `.well-known/x`) are left out and returned in `skippedDotfiles`; secret files
 * (`server.key`, `id_rsa`…) are refused. Contents are scanned for secrets by buildManifest.
 */
export async function writeInlineFiles(
  dir: string,
  files: readonly { path: string; content: string; encoding?: 'utf8' | 'base64' }[]
): Promise<{ skippedDotfiles: string[] }> {
  const seen = new Set<string>()
  const skippedDotfiles: string[] = []
  const secretFiles: string[] = []
  let total = 0
  for (const f of files) {
    const path = f.path.replace(/^(\.\/)+/, '').replace(/^\/+/, '')
    const segments = path.split('/')
    if (
      path &&
      !path.includes('\\') &&
      segments.every(s => s !== '' && s !== '.' && s !== '..') &&
      segments.some(s => s.startsWith('.'))
    ) {
      skippedDotfiles.push(path)
      continue
    }
    if (!isValidSitePath(path)) throw new CliError(`Invalid file path: "${f.path}"`)
    if (isSecretPath(path)) {
      secretFiles.push(path)
      continue
    }
    if (seen.has(path)) throw new CliError(`"${path}" is listed twice`)
    seen.add(path)
    const bytes = Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8')
    total += bytes.length
    if (total > MAX_DEPLOY_BYTES)
      throw new CliError(`The site is larger than ${formatBytes(MAX_DEPLOY_BYTES)}`)
    const target = join(dir, ...path.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  if (secretFiles.length > 0) throw new SecretFilesError(secretFiles)
  return { skippedDotfiles }
}

/**
 * An error as a tool result. A call that needs `server` is not a failure: it answers with the list
 * of Flings so the model can ask the user.
 */
function failure(error: unknown): CallToolResult {
  if (error instanceof ServerNeededError) {
    const data = {
      status: 'needs_server',
      servers: error.servers.map(s => ({
        url: s.url,
        host: serverLabel(s.url),
        instance: s.instance?.name ?? null,
        signedIn: s.signedIn,
        email: s.email ?? null,
        current: s.current,
      })),
    }
    return textResult(`${error.message}\n\n${JSON.stringify(data, null, 2)}`)
  }
  return { isError: true, content: [{ type: 'text', text: describeError(error) }] }
}

function describeError(error: unknown): string {
  if (error instanceof NoServerError) return NO_SERVER_HINT
  if (error instanceof CliError && error.exitCode === EXIT_NOT_LOGGED_IN) return LOGIN_HINT
  if (error instanceof CliApiError && error.status === 401) return LOGIN_HINT
  if (
    error instanceof CliApiError &&
    isPathsLimitError((error.body as { error?: Record<string, unknown> } | undefined)?.error)
  ) {
    return `${error.message}\n${PATHS_LIMIT_NOTE}`
  }
  if (error instanceof CliError)
    return error.hint ? `${error.message}\n${error.hint}` : error.message
  return error instanceof Error ? error.message : String(error)
}

export async function runMcpServer(deps: McpDeps = {}): Promise<void> {
  const store = deps.store ?? createConfigStore()
  const fetchImpl: FetchLike = deps.fetch ?? ((i, init) => fetch(i, init))
  // Remember the Fling the extension came from, and read the known ones for the descriptions;
  // never fail to start over either.
  await addServerOnStart(store, serverToAdd(), fetchImpl).catch(() => {})
  const servers =
    deps.servers ?? (await knownServers(store, fetchImpl, deps.server).catch(() => []))
  const server = createMcpServer({ ...deps, store, servers })
  await server.connect(new StdioServerTransport())
}
