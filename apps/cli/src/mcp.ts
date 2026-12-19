/**
 * `fling mcp` (and the Claude Desktop extension, mcp-entry.ts) — a stdio MCP server exposing the
 * same operations as the CLI, for agents. It knows every Fling the CLI remembers
 * (`~/.fling/config.json`), re-read on every call so a `fling login` or `fling use` in another
 * terminal takes effect without a restart. Each call goes to the Fling its `server` argument names,
 * with that Fling's stored key; mcp-servers.ts decides what happens without one (the only Fling, the
 * pinned one, or, with several, a request to settle which). `fling_servers` lists them and switches
 * the current one; `fling_login` signs in to a known or new Fling.
 *
 * Tools shared with the remote connector (fling_list, fling_info, …) take their names,
 * descriptions and schemas from `@fling/shared` mcp-tools, plus `server`, and their handlers from
 * `@fling/shared/mcp`, run over the HTTP operations (mcp-operations.ts) on the Fling the call
 * chose; fling_publish and the sandbox upload are this server's own, publishing through deploy.ts. Descriptions and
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
  COMMENTS_NOTE,
  checkFormsConfig,
  describeDataAfterDeploy,
  describeDeployTakeIn,
  describeFormsSummary,
  describeIndexChanges,
  describePublishHints,
  describeServerError,
  describeServerLive,
  describeSiteAccess,
  describeTakenIn,
  describeUploadBegun,
  FORMS_FILE,
  FORMS_HINT,
  FORMS_NOTE,
  type FormsSummary,
  formatLogLine,
  formsSummaryLines,
  GUIDE_NOTE,
  INLINE_LARGE,
  type InstanceMetadata,
  isSecretPath,
  isValidSitePath,
  MAX_DEPLOY_BYTES,
  MAX_PATH_FOLDER_LENGTH,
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
  PULLED_SERVER_NOTE,
  privateAudience,
  responsesPageUrl,
  reviewUrl,
  SANDBOX_BLOCKED_NOTE,
  SERVER_BUNDLE,
  SERVER_CONFIG_FILE,
  SERVERS_NOTE,
  shareForFeedback,
  UploadBeginResponseSchema,
  UploadFinishResponseSchema,
} from '@fling/shared'
import {
  describeError as describeToolError,
  GATES,
  gateOn,
  type McpContext,
  type McpHandler,
  type McpOperations,
  mcpHandlers,
  needsListing,
  requireGate,
  runTool,
  SHARED_TOOLS,
  type SharedTool,
} from '@fling/shared/mcp'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { type ApiClient, CliApiError, createApiClient, type FetchLike } from './api.ts'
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
import { formsEnabled, getForms, planForms } from './forms.ts'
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
import { httpOperations, operationErrorOf } from './mcp-operations.ts'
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
import { getDataSummary } from './site-data.ts'
import { egressOf, serverErrorOf, serversEnabled } from './site-server.ts'
import { commentsEnabled, notificationsEnabled, whoami } from './sites.ts'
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
  | { kind: 'needs_decision'; summary: string; data?: unknown }
  | { kind: 'deployed'; summary: string; data: unknown }

/** The Fling a call goes to (not the core's Target, a site or a Path). */
interface FlingTarget {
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

  async function target(server: string | undefined, tool: string): Promise<FlingTarget> {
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
        ...releaseTracking(store, config, fetchImpl),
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
  async function membersOn(target: FlingTarget) {
    const instance = await target.instance()
    return instance ? privateAudience(instance) : 'anyone signed in to this Fling'
  }

  /** How the shared gates check the call's Fling: its metadata read again when it predates a flag. */
  const gatesOn = (t: FlingTarget) => ({
    where: ` (${serverLabel(t.url)})`,
    instanceWith: (capability: string) => loadInstanceWith(store, t.config, fetchImpl, capability),
  })

  /**
   * A path publish's folder, normalised, on a Fling that takes it. Refused without it: an older
   * server would ignore the path and replace the whole site with the folder.
   */
  async function publishFolder(target: FlingTarget, raw: string) {
    const folder = normalizePathFolder(raw)
    if (folder === null) {
      throw new CliError(
        `Invalid path "${raw}": use one top-level folder of the site, like "PAY-412" (no dotfiles, at most ${MAX_PATH_FOLDER_LENGTH} characters)`
      )
    }
    await requireGate(GATES.pathPublish, gatesOn(target))
    return folder
  }

  /** The operations on the call's Fling, over its API. */
  const operationsOn = (t: FlingTarget, instance: InstanceMetadata | null) =>
    httpOperations({
      client: t.client,
      fetch: fetchImpl,
      name: instance?.name ?? 'this Fling',
      freshInstance: () => loadFreshInstance(store, t.config, fetchImpl),
      edgeReady: async (url, paths) => (await edgeReady(url, paths)).ready,
    })

  /** The shared handlers' view of the call's Fling. */
  const contextOn = (t: FlingTarget, instance: InstanceMetadata | null): McpContext => ({
    instance,
    server: t.url,
    local: true,
    ...gatesOn(t),
  })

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
  async function updateNoteFor(t: FlingTarget): Promise<string> {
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
    op: (t: FlingTarget) => Promise<{ summary: string; data?: unknown }>
  ): Promise<CallToolResult> {
    try {
      const t = await target(server, tool)
      const { summary, data } = await op(t)
      const update = PUBLISHING_TOOLS.has(tool) ? await updateNoteFor(t) : ''
      return textResult(framed({ summary: `${summary}${update}`, data }))
    } catch (error) {
      return failure(error)
    }
  }

  /** Deploy a prepared folder: the listing decision, the deploy, and the name-taken message. */
  async function deployFolder(
    t: FlingTarget,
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
      /** with `base`: the suggested edits the files took in (fling_publish's `suggestions`) */
      suggestions?: string[]
      /** a forms config given inline (null: none), instead of the folder's fling.forms.json */
      forms?: unknown
      /** the user said yes to a server on a public site */
      confirmPublicServer?: boolean
    }
  ): Promise<DeployOutcome> {
    if (opts.access) await requireGate(GATES.accessLevels, gatesOn(t))
    const link = opts.link ?? null
    if ((link && !opts.force) || opts.base !== undefined) await requireGate(GATES.pull, gatesOn(t))
    const folder = opts.folder === undefined ? undefined : await publishFolder(t, opts.folder)
    // Where the files land in the site: a path publish's Path, or the Path a pull was of.
    const shownFolder = folder ?? link?.path
    const inFolder = (file: string) => (shownFolder === undefined ? file : `${shownFolder}/${file}`)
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
        return {
          kind: 'needs_decision',
          ...needsListing({
            name: opts.name,
            htmlPages: pages,
            retryWith: opts.retryWith,
            ...(folder === undefined ? {} : { folder }),
          }),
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
              ...(link?.suggestions?.length ? { suggestions: link.suggestions } : {}),
            }
          : opts.base !== undefined
            ? {
                base: opts.base,
                partial: true,
                remove: opts.remove ?? [],
                ...(opts.suggestions?.length ? { suggestions: opts.suggestions } : {}),
              }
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
    // A server that keeps data: how much it holds and its indexes' states.
    const dataSummary =
      siteServer &&
      result.status !== 'unchanged' &&
      (siteServer.data.db || siteServer.data.files) &&
      instance?.capabilities.siteData === true
        ? await getDataSummary(t.client, result.name).catch(() => null)
        : undefined
    const dataText =
      dataSummary === undefined
        ? ''
        : describeDataAfterDeploy(dataSummary, `fling_data with name "${result.name}"`)
            .map(l => `\n${l}`)
            .join('')
    const notes = built.notes.map(n => `\n${n}`).join('')
    return {
      kind: 'deployed',
      summary:
        `${head}${serverText}${dataText}${describeIndexChanges(result.indexes)
          .map(l => `\n${l}`)
          .join(
            ''
          )}${result.suggestions ? `\n${describeDeployTakeIn(result.suggestions)}.` : ''}${access}${warnings}${notes}${describePublishHints(result.hints)}${skippedNote}${edge.note}${onFling(t.url, instance)}` +
        `\nTo check exactly which files the site has, call fling_files with name "${result.name}".` +
        (formsHint ? `\n${formsHint}` : ''),
      data: {
        status: result.status,
        ready: edge.ready,
        server: t.url,
        name: result.name,
        nameGenerated: !opts.nameGiven,
        ...(result.indexes ? { indexes: result.indexes } : {}),
        versionId: result.versionId,
        site: result.site,
        ...(shownFolder === undefined ? {} : { path: shownFolder, url }),
        ...(changes && link ? { base: opts.force ? null : link.versionId, changes } : {}),
        ...(result.suggestions ? { suggestions: result.suggestions } : {}),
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
          cwd: locate.cwd,
          configDir: store.dir,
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
        'says base_changed, someone published in between: pull again into another folder and redo the changes there. ' +
        "Where people suggested edits to the site's pages and the user takes them in (an owner or publisher), the " +
        'open ones are spliced into the files and listed (`suggestions: false` for the published files): check each ' +
        "against the site's source and make the same change there; fling_deploy of the folder takes them in, and " +
        'fling_suggestion_reject rejects one you undo.' +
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
        suggestions: z
          .boolean()
          .optional()
          .describe(
            'Splice the open suggested edits into the files (default true); false gives the published files'
          ),
        server: serverArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    args =>
      run('fling_pull', args.server, async t => {
        await requireGate(GATES.pull, gatesOn(t))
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
            suggestions: args.suggestions !== false,
          }
        )
        const taken = pulled.suggestions
          ? describeTakenIn(pulled.suggestions.took, pulled.suggestions.stale.length)
          : null
        const suggested =
          taken && pulled.suggestions
            ? `${taken}:\n${pulled.suggestions.took
                .map(
                  s =>
                    `- ${s.id} ${s.path} (${s.file}) by ${s.byName ?? s.by}: "${s.beforeText}" → "${s.afterText}"`
                )
                .join(
                  '\n'
                )}\nCheck each against the site's source and make the same change there; reject any you disagree with (fling_suggestion_reject, after undoing it in the folder). `
            : ''
        return {
          summary:
            `Pulled ${pulled.fileCount} file(s) of ${pulled.name}${path ? ` /${path}/` : ''} (version ${pulled.versionId}, ${formatBytes(pulled.totalBytes)}) into ${pulled.dir}. ` +
            (pulled.forms ? `Its forms are in ${FORMS_FILE} there. ` : '') +
            (pulled.serverConfig
              ? `Its server's config is in ${SERVER_CONFIG_FILE} there. ${PULLED_SERVER_NOTE} `
              : '') +
            suggested +
            `Edit the files there, then call fling_deploy with path "${pulled.dir}": it publishes on version ${pulled.versionId}${pulled.suggestions?.took.length ? ' and takes the suggestions in' : ''}.`,
          data: pulled,
        }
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
            ...(args.base === undefined
              ? {}
              : { base: args.base, remove: args.remove, suggestions: args.suggestions }),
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
        await requireGate(GATES.sandboxUpload, gatesOn(t))
        if (args.access) await requireGate(GATES.accessLevels, gatesOn(t))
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
          return needsListing({
            name: 'the site',
            htmlPages: outcome.htmlPages,
            retryWith: 'fling_upload_finish',
          })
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
        const instance = await t.instance()
        const out = await runTool(
          'checkName',
          { name },
          operationsOn(t, instance),
          contextOn(t, instance)
        )
        return {
          summary: `${out.summary}${onFling(t.url, instance)}`,
          data: {
            ...out.data,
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

  /** What some shared tools' descriptions add on this server. */
  const localNotes: Partial<Record<SharedTool, string>> = {
    pathsTemplate: " To deploy a folder with it, save it as the folder's index.html.",
    formsTemplate: ` To deploy a folder with it, save it as ${FORMS_FILE} at the folder's top.`,
    serverTemplate:
      " On this computer a folder's server can also be a server.ts with npm dependencies: fling_deploy bundles it.",
  }

  // The shared tools (@fling/shared/mcp): one whose capability no Fling known at start has is not
  // offered; each call checks the Fling it goes to. A template or a check asks no Fling.
  for (const tool of SHARED_TOOLS) {
    // fling_check_name, with `path`, is above.
    if (tool === 'checkName') continue
    const handler = mcpHandlers[tool] as McpHandler<unknown>
    const { gate } = handler
    if (gate && !servers.some(s => gateOn(gate, s.instance))) continue
    const def = mcpTools[tool]
    const description = `${def.description}${localNotes[tool] ?? ''}`
    if (handler.offline) {
      server.registerTool(
        def.name,
        {
          title: def.title,
          description,
          inputSchema: def.inputSchema,
          annotations: def.annotations,
        },
        async (args: Record<string, unknown>) => {
          try {
            const out = await runTool(tool, args as never, OFFLINE, OFFLINE_CONTEXT)
            return textResult(framed(out, handler.dataInText))
          } catch (error) {
            return failure(error)
          }
        }
      )
      continue
    }
    server.registerTool(
      def.name,
      serverTool(def, description),
      async ({ server: chosen, ...args }: Record<string, unknown>) =>
        run(def.name, chosen as string | undefined, async t => {
          const instance = await t.instance()
          const out = await runTool(
            tool,
            args as never,
            operationsOn(t, instance),
            contextOn(t, instance)
          )
          return {
            summary: `${out.summary}${onFling(t.url, instance)}`,
            data: handler.dataInText === 'included' ? undefined : out.data,
          }
        })
    )
  }

  if (servers.some(s => serversEnabled(s.instance) === true)) {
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

  return server
}

const textResult = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] })

/** An outcome as this server's text: the summary, then the data as JSON unless the summary holds it. */
const framed = (
  out: { summary: string; data?: unknown },
  dataInText?: McpHandler<unknown>['dataInText']
) =>
  out.data === undefined || dataInText === 'included'
    ? out.summary
    : `${out.summary}\n\n${JSON.stringify(out.data, null, 2)}`

/** The tools that ask no Fling (templates and checks) run without one. */
const OFFLINE = new Proxy({} as McpOperations, {
  get: () => () => Promise.reject(new Error('This tool asks no Fling')),
})
const OFFLINE_CONTEXT: McpContext = {
  instance: null,
  server: '',
  where: '',
  local: true,
  instanceWith: async () => null,
}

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

/** A failed call's text: signing in first, else the shared wording (@fling/shared/mcp). */
function describeError(error: unknown): string {
  if (error instanceof NoServerError) return NO_SERVER_HINT
  if (error instanceof CliError && error.exitCode === EXIT_NOT_LOGGED_IN) return LOGIN_HINT
  if (error instanceof CliApiError && error.status === 401) return LOGIN_HINT
  return describeToolError(operationErrorOf(error) ?? error, {
    unexpected: e =>
      e instanceof CliError
        ? e.hint
          ? `${e.message}\n${e.hint}`
          : e.message
        : e instanceof Error
          ? e.message
          : String(e),
  })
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
