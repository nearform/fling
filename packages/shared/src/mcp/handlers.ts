/**
 * The MCP tools both servers offer, written once: for each tool of the catalogue (mcp-tools.ts)
 * that is not one server's own, what it does through the operations (operations.ts), what it says
 * (`summary`), what it returns (`data`), its errors, and the capability it needs (gates.ts). Each
 * server only frames the outcome for its transport, decides who gets which tools, and adds its own
 * tools: the remote one publishing inline and the upload, the local one deploying from disk,
 * pulling, signing in and the rest.
 */
import type { z } from 'zod'
import {
  ADMIN_DELETED_PATH,
  adminArchivePolicyUrl,
  type Comment,
  changesAudience,
  checkFormsConfig,
  commentThreads,
  deletedText,
  describeArchivePolicy,
  describeAudience,
  describeComments,
  describeCreatedWebhook,
  describeGroup,
  describeGroups,
  describeIndexStates,
  describeMoreSites,
  describeNotificationSettings,
  describePathDetail,
  describePaths,
  describePathsCheck,
  describeReadFiles,
  describeResponses,
  describeRoles,
  describeRollback,
  describeSharedSite,
  describeSiteArchive,
  describeSiteData,
  describeSiteMetrics,
  describeSuggest,
  describeSuggestions,
  describeTakenIn,
  describeVersionFiles,
  describeWebhooks,
  editAudienceInput,
  editRoleInput,
  FORMS_FILE,
  FORMS_HINT,
  formatDataBytes,
  formatLogLine,
  formsSummaryLines,
  formsTemplate,
  type InstanceMetadata,
  instanceSitesPattern,
  instanceSiteUrl,
  type McpTools,
  mentionsIgnoredNote,
  NOT_READY_NOTE,
  needsAudience,
  normalizePathFolder,
  preferencesUpdateOf,
  privateAudience,
  reactionsLine,
  responsesPageUrl,
  reviewUrl,
  roleLabel,
  SERVER_CONFIG_FILE,
  SERVER_DATA_TEMPLATE,
  SERVER_DATA_TEMPLATE_CONFIG,
  SERVER_TEMPLATE,
  SERVER_TEMPLATE_CONFIG,
  type Site,
} from '../index.ts'
import { checkPathsIndex } from '../paths-index.ts'
import { pathsTemplate } from '../paths-templates.ts'
import { serverAware, ToolError } from './errors.ts'
import { GATES, type Gate, gateOn, requireGate } from './gates.ts'
import type { McpContext, McpOperations } from './operations.ts'

/** What a tool call comes to: the text for the model, and the data. */
export interface McpOutcome {
  summary: string
  data?: Record<string, unknown>
}

export interface McpHandler<I> {
  /** The capability the tool needs: not offered, or refused, where the Fling lacks it. */
  gate?: Gate
  /** Needs no Fling (a template or a check): the local server runs it without choosing one. */
  offline?: true
  /**
   * How the data relates to the text. `append`: some clients show the model only the text, so the
   * remote server puts the data there too (file contents, responses). `included`: the summary
   * already holds it (a template), so the local server leaves it out of the text.
   */
  dataInText?: 'append' | 'included'
  run(input: I, ops: McpOperations, ctx: McpContext): Promise<McpOutcome>
}

/** The catalogue's tools that each server writes on its own. */
type OwnTool = 'publish' | 'uploadBegin' | 'uploadFile' | 'uploadFinish'

/** The tools whose handlers are here, by their key in the catalogue. */
export type SharedTool = Exclude<keyof McpTools, OwnTool>

/** A tool's input, as its schema parses it. */
export type ToolInput<K extends keyof McpTools> = z.infer<z.ZodObject<McpTools[K]['inputSchema']>>

/** Who may open a private site on the Fling, for copy. */
const membersOf = (ctx: McpContext) =>
  ctx.instance ? privateAudience(ctx.instance) : 'anyone signed in to this Fling'

/** Its web app: review pages, responses, Admin. */
const appOf = (ctx: McpContext) => (ctx.instance?.appOrigin ?? ctx.server).replace(/\/+$/, '')

const nameOf = (ctx: McpContext) => ctx.instance?.name ?? 'This Fling'

/** A Path's folder as a tool was given it, normalised; refused unless it is one top-level folder. */
function folderOf(raw: string): string {
  const folder = normalizePathFolder(raw)
  if (folder === null) {
    throw new ToolError(
      `"${raw}" is not a Path: give one top-level folder of the site, like "PAY-412"`
    )
  }
  return folder
}

/**
 * Whether the site is archived, which hides its Paths too; false when the site can't be read, as
 * a Path rollback is reported as served then.
 */
async function siteArchived(ops: McpOperations, name: string): Promise<boolean> {
  return ops.siteDetail(name).then(
    site => site.archived,
    () => false
  )
}

/** A Path's folder on a Fling with Paths. */
async function pathOn(raw: string, ctx: McpContext) {
  const folder = folderOf(raw)
  await requireGate(GATES.paths, ctx)
  return folder
}

/** A site on one line: its URL, access, state, the caller's role and its share link. */
export const describeSite = (s: Site) =>
  `${s.url} (${s.access ?? s.visibility}${s.archived ? ', archived' : ''}${s.spa ? ', spa' : ''})` +
  (s.role ? ` — you are ${roleLabel(s.role)}` : '') +
  (s.shareUrl ? ` — share link: ${s.shareUrl}` : '')

/** The note a result ends with when the edge doesn't serve a URL yet. */
const notReady = (url: string, ready: boolean) =>
  ready ? '' : ` Not reachable yet at ${url}: ${NOT_READY_NOTE}.`

/** Comments of open threads only (a resolved thread's replies go with it). */
function openOnly(all: Comment[]) {
  const resolved = new Set(all.filter(c => c.resolvedAt !== null).map(c => c.id))
  return all.filter(c => !resolved.has(c.parentId ?? c.id))
}

/** An audience or role change from a tool's input. */
const changeOf = (args: {
  add?: string[]
  remove?: string[]
  set?: string[]
  addGroups?: string[]
  removeGroups?: string[]
  setGroups?: string[]
}) => ({
  add: args.add,
  remove: args.remove,
  set: args.set,
  addGroups: args.addGroups,
  removeGroups: args.removeGroups,
  setGroups: args.setGroups,
})

/** The owners and publishers tools, alike but for the list they change. */
const roleHandler = (which: 'owners' | 'publishers'): McpHandler<ToolInput<'setOwners'>> => ({
  async run(args, ops, ctx) {
    await requireGate(GATES.siteRoles, ctx)
    const change = changeOf(args)
    if (!changesAudience(change)) {
      throw new ToolError('Pass `add`, `remove`, `set`, `addGroups`, `removeGroups` or `setGroups`')
    }
    // Reading the list to edit it; the change asks for site.owners or site.publishers.
    const current = await ops.siteDetail(args.name)
    if (!current.owners) throw new ToolError(`${nameOf(ctx)}${ctx.where} ${GATES.siteRoles.off}`)
    const roles =
      which === 'owners' ? current.owners : (current.publishers ?? { emails: [], groups: [] })
    const site = await ops.updateSite(args.name, { [which]: editRoleInput(roles, change) })
    return { summary: `${site.name}: ${describeRoles(site)}`, data: site }
  },
})

export const mcpHandlers: { [K in SharedTool]: McpHandler<ToolInput<K>> } = {
  whoami: {
    async run(_args, ops, ctx) {
      const me = await ops.me()
      const sites = ctx.instance ? instanceSitesPattern(ctx.instance) : '<name>.<sites domain>'
      return {
        summary: `Signed in to ${ctx.instance?.name ?? 'Fling'} as ${me.email}. Sites are served at ${sites}.`,
        data: { email: me.email, name: me.name, userSlug: me.userSlug },
      }
    },
  },

  list: {
    async run(args, ops, ctx) {
      const page = {
        sort: args.sort,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
      }
      const paged = args.limit !== undefined
      if (args.shared || ctx.sharedOnly) {
        if (args.shared) await requireGate(GATES.sharedSites, ctx)
        const { sites: shared, cursor } = await ops.listShared(page)
        return {
          summary:
            (shared.length
              ? `${shared.length} site(s) shared with you${paged ? ' on this page' : ''}:\n${shared.map(describeSharedSite).join('\n')}`
              : paged
                ? 'No more sites shared with you.'
                : 'No sites have been shared with you.') + describeMoreSites(cursor),
          data: { sites: shared, ...(paged ? { cursor } : {}) },
        }
      }
      const { sites: list, cursor } = await ops.listSites({ ...page, archived: args.archived })
      const lines = list.map(s => `- ${s.name}: ${describeSite(s)}`).join('\n')
      const kind = args.archived ? 'archived ' : ''
      return {
        summary:
          (list.length
            ? `${list.length} ${kind}site(s)${paged ? ' on this page' : ''}:\n${lines}`
            : paged
              ? `No more ${kind}sites.`
              : `No ${kind}sites yet.`) + describeMoreSites(cursor),
        data: { sites: list, ...(paged ? { cursor } : {}) },
      }
    },
  },

  info: {
    async run(args, ops, ctx) {
      if (args.path !== undefined) {
        const path = await ops.pathDetail(args.name, await pathOn(args.path, ctx))
        return { summary: describePathDetail(args.name, path), data: { name: args.name, ...path } }
      }
      const site = await ops.siteDetail(args.name)
      const versions = site.versions
        .slice(0, 10)
        .map(
          v =>
            `- ${v.id}${v.id === site.currentVersionId ? ' (current)' : ''}: ${v.fileCount} files, ${v.createdAt}${v.publishedBy ? `, by ${v.publishedBy}` : ''}${v.path ? `, to /${v.path}/` : ''}`
        )
        .join('\n')
      return {
        summary: [
          `${site.name}: ${describeSite(site)}`,
          describeAudience(site, membersOf(ctx)),
          describeRoles(site),
          ...describeSiteArchive(site),
          `Versions (newest first):\n${versions || '(none)'}`,
        ]
          .filter(line => line !== '')
          .join('\n'),
        data: site,
      }
    },
  },

  files: {
    async run(args, ops, ctx) {
      if (args.path !== undefined) {
        const folder = await pathOn(args.path, ctx)
        const { url, ...files } = await ops.pathVersionFiles(args.name, folder, args.versionId)
        return {
          summary: describeVersionFiles(`${files.name} /${folder}/`, files, {
            current: files.current,
            url,
          }),
          data: files,
        }
      }
      const { url, ...files } = await ops.versionFiles(args.name, args.versionId)
      return {
        summary: describeVersionFiles(files.name, files, { current: files.current, url }),
        data: files,
      }
    },
  },

  readFiles: {
    dataInText: 'append',
    async run(args, ops, ctx) {
      await requireGate(GATES.pull, ctx)
      const path = args.path === undefined ? undefined : normalizePathFolder(args.path)
      if (path === null)
        throw new ToolError(`Invalid path "${args.path}": use one of the site's Paths`)
      const read = await ops.readFiles(args.name, {
        versionId: args.versionId,
        path,
        paths: args.paths,
        cursor: args.cursor,
        suggestions: args.suggestions !== false,
      })
      const taken = read.suggestions
        ? describeTakenIn(read.suggestions.took, read.suggestions.stale.length)
        : null
      return {
        summary:
          describeReadFiles(read.name, read) +
          (taken && read.suggestions
            ? `\n${taken}, spliced into the files above: ${read.suggestions.took.map(s => `${s.id} (${s.file})`).join(', ') || 'none'}. Check each against the site's source; publish on this base with \`suggestions\` listing the ids you keep, and reject the rest (fling_suggestion_reject).`
            : ''),
        data: {
          name: read.name,
          versionId: read.versionId,
          files: read.files,
          missing: read.missing,
          ...(read.nextCursor ? { nextCursor: read.nextCursor } : {}),
          ...(read.server ? { server: read.server } : {}),
          ...(read.suggestions ? { suggestions: read.suggestions } : {}),
        },
      }
    },
  },

  checkName: {
    async run(args, ops, ctx) {
      const check = await ops.checkName(args.name)
      const url =
        check.status === 'invalid' || !ctx.instance
          ? null
          : instanceSiteUrl(ctx.instance, args.name)
      const at = url ? ` → ${url}` : ''
      const sugg = check.suggestions.length
        ? ` Free suggestions: ${check.suggestions.join(', ')}.`
        : ''
      const summary = {
        available: `"${args.name}" is available${at}`,
        yours: `"${args.name}" is the user's existing site${url ? ` (${url})` : ''} — publishing replaces its content.`,
        taken: `"${args.name}" is taken by someone else.${sugg}`,
        invalid: `"${args.name}" is not a valid site name (lowercase letters, digits, single hyphens; not reserved).${sugg}`,
      }[check.status]
      return { summary, data: { ...check, url } }
    },
  },

  share: {
    async run(args, ops) {
      if (args.refresh && args.revoke) throw new ToolError('Use either refresh or revoke, not both')
      if (args.revoke) {
        const site = await ops.revokeShare(args.name)
        return {
          summary: `Share link for ${site.name} revoked.`,
          data: { action: 'revoked', site },
        }
      }
      const { action, shareUrl, served } = await ops.share(args.name, { refresh: args.refresh })
      if (action === 'existing') {
        return {
          summary: `Share link for ${args.name}: ${shareUrl} — anyone with it can view the site.`,
          data: { action, shareUrl },
        }
      }
      // An archived (or never published) site isn't served, so there is nothing to wait for.
      const ready = served ? await ops.edgeReady(shareUrl, served) : true
      return {
        summary: `Share link (${action}) for ${args.name}: ${shareUrl} — anyone with it can view the site.${notReady(shareUrl, ready)}`,
        data: { action, shareUrl, ready },
      }
    },
  },

  setAccess: {
    async run(args, ops, ctx) {
      await requireGate(GATES.accessLevels, ctx)
      const site = await ops.updateSite(args.name, {
        access: args.access,
        ...(needsAudience(args.access)
          ? { audience: { emails: args.emails ?? [], groups: args.groups ?? [] } }
          : {}),
      })
      return { summary: `${site.name}: ${describeAudience(site, membersOf(ctx))}`, data: site }
    },
  },

  setSuggestions: {
    gate: GATES.suggestEdits,
    async run(args, ops) {
      const site = await ops.updateSite(args.name, {
        suggest: {
          level: args.level,
          ...(args.level === 'people'
            ? { emails: args.emails ?? [], groups: args.groups ?? [] }
            : {}),
        },
      })
      const setting = site.suggest ?? { level: args.level }
      return { summary: `${site.name}: ${describeSuggest(setting)}`, data: site }
    },
  },

  suggestionsList: {
    gate: GATES.suggestEdits,
    async run(args, ops, ctx) {
      const list = await ops.listSuggestions(args.name, {
        ...(args.path ? { path: folderOf(args.path) } : {}),
      })
      const review = reviewUrl(appOf(ctx), list.site.name)
      return {
        summary: describeSuggestions(list, { reviewUrl: review }),
        data: { ...list, reviewUrl: review },
      }
    },
  },

  suggestionReject: {
    gate: GATES.suggestEdits,
    async run(args, ops) {
      const list = await ops.listSuggestions(args.name, {})
      const own = list.suggestions.find(s => s.id === args.id)?.canDrop === true
      await ops.deleteSuggestion(args.name, args.id)
      return {
        summary: own
          ? `Dropped your suggestion ${args.id} on ${args.name}.`
          : `Rejected suggestion ${args.id} on ${args.name}: it won't be taken in, and the next version credits it as rejected.`,
        data: { name: args.name, id: args.id, status: own ? 'dropped' : 'rejected' },
      }
    },
  },

  setVisibility: {
    async run(args, ops) {
      const site = await ops.updateSite(args.name, { visibility: args.visibility })
      return { summary: `${site.name} is now ${site.visibility}: ${site.url}`, data: site }
    },
  },

  setAudience: {
    gate: GATES.audiences,
    async run(args, ops, ctx) {
      const change = { ...changeOf(args), clear: args.clear }
      if (!changesAudience(change)) {
        throw new ToolError(
          'Pass `add`, `remove`, `set`, `addGroups`, `removeGroups`, `setGroups` or `clear`'
        )
      }
      // Reading the audience to edit it; the change asks for site.audience.
      const current = await ops.siteDetail(args.name)
      if (!current.audience)
        throw new ToolError(`${nameOf(ctx)}${ctx.where} ${GATES.audiences.off}`)
      const site = await ops.updateSite(args.name, {
        audience: editAudienceInput(current.audience, change),
      })
      return { summary: `${site.name}: ${describeAudience(site, membersOf(ctx))}`, data: site }
    },
  },

  setOwners: roleHandler('owners'),
  setPublishers: roleHandler('publishers'),

  archive: {
    async run(args, ops) {
      const site = await ops.setArchived(args.name, !args.unarchive)
      return {
        summary: args.unarchive
          ? `${site.name} restored: ${site.url}`
          : `${site.name} archived (no longer served; restore with fling_archive unarchive: true).`,
        data: site,
      }
    },
  },

  keep: {
    gate: GATES.archivePolicy,
    async run(args, ops) {
      const site = await ops.setKeep(args.name, args.keep)
      return {
        summary: args.keep
          ? `${site.name} is kept: the archive policy never archives it for disuse (undo with fling_keep keep: false).`
          : `${site.name} is no longer kept: it is archived like any site once nobody views or publishes it for a while.`,
        data: site,
      }
    },
  },

  delete: {
    async run(args, ops) {
      const { recoverable } = await ops.deleteSite(args.name)
      return {
        summary: `${deletedText(recoverable, args.name)} The name is free again.`,
        data: { name: args.name, deleted: true, recoverable },
      }
    },
  },

  adminDeleted: {
    async run(args, ops, ctx) {
      const { deleted, cursor } = await ops.listDeleted(args)
      const restoreUrl = `${appOf(ctx)}${ADMIN_DELETED_PATH}`
      const lines = deleted.map(d => {
        const what = d.kind === 'path' ? `${d.folder}/ of ${d.name}` : d.name
        const withPaths = d.paths?.length
          ? `, with its Paths ${d.paths.map(p => `${p.folder}/`).join(', ')}`
          : ''
        return `- ${what} (${d.kind === 'path' ? 'a Path' : 'site'} ${d.siteId}): owner ${d.owner}, deleted by ${d.deletedBy} at ${d.deletedAt}, ${d.bytes} bytes kept${withPaths}`
      })
      const order = args.order === 'oldest' ? 'oldest first' : 'newest first'
      const head = deleted.length
        ? `${deleted.length} deleted site(s) and Path(s), ${order}:\n${lines.join('\n')}`
        : args.name
          ? `Nothing named ${args.name} was deleted.`
          : 'No deleted sites.'
      const more = cursor ? `\nThere are more: pass cursor "${cursor}" for the next page.` : ''
      return {
        summary: `${head}${more}\nRestore or delete for good from Admin → Deleted: ${restoreUrl} (an admin's browser session; there is no tool for either)`,
        data: { deleted, cursor, restoreUrl },
      }
    },
  },

  adminArchivePolicy: {
    gate: GATES.archivePolicyOn,
    async run(_args, ops, ctx) {
      const status = await ops.archivePolicy()
      const appOrigin = appOf(ctx)
      return {
        summary: describeArchivePolicy(status, {
          fling: ctx.instance?.name ?? ctx.server,
          appOrigin,
        }),
        data: { ...status, switchUrl: adminArchivePolicyUrl(appOrigin) },
      }
    },
  },

  rollback: {
    async run(args, ops, ctx) {
      if (args.path !== undefined) {
        const folder = await pathOn(args.path, ctx)
        const path = await ops.rollbackPath(args.name, folder, args.versionId)
        const archived = path.archived
          ? 'path'
          : (await siteArchived(ops, args.name))
            ? 'site'
            : null
        const summary = describeRollback({
          name: args.name,
          folder,
          versionId: path.currentVersionId ?? args.versionId,
          archived,
          url: path.url,
        })
        return { summary, data: { name: args.name, ...path } }
      }
      const site = await serverAware(
        { site: args.name, retryWith: 'fling_rollback', local: ctx.local },
        () => ops.rollback(args.name, args.versionId)
      )
      const summary = describeRollback({
        name: site.name,
        versionId: site.currentVersionId ?? args.versionId,
        archived: site.archived ? 'site' : null,
        url: site.url,
      })
      return { summary, data: site }
    },
  },

  stats: {
    gate: GATES.metrics,
    async run(args, ops, ctx) {
      const metrics =
        args.name === undefined ? await ops.yourSitesMetrics() : await ops.siteMetrics(args.name)
      return { summary: describeSiteMetrics(metrics, ctx.instance?.name), data: metrics }
    },
  },

  paths: {
    gate: GATES.paths,
    async run(args, ops) {
      const { paths, home } = await ops.listPaths(args.name)
      return {
        summary: describePaths(args.name, paths, { home }),
        data: { name: args.name, paths, ...(home ? { home } : {}) },
      }
    },
  },

  pathsTemplate: {
    gate: GATES.paths,
    offline: true,
    dataInText: 'included',
    async run(args, _ops, ctx) {
      const html = pathsTemplate(args.template, { title: args.title })
      const save = ctx.local ? ', or save it as index.html at the top of a folder to deploy' : ''
      return {
        summary:
          `A starter "${args.template}" home page with its Paths block in place. Adapt it to what the user wants ` +
          "while keeping the block, check it with fling_paths_check, then publish it as the site's root " +
          `index.html (without \`path\`)${save}.\n\n${html}`,
        data: { template: args.template, html },
      }
    },
  },

  pathsCheck: {
    gate: GATES.paths,
    offline: true,
    async run(args) {
      const check = checkPathsIndex(args.html)
      return { summary: describePathsCheck(check), data: { ...check } }
    },
  },

  logs: {
    gate: GATES.servers,
    async run(args, ops) {
      const since = args.since ?? '1h'
      const lines = await ops.siteLogs(args.name, args.since ? { since: args.since } : {})
      return {
        summary: lines.length
          ? `${args.name}'s server log since ${since} ago (${lines.length} line${lines.length === 1 ? '' : 's'}, oldest first):\n${lines.map(formatLogLine).join('\n')}`
          : `No log lines for ${args.name} since ${since} ago.`,
        data: { name: args.name, lines },
      }
    },
  },

  data: {
    gate: GATES.siteData,
    async run(args, ops) {
      const action = args.action ?? 'summary'
      const name = args.name
      const need = (value: string | undefined, what: string) => {
        if (!value) throw new ToolError(`fling_data ${action} needs \`${what}\``)
        return value
      }
      switch (action) {
        case 'summary': {
          const summary = await ops.dataSummary(name)
          return {
            summary: [
              `${name}'s data:`,
              ...describeSiteData(summary),
              ...describeIndexStates(summary),
            ].join('\n'),
            data: summary,
          }
        }
        case 'ls': {
          const collection = need(args.collection, 'collection')
          const page = await ops.listDocuments(name, collection, {
            ...(args.where ? { where: args.where } : {}),
            ...(args.limit ? { limit: args.limit } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {}),
          })
          const more = page.cursor ? `\nMore follow: call again with cursor "${page.cursor}".` : ''
          return {
            summary: page.items.length
              ? `${page.items.length} document(s) of ${collection}:\n${page.items.map(d => JSON.stringify(d)).join('\n')}${more}`
              : `No documents in ${collection}${args.where ? ' match' : ''}.`,
            data: { name, collection, ...page },
          }
        }
        case 'get': {
          const collection = need(args.collection, 'collection')
          const doc = await ops.getDocument(name, collection, need(args.id, 'id'))
          return {
            summary: JSON.stringify(doc, null, 2),
            data: { name, collection, document: doc },
          }
        }
        case 'put': {
          const collection = need(args.collection, 'collection')
          if (!args.document) throw new ToolError('fling_data put needs `document`, a JSON object')
          const doc = await ops.putDocument(name, collection, need(args.id, 'id'), args.document)
          return {
            summary: `Wrote ${doc.id} in ${collection} (revision ${doc._rev}).`,
            data: { name, collection, document: doc },
          }
        }
        case 'delete': {
          const collection = need(args.collection, 'collection')
          const id = need(args.id, 'id')
          const { deleted } = await ops.deleteDocument(name, collection, id)
          return {
            summary: deleted ? `Deleted ${id} from ${collection}.` : `${collection} had no ${id}.`,
            data: { name, collection, id, deleted },
          }
        }
        case 'files': {
          const page = await ops.listDataFiles(name, {
            ...(args.prefix ? { prefix: args.prefix } : {}),
            ...(args.limit ? { limit: args.limit } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {}),
          })
          const more = page.cursor ? `\nMore follow: call again with cursor "${page.cursor}".` : ''
          return {
            summary: page.items.length
              ? `${page.items.length} file(s):\n${page.items.map(f => `- ${f.key} (${formatDataBytes(f.size)}, ${f.updated})`).join('\n')}${more}`
              : `No files${args.prefix ? ` under ${args.prefix}` : ''}.`,
            data: { name, ...page },
          }
        }
        case 'clear': {
          if (args.confirm !== name) {
            throw new ToolError(
              `fling_data clear deletes every document and file of ${name}: only when the user asked, with confirm: "${name}"`
            )
          }
          await ops.clearData(name, args.confirm)
          return {
            summary: `Deleted every document and file of ${name}.`,
            data: { name, cleared: true },
          }
        }
      }
    },
  },

  serverTemplate: {
    gate: GATES.servers,
    offline: true,
    dataInText: 'included',
    async run(_args, _ops, ctx) {
      // The data template unless the Fling is known to lack site data (offline, it isn't known).
      const withData = !ctx.instance || gateOn(GATES.siteData, ctx.instance)
      const server = withData ? SERVER_DATA_TEMPLATE : SERVER_TEMPLATE
      const config = JSON.stringify(
        withData ? SERVER_DATA_TEMPLATE_CONFIG : SERVER_TEMPLATE_CONFIG,
        null,
        2
      )
      const files = `_fling/server.mjs:\n${server}\n${SERVER_CONFIG_FILE}:\n${config}`
      const data = withData
        ? ' It keeps a todo list in the site\'s data (db.collection("todos"), listed by owner through the index ' +
          `${SERVER_CONFIG_FILE} declares under "indexes") and hands out upload links for attachments (files); ` +
          'fling_data shows what it stored. Every field a list filters by needs an index in "indexes".'
        : ''
      return {
        summary: ctx.local
          ? "A site server to start from. Save it in the site's folder as _fling/server.mjs " +
            `(or as server.js at the top, which fling_deploy bundles), with this ${SERVER_CONFIG_FILE} beside the pages; ` +
            'add the routes the site needs, and the names of any site secrets it reads to "secrets" (the user sets ' +
            `their values: never the conversation). fling_dev runs it locally, with its data in .fling/ in the folder.${data}\n\n${files}`
          : 'A site server to start from. Add the routes the site needs to its table (plain ' +
            'JavaScript, no npm packages: a remote publish takes the server as one file), then call fling_publish with ' +
            `the site's pages plus these two files: _fling/server.mjs and ${SERVER_CONFIG_FILE} (add the names of any ` +
            `site secrets it reads to "secrets"; the user sets their values, never the conversation).${data}\n\n${files}`,
        data: {
          files: [
            { path: '_fling/server.mjs', content: server },
            { path: SERVER_CONFIG_FILE, content: `${config}\n` },
          ],
        },
      }
    },
  },

  groups: {
    gate: GATES.groups,
    async run(args, ops) {
      const [list, me] = await Promise.all([
        ops.listGroups({ mine: args.mine, members: args.members }),
        ops.me(),
      ])
      return {
        summary: list.length
          ? `${list.length} ${args.mine ? 'of your ' : ''}group(s)${args.members ? ' of exactly those people' : ''}:\n${describeGroups(list, me.email)}`
          : args.members
            ? 'No group has exactly those people.'
            : args.mine
              ? 'You have no groups yet.'
              : 'No groups yet.',
        data: { groups: list },
      }
    },
  },

  groupShow: {
    gate: GATES.groups,
    async run(args, ops) {
      const group = await ops.groupDetail(args.slug)
      return { summary: describeGroup(group), data: group }
    },
  },

  groupCreate: {
    gate: GATES.groups,
    async run(args, ops) {
      const group = await ops.createGroup({
        slug: args.slug,
        name: args.name,
        members: args.members,
      })
      return { summary: `Created ${describeGroup(group)}`, data: group }
    },
  },

  groupMembers: {
    gate: GATES.groups,
    async run(args, ops) {
      if (!args.add?.length && !args.remove?.length) throw new ToolError('Pass `add` or `remove`')
      const group = await ops.changeGroupMembers(args.slug, { add: args.add, remove: args.remove })
      return { summary: describeGroup(group), data: group }
    },
  },

  groupRename: {
    gate: GATES.groups,
    async run(args, ops) {
      const group = await ops.renameGroup(args.slug, args.name)
      return { summary: describeGroup(group), data: group }
    },
  },

  groupDelete: {
    gate: GATES.groups,
    async run(args, ops) {
      await ops.deleteGroup(args.slug)
      return {
        summary: `Group ${args.slug} deleted. Sites whose audience named it keep their restriction: anyone it let in has lost access.`,
        data: { slug: args.slug, deleted: true },
      }
    },
  },

  commentsList: {
    gate: GATES.comments,
    async run(args, ops, ctx) {
      const list = await ops.listComments(args.name, { path: args.path })
      const review = reviewUrl(appOf(ctx), list.site.name)
      // Only worth a look when the threads could be coded labels and the site has no forms to use.
      const suggestForms =
        gateOn(GATES.forms, ctx.instance) &&
        commentThreads(list.comments).length >= 5 &&
        (await ops.siteForms(args.name).then(
          f => f.config === null,
          () => false
        ))
      return {
        summary: describeComments(list, {
          includeResolved: args.includeResolved,
          reviewUrl: review,
          suggestForms,
        }),
        data: {
          ...list,
          comments: args.includeResolved ? list.comments : openOnly(list.comments),
          reviewUrl: review,
        },
      }
    },
  },

  commentAdd: {
    gate: GATES.comments,
    async run(args, ops, ctx) {
      const comment = await ops.addComment(args.name, {
        body: args.body,
        path: args.path,
        parentId: args.replyTo,
      })
      const review = reviewUrl(appOf(ctx), args.name)
      const what = comment.parentId ? `Replied to thread ${comment.parentId}` : 'Comment added'
      return {
        summary: `${what} on ${args.name} (${comment.path}, id ${comment.id}).${mentionsIgnoredNote(comment)} Review page: ${review}`,
        data: { ...comment, reviewUrl: review },
      }
    },
  },

  commentEdit: {
    gate: GATES.comments,
    async run(args, ops, ctx) {
      const comment = await ops.editComment(args.name, args.id, args.body)
      const review = reviewUrl(appOf(ctx), args.name)
      return {
        summary: `Comment ${comment.id} on ${args.name} edited.${mentionsIgnoredNote(comment)} Review page: ${review}`,
        data: { ...comment, reviewUrl: review },
      }
    },
  },

  commentReact: {
    gate: GATES.comments,
    async run(args, ops) {
      const comment = await ops.reactToComment(args.name, args.id, args.emoji, !args.remove)
      const now = reactionsLine(comment)
      return {
        summary:
          `${args.remove ? 'Reaction taken back from' : 'Reacted to'} comment ${comment.id} on ${args.name}.` +
          (now ? ` Its reactions: ${now}.` : ' It has no reactions.'),
        data: comment,
      }
    },
  },

  commentResolve: {
    gate: GATES.comments,
    async run(args, ops) {
      const comment = await ops.resolveComment(args.name, args.id, !args.reopen)
      return {
        summary: `Thread ${comment.id} on ${args.name} ${args.reopen ? 'reopened' : 'resolved'}.`,
        data: comment,
      }
    },
  },

  commentDelete: {
    gate: GATES.comments,
    async run(args, ops) {
      await ops.deleteComment(args.name, args.id)
      return {
        summary: `Comment ${args.id} on ${args.name} deleted.`,
        data: { name: args.name, id: args.id, deleted: true },
      }
    },
  },

  forms: {
    gate: GATES.forms,
    dataInText: 'append',
    async run(args, ops, ctx) {
      const { pages, ...forms } = await ops.siteForms(args.name, args.path)
      if (!forms.config) {
        return {
          summary: `${args.name} has no forms on its live version. ${FORMS_HINT}`,
          data: { name: args.name, ...forms },
        }
      }
      const responses = responsesPageUrl(appOf(ctx), args.name)
      const check = checkFormsConfig(forms.config, pages)
      const lines = check.summary ? formsSummaryLines(check.summary).map(l => `- ${l}`) : []
      const onPath = forms.path
        ? ` (forms on ${forms.path}: ${forms.forms.map(f => f.id).join(', ') || 'none'})`
        : ''
      return {
        summary: `${forms.config.title} on ${args.name}${onPath}:\n${lines.join('\n')}\nResponses and progress: ${responses}`,
        data: { name: args.name, ...forms, responsesUrl: responses },
      }
    },
  },

  formsTemplate: {
    gate: GATES.forms,
    offline: true,
    dataInText: 'included',
    async run(args, _ops, ctx) {
      const config = formsTemplate(args.template, args.title)
      const save = ctx.local
        ? ` (or save it as ${FORMS_FILE} at the top of a folder to deploy)`
        : ''
      return {
        summary:
          `A starter "${args.template}" config. Adapt its options, wording and \`paths\` to what the user wants ` +
          `collected, check it with fling_forms_check, then publish it as \`forms\`${save}.\n\n${JSON.stringify(config, null, 2)}`,
        data: { template: args.template, forms: config },
      }
    },
  },

  formsCheck: {
    gate: GATES.forms,
    offline: true,
    async run(args) {
      const check = checkFormsConfig(args.forms, args.paths)
      const lines = check.summary ? formsSummaryLines(check.summary).map(l => `- ${l}`) : []
      return {
        summary: check.ok
          ? `The forms config is valid.${lines.length ? `\n${lines.join('\n')}` : ''}`
          : `The forms config is not valid:\n${check.errors.map(e => `- ${e}`).join('\n')}`,
        data: { ...check },
      }
    },
  },

  responsesList: {
    gate: GATES.forms,
    dataInText: 'append',
    async run(args, ops, ctx) {
      const exported = await ops.responses(args.name, {
        ...(args.form ? { form: args.form } : {}),
        ...(args.path !== undefined ? { path: args.path } : {}),
      })
      const responsesPage = responsesPageUrl(appOf(ctx), args.name)
      return {
        summary: describeResponses(exported, { responsesPage }),
        data: { ...exported, responsesUrl: responsesPage },
      }
    },
  },

  responseSubmit: {
    gate: GATES.forms,
    async run(args, ops, ctx) {
      const comment = await ops.addComment(args.name, {
        path: args.path,
        ...(args.quote ? { anchor: { x: 0, y: 0, quote: args.quote } } : {}),
        response: { formId: args.formId, data: args.data },
      })
      const review = reviewUrl(appOf(ctx), args.name, comment.path)
      return {
        summary: `Answered "${args.formId}" on ${args.name} ${comment.path} (id ${comment.id}).\n${comment.body}\nReview page: ${review}`,
        data: { ...comment, reviewUrl: review },
      }
    },
  },

  webhooks: {
    gate: GATES.webhooks,
    async run(args, ops) {
      const [webhooks, deliveries] = await Promise.all([
        ops.listWebhooks(args.name),
        args.id ? ops.webhookDeliveries(args.name, args.id) : undefined,
      ])
      return {
        summary: describeWebhooks(args.name, webhooks, {
          ...(args.id && deliveries ? { deliveries: { id: args.id, list: deliveries } } : {}),
        }),
        data: { name: args.name, webhooks, ...(deliveries ? { deliveries } : {}) },
      }
    },
  },

  webhookAdd: {
    gate: GATES.webhooks,
    async run(args, ops) {
      const made = await ops.createWebhook(args.name, {
        url: args.url,
        events: args.events?.length ? args.events : '*',
      })
      return {
        summary: describeCreatedWebhook(args.name, made),
        data: { name: args.name, ...made },
      }
    },
  },

  webhookRemove: {
    gate: GATES.webhooks,
    async run(args, ops) {
      await ops.deleteWebhook(args.name, args.id)
      return {
        summary: `Removed webhook ${args.id} from ${args.name}: Fling sends it nothing more.`,
        data: { name: args.name, id: args.id, removed: true },
      }
    },
  },

  webhookTest: {
    gate: GATES.webhooks,
    async run(args, ops) {
      const { eventId } = await ops.testWebhook(args.name, args.id)
      return {
        summary:
          `Queued a webhook.test message (webhook-id ${eventId}) for webhook ${args.id} of ${args.name}; it is sent ` +
          'within a couple of minutes. Call fling_webhooks with its `id` to see how the delivery went.',
        data: { name: args.name, id: args.id, eventId },
      }
    },
  },

  notifications: {
    gate: GATES.notifications,
    async run(_args, ops) {
      const settings = await ops.notificationSettings()
      return { summary: describeNotificationSettings(settings), data: settings }
    },
  },

  notificationsSet: {
    gate: GATES.notifications,
    async run(args, ops) {
      if (args.muted === undefined && !args.cells?.length) {
        throw new ToolError('Pass `muted` or `cells`')
      }
      const settings = await ops.updateNotificationSettings(preferencesUpdateOf(args))
      return { summary: `Saved.\n${describeNotificationSettings(settings)}`, data: settings }
    },
  },
}

/** The keys of the tools with handlers here, in the catalogue's order. */
export const SHARED_TOOLS = Object.keys(mcpHandlers) as SharedTool[]

/** Whether a server for a Fling with this metadata offers the tool (its gate passes). */
export function toolOffered(
  tool: SharedTool,
  instance: InstanceMetadata | null | undefined
): boolean {
  const { gate } = mcpHandlers[tool] as McpHandler<unknown>
  return gate === undefined || gateOn(gate, instance)
}

/** Run a tool: refused where the Fling lacks its capability, else its handler. */
export async function runTool<K extends SharedTool>(
  tool: K,
  input: ToolInput<K>,
  ops: McpOperations,
  ctx: McpContext
): Promise<McpOutcome> {
  const handler = mcpHandlers[tool] as McpHandler<ToolInput<K>>
  if (handler.gate) await requireGate(handler.gate, ctx)
  return handler.run(input, ops, ctx)
}

/**
 * A publish that stopped for the listing decision: no home page where the files land, but HTML
 * pages. Said alike by every publishing tool of both servers (`retryWith`).
 */
export function needsListing(opts: {
  name: string
  htmlPages: readonly string[]
  retryWith: string
  /** a path publish's folder */
  folder?: string
}): McpOutcome {
  const n = opts.htmlPages.length
  const shown = opts.htmlPages.slice(0, 20).join(', ')
  const more = n > 20 ? ` (+${n - 20} more)` : ''
  const where =
    opts.folder === undefined
      ? `at the root, so ${opts.name}'s URL would 404`
      : `in /${opts.folder}/, so its URL would 404`
  return {
    summary:
      `Not published yet: there is no index.html ${where}. ` +
      `It has ${n} HTML page${n === 1 ? '' : 's'}: ${shown}${more}. ` +
      `Ask the user whether to generate an index.html that lists ${n === 1 ? 'it' : `these ${n} pages`} ` +
      `(call ${opts.retryWith} again with the same arguments plus \`listHtml: true\`) or to publish without one ` +
      `(\`listHtml: false\` — the root URL will 404 but each page works at its own path).`,
    data: {
      status: 'needs_decision',
      name: opts.name,
      reason: 'no_index_html',
      htmlPages: [...opts.htmlPages],
    },
  }
}
