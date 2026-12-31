/**
 * The one fetch wrapper. Same origin, so the session cookie rides along; every response is parsed
 * with the shared zod contract, and every failure becomes an `ApiError` carrying the server's
 * `{ error: { code, message } }` (or a synthetic code when the body is not that envelope).
 */
import {
  type AccessLevel,
  type AdminEndAccessResult,
  AdminEndAccessResultSchema,
  type AdminInvitation,
  type AdminInvitationList,
  AdminInvitationListSchema,
  AdminInvitationSchema,
  type AdminInviteResult,
  AdminInviteResultSchema,
  type AdminRouteTable,
  AdminRouteTableSchema,
  type AdminServerState,
  AdminServerStateSchema,
  type AdminSettings,
  AdminSettingsSchema,
  type AdminSiteList,
  AdminSiteListSchema,
  type AdminUserList,
  AdminUserListSchema,
  ApiKeyListSchema,
  type ApiKeySchema,
  type ArchivePolicyStatus,
  ArchivePolicyStatusSchema,
  type AudienceInput,
  type AuditEntry,
  AuditListSchema,
  type Comment,
  type CommentAnchor,
  type CommentList,
  CommentListSchema,
  CommentSchema,
  type Connection,
  ConnectionListSchema,
  type CreateCommentRequest,
  type CreatedWebhook,
  CreatedWebhookSchema,
  type CreateGroupRequest,
  type CreateSuggestionRequest,
  type CreateWebhookRequest,
  type DeletedOrder,
  type DeletedSites,
  DeletedSitesSchema,
  type DeleteSiteSecretResponse,
  DeleteSiteSecretResponseSchema,
  ErrorEnvelopeSchema,
  type FieldError,
  FieldErrorSchema,
  type FormsResponse,
  FormsResponseSchema,
  type GroupDetail,
  GroupDetailSchema,
  GroupListSchema,
  type GroupMembersRequest,
  type GroupSummary,
  type InviteRequest,
  type LiveTicket,
  LiveTicketSchema,
  type MailAdmin,
  MailAdminSchema,
  type MailTestResult,
  MailTestResultSchema,
  type Me,
  MeSchema,
  type NotificationPreferencesUpdate,
  type NotificationSettings,
  NotificationSettingsSchema,
  OAuthDecisionSchema,
  type OAuthRequestInfo,
  OAuthRequestInfoSchema,
  type PathDetail,
  PathDetailSchema,
  PathListSchema,
  type PublishSuggestionsRequest,
  type PublishSuggestionsResponse,
  PublishSuggestionsResponseSchema,
  type PutSiteSecretResponse,
  PutSiteSecretResponseSchema,
  type ResponseExportFormat,
  type ResponsesExport,
  ResponsesExportSchema,
  type RestoreResult,
  RestoreResultSchema,
  type RouteFormat,
  type SentNotification,
  SentNotificationListSchema,
  type ServerLogLine,
  ServerLogsResponseSchema,
  type SharedSite,
  SharedSiteListSchema,
  type SignInLinkRequest,
  type Site,
  type SiteDataClearResponse,
  SiteDataClearResponseSchema,
  type SiteDataDocumentsPage,
  SiteDataDocumentsPageSchema,
  type SiteDataImportDocument,
  SiteDataImportResponseSchema,
  type SiteDataSummary,
  SiteDataSummarySchema,
  type SiteDetail,
  SiteDetailSchema,
  type SiteFileLink,
  SiteFileLinkSchema,
  type SiteFilesPage,
  SiteFilesPageSchema,
  type SiteFileUploadLink,
  SiteFileUploadLinkSchema,
  type SiteList,
  SiteListSchema,
  type SitePath,
  SitePathSchema,
  type SitePeople,
  SitePeopleSchema,
  type SiteRoleInput,
  SiteSchema,
  type SiteSecretsResponse,
  SiteSecretsResponseSchema,
  type SuggestInput,
  type SuggestionList,
  SuggestionListSchema,
  type Thumbnail,
  ThumbnailSchema,
  type UpdateWebhookRequest,
  type VersionFiles,
  VersionFilesSchema,
  type VersionSuggestions,
  VersionSuggestionsSchema,
  type Visibility,
  type Webhook,
  type WebhookDelivery,
  WebhookDeliveryListSchema,
  WebhookListSchema,
  WebhookSchema,
  type WebhookSecret,
  WebhookSecretSchema,
  type WebhookTestResponse,
  WebhookTestResponseSchema,
  WhySiteSchema,
} from '@fling/shared'
import {
  type InstanceUsage,
  InstanceUsageSchema,
  type SiteMetrics,
  SiteMetricsSchema,
} from '@fling/shared/metrics'

export type ApiKey = ReturnType<typeof ApiKeySchema.parse>

/** Anything with a zod-style `parse` — keeps this file free of a direct zod import. */
interface Parser<T> {
  parse(data: unknown): T
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  /** what was wrong with each field of a form's response (`invalid_response`); empty otherwise */
  readonly fieldErrors: FieldError[]
  /** free names to use instead (`name_taken`); empty otherwise */
  readonly suggestions: string[]

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors: FieldError[] = [],
    suggestions: string[] = []
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.fieldErrors = fieldErrors
    this.suggestions = suggestions
  }
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401
}

/** A readable message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return 'Something went wrong'
}

const ignoreBody: Parser<void> = { parse: () => undefined }

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function request<T>(
  path: string,
  parser: Parser<T>,
  /** `body` is sent as JSON; `blob` as it is, with its own type */
  init: { method?: string; body?: unknown; blob?: Blob } = {}
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  if (init.blob) headers['Content-Type'] = init.blob.type || 'application/octet-stream'

  let res: Response
  try {
    res = await fetch(path, {
      method: init.method ?? 'GET',
      headers,
      credentials: 'same-origin',
      body: init.blob ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    })
  } catch {
    throw new ApiError(0, 'network_error', 'Could not reach Fling. Check your connection.')
  }

  const data = await readJson(res)
  if (!res.ok) throw failure(res, data)

  try {
    return parser.parse(data)
  } catch {
    throw new ApiError(
      res.status,
      'invalid_response',
      'Fling sent a response this page cannot read'
    )
  }
}

/** The `ApiError` a failed response stands for, from its `{ error }` envelope when it has one. */
function failure(res: Response, data: unknown): ApiError {
  const envelope = ErrorEnvelopeSchema.safeParse(data)
  if (!envelope.success) {
    return new ApiError(res.status, `http_${res.status}`, `Request failed (${res.status})`)
  }
  const extra = (data as { error: { errors?: unknown; suggestions?: unknown } }).error
  const fields = FieldErrorSchema.array().safeParse(extra.errors)
  const suggestions = Array.isArray(extra.suggestions)
    ? extra.suggestions.filter((n): n is string => typeof n === 'string')
    : []
  return new ApiError(
    res.status,
    envelope.data.error.code,
    envelope.data.error.message,
    fields.success ? fields.data : [],
    suggestions
  )
}

const ShareResponseParser: Parser<{ shareUrl: string }> = {
  parse(data) {
    const shareUrl = (data as { shareUrl?: unknown } | undefined)?.shareUrl
    if (typeof shareUrl !== 'string') throw new Error('shareUrl missing')
    return { shareUrl }
  },
}

const ViewerParser: Parser<{ id: string; email: string | null }> = {
  parse(data) {
    const { id, email } = (data ?? {}) as { id?: unknown; email?: unknown }
    if (typeof id !== 'string' || (email !== null && typeof email !== 'string')) {
      throw new Error('viewer missing')
    }
    return { id, email }
  },
}

const site = (name: string) => `/api/sites/${encodeURIComponent(name)}`
const webhook = (name: string, id?: string) =>
  `${site(name)}/webhooks${id === undefined ? '' : `/${encodeURIComponent(id)}`}`
const path = (name: string, folder: string) => `${site(name)}/paths/${encodeURIComponent(folder)}`
const data = (name: string) => `${site(name)}/data`
/** `?a=1&b=2` of the values given, or ''. */
const query = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v))
  const text = q.toString()
  return text ? `?${text}` : ''
}
const group = (slug: string) => `/api/groups/${encodeURIComponent(slug)}`

export const api = {
  /** The signed-in user, or `null` when there is no session (401). */
  async me(): Promise<Me | null> {
    try {
      return await request('/api/me', MeSchema)
    } catch (error) {
      if (isUnauthorized(error)) return null
      throw error
    }
  },
  /** With `metrics`, live sites carry their days and the list them all added up. */
  listSites: (archived: boolean, metrics = false): Promise<SiteList> =>
    request(`/api/sites${archived ? '?archived=1' : metrics ? '?metrics=1' : ''}`, SiteListSchema),
  /** The private sites others have opened to the caller or to everyone (`audiences` capability). */
  async listShared(): Promise<SharedSite[]> {
    const { sites } = await request('/api/shared', SharedSiteListSchema)
    return sites
  },
  /** The instance's why-fling site, when it is public and live. */
  async whySite(): Promise<string | null> {
    const { url } = await request('/api/why', WhySiteSchema)
    return url
  },
  getSite: (name: string): Promise<SiteDetail> => request(site(name), SiteDetailSchema),
  /** The files in one version of a site, or of its Path at `folder`, sorted by path. */
  versionFiles: (name: string, versionId: string, folder?: string): Promise<VersionFiles> =>
    request(
      `${site(name)}/versions/${encodeURIComponent(versionId)}/files${
        folder ? `?path=${encodeURIComponent(folder)}` : ''
      }`,
      VersionFilesSchema
    ),
  /** The site's Paths, by folder (`paths` capability). */
  async listPaths(name: string): Promise<SitePath[]> {
    const { paths } = await request(`${site(name)}/paths`, PathListSchema)
    return paths
  },
  /** One Path with its versions, newest first. */
  getPath: (name: string, folder: string): Promise<PathDetail> =>
    request(path(name, folder), PathDetailSchema),
  /** A Path's owners or publishers (each the whole new list), or archiving it. */
  updatePath: (
    name: string,
    folder: string,
    body: { owners?: SiteRoleInput; publishers?: SiteRoleInput; archived?: boolean }
  ): Promise<SitePath> => request(path(name, folder), SitePathSchema, { method: 'PATCH', body }),
  /** Serve an earlier version of the Path; the rest of the site is untouched. */
  setPathVersion: (name: string, folder: string, versionId: string): Promise<SitePath> =>
    request(`${path(name, folder)}/current`, SitePathSchema, {
      method: 'POST',
      body: { versionId },
    }),
  deletePath: (name: string, folder: string) =>
    request(path(name, folder), ignoreBody, { method: 'DELETE' }),
  /** Keep a thumbnail of the home page, a PNG taken of `versionId` (`thumbnails` capability). */
  putThumbnail: (name: string, versionId: string, png: Blob): Promise<Thumbnail> =>
    request(`${site(name)}/thumbnail?version=${encodeURIComponent(versionId)}`, ThumbnailSchema, {
      method: 'PUT',
      blob: png,
    }),
  updateSite: (
    name: string,
    body: {
      access?: AccessLevel
      visibility?: Visibility
      spa?: boolean
      audience?: AudienceInput
      owners?: SiteRoleInput
      publishers?: SiteRoleInput
      /** who can suggest edits (`suggestEdits` capability) */
      suggest?: SuggestInput
      /** making a site with a server public, once the publisher has confirmed (409 `public_server`) */
      confirmPublicServer?: boolean
    }
  ) => request(site(name), ignoreBody, { method: 'PATCH', body }),
  /** Creates the share link, or rotates it when one exists (the old link stops working). */
  share: (name: string) => request(`${site(name)}/share`, ShareResponseParser, { method: 'POST' }),
  revokeShare: (name: string) => request(`${site(name)}/share`, ignoreBody, { method: 'DELETE' }),
  archive: (name: string) => request(`${site(name)}/archive`, ignoreBody, { method: 'POST' }),
  unarchive: (name: string) => request(`${site(name)}/unarchive`, ignoreBody, { method: 'POST' }),
  /** Exempt the site from the archive policy, or stop exempting it (`archivePolicy` capability). */
  setKeep: (name: string, keep: boolean): Promise<Site> =>
    request(`${site(name)}/keep`, SiteSchema, { method: 'PUT', body: { keep } }),
  deleteSite: (name: string) => request(site(name), ignoreBody, { method: 'DELETE' }),
  setCurrentVersion: (name: string, versionId: string) =>
    request(`${site(name)}/current`, ignoreBody, { method: 'POST', body: { versionId } }),
  /** The site secrets by name, who set each and when, and what the live version declares. */
  siteSecrets: (name: string): Promise<SiteSecretsResponse> =>
    request(`${site(name)}/secrets`, SiteSecretsResponseSchema),
  /**
   * Set one site secret (the value is never read back), and what that did: the live server
   * restarted with it, or the publish that waited for it went live (or still waits).
   */
  putSiteSecret: (name: string, secret: string, value: string): Promise<PutSiteSecretResponse> =>
    request(`${site(name)}/secrets/${encodeURIComponent(secret)}`, PutSiteSecretResponseSchema, {
      method: 'PUT',
      body: { value },
    }),
  /** Remove one site secret; the live server restarts without it. */
  deleteSiteSecret: (name: string, secret: string): Promise<DeleteSiteSecretResponse> =>
    request(`${site(name)}/secrets/${encodeURIComponent(secret)}`, DeleteSiteSecretResponseSchema, {
      method: 'DELETE',
    }),
  /** A site's webhooks (`webhooks` capability; owners and admins), never their secrets. */
  async webhooks(name: string): Promise<Webhook[]> {
    const { webhooks } = await request(webhook(name), WebhookListSchema)
    return webhooks
  },
  /** Add a webhook: it and `secretUrl`, never its secret. */
  createWebhook: (name: string, req: CreateWebhookRequest): Promise<CreatedWebhook> =>
    request(webhook(name), CreatedWebhookSchema, { method: 'POST', body: req }),
  /** Change a webhook's address, events or whether it sends (turning it on clears why it went off). */
  updateWebhook: (name: string, id: string, change: UpdateWebhookRequest): Promise<Webhook> =>
    request(webhook(name, id), WebhookSchema, { method: 'PATCH', body: change }),
  deleteWebhook: (name: string, id: string) =>
    request(webhook(name, id), ignoreBody, { method: 'DELETE' }),
  /** A webhook's signing secret: owners only, from a browser session only. */
  webhookSecret: (name: string, id: string): Promise<WebhookSecret> =>
    request(`${webhook(name, id)}/secret`, WebhookSecretSchema),
  /** A new signing secret, which the old one stops working for at once (browser session only). */
  rotateWebhookSecret: (name: string, id: string): Promise<WebhookSecret> =>
    request(`${webhook(name, id)}/rotate`, WebhookSecretSchema, { method: 'POST' }),
  /** Queue a `webhook.test` message, due now. */
  testWebhook: (name: string, id: string): Promise<WebhookTestResponse> =>
    request(`${webhook(name, id)}/test`, WebhookTestResponseSchema, { method: 'POST' }),
  /** A webhook's recent delivery attempts, newest first. */
  async webhookDeliveries(name: string, id: string): Promise<WebhookDelivery[]> {
    const { deliveries } = await request(
      `${webhook(name, id)}/deliveries`,
      WebhookDeliveryListSchema
    )
    return deliveries
  },
  /** A site's views and pushes per day, week and month (owners, publishers, admins). */
  /** The caller's live sites' metrics added up (the Sites page's strip). */
  siteMetrics: (name: string): Promise<SiteMetrics> =>
    request(`${site(name)}/metrics`, SiteMetricsSchema),
  /** The site server's log since `since` (an ISO time, or `15m`, `1h`, `2d`), oldest first. */
  async siteLogs(name: string, since = '1h'): Promise<ServerLogLine[]> {
    const { lines } = await request(
      `${site(name)}/logs?since=${encodeURIComponent(since)}`,
      ServerLogsResponseSchema
    )
    return lines
  },
  /** A site's data and files as its server keeps them (`siteData`; owners and admins). */
  siteData: (name: string): Promise<SiteDataSummary> => request(data(name), SiteDataSummarySchema),
  /** A page of a collection's documents: by id, or `where` one field equals a value. */
  siteDataDocuments: (
    name: string,
    collection: string,
    q: { where?: [string, string]; limit?: number; cursor?: string }
  ): Promise<SiteDataDocumentsPage> =>
    request(
      `${data(name)}/collections/${encodeURIComponent(collection)}${query({
        where: q.where ? `${q.where[0]}=${q.where[1]}` : undefined,
        limit: q.limit,
        cursor: q.cursor,
      })}`,
      SiteDataDocumentsPageSchema
    ),
  deleteSiteDataDocument: (name: string, collection: string, id: string) =>
    request(
      `${data(name)}/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
      ignoreBody,
      { method: 'DELETE' }
    ),
  siteFiles: (
    name: string,
    q: { prefix?: string; limit?: number; cursor?: string }
  ): Promise<SiteFilesPage> =>
    request(
      `${data(name)}/files${query({ prefix: q.prefix || undefined, limit: q.limit, cursor: q.cursor })}`,
      SiteFilesPageSchema
    ),
  /** A link that downloads one file, good for a few minutes. */
  siteFileLink: (name: string, key: string): Promise<SiteFileLink> =>
    request(`${data(name)}/files/link${query({ key })}`, SiteFileLinkSchema),
  siteFileUploadLink: (
    name: string,
    file: { key: string; size: number; type: string }
  ): Promise<SiteFileUploadLink> =>
    request(`${data(name)}/files/upload`, SiteFileUploadLinkSchema, {
      method: 'POST',
      body: file,
    }),
  deleteSiteFile: (name: string, key: string) =>
    request(`${data(name)}/files${query({ key })}`, ignoreBody, { method: 'DELETE' }),
  /** Writes up to SITE_DATA_IMPORT_MAX documents, each replacing any with its id. */
  importSiteData: (name: string, documents: SiteDataImportDocument[]) =>
    request(`${data(name)}/import`, SiteDataImportResponseSchema, {
      method: 'POST',
      body: { documents },
    }),
  /** Deletes the next batch of every document and file: `done: false`, ask again. */
  clearSiteData: (name: string, confirm: string): Promise<SiteDataClearResponse> =>
    request(`${data(name)}${query({ confirm })}`, SiteDataClearResponseSchema, {
      method: 'DELETE',
    }),
  /** A site's comments and what the caller may do (members too: it is how they review). */
  listComments: (name: string): Promise<CommentList> =>
    request(`${site(name)}/comments`, CommentListSchema),
  addComment: (name: string, body: CreateCommentRequest): Promise<Comment> =>
    request(`${site(name)}/comments`, CommentSchema, { method: 'POST', body }),
  /**
   * Who a comment on the site may mention (its people who can see it); with `check`, which of
   * those addresses a mention would not reach.
   */
  sitePeople: (name: string, check: readonly string[] = []): Promise<SitePeople> =>
    request(
      `${site(name)}/people${check.length ? `?check=${encodeURIComponent(check.join(','))}` : ''}`,
      SitePeopleSchema
    ),
  /** Change the text of a comment the caller wrote. */
  editComment: (name: string, id: string, body: string): Promise<Comment> =>
    request(`${site(name)}/comments/${encodeURIComponent(id)}`, CommentSchema, {
      method: 'PATCH',
      body: { body },
    }),
  /** Move or resize the pin of a thread the caller wrote (a spot or a box). */
  moveCommentPin: (name: string, id: string, anchor: CommentAnchor): Promise<Comment> =>
    request(`${site(name)}/comments/${encodeURIComponent(id)}`, CommentSchema, {
      method: 'PATCH',
      body: { anchor },
    }),
  resolveComment: (name: string, id: string, resolved: boolean): Promise<Comment> =>
    request(`${site(name)}/comments/${encodeURIComponent(id)}`, CommentSchema, {
      method: 'PATCH',
      body: { resolved },
    }),
  /** Add the caller's reaction to a comment (`on`), or take it back. */
  reactToComment: (name: string, id: string, emoji: string, on: boolean): Promise<Comment> =>
    request(
      `${site(name)}/comments/${encodeURIComponent(id)}/reactions/${encodeURIComponent(emoji)}`,
      CommentSchema,
      { method: on ? 'PUT' : 'DELETE' }
    ),
  /** Where to join the site's live room, and the short-lived ticket to join with. */
  liveTicket: (name: string): Promise<LiveTicket> =>
    request(`${site(name)}/live`, LiveTicketSchema, { method: 'POST' }),
  deleteComment: (name: string, id: string) =>
    request(`${site(name)}/comments/${encodeURIComponent(id)}`, ignoreBody, { method: 'DELETE' }),
  /**
   * The site's suggested edits the caller may see, checked against the version being served, and
   * what the caller may do with them (`suggestEdits` capability).
   */
  listSuggestions: (name: string): Promise<SuggestionList> =>
    request(`${site(name)}/suggestions`, SuggestionListSchema),
  /** Suggest a change to one block of the version being served (409 `stale` when it changed). */
  createSuggestion: (name: string, body: CreateSuggestionRequest) =>
    request(`${site(name)}/suggestions`, ignoreBody, { method: 'POST', body }),
  /** Drop the caller's own suggestion, or reject one (owners and publishers). */
  deleteSuggestion: (name: string, id: string) =>
    request(`${site(name)}/suggestions/${encodeURIComponent(id)}`, ignoreBody, {
      method: 'DELETE',
    }),
  /** Publish a version that takes these suggestions in, on `base` (409 `base_changed` otherwise). */
  publishSuggestions: (
    name: string,
    body: PublishSuggestionsRequest
  ): Promise<PublishSuggestionsResponse> =>
    request(`${site(name)}/suggestions/publish`, PublishSuggestionsResponseSchema, {
      method: 'POST',
      body,
    }),
  /**
   * The suggestions a version took in, and those rejected since the version before it; a Path's
   * version names its folder.
   */
  versionSuggestions: (
    name: string,
    versionId: string,
    folder?: string
  ): Promise<VersionSuggestions> =>
    request(
      `${site(name)}/versions/${encodeURIComponent(versionId)}/suggestions${query({ path: folder })}`,
      VersionSuggestionsSchema
    ),
  /** The live version's forms config (`forms` capability); `config` is null when it has none. */
  getForms: (name: string): Promise<FormsResponse> =>
    request(`${site(name)}/forms`, FormsResponseSchema),
  /** The responses the caller may see, and each form's progress (`forms` capability). */
  listResponses: (name: string): Promise<ResponsesExport> =>
    request(`${site(name)}/responses`, ResponsesExportSchema),
  /** The responses as a file to save (`jsonl` or `csv`), fetched with the session. */
  async downloadResponses(name: string, format: ResponseExportFormat): Promise<Blob> {
    let res: Response
    try {
      res = await fetch(`${site(name)}/responses?format=${format}`, { credentials: 'same-origin' })
    } catch {
      throw new ApiError(0, 'network_error', 'Could not reach Fling. Check your connection.')
    }
    if (!res.ok) throw failure(res, await readJson(res))
    return res.blob()
  },
  /** Every group on the instance, or only the caller's own (`mine`), by slug. */
  async listGroups(mine = false): Promise<GroupSummary[]> {
    const { groups } = await request(`/api/groups${mine ? '?mine=1' : ''}`, GroupListSchema)
    return groups
  },
  /** The groups whose members are exactly `emails`, by slug. */
  async groupsWithMembers(emails: readonly string[]): Promise<GroupSummary[]> {
    const members = encodeURIComponent(emails.join(','))
    const { groups } = await request(`/api/groups?members=${members}`, GroupListSchema)
    return groups
  },
  getGroup: (slug: string): Promise<GroupDetail> => request(group(slug), GroupDetailSchema),
  createGroup: (body: CreateGroupRequest): Promise<GroupDetail> =>
    request('/api/groups', GroupDetailSchema, { method: 'POST', body }),
  /** The owner only, like every change to a group. */
  renameGroup: (slug: string, name: string): Promise<GroupDetail> =>
    request(group(slug), GroupDetailSchema, { method: 'PATCH', body: { name } }),
  changeGroupMembers: (slug: string, body: GroupMembersRequest): Promise<GroupDetail> =>
    request(`${group(slug)}/members`, GroupDetailSchema, { method: 'POST', body }),
  /** Sites whose audience names it keep their restriction; anyone it let in loses access. */
  deleteGroup: (slug: string) => request(group(slug), ignoreBody, { method: 'DELETE' }),
  async listKeys(): Promise<ApiKey[]> {
    const { keys } = await request('/api/keys', ApiKeyListSchema)
    return keys
  },
  revokeKey: (id: string) =>
    request(`/api/keys/${encodeURIComponent(id)}`, ignoreBody, { method: 'DELETE' }),
  async listConnections(): Promise<Connection[]> {
    const { connections } = await request('/api/connections', ConnectionListSchema)
    return connections
  },
  revokeConnection: (id: string) =>
    request(`/api/connections/${encodeURIComponent(id)}`, ignoreBody, { method: 'DELETE' }),
  /** A pending OAuth authorization (the consent page). */
  oauthRequest: (id: string): Promise<OAuthRequestInfo> =>
    request(`/api/oauth/requests/${encodeURIComponent(id)}`, OAuthRequestInfoSchema),
  /** Approve or deny it; returns where to send the browser (back to the app). */
  async decideOAuthRequest(id: string, approve: boolean): Promise<string> {
    const { redirectUrl } = await request(
      `/api/oauth/requests/${encodeURIComponent(id)}/${approve ? 'approve' : 'deny'}`,
      OAuthDecisionSchema,
      { method: 'POST' }
    )
    return redirectUrl
  },
  logout: () => request('/auth/logout', ignoreBody, { method: 'POST' }),
  /** Admins only: a page of users, by email, optionally under an email prefix. */
  adminUsers(q: string, cursor?: string): Promise<AdminUserList> {
    const params = new URLSearchParams()
    if (q.trim()) params.set('q', q.trim())
    if (cursor) params.set('cursor', cursor)
    return request(`/api/admin/users${params.size ? `?${params}` : ''}`, AdminUserListSchema)
  },
  /**
   * Admins only: a page of every site's listing, by name, optionally under a name prefix and only
   * the sites an address owns or publishes.
   */
  adminSites(filter: { q?: string; owner?: string }, after?: string): Promise<AdminSiteList> {
    const params = new URLSearchParams()
    if (filter.q?.trim()) params.set('q', filter.q.trim())
    if (filter.owner?.trim()) params.set('owner', filter.owner.trim())
    if (after) params.set('after', after)
    return request(`/api/admin/sites${params.size ? `?${params}` : ''}`, AdminSiteListSchema)
  },
  /**
   * Admins: stop or start a site's server, and its limits (null puts one back to the instance's).
   * Audited as a change to the site.
   */
  adminSetServer: (
    name: string,
    body: {
      stopped?: boolean
      limits?: Partial<Record<keyof AdminServerState['limits'], number | null>>
    }
  ): Promise<AdminServerState> =>
    request(`/api/admin/sites/${encodeURIComponent(name)}/server`, AdminServerStateSchema, {
      method: 'PUT',
      body,
    }),
  /** Admins: whose viewer id `id` is on the site (null: nobody's). Audited. */
  resolveViewer: (name: string, id: string): Promise<{ id: string; email: string | null }> =>
    request(`/api/admin/sites/${encodeURIComponent(name)}/viewers/resolve`, ViewerParser, {
      method: 'POST',
      body: { id },
    }),
  /** Admins, with outside invitations on: a page of the invitation directory, by address. */
  adminInvitations(q: string, cursor?: string): Promise<AdminInvitationList> {
    const params = new URLSearchParams()
    if (q.trim()) params.set('q', q.trim())
    if (cursor) params.set('cursor', cursor)
    return request(
      `/api/admin/invitations${params.size ? `?${params}` : ''}`,
      AdminInvitationListSchema
    )
  },
  /** Invite `email` as a member; they are emailed a sign-in link at once. */
  invite: (email: string): Promise<AdminInviteResult> =>
    request('/api/admin/invitations', AdminInviteResultSchema, {
      method: 'POST',
      body: { email } satisfies InviteRequest,
    }),
  /** Revoke `email`'s invitation: their access ends on their next request. */
  revokeInvitation: (email: string): Promise<AdminInvitation> =>
    request(`/api/admin/invitations/${encodeURIComponent(email)}`, AdminInvitationSchema, {
      method: 'DELETE',
    }),
  /** End `email`'s access: their sessions, API keys, app connections and site cookies. */
  endAccess: (email: string): Promise<AdminEndAccessResult> =>
    request(
      `/api/admin/users/${encodeURIComponent(email)}/end-access`,
      AdminEndAccessResultSchema,
      { method: 'POST' }
    ),
  /** Lift the deny on `email`: they can sign in again; what ended stays ended. */
  restoreAccess: (email: string): Promise<void> =>
    request(`/api/admin/users/${encodeURIComponent(email)}/restore-access`, ignoreBody, {
      method: 'POST',
    }),
  async adminAudit(): Promise<AuditEntry[]> {
    const { entries } = await request('/api/admin/audit', AuditListSchema)
    return entries
  },
  /** Start acting as `email` (this browser session only); returns who you now are. */
  impersonate: (email: string): Promise<Me> =>
    request('/api/admin/impersonate', MeSchema, { method: 'POST', body: { email } }),
  stopImpersonating: (): Promise<Me> =>
    request('/api/admin/impersonate/stop', MeSchema, { method: 'POST' }),
  /** Admins, on an instance with email: the mail settings and the last 24 hours of sending. */
  adminMail: (): Promise<MailAdmin> => request('/api/admin/mail', MailAdminSchema),
  /** Admins: the instance's configuration, secrets by name only. */
  adminSettings: (): Promise<AdminSettings> => request('/api/admin/settings', AdminSettingsSchema),
  /** Admins: the route table's format, its rewrite, and how full the store is. */
  adminRouteTable: (): Promise<AdminRouteTable> =>
    request('/api/admin/route-table', AdminRouteTableSchema),
  /** Admins, on an instance with metrics: every site's views and pushes, and the last lap's tally. */
  adminUsage: (): Promise<InstanceUsage> => request('/api/admin/usage', InstanceUsageSchema),
  /** Admins: the deleted sites and Paths still kept, newest first; `name`: one site name's. */
  adminDeleted(
    filter: { name: string; order: DeletedOrder },
    cursor?: string
  ): Promise<DeletedSites> {
    const params = new URLSearchParams()
    if (filter.name) params.set('name', filter.name)
    if (filter.order !== 'newest') params.set('order', filter.order)
    if (cursor) params.set('cursor', cursor)
    return request(`/api/admin/deleted${params.size ? `?${params}` : ''}`, DeletedSitesSchema)
  },
  /** Admins, in a browser session: restore a deleted site, under `name` when not its own. */
  restoreSite: (siteId: string, name?: string): Promise<RestoreResult> =>
    request(`/api/admin/deleted/${encodeURIComponent(siteId)}/restore`, RestoreResultSchema, {
      method: 'POST',
      body: name ? { name } : {},
    }),
  /** Admins, in a browser session: restore a Path deleted on its own, into its site. */
  restorePath: (siteId: string, pathId: string): Promise<RestoreResult> =>
    request(
      `/api/admin/deleted/${encodeURIComponent(siteId)}/paths/${encodeURIComponent(pathId)}/restore`,
      RestoreResultSchema,
      { method: 'POST' }
    ),
  /** Admins, in a browser session: delete a deleted site's kept files for good, its Paths' too. */
  purgeSite: (siteId: string) =>
    request(`/api/admin/deleted/${encodeURIComponent(siteId)}`, ignoreBody, { method: 'DELETE' }),
  /** Admins, in a browser session: delete a Path deleted on its own for good. */
  purgePath: (siteId: string, pathId: string) =>
    request(
      `/api/admin/deleted/${encodeURIComponent(siteId)}/paths/${encodeURIComponent(pathId)}`,
      ignoreBody,
      { method: 'DELETE' }
    ),
  /** Admins, in a browser session: turn view counting on or off, rolled out to every site. */
  setViewCounting: (on: boolean): Promise<InstanceUsage> =>
    request('/api/admin/usage/view-counting', InstanceUsageSchema, { method: 'PUT', body: { on } }),
  /** Admins: the archive policy's settings, state, pause, preview and recent actions. */
  adminArchivePolicy: (): Promise<ArchivePolicyStatus> =>
    request('/api/admin/archive-policy', ArchivePolicyStatusSchema),
  /** Admins, in a browser session: turn the archive policy live, or back to dry run. */
  setArchivePolicyLive: (live: boolean): Promise<ArchivePolicyStatus> =>
    request('/api/admin/archive-policy', ArchivePolicyStatusSchema, {
      method: 'PUT',
      body: { live },
    }),
  /** Admins, in a browser session: choose the route format and start the rewrite into it. */
  setRouteFormat: (format: RouteFormat): Promise<AdminRouteTable> =>
    request('/api/admin/route-table', AdminRouteTableSchema, { method: 'POST', body: { format } }),
  /** Admins: send a test email to any address; the provider's id or the mapped error. */
  sendTestMail: (to: string): Promise<MailTestResult> =>
    request('/api/admin/mail/test', MailTestResultSchema, { method: 'POST', body: { to } }),
  /** The caller's notification settings (the `notifications` capability). */
  notifications: (): Promise<NotificationSettings> =>
    request('/api/me/notifications', NotificationSettingsSchema),
  updateNotifications: (body: NotificationPreferencesUpdate): Promise<NotificationSettings> =>
    request('/api/me/notifications', NotificationSettingsSchema, { method: 'PUT', body }),
  async sentNotifications(): Promise<SentNotification[]> {
    const { sent } = await request('/api/me/notifications/sent', SentNotificationListSchema)
    return sent
  },
}

/**
 * Ask for an emailed sign-in link (the `invites` capability). The answer is the same whatever the
 * address, so it says nothing about who is invited.
 */
export function requestSignInLink(email: string, returnTo: string): Promise<void> {
  return request('/auth/link', ignoreBody, {
    method: 'POST',
    body: { email, return: returnTo } satisfies SignInLinkRequest,
  })
}

/** Full-page redirect into the instance's sign-in; the API sends the browser back to `returnTo`. */
export function loginUrl(returnTo: string, provider?: string): string {
  const q = new URLSearchParams({ ...(provider && { provider }), return: returnTo })
  return `/auth/login?${q.toString()}`
}
