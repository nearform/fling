/**
 * The operations the shared MCP tool handlers (handlers.ts) call, one method per operation, typed
 * with the API's contracts (api.ts and its neighbours). Two adapters implement it: the remote
 * server's, in-process, calling what the API's routes call as the signed-in user
 * (apps/api/src/mcp/operations.ts), and the local server's, over HTTP with the CLI's client
 * (apps/cli/src/mcp-operations.ts). A refusal from the Fling comes out of either as an
 * `OperationError` (errors.ts), so a handler reads one kind of error.
 */
import type { z } from 'zod'
import type {
  Me,
  NameCheck,
  PathDetail,
  SharedSite,
  Site,
  SiteDetail,
  SitePath,
  SiteWithAudience,
  UpdateSiteRequestSchema,
  VersionFiles,
} from '../api.ts'
import type { ArchivePolicyStatus } from '../archive-policy.ts'
import type { Comment, CommentList, CreateCommentRequest } from '../comments.ts'
import type { DeletedOrder, DeletedSites } from '../deletion.ts'
import type { FormsResponse, ResponsesExport } from '../forms.ts'
import type {
  CreateGroupRequest,
  GroupDetail,
  GroupMembersRequest,
  GroupSummary,
} from '../groups.ts'
import type { InstanceMetadata } from '../instance.ts'
import type { PathsHome } from '../mcp-tools.ts'
import type { SiteMetrics, SitesMetrics } from '../metrics.ts'
import type { NotificationPreferencesUpdate, NotificationSettings } from '../notifications.ts'
import type { ReadFile } from '../read-files.ts'
import type {
  SiteDataClearResponse,
  SiteDataDocument,
  SiteDataDocumentsPage,
  SiteDataSummary,
  SiteFilesPage,
} from '../site-data.ts'
import type { ServerConfig, ServerLogLine } from '../site-server.ts'
import type { SiteSort } from '../site-sort.ts'
import type { Suggestion, SuggestionList } from '../suggestions.ts'
import type { CreatedWebhook, CreateWebhookRequest, Webhook, WebhookDelivery } from '../webhooks.ts'

/** A change to a site, as `PATCH /api/sites/:name` takes it. */
export type UpdateSiteRequest = z.input<typeof UpdateSiteRequestSchema>

/** One page of a list (`limit` after `cursor`), or the whole list without `limit`. */
export interface ListPage {
  sort?: SiteSort
  limit?: number
  cursor?: string
}

/** A list and where its next page starts (null: no more, or not paged). */
export interface Listed<T> {
  sites: T[]
  cursor: string | null
}

/** A version's files, as fling_files shows them. */
export interface SiteFiles extends VersionFiles {
  name: string
  /** where the site (or the Path) is served */
  url: string
  /** the version being served */
  current: boolean
}

/** A Path's version's files. */
export interface PathFiles extends SiteFiles {
  path: string
}

/** fling_read_files: one page of a version's files, inline. */
export interface ReadFilesResult {
  name: string
  versionId: string
  path?: string
  files: ReadFile[]
  missing: string[]
  nextCursor?: string
  /** the version's server config (its fling.json, never a published file) */
  server?: ServerConfig
  /**
   * The suggested edits spliced into this page's files (`took`, for fling_publish's `suggestions`)
   * and the ids of those left out because their block changed since (`stale`): only for someone
   * who takes them in, reading the version being served.
   */
  suggestions?: { took: Suggestion[]; stale: string[] }
}

/** A share link after fling_share: what happened to it, and the files served through it. */
export interface ShareOutcome {
  action: 'existing' | 'created' | 'rotated'
  shareUrl: string
  /** the paths the site serves now, to wait for at the edge; null when nothing is served */
  served: string[] | null
}

/** A site's forms on its live version, and its pages when the adapter can read them. */
export type SiteForms = FormsResponse & {
  /** the live version's files, to check the forms' `paths` against */
  pages?: string[]
}

export interface McpOperations {
  me(): Promise<Me>
  listSites(opts: ListPage & { archived?: boolean }): Promise<Listed<Site>>
  listShared(opts: ListPage): Promise<Listed<SharedSite>>
  siteDetail(name: string): Promise<SiteDetail>
  pathDetail(name: string, folder: string): Promise<PathDetail>
  /** The files of `versionId`, or of the version being served. */
  versionFiles(name: string, versionId?: string): Promise<SiteFiles>
  pathVersionFiles(name: string, folder: string, versionId?: string): Promise<PathFiles>
  readFiles(
    name: string,
    opts: {
      versionId?: string
      path?: string
      paths?: readonly string[]
      cursor?: string
      /** splice the open suggested edits into the files (ReadFilesResult.suggestions) */
      suggestions?: boolean
    }
  ): Promise<ReadFilesResult>
  checkName(name: string): Promise<NameCheck>
  /** The site's share link, created when it has none or rotated with `refresh`. */
  share(name: string, opts: { refresh?: boolean }): Promise<ShareOutcome>
  revokeShare(name: string): Promise<Site>
  updateSite(name: string, patch: UpdateSiteRequest): Promise<SiteWithAudience>
  setArchived(name: string, archived: boolean): Promise<Site>
  setKeep(name: string, keep: boolean): Promise<Site>
  /** Delete the site; `recoverable`: an admin can restore it (the `recoverableDeletes` capability). */
  deleteSite(name: string): Promise<{ recoverable: boolean }>
  listDeleted(opts: {
    name?: string
    order?: DeletedOrder
    limit?: number
    cursor?: string
  }): Promise<DeletedSites>
  archivePolicy(): Promise<ArchivePolicyStatus>
  rollback(name: string, versionId: string): Promise<Site>
  rollbackPath(name: string, folder: string, versionId: string): Promise<SitePath>
  siteMetrics(name: string): Promise<SiteMetrics>
  yourSitesMetrics(): Promise<SitesMetrics>
  /** The site's Paths, and what its home page does with them when the adapter can tell. */
  listPaths(name: string): Promise<{ paths: SitePath[]; home?: PathsHome }>
  siteLogs(name: string, opts: { since?: string }): Promise<ServerLogLine[]>
  /** The site's data and files (the owner API, `siteData` capability): owners and admins. */
  dataSummary(name: string): Promise<SiteDataSummary>
  listDocuments(
    name: string,
    collection: string,
    opts: {
      where?: Record<string, string | number | boolean | null>
      limit?: number
      cursor?: string
    }
  ): Promise<SiteDataDocumentsPage>
  getDocument(name: string, collection: string, id: string): Promise<SiteDataDocument>
  putDocument(
    name: string,
    collection: string,
    id: string,
    doc: Record<string, unknown>
  ): Promise<SiteDataDocument>
  deleteDocument(name: string, collection: string, id: string): Promise<{ deleted: boolean }>
  listDataFiles(
    name: string,
    opts: { prefix?: string; limit?: number; cursor?: string }
  ): Promise<SiteFilesPage>
  /** Delete every document and file, once `confirm` is the site's name: until done. */
  clearData(name: string, confirm: string): Promise<SiteDataClearResponse>
  listGroups(opts: { mine?: boolean; members?: string[] }): Promise<GroupSummary[]>
  groupDetail(slug: string): Promise<GroupDetail>
  createGroup(input: CreateGroupRequest): Promise<GroupDetail>
  changeGroupMembers(slug: string, change: GroupMembersRequest): Promise<GroupDetail>
  renameGroup(slug: string, name: string): Promise<GroupDetail>
  deleteGroup(slug: string): Promise<void>
  listComments(name: string, opts: { path?: string }): Promise<CommentList>
  addComment(name: string, input: CreateCommentRequest): Promise<Comment>
  editComment(name: string, id: string, body: string): Promise<Comment>
  /** Add the user's reaction to a comment (`on`), or take it back. */
  reactToComment(name: string, id: string, emoji: string, on: boolean): Promise<Comment>
  resolveComment(name: string, id: string, resolved: boolean): Promise<Comment>
  deleteComment(name: string, id: string): Promise<void>
  listSuggestions(name: string, opts: { path?: string }): Promise<SuggestionList>
  /** Drop a suggestion the user made, or reject one (`suggestion.take`). */
  deleteSuggestion(name: string, id: string): Promise<void>
  siteForms(name: string, path?: string): Promise<SiteForms>
  responses(name: string, opts: { form?: string; path?: string }): Promise<ResponsesExport>
  listWebhooks(name: string): Promise<Webhook[]>
  createWebhook(name: string, req: CreateWebhookRequest): Promise<CreatedWebhook>
  deleteWebhook(name: string, id: string): Promise<void>
  /** Queue a `webhook.test` message; its event id (the `webhook-id` it is sent with). */
  testWebhook(name: string, id: string): Promise<{ eventId: string }>
  webhookDeliveries(name: string, id: string): Promise<WebhookDelivery[]>
  notificationSettings(): Promise<NotificationSettings>
  updateNotificationSettings(update: NotificationPreferencesUpdate): Promise<NotificationSettings>
  /** Wait (bounded) for the edge to serve `url`; false when it does not yet. Never throws. */
  edgeReady(url: string, paths: readonly string[]): Promise<boolean>
}

/** The Fling a call goes to, and the server running the tool. */
export interface McpContext {
  /** Its `/.well-known/fling`; null when the client could not read it. */
  instance: InstanceMetadata | null
  /** Its address: where its web app is when the metadata does not say. */
  server: string
  /** What follows its name in a refusal: ` (fling.example.com)` on the local server, else ''. */
  where: string
  /** The local server (on the user's computer, with fling_deploy) rather than the remote one. */
  local: boolean
  /** Only the sites shared with the caller: a guest on the remote server. */
  sharedOnly?: boolean
  /**
   * The metadata, read again when the copy at hand predates `capability` (the local server's
   * stored copy); the remote server's is always current.
   */
  instanceWith(capability: string): Promise<InstanceMetadata | null>
}
