/**
 * The local MCP server's operations (`McpOperations` in @fling/shared/mcp): over HTTP, with the
 * CLI's client functions (sites.ts, forms.ts, …) and the Fling the call chose. A refusal from the
 * Fling (`CliApiError` with its error envelope) comes out as an `OperationError`; the client's own
 * messages (a 404 said as who may read a site's metrics, and the like) pass through as they are.
 */
import { createHash } from 'node:crypto'
import { applySuggestions, type Chain } from '@fling/doc/html'
import {
  CommentSchema,
  encodeForAgent,
  type InstanceMetadata,
  MCP_READ_MAX_BYTES,
  NotificationSettingsSchema,
  PullResponseSchema,
  pageOfFiles,
  recoverableDeletesOf,
  SiteWithAudienceSchema,
  type Suggestion,
} from '@fling/shared'
import { type McpOperations, OperationError, withOperationErrors } from '@fling/shared/mcp'
import { type ApiClient, CliApiError, type FetchLike } from './api.ts'
import { getArchivePolicy, setKeep } from './archive-policy.ts'
import { listDeleted } from './deleted.ts'
import { CliError } from './errors.ts'
import { getForms, getResponses } from './forms.ts'
import { getDataSummary, remoteDataStore } from './site-data.ts'
import { checkSince, readLogs } from './site-server.ts'
import {
  archiveSite,
  changeGroupMembers,
  checkName,
  createGroup,
  deleteComment,
  deleteGroup,
  deleteSite,
  deleteSuggestion,
  editComment,
  getGroup,
  getNotifications,
  getPath,
  getSite,
  listComments,
  listGroups,
  listPaths,
  listShared,
  listSharedPage,
  listSites,
  listSitesPage,
  listSuggestions,
  pathVersionFiles,
  reactToComment,
  renameGroup,
  resolveComment,
  rollback,
  rollbackPath,
  share,
  versionFiles,
  whoami,
} from './sites.ts'
import { getSiteMetrics, getYourSitesMetrics } from './stats.ts'
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  testWebhook,
  webhookDeliveries,
} from './webhooks.ts'

/** The Fling's refusal, from the client's error, as the shared handlers read it. */
export function operationErrorOf(err: unknown): OperationError | undefined {
  if (!(err instanceof CliApiError) || err.status === 0 || err.status === 401) return undefined
  const envelope = (err.body as { error?: Record<string, unknown> } | undefined)?.error ?? {}
  const { code: _code, message: _message, ...extra } = envelope
  return new OperationError(err.status, err.code ?? 'error', err.message, extra)
}

export function httpOperations(opts: {
  client: ApiClient
  fetch: FetchLike
  /** the Fling's metadata read now, not the stored copy (whether a delete is recoverable) */
  freshInstance: () => Promise<InstanceMetadata | null>
  /** its name, for the client's own messages */
  name: string
  edgeReady: (url: string, files: readonly string[]) => Promise<boolean>
}): McpOperations {
  const { client, name: fling } = opts
  const sitePath = (name: string) => `/api/sites/${encodeURIComponent(name)}`
  const data = (name: string) =>
    remoteDataStore(client, name, { instanceName: fling, fetch: opts.fetch })
  const ops: McpOperations = {
    me: () => whoami(client),

    async listSites({ archived, sort, limit, cursor }) {
      if (limit === undefined) {
        return { sites: await listSites(client, { archived, sort }), cursor: null }
      }
      return listSitesPage(client, { archived, sort, limit, ...(cursor ? { cursor } : {}) })
    },

    async listShared({ sort, limit, cursor }) {
      if (limit === undefined) return { sites: await listShared(client, { sort }), cursor: null }
      return listSharedPage(client, { sort, limit, ...(cursor ? { cursor } : {}) })
    },

    siteDetail: name => getSite(client, name),
    pathDetail: (name, folder) => getPath(client, name, folder),
    versionFiles: (name, versionId) => versionFiles(client, name, versionId),
    pathVersionFiles: (name, folder, versionId) =>
      pathVersionFiles(client, name, folder, versionId),

    async readFiles(name, { versionId, path, paths, cursor, suggestions }) {
      const pulled = await client.request('GET', `${sitePath(name)}/pull`, {
        schema: PullResponseSchema,
        query: { version: versionId, path, ...(suggestions ? { suggestions: '1' } : {}) },
      })
      const byFile = new Map<string, (Suggestion & { chain: Chain })[]>()
      for (const s of pulled.suggestions ?? []) {
        byFile.set(s.file, [...(byFile.get(s.file) ?? []), s])
      }
      const took: Suggestion[] = []
      const stale: string[] = [...(pulled.staleSuggestions ?? [])]
      // A Path's files, named within it as fling_publish with `path` takes them.
      const prefix = path === undefined ? '' : `${path}/`
      const within = pulled.files.map(f => ({ ...f, path: f.path.slice(prefix.length) }))
      const { page, tooLarge, missing, nextCursor } = pageOfFiles(within, {
        paths,
        cursor,
        budget: MCP_READ_MAX_BYTES,
      })
      const read = await Promise.all(
        page.map(async ({ url, ...f }) => {
          const res = await opts.fetch(url)
          if (!res.ok) throw new CliError(`Could not read ${f.path}: HTTP ${res.status}`)
          let bytes = new Uint8Array(await res.arrayBuffer())
          const list = byFile.get(`${prefix}${f.path}`)
          if (!list) return { ...f, ...encodeForAgent(f.path, bytes) }
          const out = await applySuggestions(new TextDecoder().decode(bytes), list)
          stale.push(...out.stale.map(s => s.id))
          if (out.applied.length === 0) return { ...f, ...encodeForAgent(f.path, bytes) }
          took.push(...out.applied)
          bytes = new TextEncoder().encode(out.output)
          const sha256 = createHash('sha256').update(bytes).digest('hex')
          return { ...f, size: bytes.byteLength, sha256, ...encodeForAgent(f.path, bytes) }
        })
      )
      const files = [
        ...read,
        ...tooLarge.map(({ url: _url, ...f }) => ({ ...f, tooLarge: true as const })),
      ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      return {
        name,
        versionId: pulled.versionId,
        ...(path === undefined ? {} : { path }),
        files,
        missing,
        ...(nextCursor ? { nextCursor } : {}),
        ...(pulled.server ? { server: pulled.server } : {}),
        ...(pulled.suggestions ? { suggestions: { took, stale } } : {}),
      }
    },

    checkName: name => checkName(client, name),

    async share(name, { refresh }) {
      const site = await getSite(client, name)
      if (site.shareUrl && !refresh) {
        return { action: 'existing', shareUrl: site.shareUrl, served: null }
      }
      const { shareUrl } = await share(client, name, { refresh: true })
      // An archived (or never published) site isn't served.
      const served =
        site.currentVersionId && !site.archived
          ? await versionFiles(client, name).then(
              v => v.files.map(f => f.path),
              () => null
            )
          : null
      return { action: site.shareUrl ? 'rotated' : 'created', shareUrl: shareUrl as string, served }
    },

    async revokeShare(name) {
      await share(client, name, { revoke: true })
      return getSite(client, name)
    },

    updateSite: (name, patch) =>
      client.request('PATCH', sitePath(name), { schema: SiteWithAudienceSchema, body: patch }),

    setArchived: (name, archived) => archiveSite(client, name, { unarchive: !archived }),

    async setKeep(name, keep) {
      const instance = await opts.freshInstance()
      return setKeep(client, name, keep, { appOrigin: instance?.appOrigin })
    },

    async deleteSite(name) {
      const recoverable = recoverableDeletesOf(await opts.freshInstance())
      await deleteSite(client, name)
      return { recoverable }
    },

    listDeleted: async query => listDeleted(client, { ...query, instanceName: fling }),
    archivePolicy: () => getArchivePolicy(client, { instanceName: fling }),
    rollback: (name, versionId) => rollback(client, name, versionId),
    rollbackPath: (name, folder, versionId) => rollbackPath(client, name, folder, versionId),
    siteMetrics: name => getSiteMetrics(client, name, fling),
    yourSitesMetrics: () => getYourSitesMetrics(client, fling),
    listPaths: async name => ({ paths: await listPaths(client, name) }),
    siteLogs: (name, { since }) =>
      readLogs(client, name, { since: checkSince(since ?? '1h') }, fling),

    dataSummary: name => getDataSummary(client, name, fling),
    listDocuments: (name, collection, query) => data(name).documents(collection, query),
    async getDocument(name, collection, id) {
      const doc = await data(name).get(collection, id)
      if (!doc) throw new OperationError(404, 'no_document', `No document ${id} in ${collection}`)
      return doc
    },
    putDocument: (name, collection, id, doc) => data(name).put(collection, id, doc),
    deleteDocument: async (name, collection, id) => ({
      deleted: await data(name).delete(collection, id),
    }),
    listDataFiles: (name, query) => data(name).files(query),
    async clearData(name, confirm) {
      await data(name).clear(confirm)
      return { done: true }
    },

    listGroups: opts => listGroups(client, opts),
    groupDetail: slug => getGroup(client, slug),
    createGroup: input => createGroup(client, input),
    changeGroupMembers: (slug, change) => changeGroupMembers(client, slug, change),
    renameGroup: (slug, name) => renameGroup(client, slug, name),
    async deleteGroup(slug) {
      await deleteGroup(client, slug)
    },

    listComments: (name, { path }) => listComments(client, name, { path }),
    addComment: (name, input) =>
      client.request('POST', `${sitePath(name)}/comments`, { schema: CommentSchema, body: input }),
    editComment: (name, id, body) => editComment(client, name, id, body),
    reactToComment: (name, id, emoji, on) => reactToComment(client, name, id, emoji, on),
    resolveComment: (name, id, resolved) => resolveComment(client, name, id, resolved),
    listSuggestions: (name, { path }) => listSuggestions(client, name, { path }),
    deleteSuggestion: (name, id) => deleteSuggestion(client, name, id),
    async deleteComment(name, id) {
      await deleteComment(client, name, id)
    },

    siteForms: (name, path) => getForms(client, name, path),
    responses: (name, query) => getResponses(client, name, query),
    listWebhooks: name => listWebhooks(client, name),
    createWebhook: (name, req) => createWebhook(client, name, req),
    deleteWebhook: (name, id) => deleteWebhook(client, name, id),
    testWebhook: (name, id) => testWebhook(client, name, id),
    webhookDeliveries: (name, id) => webhookDeliveries(client, name, id),
    notificationSettings: () => getNotifications(client, fling),
    updateNotificationSettings: update =>
      client.request('PUT', '/api/me/notifications', {
        schema: NotificationSettingsSchema,
        body: update,
      }),

    edgeReady: opts.edgeReady,
  }
  return withOperationErrors(ops, operationErrorOf)
}
