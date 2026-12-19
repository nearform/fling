/**
 * The remote MCP server: one McpServer per request (stateless Streamable HTTP), bound to the
 * authenticated user. Tool definitions come from the shared catalogue (@fling/shared mcp-tools) and
 * most handlers from @fling/shared/mcp, run over the in-process operations (operations.ts); this
 * file frames their outcomes as tool results, decides which tools the user gets (a guest only what
 * reviewing takes, an admin the admin tools) and adds the remote server's own tools: publishing
 * inline and the upload.
 */
import {
  type AccessLevel,
  accessChangeHint,
  checkFormsConfig,
  describeDataAfterDeploy,
  describeDeployTakeIn,
  describeFormsSummary,
  describeIndexChanges,
  describePublishHints,
  describeServerLive,
  describeSiteAccess,
  describeUploadBegun,
  FORMS_HINT,
  formsSummaryLines,
  type InstanceMetadata,
  MCP_PUBLISH_MAX_BYTES,
  type McpToolDef,
  type McpWording,
  mcpRemoteInstructions,
  mcpToolsFor,
  mcpWording,
  NOT_READY_NOTE,
  needsAudience,
  privateAudience,
  responsesPageUrl,
  reviewUrl,
  SERVER_HELPER_MODULE,
  type Site,
  shareForFeedback,
  siteDataUseOf,
} from '@fling/shared'
import {
  describeError as describeToolError,
  type McpContext,
  type McpHandler,
  type McpOutcome,
  mcpHandlers,
  needsListing,
  runTool,
  SHARED_TOOLS,
  type SharedTool,
  serverAware,
  toolOffered,
} from '@fling/shared/mcp'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import { manifestKey } from '../blobs/types.ts'
import { readForms } from '../forms.ts'
import { instanceMetadata, notificationChannels } from '../instance.ts'
import { ApiError, errorRef, logUnexpected, reportFault } from '../lib/errors.ts'
import { canInstance, type Principal } from '../policy.ts'
import { dataSummary } from '../servers/data-api.ts'
import { serverDataOn, siteRealtimeOn } from '../servers/data-route.ts'
import { serverVersion } from '../servers/index.ts'
import type { StoredManifest } from '../sites.ts'
import type { User } from '../store/types.ts'
import type { Deps } from '../types.ts'
import { edgeReady, inProcessOperations, operationErrorOf } from './operations.ts'
import {
  archiveUpload,
  beginUpload,
  decodeContent,
  type Encoding,
  finishUpload,
  type PublishOutcome,
  publishFiles,
  uploadFile,
} from './publish.ts'

export const SERVER_VERSION = '0.1.0'

/** A failed tool call's text; an unexpected failure is logged under a reference the user is given. */
export function describeError(err: unknown): string {
  return describeToolError(operationErrorOf(err) ?? err, {
    unexpected: e => {
      const ref = errorRef()
      logUnexpected(ref, { msg: 'mcp tool failed' }, e)
      return `Something went wrong in Fling, not in what you sent. ${reportFault(ref)}`
    },
  })
}

/** Shape an outcome (or an error) as a tool result: text for the model + structuredContent. */
async function run(
  op: () => Promise<McpOutcome>,
  dataInText?: McpHandler<unknown>['dataInText']
): Promise<CallToolResult> {
  try {
    const { summary, data } = await op()
    const text = dataInText === 'append' && data ? `${summary}\n\n${JSON.stringify(data)}` : summary
    return {
      content: [{ type: 'text', text }],
      ...(data ? { structuredContent: data } : {}),
    }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: describeError(err) }] }
  }
}

/** An API call whose refusals the shared handlers read (`serverAware`). */
const asOperation = <T>(op: () => Promise<T>): Promise<T> =>
  op().catch((err: unknown) => {
    throw operationErrorOf(err) ?? err
  })

/**
 * What a publish says about who can open the site: for a new site, its access (the one asked for,
 * or the default) and how to change it; for an existing one asked for an access level, that
 * publishing left it as it was.
 */
function accessAfterPublish(
  deps: Deps,
  instance: InstanceMetadata,
  site: Site,
  first: boolean,
  asked: AccessLevel | undefined
): string {
  const who = describeSiteAccess(site, privateAudience(instance))
  const hint = accessChangeHint('mcp', site.name, { invites: deps.config.invites })
  if (first) return ` Who can open it: ${who} ${hint}`
  if (asked) {
    return ` Its access is unchanged (publishing never changes it for an existing site): ${who} ${hint}`
  }
  return ''
}

async function publishResult(
  deps: Deps,
  user: User,
  instance: InstanceMetadata,
  name: string,
  outcome: PublishOutcome,
  retryWith: string,
  asked?: AccessLevel
): Promise<McpOutcome> {
  if (outcome.kind === 'needs_decision') {
    return needsListing({ name, htmlPages: outcome.htmlPages, retryWith })
  }
  const { site, status } = outcome
  const what =
    status === 'unchanged'
      ? 'Unchanged — this exact content is already live'
      : status === 'repointed'
        ? `Restored previously published version ${outcome.versionId}`
        : outcome.base !== undefined
          ? `Published ${outcome.fileCount} changed or added file${outcome.fileCount === 1 ? '' : 's'} on version ${outcome.base} (the rest kept as it was) as version ${outcome.versionId}`
          : `Published ${outcome.fileCount} file${outcome.fileCount === 1 ? '' : 's'}${outcome.path === undefined ? '' : ` to the Path /${outcome.path}/ (the rest of the site untouched)`}`
  const extra = outcome.generatedIndex ? ' (with a generated index.html listing the pages)' : ''
  const warnings = outcome.warnings.length ? `\nWarnings:\n- ${outcome.warnings.join('\n- ')}` : ''
  const privacy = accessAfterPublish(deps, instance, site, outcome.first === true, asked)
  const ready = status === 'unchanged' ? true : await edgeReady(deps, site.url, outcome.paths)
  const notReady = ready ? '' : ` Not reachable yet at ${site.url}: ${NOT_READY_NOTE}.`
  const review = deps.config.comments ? reviewUrl(deps.config.appOrigin, site.name) : undefined
  const forms =
    instance.capabilities.forms === true
      ? await formsAfterPublish(deps, site.name, outcome.versionId)
      : null
  const head = review
    ? `${what}${extra}.\n${shareForFeedback(review, deps.config.instanceName, Boolean(forms?.summary))}\nSite: ${site.url} (${site.access ?? site.visibility}).`
    : `${what}${extra}: ${site.url} (${site.access ?? site.visibility}).`
  const formsText = forms?.summary
    ? `\n${describeFormsSummary(forms.summary, forms.responsesPage)}`
    : ''
  const serverText =
    site.hasServer && status !== 'unchanged'
      ? describeServerLive({
          name: site.name,
          secrets: await liveSecrets(deps, site.name),
          egress: deps.config.servers.egress,
        })
      : ''
  const dataLines =
    site.hasServer && status !== 'unchanged' ? await dataAfterPublish(deps, user, site.name) : []
  const dataText = dataLines.map(l => `\n${l}`).join('')
  return {
    summary:
      `${head}${formsText}${serverText}${dataText}${describeIndexChanges(outcome.indexes)
        .map(l => `\n${l}`)
        .join(
          ''
        )}${privacy}${notReady}${warnings}${outcome.kind === 'published' && outcome.suggestions ? `\n${describeDeployTakeIn(outcome.suggestions)}.` : ''}${describePublishHints(outcome.hints)}` +
      `\nTo check exactly which files the site has, call fling_files with name "${site.name}".` +
      (forms && !forms.summary ? `\n${FORMS_HINT}` : ''),
    data: {
      status,
      name: site.name,
      ...(outcome.hints?.length ? { hints: outcome.hints } : {}),
      ...(outcome.indexes ? { indexes: outcome.indexes } : {}),
      ...(outcome.kind === 'published' && outcome.suggestions
        ? { suggestions: outcome.suggestions }
        : {}),
      url: site.url,
      ...(review ? { reviewUrl: review } : {}),
      visibility: site.visibility,
      access: site.access,
      ...(outcome.first ? { created: true } : {}),
      spa: site.spa,
      shareUrl: site.shareUrl,
      versionId: outcome.versionId,
      ...(outcome.path === undefined ? {} : { path: outcome.path }),
      ready,
      fileCount: outcome.fileCount,
      totalBytes: outcome.totalBytes,
      generatedIndex: outcome.generatedIndex,
      warnings: outcome.warnings,
      ...(forms?.summary
        ? {
            forms: {
              title: forms.summary.title,
              forms: forms.summary.forms,
              summary: formsSummaryLines(forms.summary),
              responsesUrl: forms.responsesPage,
            },
          }
        : forms
          ? { formsHint: FORMS_HINT }
          : {}),
    },
  }
}

/**
 * What a publish result says about the site's data, when the live server's bundle imports `db` or
 * `files`: its documents and files, and its indexes' states; none where site data is off.
 */
async function dataAfterPublish(deps: Deps, user: User, name: string): Promise<string[]> {
  if (!serverDataOn(deps)) return []
  const site = await deps.store.findSite(name)
  if (!site?.currentVersionId) return []
  const bundle = await deps.blobs.get(serverVersion(site.id, site.currentVersionId).bundle)
  if (!bundle) return []
  const use = siteDataUseOf(new TextDecoder().decode(bundle), SERVER_HELPER_MODULE)
  if (!use.db && !use.files) return []
  const summary = await dataSummary(deps, user, name).catch(() => null)
  return describeDataAfterDeploy(summary, `fling_data with name "${name}"`)
}

/** The secrets the site's live version declares (its `fling.json`), for the publish result. */
async function liveSecrets(deps: Deps, name: string): Promise<string[]> {
  const site = await deps.store.findSite(name)
  if (!site?.currentVersionId) return []
  const version = await deps.store.getVersion(site, site.currentVersionId)
  return version?.server?.secrets ?? []
}

/**
 * The forms a publish left on its version, summarised against the version's pages (null summary:
 * it has none).
 */
async function formsAfterPublish(deps: Deps, name: string, versionId: string) {
  const responsesPage = responsesPageUrl(deps.config.appOrigin, name)
  const record = await deps.store.findSite(name)
  const config = record ? await readForms(deps, record.id, versionId) : null
  if (!record || !config) return { summary: null, responsesPage }
  const manifest = await deps.blobs.getJson<StoredManifest>(manifestKey(record.id, versionId))
  const check = checkFormsConfig(
    config,
    (manifest?.files ?? []).map(f => f.path)
  )
  return { summary: check.summary, responsesPage }
}

const visibilityOf = (pub: boolean | undefined) =>
  pub === undefined ? undefined : pub ? ('public' as const) : ('private' as const)

/**
 * A publish's access choice, for the API: the level, its audience for groups and people, and the
 * older `public` only when no level is given.
 */
function accessOf(args: {
  access?: AccessLevel
  emails?: string[]
  groups?: string[]
  public?: boolean
}) {
  if (args.access === undefined) return { visibility: visibilityOf(args.public) }
  return {
    access: args.access,
    ...(needsAudience(args.access)
      ? { audience: { emails: args.emails ?? [], groups: args.groups ?? [] } }
      : {}),
  }
}

/** What a server's descriptions and instructions are built from: the same for every request. */
interface Catalogue {
  wording: McpWording
  tools: ReturnType<typeof mcpToolsFor>
  instructions: string
}

/** The catalogues built, by what they depend on (one per instance in practice). */
const catalogues = new Map<string, Catalogue>()

/** The tool catalogue and instructions for an instance, built once per distinct metadata. */
function catalogueFor(deps: Deps, instance: InstanceMetadata): Catalogue {
  const wording = mcpWording(instance)
  const flags = {
    comments: deps.config.comments,
    forms: instance.capabilities.forms === true,
    notifications: notificationChannels(deps.config).length > 0,
    servers: instance.capabilities.servers === true,
  }
  const key = JSON.stringify([wording, flags])
  let catalogue = catalogues.get(key)
  if (!catalogue) {
    // A test suite runs many configurations: keep the map from growing without end.
    if (catalogues.size >= 32) catalogues.clear()
    catalogue = {
      wording,
      tools: mcpToolsFor(wording),
      instructions: mcpRemoteInstructions(wording, flags),
    }
    catalogues.set(key, catalogue)
  }
  return catalogue
}

/** The shared tools a guest gets: who they are, what is shared with them, and reviewing it. */
const GUEST_TOOLS: ReadonlySet<SharedTool> = new Set<SharedTool>([
  'whoami',
  'list',
  'commentsList',
  'commentAdd',
  'commentEdit',
  'commentReact',
  'commentResolve',
  'commentDelete',
  'forms',
  'formsTemplate',
  'formsCheck',
  'responsesList',
  'responseSubmit',
  'notifications',
  'notificationsSet',
])

/** Which shared tools the principal gets, beyond what the instance offers. */
function mayUse(principal: Principal, tool: SharedTool): boolean {
  if (tool === 'adminDeleted') return canInstance(principal, 'admin.deleted.read')
  if (tool === 'adminArchivePolicy') return canInstance(principal, 'admin.archive.read')
  if (tool.startsWith('group')) return canInstance(principal, 'account.groups.read')
  return GUEST_TOOLS.has(tool) || canInstance(principal, 'account.site.create')
}

/**
 * The tools `user` may use. A guest (`principal`) gets only what reviewing takes: who they are,
 * the sites shared with them, comments and their notification settings; no site, publishing or
 * group tools.
 */
export function createRemoteMcpServer(deps: Deps, user: User, principal: Principal): McpServer {
  const instance = instanceMetadata(deps.config, {
    serverData: serverDataOn(deps),
    realtime: siteRealtimeOn(deps),
  })
  const { tools, instructions } = catalogueFor(deps, instance)
  const server = new McpServer(
    { name: 'fling', title: deps.config.instanceName, version: SERVER_VERSION },
    { instructions }
  )
  const mayOwnSites = canInstance(principal, 'account.site.create')

  function register<S extends z.ZodRawShape>(
    def: McpToolDef<S>,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>
  ) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        annotations: { title: def.title, ...def.annotations },
      },
      // biome-ignore lint/suspicious/noExplicitAny: the SDK's handler typing is per-shape
      handler as any
    )
  }

  const ops = inProcessOperations(deps, user, principal)
  const ctx: McpContext = {
    instance,
    server: deps.config.appOrigin,
    where: '',
    local: false,
    sharedOnly: !mayOwnSites,
    instanceWith: async () => instance,
  }
  for (const tool of SHARED_TOOLS) {
    if (!toolOffered(tool, instance) || !mayUse(principal, tool)) continue
    const { dataInText } = mcpHandlers[tool] as McpHandler<unknown>
    register(tools[tool], args =>
      // biome-ignore lint/suspicious/noExplicitAny: each tool's input is its own schema's
      run(() => runTool(tool, args as any, ops, ctx), dataInText)
    )
  }

  if (mayOwnSites) registerPublishing(deps, user, principal, instance, tools, register)
  return server
}

/** The remote server's own tools: publishing inline, and the upload (from a sandbox, or in parts). */
function registerPublishing(
  deps: Deps,
  user: User,
  principal: Principal,
  instance: InstanceMetadata,
  tools: ReturnType<typeof mcpToolsFor>,
  register: <S extends z.ZodRawShape>(
    def: McpToolDef<S>,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>
  ) => void
) {
  register(tools.publish, args =>
    run(async () => {
      let total = 0
      const files = args.files.map(f => {
        const bytes = decodeContent(f.content, (f.encoding ?? 'utf8') as Encoding, f.path)
        total += bytes.byteLength
        return { path: f.path, bytes }
      })
      if (total > MCP_PUBLISH_MAX_BYTES) {
        throw new ApiError(
          413,
          'too_large',
          `These files are ${(total / 1024 / 1024).toFixed(1)} MB; fling_publish takes up to ${MCP_PUBLISH_MAX_BYTES / 1024 / 1024} MB. Use fling_upload_begin / fling_upload_file / fling_upload_finish instead`
        )
      }
      const outcome = await serverAware({ site: args.name, retryWith: 'fling_publish' }, () =>
        asOperation(() =>
          publishFiles(deps, user, args.name, files, {
            principal,
            path: args.path,
            base: args.base,
            remove: args.remove,
            spa: args.spa,
            ...accessOf(args),
            listHtml: args.listHtml,
            ...(args.forms === undefined ? {} : { forms: args.forms }),
            ...(args.siteServer === undefined ? {} : { server: args.siteServer }),
            ...(args.confirmPublicServer ? { confirmPublicServer: true } : {}),
            ...(args.suggestions?.length ? { suggestions: args.suggestions } : {}),
          })
        )
      )
      return publishResult(deps, user, instance, args.name, outcome, 'fling_publish', args.access)
    })
  )

  register(tools.uploadBegin, args =>
    run(async () => {
      const upload = await beginUpload(deps, user, args.name, {
        spa: args.spa,
        path: args.path,
        base: args.base,
        remove: args.remove,
        ...accessOf(args),
      })
      const sandbox = archiveUpload(deps, upload)
      return {
        summary: describeUploadBegun(upload, sandbox),
        data: {
          uploadId: upload.id,
          name: upload.name,
          expiresAt: upload.expiresAt,
          script: sandbox.script,
          host: sandbox.host,
          allowAdvice: sandbox.allowAdvice,
        },
      }
    })
  )

  register(tools.uploadFile, args =>
    run(async () => {
      const res = await uploadFile(deps, user, {
        uploadId: args.uploadId,
        path: args.path,
        content: args.content,
        encoding: (args.encoding ?? 'utf8') as Encoding,
        append: args.append,
      })
      return {
        summary: `Stored ${res.path}${res.part > 0 ? ` (part ${res.part + 1})` : ''}.`,
        data: res,
      }
    })
  )

  register(tools.uploadFinish, args =>
    run(async () => {
      const upload = await deps.store.getUpload(args.uploadId)
      const name = upload?.name ?? 'the site'
      const outcome = await serverAware({ site: name, retryWith: 'fling_upload_finish' }, () =>
        asOperation(() =>
          finishUpload(deps, user, args.uploadId, {
            principal,
            listHtml: args.listHtml,
            ...(args.confirmPublicServer ? { confirmPublicServer: true } : {}),
          })
        )
      )
      return publishResult(
        deps,
        user,
        instance,
        name,
        outcome,
        'fling_upload_finish',
        upload?.access
      )
    })
  )
}
