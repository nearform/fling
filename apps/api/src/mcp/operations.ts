/**
 * The remote MCP server's operations (`McpOperations` in @fling/shared/mcp): in-process, as the
 * signed-in user, calling what the API's routes call and shaping it with the same contracts, so a
 * tool gets what the HTTP API would answer. A refusal (`ApiError`) comes out as an
 * `OperationError`.
 */
import {
  MeSchema,
  NameCheckSchema,
  PathDetailSchema,
  type PathsHome,
  probeUrl,
  READY_TIMEOUT_LAMBDA_MS,
  readinessWaitDisabled,
  SharedSiteListSchema,
  SiteDetailSchema,
  SiteListSchema,
  SitePathSchema,
  SiteSchema,
  SiteWithAudienceSchema,
  VersionFilesSchema,
  waitUntilReachable,
} from '@fling/shared'
import { type McpOperations, OperationError, withOperationErrors } from '@fling/shared/mcp'
import { meOf } from '../admin.ts'
import { archivePolicyStatus } from '../archive-policy.ts'
import { manifestKey } from '../blobs/types.ts'
import * as comments from '../comments.ts'
import { isAdminEmail } from '../config.ts'
import { deleteTarget, listDeleted, softDeletes } from '../deletion.ts'
import { formsOf, responsesOf } from '../forms.ts'
import * as groups from '../groups.ts'
import { ApiError, notFound } from '../lib/errors.ts'
import * as notifications from '../notifications/settings.ts'
import * as paths from '../paths.ts'
import { type Principal, userActor } from '../policy.ts'
import * as publication from '../publication.ts'
import { versionFiles } from '../pull.ts'
import { siteLogs } from '../servers/api.ts'
import * as dataApi from '../servers/data-api.ts'
import type { StoredManifest } from '../sites.ts'
import * as sites from '../sites.ts'
import type { User } from '../store/types.ts'
import * as suggestions from '../suggestion-service.ts'
import type { Deps } from '../types.ts'
import { siteMetrics, yourSitesMetrics } from '../views.ts'
import * as webhooks from '../webhooks/index.ts'
import { readFiles } from './read-files.ts'

/** An API refusal as the shared handlers read it. */
export const operationErrorOf = (err: unknown): OperationError | undefined =>
  err instanceof ApiError
    ? new OperationError(err.status, err.code, err.message, err.extra ?? {})
    : undefined

/** Wait (capped well inside the connector's ~10 s timeout) for the edge to route a new URL. */
export async function edgeReady(deps: Deps, url: string, files: readonly string[]) {
  try {
    if (deps.waitReady) return (await deps.waitReady(url, files)).ready
    if (readinessWaitDisabled(process.env)) return true
    const waited = await waitUntilReachable(probeUrl(url, files), {
      timeoutMs: READY_TIMEOUT_LAMBDA_MS,
      fetch: deps.fetch,
    })
    return waited.ready
  } catch {
    return false
  }
}

/** The file paths of a version of the site, from its manifest (none: no such version). */
async function filesOf(deps: Deps, siteId: string, versionId: string | null) {
  if (!versionId) return undefined
  const manifest = await deps.blobs.getJson<StoredManifest>(manifestKey(siteId, versionId))
  return manifest?.files.map(f => f.path)
}

/**
 * What the site's home page does with its Paths, from its current version (rendering.ts): a Paths
 * block, no home page (the default listing) or its own page without a block. Undefined without a
 * current version. Only called once the caller may see the site.
 */
async function pathsHomeOf(deps: Deps, name: string): Promise<PathsHome | undefined> {
  const site = await deps.store.findSite(name)
  if (!site?.currentVersionId) return undefined
  const version = await deps.store.getVersion(site, site.currentVersionId)
  if (!version) return undefined
  if (version.home === 'block') return 'block'
  if (version.home === 'none') return 'default'
  // Versions published before the home page was recorded: whether they have an index.html.
  const files = await filesOf(deps, site.id, site.currentVersionId)
  if (!files) return undefined
  return files.includes('index.html') ? 'own' : undefined
}

export function inProcessOperations(deps: Deps, user: User, principal: Principal): McpOperations {
  const actor = userActor(user)
  const ops: McpOperations = {
    me: async () => MeSchema.parse(meOf(deps, user)),

    async listSites({ archived, ...page }) {
      const list = SiteListSchema.parse(await sites.listSites(deps, user, Boolean(archived), page))
      return { sites: list.sites, cursor: list.cursor ?? null }
    },

    async listShared(page) {
      const list = SharedSiteListSchema.parse(await sites.listShared(deps, user, page))
      return { sites: list.sites, cursor: list.cursor ?? null }
    },

    siteDetail: async name => SiteDetailSchema.parse(await sites.siteDetail(deps, user, name)),

    pathDetail: async (name, folder) =>
      PathDetailSchema.parse(await paths.pathDetail(deps, user, name, folder)),

    async versionFiles(name, versionId) {
      const { site, actor: as } = await sites.requireSiteAs(deps, user, name, 'version.read')
      const id = versionId ?? site.currentVersionId
      if (!id) throw notFound(`${name} has no published version yet`)
      const files = VersionFilesSchema.parse(await versionFiles(deps, user, name, id))
      const url = sites.toSite(deps, as, site).url
      return { name: site.name, url, current: id === site.currentVersionId, ...files }
    },

    async pathVersionFiles(name, folder, versionId) {
      const found = await paths.requirePath(deps, user, name, folder, 'version.read')
      const id = versionId ?? found.path.currentVersionId
      if (!id) throw notFound(`/${folder}/ of ${name} has no version yet`)
      const files = VersionFilesSchema.parse(await versionFiles(deps, user, name, id, folder))
      const url = `${sites.toSite(deps, found.siteActor, found.site).url}${encodeURIComponent(folder)}/`
      return {
        name: found.site.name,
        path: folder,
        url,
        current: id === found.path.currentVersionId,
        ...files,
      }
    },

    readFiles: (name, opts) => readFiles(deps, user, name, opts),

    checkName: async name => NameCheckSchema.parse(await sites.checkName(deps, user, name)),

    async share(name, { refresh }) {
      const { site, actor: as } = await sites.requireSiteAs(deps, user, name, 'share.read')
      if (site.shareToken && !refresh) {
        const shareUrl = sites.toSite(deps, as, site).shareUrl as string
        return { action: 'existing', shareUrl, served: null }
      }
      const { shareUrl } = await sites.rotateShare(deps, user, name)
      // An archived (or never published) site isn't served.
      const served =
        site.currentVersionId && !site.archived
          ? await versionFiles(deps, user, name, site.currentVersionId).then(
              v => v.files.map(f => f.path),
              () => null
            )
          : null
      return { action: site.shareToken ? 'rotated' : 'created', shareUrl, served }
    },

    revokeShare: async name => SiteSchema.parse(await sites.revokeShare(deps, user, name)),

    updateSite: async (name, patch) =>
      SiteWithAudienceSchema.parse(await sites.updateSite(deps, user, name, patch, principal)),

    setArchived: async (name, archived) =>
      SiteSchema.parse(await sites.setArchived(deps, user, name, archived)),

    setKeep: async (name, keep) => SiteSchema.parse(await sites.setKeep(deps, user, name, keep)),

    async deleteSite(name) {
      await deleteTarget(deps, user, name)
      return { recoverable: softDeletes(deps) }
    },

    listDeleted: opts => listDeleted(deps, principal, opts),

    archivePolicy: () => archivePolicyStatus(deps, principal),

    rollback: async (name, versionId) =>
      SiteSchema.parse(await publication.rollback(deps, user, name, versionId)),

    rollbackPath: async (name, folder, versionId) =>
      SitePathSchema.parse(await publication.rollbackPath(deps, user, name, folder, versionId)),

    siteMetrics: name => siteMetrics(deps, user, name),

    yourSitesMetrics: () => yourSitesMetrics(deps, user),

    async listPaths(name) {
      const list = await paths.listPathsOf(deps, user, name)
      const home = await pathsHomeOf(deps, name)
      return { paths: list, ...(home ? { home } : {}) }
    },

    siteLogs: (name, opts) => siteLogs(deps, user, name, opts),
    dataSummary: name => dataApi.dataSummary(deps, user, name),
    listDocuments: (name, collection, opts) =>
      dataApi.listDocuments(deps, user, name, collection, opts),
    getDocument: (name, collection, id) => dataApi.getDocument(deps, user, name, collection, id),
    putDocument: (name, collection, id, doc) =>
      dataApi.putDocument(deps, user, name, collection, id, doc),
    deleteDocument: (name, collection, id) =>
      dataApi.deleteDocument(deps, user, name, collection, id),
    listDataFiles: (name, opts) => dataApi.listFiles(deps, user, name, opts),
    async clearData(name, confirm) {
      for (;;) {
        const res = await dataApi.clearData(deps, user, name, confirm)
        if (res.done) return res
      }
    },

    listGroups: opts => groups.listGroups(deps, user, opts),
    groupDetail: slug => groups.groupDetail(deps, user, slug),
    createGroup: input => groups.createGroup(deps, user, input, principal),
    changeGroupMembers: (slug, change) => groups.changeMembers(deps, user, slug, change, principal),
    renameGroup: (slug, name) => groups.renameGroup(deps, user, slug, name),
    deleteGroup: slug => groups.deleteGroup(deps, user, slug),

    listComments: (name, opts) => comments.listComments(deps, actor, name, opts),
    addComment: (name, input) => comments.addComment(deps, actor, name, input),
    editComment: (name, id, body) => comments.editComment(deps, actor, name, id, body),
    reactToComment: (name, id, emoji, on) =>
      comments.reactToComment(deps, actor, name, id, emoji, on),
    resolveComment: (name, id, resolved) =>
      comments.resolveComment(deps, actor, name, id, resolved),
    deleteComment: (name, id) => comments.deleteComment(deps, actor, name, id),

    listSuggestions: (name, opts) => suggestions.listSuggestions(deps, user, name, opts),
    async deleteSuggestion(name, id) {
      await suggestions.removeSuggestion(deps, user, name, id)
    },

    async siteForms(name, path) {
      const { site } = await comments.commentSite(deps, actor, name, 'comment.read')
      const forms = await formsOf(deps, site, path)
      const pages = forms.config ? await filesOf(deps, site.id, site.currentVersionId) : undefined
      return { ...forms, ...(pages ? { pages } : {}) }
    },

    async responses(name, opts) {
      const { site, actor: who } = await comments.commentSite(deps, actor, name, 'comment.read')
      return responsesOf(deps, who, site, opts)
    },

    listWebhooks: name => webhooks.listWebhooks(deps, user, name),
    createWebhook: (name, req) => webhooks.createWebhook(deps, user, name, req),
    deleteWebhook: (name, id) => webhooks.deleteWebhook(deps, user, name, id),
    testWebhook: (name, id) => webhooks.testWebhook(deps, user, name, id),
    webhookDeliveries: (name, id) => webhooks.webhookDeliveries(deps, user, name, id),
    notificationSettings: () => notifications.getNotificationSettings(deps, user.email),

    // /mcp takes API keys and OAuth tokens, never a session, so it never acts for an impersonator.
    updateNotificationSettings: update =>
      notifications.updateNotificationSettings(
        deps,
        {
          email: user.email,
          admin: isAdminEmail(deps.config, user.email),
          via: 'oauth',
          guest: user.guest === true,
        },
        update
      ),

    edgeReady: (url, files) => edgeReady(deps, url, files),
  }
  return withOperationErrors(ops, operationErrorOf)
}
