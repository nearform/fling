/** `/api/*` — JSON, authenticated (session cookie + Origin check, or Bearer API key). */
import {
  ApiKeyListSchema,
  CommentListSchema,
  CommentSchema,
  ConnectionListSchema,
  CreateCommentRequestSchema,
  CreatedWebhookSchema,
  CreateGroupRequestSchema,
  CreateSuggestionRequestSchema,
  CreateWebhookRequestSchema,
  DeleteSiteSecretResponseSchema,
  DeployResponseSchema,
  EmbedRequestSchema,
  EmbedResponseSchema,
  FinalizeResponseSchema,
  FormsResponseSchema,
  GroupDetailSchema,
  GroupListSchema,
  GroupMembersRequestSchema,
  HINTS_HEADER,
  isSiteSort,
  LiveTicketSchema,
  MeSchema,
  NameCheckSchema,
  NotificationPreferencesUpdateSchema,
  NotificationSettingsSchema,
  normalizePathFolder,
  OAuthDecisionSchema,
  OAuthRequestInfoSchema,
  PathDetailSchema,
  PathListSchema,
  PublishSuggestionsRequestSchema,
  PublishSuggestionsResponseSchema,
  PullResponseSchema,
  PutSiteSecretRequestSchema,
  PutSiteSecretResponseSchema,
  parseWhere,
  ResponseExportFormatSchema,
  ResponsesExportSchema,
  RollbackRequestSchema,
  responsesCsv,
  responsesFileName,
  responsesJsonl,
  SentNotificationListSchema,
  ServerLogsResponseSchema,
  SharedSiteListSchema,
  ShareResponseSchema,
  SITE_SORTS,
  SiteArrivalSchema,
  SiteCardsRequestSchema,
  SiteCardsResponseSchema,
  SiteDataClearResponseSchema,
  SiteDataDocumentSchema,
  SiteDataDocumentsPageSchema,
  SiteDataImportRequestSchema,
  SiteDataImportResponseSchema,
  SiteDataSummarySchema,
  SiteDetailSchema,
  SiteFileLinkSchema,
  SiteFilesPageSchema,
  SiteFileUploadLinkSchema,
  SiteFileUploadRequestSchema,
  SiteKeepRequestSchema,
  SiteListSchema,
  SitePathSchema,
  SitePeopleSchema,
  SiteSchema,
  SiteSecretsResponseSchema,
  SiteWithAudienceSchema,
  SuggestionListSchema,
  SuggestionSchema,
  siteLabel,
  siteUrl,
  splitEmails,
  ThumbnailSchema,
  UpdateCommentRequestSchema,
  UpdateGroupRequestSchema,
  UpdatePathRequestSchema,
  UpdateSiteRequestSchema,
  UpdateWebhookRequestSchema,
  UploadBeginRequestSchema,
  UploadBeginResponseSchema,
  UploadFinishRequestSchema,
  UploadFinishResponseSchema,
  VersionFilesSchema,
  VersionSuggestionsSchema,
  WebhookDeliveryListSchema,
  WebhookListSchema,
  WebhookSchema,
  WebhookSecretSchema,
  WebhookTestResponseSchema,
  WhySiteSchema,
  withHintsFor,
} from '@fling/shared'
import { SiteMetricsSchema } from '@fling/shared/metrics'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { meOf } from '../admin.ts'
import { embedAddress } from '../auth/embed.ts'
import { principalOf, requireAccountAction, requireAuth } from '../auth/middleware.ts'
import * as comments from '../comments.ts'
import { deleteTarget } from '../deletion.ts'
import { formsOf, responsesOf } from '../forms.ts'
import * as groups from '../groups.ts'
import { ApiError, badRequest, forbidden, notFound } from '../lib/errors.ts'
import type { PageRequest } from '../lib/site-page.ts'
import { jsonBody } from '../lib/validate.ts'
import { issueLiveTicket } from '../live.ts'
import { archiveUpload, beginUpload, finishUpload, putArchivePart } from '../mcp/publish.ts'
import type { Acting } from '../notifications/notify.ts'
import * as notifications from '../notifications/settings.ts'
import { decide, requestInfo } from '../oauth/flow.ts'
import * as paths from '../paths.ts'
import { canInstance, userActor } from '../policy.ts'
import * as publication from '../publication.ts'
import { pull, versionFiles } from '../pull.ts'
import * as servers from '../servers/api.ts'
import * as dataApi from '../servers/data-api.ts'
import { siteCards } from '../site-cards.ts'
import * as sites from '../sites.ts'
import * as suggestions from '../suggestion-service.ts'
import type { AppEnv } from '../types.ts'
import { siteMetrics } from '../views.ts'
import * as webhooks from '../webhooks/index.ts'
import { adminRoutes } from './admin.ts'

export const apiRoutes = new Hono<AppEnv>()

apiRoutes.use(
  '*',
  bodyLimit({
    maxSize: 4 * 1024 * 1024,
    onError: () => {
      throw new ApiError(413, 'too_large', 'Request body too large')
    },
  })
)
// The sites' 404 page asks about its own host's site, with the visitor's session: the one
// cross-origin, credentialed call. Only `https://<name>.<sites domain>` may ask about `name`, so
// no site's script learns anything about another.
apiRoutes.use('/sites/:name/arrival', async (c, next) => {
  const origin = c.req.header('origin')
  const { config } = c.get('deps')
  if (origin && origin === siteHostOrigin(config, c.req.param('name'))) {
    c.header('Access-Control-Allow-Origin', origin)
    c.header('Access-Control-Allow-Credentials', 'true')
  }
  c.header('Vary', 'Origin')
  c.header('Cache-Control', 'no-store')
  await next()
})
// A sandbox upload's zip, PUT in parts by the script fling_upload_begin returned
// (sandbox-upload.ts). The signed URL is the whole authorisation, so no session: storing parts
// publishes nothing, and fling_upload_finish, as the user, is what publishes them.
apiRoutes.put('/uploads/:id/archive', async c => {
  const res = await putArchivePart(
    c.get('deps'),
    {
      uploadId: c.req.param('id'),
      exp: c.req.query('exp'),
      sig: c.req.query('sig'),
      part: c.req.query('part'),
      of: c.req.query('of'),
    },
    c.req.raw
  )
  return c.json(res, 200, { 'cache-control': 'no-store' })
})
apiRoutes.use('*', requireAuth)

/** The origin of a site's own host, `https://<name>.<sites domain>` (with the port in dev). */
function siteHostOrigin(config: { sitesDomain: string; siteScheme: string }, name: string) {
  return new URL(siteUrl(siteLabel(name), config.sitesDomain, `${config.siteScheme}:`)).origin
}

/** A site list's `q`, `sort`, `limit` and `cursor` (a page only with `limit`; lib/site-page.ts). */
function pageRequest(c: Context<AppEnv>): PageRequest {
  const sort = c.req.query('sort')
  if (sort !== undefined && !isSiteSort(sort)) {
    throw badRequest(`sort must be one of ${SITE_SORTS.join(', ')}`)
  }
  const limit = c.req.query('limit')
  const cursor = c.req.query('cursor')
  const q = c.req.query('q')?.trim().toLowerCase()
  return {
    ...(q ? { q } : {}),
    ...(sort ? { sort } : {}),
    ...(limit ? { limit: Number(limit) || 1 } : {}),
    ...(cursor ? { cursor } : {}),
  }
}

/** The admin acting as the user, if any: what they do then notifies nobody. */
function acting(c: Context<AppEnv>): Acting {
  const impersonator = c.get('impersonator')
  return impersonator ? { impersonator } : {}
}

apiRoutes.get('/me', c => {
  const impersonator = c.get('impersonator')
  const until = c.get('session')?.impersonating?.until
  const impersonation =
    impersonator && until ? { by: impersonator, until: new Date(until * 1000) } : undefined
  return c.json(MeSchema.parse(meOf(c.get('deps'), c.get('user'), impersonation)))
})

apiRoutes.route('/admin', adminRoutes)

// --- notifications (the `notifications` capability): what the caller hears about, and what was sent ---

apiRoutes.get('/me/notifications', async c => {
  const settings = await notifications.getNotificationSettings(c.get('deps'), c.get('user').email)
  return c.json(NotificationSettingsSchema.parse(settings))
})

apiRoutes.put('/me/notifications', async c => {
  notifications.channelsOn(c.get('deps'))
  const update = await jsonBody(c, NotificationPreferencesUpdateSchema)
  const settings = await notifications.updateNotificationSettings(
    c.get('deps'),
    principalOf(c),
    update
  )
  return c.json(NotificationSettingsSchema.parse(settings))
})

apiRoutes.get('/me/notifications/sent', async c => {
  notifications.channelsOn(c.get('deps'))
  const p = principalOf(c)
  // Admins never read other people's mail, impersonating or not.
  if (!canInstance(p, 'account.notifications.sent')) {
    throw forbidden(`Not while impersonating ${p.email}: the mail sent to them`, 'impersonating')
  }
  const sent = await notifications.sentNotifications(c.get('deps'), p.email)
  return c.json(SentNotificationListSchema.parse({ sent }))
})

apiRoutes.get('/keys', async c => {
  const keys = await c.get('deps').store.listApiKeys(c.get('user').email)
  return c.json(
    ApiKeyListSchema.parse({
      keys: keys.map(k => ({
        id: k.id,
        name: k.name,
        createdAt: k.createdAt,
        lastUsedAt: k.lastUsedAt,
      })),
    })
  )
})

apiRoutes.delete('/keys/:id', async c => {
  requireAccountAction(c, 'account.revoke', "revoking the user's CLI logins")
  const deleted = await c.get('deps').store.deleteApiKey(c.get('user').email, c.req.param('id'))
  if (!deleted) throw notFound('No such API key')
  return c.body(null, 204)
})

/** Apps connected through OAuth (Claude connectors); revoking one cuts it off at once. */
apiRoutes.get('/connections', async c => {
  const grants = await c.get('deps').store.listGrants(c.get('user').email)
  const now = c.get('deps').clock.now().getTime()
  return c.json(
    ConnectionListSchema.parse({
      connections: grants
        .filter(g => Date.parse(g.expiresAt) > now)
        .map(g => ({
          id: g.id,
          clientName: g.clientName,
          clientHost: g.clientHost,
          createdAt: g.createdAt,
          lastUsedAt: g.lastUsedAt,
        })),
    })
  )
})

apiRoutes.delete('/connections/:id', async c => {
  requireAccountAction(c, 'account.revoke', "revoking the user's connected apps")
  const deleted = await c.get('deps').store.deleteGrant(c.get('user').email, c.req.param('id'))
  if (!deleted) throw notFound('No such connection')
  return c.body(null, 204)
})

/** Consent for /oauth/authorize — browser session only (never an API key), not impersonating. */
const requireSession = (c: Context<AppEnv>) => {
  if (c.get('via') !== 'session') throw forbidden('Sign in with your browser to approve apps')
  requireAccountAction(c, 'account.oauth.approve', 'connecting apps to the account')
}

apiRoutes.get('/oauth/requests/:id', async c => {
  requireSession(c)
  const info = await requestInfo(c.get('deps'), c.get('user'), c.req.param('id'))
  if (!info) throw notFound('This sign-in request has expired. Start again from the app.')
  return c.json(OAuthRequestInfoSchema.parse(info))
})

for (const action of ['approve', 'deny'] as const) {
  apiRoutes.post(`/oauth/requests/:id/${action}`, async c => {
    requireSession(c)
    const redirectUrl = await decide(
      c.get('deps'),
      c.get('user'),
      c.req.param('id'),
      action === 'approve'
    )
    if (!redirectUrl) throw notFound('This sign-in request has expired. Start again from the app.')
    return c.json(OAuthDecisionSchema.parse({ redirectUrl }))
  })
}

apiRoutes.get('/names/:name', async c => {
  requireAccountAction(c, 'account.site.create', 'checking names for new sites')
  const check = await sites.checkName(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.json(NameCheckSchema.parse(check))
})

apiRoutes.get('/why', async c => c.json(WhySiteSchema.parse(await sites.whySite(c.get('deps')))))

apiRoutes.get('/sites', async c => {
  const archived = ['1', 'true'].includes(c.req.query('archived') ?? '')
  const metrics = ['1', 'true'].includes(c.req.query('metrics') ?? '')
  const list = await sites.listSites(c.get('deps'), c.get('user'), archived, pageRequest(c), {
    metrics,
  })
  if (metrics) c.header('Cache-Control', 'private, no-store')
  return c.json(SiteListSchema.parse(list))
})

apiRoutes.get('/shared', async c => {
  const list = await sites.listShared(c.get('deps'), c.get('user'), pageRequest(c))
  return c.json(SharedSiteListSchema.parse(list))
})

// --- for a connected app (connected-apps.ts in @fling/shared) ---

apiRoutes.post('/cards', async c => {
  const { urls } = await jsonBody(c, SiteCardsRequestSchema)
  c.header('Cache-Control', 'private, no-store')
  return c.json(
    SiteCardsResponseSchema.parse({ cards: await siteCards(c.get('deps'), c.get('user'), urls) })
  )
})

apiRoutes.post('/embed', async c => {
  const grantId = c.get('grantId')
  if (c.get('via') !== 'oauth' || grantId === undefined) {
    throw forbidden('Only an app connected to Fling may ask for this', 'connected_app_only')
  }
  const req = await jsonBody(c, EmbedRequestSchema)
  const address = await embedAddress(c.get('deps'), c.get('user'), grantId, req)
  return c.json(EmbedResponseSchema.parse(address), 201)
})

apiRoutes.get('/sites/:name/arrival', async c => {
  const arrival = await sites.siteArrival(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.json(SiteArrivalSchema.parse(arrival))
})

apiRoutes.get('/sites/:name', async c => {
  const detail = await sites.siteDetail(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.json(SiteDetailSchema.parse(detail))
})

apiRoutes.get('/sites/:name/versions/:versionId/files', async c => {
  const files = await versionFiles(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('versionId'),
    pathParam(c.req.query('path'))
  )
  return c.json(VersionFilesSchema.parse(files))
})

// Pull (the `pull` capability): a version's files with signed download URLs (pull.ts).
apiRoutes.get('/sites/:name/pull', async c => {
  const rawPath = c.req.query('path')
  const path = rawPath === undefined ? undefined : normalizePathFolder(rawPath)
  if (path === null) throw badRequest('path must be one of the site’s Paths, like PAY-412')
  const versionId = c.req.query('version') || undefined
  const pulled = await pull(c.get('deps'), c.get('user'), c.req.param('name'), {
    ...(versionId ? { versionId } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(c.req.query('suggestions') === '1' ? { suggestions: true } : {}),
  })
  c.header('Cache-Control', 'private, no-store')
  return c.json(PullResponseSchema.parse(pulled))
})

apiRoutes.patch('/sites/:name', async c => {
  const patch = await jsonBody(c, UpdateSiteRequestSchema)
  const site = await sites.updateSite(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    patch,
    principalOf(c)
  )
  return c.json(SiteWithAudienceSchema.parse(site))
})

apiRoutes.post('/sites/:name/deploys', async c => {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new ApiError(400, 'invalid_json', 'Body must be JSON')
  }
  const res = await publication.stage(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    raw,
    principalOf(c)
  )
  return c.json(withHintsFor(DeployResponseSchema.parse(res), c.req.header(HINTS_HEADER)))
})

apiRoutes.post('/sites/:name/deploys/:versionId/finalize', async c => {
  const res = await publication.publish(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('versionId'),
    acting(c)
  )
  return c.json(withHintsFor(FinalizeResponseSchema.parse(res), c.req.header(HINTS_HEADER)))
})

apiRoutes.post('/sites/:name/uploads', async c => {
  const req = await jsonBody(c, UploadBeginRequestSchema)
  const deps = c.get('deps')
  const upload = await beginUpload(deps, c.get('user'), c.req.param('name'), req)
  return c.json(
    UploadBeginResponseSchema.parse({
      uploadId: upload.id,
      name: upload.name,
      ...(upload.path === undefined ? {} : { path: upload.path }),
      expiresAt: upload.expiresAt,
      ...archiveUpload(deps, upload),
    })
  )
})

apiRoutes.post('/uploads/:id/finish', async c => {
  const req = await jsonBody(c, UploadFinishRequestSchema)
  const outcome = await finishUpload(c.get('deps'), c.get('user'), c.req.param('id'), {
    principal: principalOf(c),
    listHtml: req.listHtml,
    ...(req.confirmPublicServer ? { confirmPublicServer: true } : {}),
  })
  return c.json(withHintsFor(UploadFinishResponseSchema.parse(outcome), c.req.header(HINTS_HEADER)))
})

apiRoutes.post('/sites/:name/current', async c => {
  const { versionId } = await jsonBody(c, RollbackRequestSchema)
  const site = await publication.rollback(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    versionId,
    acting(c)
  )
  return c.json(SiteSchema.parse(site))
})

apiRoutes.post('/sites/:name/share', async c => {
  const res = await sites.rotateShare(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.json(ShareResponseSchema.parse(res))
})

apiRoutes.delete('/sites/:name/share', async c => {
  await sites.revokeShare(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.body(null, 204)
})

apiRoutes.post('/sites/:name/archive', async c => {
  const site = await sites.setArchived(c.get('deps'), c.get('user'), c.req.param('name'), true)
  return c.json(SiteSchema.parse(site))
})

apiRoutes.post('/sites/:name/unarchive', async c => {
  const site = await sites.setArchived(c.get('deps'), c.get('user'), c.req.param('name'), false)
  return c.json(SiteSchema.parse(site))
})

// The archive policy's keep flag (archive-policy.ts): only where the instance has the policy.
apiRoutes.put('/sites/:name/keep', async c => {
  const deps = c.get('deps')
  if (!deps.config.archivePolicy.inactiveDays) throw notFound('This Fling has no archive policy')
  const { keep } = await jsonBody(c, SiteKeepRequestSchema)
  const site = await sites.setKeep(deps, c.get('user'), c.req.param('name'), keep)
  return c.json(SiteSchema.parse(site))
})

apiRoutes.delete('/sites/:name', async c => {
  await deleteTarget(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.body(null, 204)
})

// --- Paths (the `paths` capability; paths.ts) ---

/** A Path's folder from the URL or a query; 400 unless it is one (normalizePathFolder). */
function pathParam(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const folder = normalizePathFolder(raw)
  if (folder === null) throw badRequest('path must be one of the site’s Paths, like PAY-412')
  return folder
}

apiRoutes.get('/sites/:name/paths', async c => {
  const list = await paths.listPathsOf(c.get('deps'), c.get('user'), c.req.param('name'))
  return c.json(PathListSchema.parse({ paths: list }))
})

apiRoutes.get('/sites/:name/paths/:folder', async c => {
  const folder = pathParam(c.req.param('folder')) as string
  const detail = await paths.pathDetail(c.get('deps'), c.get('user'), c.req.param('name'), folder)
  return c.json(PathDetailSchema.parse(detail))
})

apiRoutes.patch('/sites/:name/paths/:folder', async c => {
  const folder = pathParam(c.req.param('folder')) as string
  const patch = await jsonBody(c, UpdatePathRequestSchema)
  const path = await paths.updatePath(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    folder,
    patch
  )
  return c.json(SitePathSchema.parse(path))
})

apiRoutes.post('/sites/:name/paths/:folder/current', async c => {
  const folder = pathParam(c.req.param('folder')) as string
  const { versionId } = await jsonBody(c, RollbackRequestSchema)
  const path = await publication.rollbackPath(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    folder,
    versionId,
    acting(c)
  )
  return c.json(SitePathSchema.parse(path))
})

apiRoutes.delete('/sites/:name/paths/:folder', async c => {
  const folder = pathParam(c.req.param('folder')) as string
  await deleteTarget(c.get('deps'), c.get('user'), c.req.param('name'), folder)
  return c.body(null, 204)
})

// --- metrics (the `metrics` capability): views and pushes per day, week and month ---

apiRoutes.get('/sites/:name/metrics', async c => {
  const metrics = await siteMetrics(c.get('deps'), c.get('user'), c.req.param('name'))
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteMetricsSchema.parse(metrics))
})

// --- thumbnails (the `thumbnails` capability): a PNG of the home page, the body itself ---

apiRoutes.put('/sites/:name/thumbnail', async c => {
  const versionId = c.req.query('version')
  if (!versionId) throw badRequest('Name the version the thumbnail was taken of: ?version=<id>')
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  const thumbnail = await sites.putThumbnail(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    versionId,
    bytes
  )
  return c.json(ThumbnailSchema.parse(thumbnail))
})

/**
 * The thumbnail, revalidated by its ETag (when it was taken). Asked for as the listings link it
 * (`?v=<when it was taken>`, `thumbnailUrl`), it is that picture for good, so the browser keeps it.
 */
apiRoutes.get('/sites/:name/thumbnail', async c => {
  const { bytes, thumbnail } = await sites.siteThumbnail(
    c.get('deps'),
    c.get('user'),
    c.req.param('name')
  )
  const etag = `"${thumbnail.updatedAt}"`
  const headers = {
    ETag: etag,
    'Cache-Control':
      c.req.query('v') === thumbnail.updatedAt
        ? 'private, max-age=31536000, immutable'
        : 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers)
  return c.body(new Uint8Array(bytes), 200, { ...headers, 'Content-Type': 'image/png' })
})

// --- comments (review mode). Policy decides per site: members of the instance take part too. ---

apiRoutes.get('/sites/:name/comments', async c => {
  const list = await comments.listComments(
    c.get('deps'),
    userActor(c.get('user')),
    c.req.param('name'),
    { path: c.req.query('path') }
  )
  return c.json(CommentListSchema.parse(list))
})

apiRoutes.post('/sites/:name/comments', async c => {
  const input = await jsonBody(c, CreateCommentRequestSchema)
  const comment = await comments.addComment(
    c.get('deps'),
    userActor(c.get('user')),
    c.req.param('name'),
    input,
    acting(c)
  )
  return c.json(CommentSchema.parse(comment), 201)
})

apiRoutes.patch('/sites/:name/comments/:id', async c => {
  const input = await jsonBody(c, UpdateCommentRequestSchema)
  const [deps, actor, name, id] = [
    c.get('deps'),
    userActor(c.get('user')),
    c.req.param('name'),
    c.req.param('id'),
  ] as const
  const comment =
    'body' in input
      ? await comments.editComment(deps, actor, name, id, input.body, acting(c))
      : 'anchor' in input
        ? await comments.moveCommentPin(deps, actor, name, id, input.anchor)
        : await comments.resolveComment(deps, actor, name, id, input.resolved, acting(c))
  return c.json(CommentSchema.parse(comment))
})

// A reaction: the emoji (or its name) in the path; PUT adds the caller's, DELETE takes it back.
for (const [method, on] of [
  ['put', true],
  ['delete', false],
] as const) {
  apiRoutes[method]('/sites/:name/comments/:id/reactions/:emoji', async c => {
    const comment = await comments.reactToComment(
      c.get('deps'),
      userActor(c.get('user')),
      c.req.param('name'),
      c.req.param('id'),
      c.req.param('emoji'),
      on
    )
    return c.json(CommentSchema.parse(comment))
  })
}

// Who a comment may mention: the site's people who can see it (mentions.ts).
apiRoutes.get('/sites/:name/people', async c => {
  const check = c.req.query('check')
  const people = await comments.sitePeople(
    c.get('deps'),
    userActor(c.get('user')),
    c.req.param('name'),
    check ? check.split(',') : []
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(SitePeopleSchema.parse(people))
})

apiRoutes.delete('/sites/:name/comments/:id', async c => {
  await comments.deleteComment(
    c.get('deps'),
    userActor(c.get('user')),
    c.req.param('name'),
    c.req.param('id')
  )
  return c.body(null, 204)
})

// --- suggested edits (the `suggestEdits` capability; suggestion-service.ts) ---

apiRoutes.get('/sites/:name/suggestions', async c => {
  const path = pathParam(c.req.query('path'))
  const list = await suggestions.listSuggestions(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    {
      ...(path !== undefined ? { path } : {}),
    }
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(SuggestionListSchema.parse(list))
})

apiRoutes.post('/sites/:name/suggestions', async c => {
  const input = await jsonBody(c, CreateSuggestionRequestSchema)
  const made = await suggestions.createSuggestion(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    input,
    acting(c)
  )
  return c.json(SuggestionSchema.parse(made), 201)
})

apiRoutes.post('/sites/:name/suggestions/publish', async c => {
  const req = await jsonBody(c, PublishSuggestionsRequestSchema)
  const res = await suggestions.publishSuggestions(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    req,
    principalOf(c)
  )
  return c.json(PublishSuggestionsResponseSchema.parse(res))
})

apiRoutes.delete('/sites/:name/suggestions/:id', async c => {
  await suggestions.removeSuggestion(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('id'),
    acting(c)
  )
  return c.body(null, 204)
})

apiRoutes.get('/sites/:name/versions/:versionId/suggestions', async c => {
  const credit = await suggestions.versionSuggestions(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('versionId'),
    pathParam(c.req.query('path'))
  )
  return c.json(VersionSuggestionsSchema.parse(credit))
})

// --- site servers (the `servers` capability; servers/api.ts): secrets and logs ---

apiRoutes.get('/sites/:name/secrets', async c => {
  const res = await servers.siteSecrets(c.get('deps'), c.get('user'), c.req.param('name'))
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteSecretsResponseSchema.parse(res))
})

apiRoutes.put('/sites/:name/secrets/:secret', async c => {
  const { value } = await jsonBody(c, PutSiteSecretRequestSchema)
  const set = await servers.putSiteSecret(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('secret'),
    value
  )
  return c.json(PutSiteSecretResponseSchema.parse(set))
})

apiRoutes.delete('/sites/:name/secrets/:secret', async c => {
  const removed = await servers.deleteSiteSecret(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('secret')
  )
  return c.json(DeleteSiteSecretResponseSchema.parse(removed))
})

apiRoutes.get('/sites/:name/logs', async c => {
  const lines = await servers.siteLogs(c.get('deps'), c.get('user'), c.req.param('name'), {
    since: c.req.query('since'),
    limit: c.req.query('limit'),
  })
  c.header('Cache-Control', 'private, no-store')
  return c.json(ServerLogsResponseSchema.parse({ lines }))
})

// --- site webhooks (the `webhooks` capability; webhooks/index.ts) ---

const callerOf = (c: Context<AppEnv>): webhooks.Caller => ({
  via: c.get('via'),
  impersonator: c.get('impersonator'),
})

apiRoutes.get('/sites/:name/webhooks', async c => {
  const list = await webhooks.listWebhooks(c.get('deps'), c.get('user'), c.req.param('name'))
  c.header('Cache-Control', 'private, no-store')
  return c.json(WebhookListSchema.parse({ webhooks: list }))
})

apiRoutes.post('/sites/:name/webhooks', async c => {
  const req = await jsonBody(c, CreateWebhookRequestSchema)
  const made = await webhooks.createWebhook(c.get('deps'), c.get('user'), c.req.param('name'), req)
  return c.json(CreatedWebhookSchema.parse(made), 201)
})

apiRoutes.patch('/sites/:name/webhooks/:id', async c => {
  const req = await jsonBody(c, UpdateWebhookRequestSchema)
  const changed = await webhooks.updateWebhook(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('id'),
    req
  )
  return c.json(WebhookSchema.parse(changed))
})

apiRoutes.delete('/sites/:name/webhooks/:id', async c => {
  await webhooks.deleteWebhook(c.get('deps'), c.get('user'), c.req.param('name'), c.req.param('id'))
  return c.body(null, 204)
})

apiRoutes.get('/sites/:name/webhooks/:id/secret', async c => {
  const secret = await webhooks.revealSecret(
    c.get('deps'),
    c.get('user'),
    callerOf(c),
    c.req.param('name'),
    c.req.param('id')
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(WebhookSecretSchema.parse(secret))
})

apiRoutes.post('/sites/:name/webhooks/:id/rotate', async c => {
  const secret = await webhooks.rotateSecret(
    c.get('deps'),
    c.get('user'),
    callerOf(c),
    c.req.param('name'),
    c.req.param('id')
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(WebhookSecretSchema.parse(secret))
})

apiRoutes.post('/sites/:name/webhooks/:id/test', async c => {
  const queued = await webhooks.testWebhook(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('id')
  )
  return c.json(WebhookTestResponseSchema.parse(queued), 202)
})

apiRoutes.get('/sites/:name/webhooks/:id/deliveries', async c => {
  const deliveries = await webhooks.webhookDeliveries(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('id')
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(WebhookDeliveryListSchema.parse({ deliveries }))
})

// --- site data and site files, for owners and admins (`siteData`; servers/data-api.ts) ---

/** `where=field=value`, repeatable: each an equality (parseWhere). */
function whereOf(c: Context<AppEnv>) {
  const where: Record<string, string | number | boolean | null> = {}
  for (const text of c.req.queries('where') ?? []) {
    const parsed = parseWhere(text)
    if (!parsed) throw badRequest('where is field=value', 'invalid_where')
    where[parsed[0]] = parsed[1]
  }
  return where
}

const intQuery = (value: string | undefined) => (value === undefined ? undefined : Number(value))

apiRoutes.get('/sites/:name/data', async c => {
  const summary = await dataApi.dataSummary(c.get('deps'), c.get('user'), c.req.param('name'))
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteDataSummarySchema.parse(summary))
})

apiRoutes.delete('/sites/:name/data', async c => {
  const res = await dataApi.clearData(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.query('confirm')
  )
  return c.json(SiteDataClearResponseSchema.parse(res))
})

apiRoutes.get('/sites/:name/data/collections/:collection', async c => {
  const order = c.req.query('order')
  if (order !== undefined && order !== 'asc' && order !== 'desc') {
    throw badRequest('order is asc or desc', 'invalid_order')
  }
  const page = await dataApi.listDocuments(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('collection'),
    {
      where: whereOf(c),
      ...(order ? { order } : {}),
      ...(c.req.query('limit') ? { limit: intQuery(c.req.query('limit')) } : {}),
      ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') } : {}),
    }
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteDataDocumentsPageSchema.parse(page))
})

apiRoutes.get('/sites/:name/data/collections/:collection/:id', async c => {
  const doc = await dataApi.getDocument(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('collection'),
    c.req.param('id')
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteDataDocumentSchema.parse(doc))
})

apiRoutes.put('/sites/:name/data/collections/:collection/:id', async c => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    throw badRequest('The body is the document, as JSON', 'invalid_json')
  }
  const rev = c.req.query('rev')
  const doc = await dataApi.putDocument(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('collection'),
    c.req.param('id'),
    body,
    rev ? { rev } : {}
  )
  return c.json(SiteDataDocumentSchema.parse(doc))
})

apiRoutes.delete('/sites/:name/data/collections/:collection/:id', async c => {
  const res = await dataApi.deleteDocument(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.param('collection'),
    c.req.param('id')
  )
  return c.json(res)
})

apiRoutes.get('/sites/:name/data/files', async c => {
  const page = await dataApi.listFiles(c.get('deps'), c.get('user'), c.req.param('name'), {
    ...(c.req.query('prefix') ? { prefix: c.req.query('prefix') } : {}),
    ...(c.req.query('limit') ? { limit: intQuery(c.req.query('limit')) } : {}),
    ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') } : {}),
  })
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteFilesPageSchema.parse(page))
})

apiRoutes.get('/sites/:name/data/files/link', async c => {
  const link = await dataApi.fileLink(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.query('key') ?? ''
  )
  c.header('Cache-Control', 'private, no-store')
  return c.json(SiteFileLinkSchema.parse(link))
})

apiRoutes.post('/sites/:name/data/files/upload', async c => {
  const req = await jsonBody(c, SiteFileUploadRequestSchema)
  const link = await dataApi.fileUploadLink(c.get('deps'), c.get('user'), c.req.param('name'), req)
  return c.json(SiteFileUploadLinkSchema.parse(link))
})

apiRoutes.delete('/sites/:name/data/files', async c => {
  await dataApi.deleteFile(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    c.req.query('key') ?? ''
  )
  return c.body(null, 204)
})

apiRoutes.get('/sites/:name/data/export', async c => {
  const deps = c.get('deps')
  const { site, stream } = await dataApi.exportData(deps, c.get('user'), c.req.param('name'))
  return c.body(stream, 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${dataApi.exportFileName(site, deps.clock.now())}"`,
    'Cache-Control': 'private, no-store',
  })
})

apiRoutes.post('/sites/:name/data/import', async c => {
  const { documents } = await jsonBody(c, SiteDataImportRequestSchema)
  const res = await dataApi.importDocuments(
    c.get('deps'),
    c.get('user'),
    c.req.param('name'),
    documents
  )
  return c.json(SiteDataImportResponseSchema.parse(res))
})

// --- forms and their responses (the `forms` capability, on with comments; forms.ts) ---

apiRoutes.get('/sites/:name/forms', async c => {
  const deps = c.get('deps')
  const { site } = await comments.commentSite(
    deps,
    userActor(c.get('user')),
    c.req.param('name'),
    'comment.read'
  )
  const forms = await formsOf(deps, site, c.req.query('path'))
  c.header('Cache-Control', 'private, no-store')
  return c.json(FormsResponseSchema.parse(forms))
})

apiRoutes.get('/sites/:name/responses', async c => {
  const deps = c.get('deps')
  const format = ResponseExportFormatSchema.safeParse(c.req.query('format') ?? 'json')
  if (!format.success) throw badRequest('format is json, jsonl or csv')
  const { site, actor } = await comments.commentSite(
    deps,
    userActor(c.get('user')),
    c.req.param('name'),
    'comment.read'
  )
  const form = c.req.query('form') || undefined
  const exported = await responsesOf(deps, actor, site, {
    ...(form ? { form } : {}),
    ...(c.req.query('path') !== undefined ? { path: c.req.query('path') } : {}),
  })
  c.header('Cache-Control', 'private, no-store')
  if (format.data === 'json') return c.json(ResponsesExportSchema.parse(exported))
  const file = responsesFileName(site.name, exported.title, format.data)
  c.header('Content-Disposition', `attachment; filename="${file}"`)
  if (format.data === 'jsonl') {
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8')
    return c.body(responsesJsonl(exported.responses))
  }
  c.header('Content-Type', 'text/csv; charset=utf-8')
  return c.body(responsesCsv(exported.responses, exported.forms))
})

/** A ticket into the site's live room (`live` capability): connect to `${url}?ticket=…` within `expiresIn`. */
apiRoutes.post('/sites/:name/live', async c => {
  const ticket = await issueLiveTicket(c.get('deps'), userActor(c.get('user')), c.req.param('name'))
  return c.json(LiveTicketSchema.parse(ticket))
})

// --- groups (the `groups` capability). canGroup decides: anyone reads, the owner changes. ---

apiRoutes.get('/groups', async c => {
  requireAccountAction(c, 'account.groups.read', 'listing groups')
  const mine = ['1', 'true'].includes(c.req.query('mine') ?? '')
  const members = c.req.query('members')
  const list = await groups.listGroups(c.get('deps'), c.get('user'), {
    mine,
    members: members === undefined ? undefined : splitEmails(members),
  })
  return c.json(GroupListSchema.parse({ groups: list }))
})

apiRoutes.post('/groups', async c => {
  requireAccountAction(c, 'account.group.create', 'making groups')
  const input = await jsonBody(c, CreateGroupRequestSchema)
  const group = await groups.createGroup(c.get('deps'), c.get('user'), input, principalOf(c))
  return c.json(GroupDetailSchema.parse(group), 201)
})

apiRoutes.get('/groups/:slug', async c => {
  requireAccountAction(c, 'account.groups.read', 'reading groups')
  const group = await groups.groupDetail(c.get('deps'), c.get('user'), c.req.param('slug'))
  return c.json(GroupDetailSchema.parse(group))
})

apiRoutes.patch('/groups/:slug', async c => {
  const { name } = await jsonBody(c, UpdateGroupRequestSchema)
  const group = await groups.renameGroup(c.get('deps'), c.get('user'), c.req.param('slug'), name)
  return c.json(GroupDetailSchema.parse(group))
})

apiRoutes.post('/groups/:slug/members', async c => {
  const change = await jsonBody(c, GroupMembersRequestSchema)
  const group = await groups.changeMembers(
    c.get('deps'),
    c.get('user'),
    c.req.param('slug'),
    change,
    principalOf(c)
  )
  return c.json(GroupDetailSchema.parse(group))
})

apiRoutes.delete('/groups/:slug', async c => {
  await groups.deleteGroup(c.get('deps'), c.get('user'), c.req.param('slug'))
  return c.body(null, 204)
})
