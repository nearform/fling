/**
 * The site operations, as plain functions over an `ApiClient` that return data. The CLI commands
 * print what these return; the MCP tools serialise it. Nothing here prints.
 */
import {
  type AccessLevel,
  type AudienceChange,
  type AudienceInput,
  type CellChange,
  type Comment,
  type CommentList,
  CommentListSchema,
  CommentSchema,
  type CreateGroupRequest,
  editAudienceInput,
  editRoleInput,
  type GroupDetail,
  GroupDetailSchema,
  GroupListSchema,
  type GroupMembersRequest,
  type GroupSummary,
  type InstanceMetadata,
  type Me,
  MeSchema,
  type NameCheck,
  NameCheckSchema,
  type NotificationSettings,
  NotificationSettingsSchema,
  type PathDetail,
  PathDetailSchema,
  PathListSchema,
  preferencesUpdateOf,
  type SentNotification,
  SentNotificationListSchema,
  type SharedSite,
  SharedSiteListSchema,
  type Site,
  type SiteDetail,
  SiteDetailSchema,
  SiteListSchema,
  type SitePath,
  SitePathSchema,
  type SiteRoleMembers,
  SiteSchema,
  type SiteSort,
  type SiteWithAudience,
  SiteWithAudienceSchema,
  type SuggestionList,
  SuggestionListSchema,
  siteUrl,
  sortSites,
  splitEmails,
  type VersionFiles,
  VersionFilesSchema,
  type Visibility,
} from '@fling/shared'
import { GATES, gateOn } from '@fling/shared/mcp'
import { z } from 'zod'
import { type ApiClient, CliApiError } from './api.ts'
import { CliError } from './errors.ts'

/**
 * Response of `POST /api/sites/:name/share`. Not (yet) in `@fling/shared/api.ts`, so it lives here;
 * tolerant of the server returning the whole site alongside.
 */
export const ShareResponseSchema = z.looseObject({ shareUrl: z.string() })

const sitePath = (name: string) => `/api/sites/${encodeURIComponent(name)}`

export function whoami(client: ApiClient): Promise<Me> {
  return client.request('GET', '/api/me', { schema: MeSchema })
}

/** GET /api/names/:name — available, yours, taken (with free suggestions) or invalid. */
export function checkName(client: ApiClient, name: string): Promise<NameCheck> {
  return client.request('GET', `/api/names/${encodeURIComponent(name)}`, {
    schema: NameCheckSchema,
  })
}

/** Where sites are served: `https:` + `sites.example.test` (a site is `<name>.<domain>`). */
export interface SitesBase {
  protocol: string
  /** host, including any port */
  domain: string
}

/** From the instance metadata (`sitesDomain`, `siteScheme`); null when there is none. */
export function sitesBaseOf(
  instance: Pick<InstanceMetadata, 'sitesDomain' | 'siteScheme'> | null | undefined
): SitesBase | null {
  return instance ? { protocol: `${instance.siteScheme}:`, domain: instance.sitesDomain } : null
}

export function siteUrlFor(name: string, base: SitesBase): string {
  return siteUrl(name, base.domain, base.protocol)
}

/** `https://<name>.sites.example.test/` for display. */
export function sitesPattern(base: SitesBase | null): string {
  return base ? siteUrlFor('<name>', base) : '<name>.<sites domain>'
}

export async function listSites(
  client: ApiClient,
  opts: { archived?: boolean; sort?: SiteSort } = {}
): Promise<Site[]> {
  const res = await client.request('GET', '/api/sites', {
    schema: SiteListSchema,
    query: { archived: opts.archived ? 1 : undefined },
  })
  return sortSites(res.sites, opts.sort)
}

/** The private sites others have opened to the caller or to every member, in `sort` order (default updated). */
export async function listShared(
  client: ApiClient,
  opts: { sort?: SiteSort } = {}
): Promise<SharedSite[]> {
  const res = await client.request('GET', '/api/shared', { schema: SharedSiteListSchema })
  return sortSites(res.sites, opts.sort)
}

/** One page of a list: at most `limit` sites after `cursor`, in `sort` order. */
export interface PageOptions {
  sort?: SiteSort
  limit: number
  cursor?: string
}

/** A page, and the cursor for the next (null: no more). */
export interface SitesPage<T> {
  sites: T[]
  cursor: string | null
}

const pageQuery = (opts: PageOptions) => ({
  sort: opts.sort,
  limit: opts.limit,
  cursor: opts.cursor,
})

/**
 * One page of the caller's sites (`listSites` for every one). A server that doesn't page answers
 * with the whole list and no cursor, which this sorts as `listSites` does.
 */
export async function listSitesPage(
  client: ApiClient,
  opts: PageOptions & { archived?: boolean }
): Promise<SitesPage<Site>> {
  const res = await client.request('GET', '/api/sites', {
    schema: SiteListSchema,
    query: { archived: opts.archived ? 1 : undefined, ...pageQuery(opts) },
  })
  return { sites: sortSites(res.sites, opts.sort), cursor: res.cursor ?? null }
}

/** One page of the sites shared with the caller, as `listSitesPage`. */
export async function listSharedPage(
  client: ApiClient,
  opts: PageOptions
): Promise<SitesPage<SharedSite>> {
  const res = await client.request('GET', '/api/shared', {
    schema: SharedSiteListSchema,
    query: pageQuery(opts),
  })
  return { sites: sortSites(res.sites, opts.sort), cursor: res.cursor ?? null }
}

export function getSite(client: ApiClient, name: string): Promise<SiteDetail> {
  return client.request('GET', sitePath(name), { schema: SiteDetailSchema })
}

export interface SiteFiles extends VersionFiles {
  name: string
  url: string
  /** the version being served */
  current: boolean
}

/** The files in `versionId`, or in the version being served when omitted. */
export async function versionFiles(
  client: ApiClient,
  name: string,
  versionId?: string
): Promise<SiteFiles> {
  const site = await getSite(client, name)
  const id = versionId ?? site.currentVersionId
  if (!id) throw new CliError(`${name} has no published version yet`)
  const files = await client.request(
    'GET',
    `${sitePath(name)}/versions/${encodeURIComponent(id)}/files`,
    { schema: VersionFilesSchema }
  )
  return { name: site.name, url: site.url, current: id === site.currentVersionId, ...files }
}

/**
 * Mutations whose response body the contract does not pin down: use it when it is a site, else
 * read the site back.
 */
async function siteAfter(client: ApiClient, name: string, raw: unknown): Promise<Site> {
  const parsed = SiteSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const nested = SiteSchema.safeParse((raw as { site?: unknown } | undefined)?.site)
  if (nested.success) return nested.data
  return getSite(client, name)
}

export async function rollback(client: ApiClient, name: string, versionId: string): Promise<Site> {
  const raw = await client.request('POST', `${sitePath(name)}/current`, { body: { versionId } })
  return siteAfter(client, name, raw)
}

export async function setVisibility(
  client: ApiClient,
  name: string,
  visibility: Visibility,
  /** making a site whose live version has a server public (else 409 `public_server`) */
  confirmPublicServer?: boolean
): Promise<Site> {
  const raw = await client.request('PATCH', sitePath(name), {
    body: { visibility, ...(confirmPublicServer ? { confirmPublicServer: true } : {}) },
  })
  return siteAfter(client, name, raw)
}

/**
 * Set the site's access level (with the whole audience for groups and people). Returns the site
 * with its audience.
 */
export async function setAccess(
  client: ApiClient,
  name: string,
  access: AccessLevel,
  audience?: AudienceInput,
  /** making a site whose live version has a server public (else 409 `public_server`) */
  confirmPublicServer?: boolean
): Promise<SiteWithAudience> {
  return client.request('PATCH', sitePath(name), {
    schema: SiteWithAudienceSchema,
    body: {
      access,
      ...(audience ? { audience } : {}),
      ...(confirmPublicServer ? { confirmPublicServer: true } : {}),
    },
  })
}

/**
 * Whether the instance knows access levels (`only_me` among them), by its stored metadata: its
 * `accessLevels` capability. A stored copy from before the flag: no, so the CLI asks the server
 * only for what it already supports.
 */
export function accessLevelsEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.accessLevels, instance)
}

/** The site with its audience; a server without audiences fails (it reports none). */
export async function getAudience(client: ApiClient, name: string): Promise<SiteDetail> {
  const site = await getSite(client, name)
  if (!site.audience) throw noAudiences()
  return site
}

const noAudiences = () =>
  new CliError('This Fling does not support limiting a site to listed people', {
    hint: 'Ask its operator to update it.',
  })

/**
 * Change who can see a private site (addresses and groups, as `editAudienceInput`): PATCH the
 * whole new audience. Returns the site with its audience.
 */
export async function setAudience(
  client: ApiClient,
  name: string,
  change: AudienceChange
): Promise<SiteWithAudience & { audience: NonNullable<SiteWithAudience['audience']> }> {
  const current = await getAudience(client, name)
  const audience = current.audience as NonNullable<SiteDetail['audience']>
  const site = await client.request('PATCH', sitePath(name), {
    schema: SiteWithAudienceSchema,
    body: { audience: editAudienceInput(audience, change) },
  })
  if (!site.audience) throw noAudiences()
  return site as typeof site & { audience: NonNullable<typeof site.audience> }
}

/**
 * Warnings about who can still open a site, or why its audience doesn't apply: a share link on a
 * restricted site, or an audience on a public one.
 */
export function audienceWarnings(site: SiteWithAudience): string[] {
  const n = site.audience
    ? site.audience.emails.length + site.audience.groups.length
    : site.audienceSize
  if (site.visibility === 'public' && n > 0) {
    return [
      `${site.name} is public, so its audience doesn't apply yet; it does once the site is private: fling visibility ${site.name} private`,
    ]
  }
  if (site.restricted && site.shareUrl) {
    return [`${site.name} has a share link: anyone with it can still open the site`]
  }
  return []
}

/**
 * Whether the instance can limit sites to listed people, by its stored metadata: its `audiences`
 * capability, or — when the stored copy predates the flag — yes, and the server decides. No
 * instance at all: no.
 */
export function audiencesEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.audiences, instance)
}

// --- owners and publishers ---

/** Which of a site's roles a command edits: its owners or its publishers. */
export type RoleList = 'owners' | 'publishers'

/**
 * Whether the instance knows site owners and publishers, by its stored metadata: its `siteRoles`
 * capability. A stored copy from before the flag: no, so callers refresh it first
 * (`loadInstanceWith`).
 */
export function siteRolesEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.siteRoles, instance)
}

/**
 * Whether the instance takes path publishes (`pathPublish`). Without it a server ignores `path`
 * and would replace the whole site with the folder, so clients refuse instead.
 */
export function pathPublishEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.pathPublish, instance)
}

/**
 * Whether the instance can be pulled from and published to on a base (`pull`). Without it a server
 * has no pull route, and would ignore `base` and replace the whole site, so clients refuse instead.
 */
export function pullEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.pull, instance)
}

/** A site with its owners and publishers, as GET and PATCH report them. */
export type SiteWithRoles = SiteWithAudience & {
  owners: SiteRoleMembers
  publishers: SiteRoleMembers
}

const noRoles = () =>
  new CliError('This Fling does not support site owners and publishers', {
    hint: 'Ask its operator to update it.',
  })

const withRoles = <T extends SiteWithAudience>(site: T): T & SiteWithRoles => {
  if (!site.owners) throw noRoles()
  return {
    ...site,
    owners: site.owners,
    publishers: site.publishers ?? { emails: [], groups: [] },
  }
}

/** The site with its owners and publishers; a server without site roles fails. */
export async function getRoles(
  client: ApiClient,
  name: string
): Promise<SiteDetail & SiteWithRoles> {
  return withRoles(await getSite(client, name))
}

/**
 * Change a site's owners or publishers (addresses and groups, as `editRoleInput`): PATCH the whole
 * new list. Returns the site with both lists.
 */
export async function setRoles(
  client: ApiClient,
  name: string,
  which: RoleList,
  change: AudienceChange
): Promise<SiteWithRoles> {
  const current = await getRoles(client, name)
  const site = await client.request('PATCH', sitePath(name), {
    schema: SiteWithAudienceSchema,
    body: { [which]: editRoleInput(current[which], change) },
  })
  return withRoles(site)
}

// --- Paths ---

/**
 * Whether the instance has Paths (`paths`): a site's top-level folders with their own versions,
 * rollback, owners and publishers. A stored copy from before the flag: no, so callers refresh it
 * first (`loadInstanceWith`).
 */
export function pathsEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.paths, instance)
}

const pathOf = (name: string, folder: string) =>
  `${sitePath(name)}/paths/${encodeURIComponent(folder)}`

/** GET …/paths: the site's Paths, by folder. */
export async function listPaths(client: ApiClient, name: string): Promise<SitePath[]> {
  const res = await client.request('GET', `${sitePath(name)}/paths`, { schema: PathListSchema })
  return res.paths
}

/** GET …/paths/:folder: the Path with its versions, newest first. */
export function getPath(client: ApiClient, name: string, folder: string): Promise<PathDetail> {
  return client.request('GET', pathOf(name, folder), { schema: PathDetailSchema })
}

/** POST …/paths/:folder/current: serve an earlier version of the Path. */
export function rollbackPath(
  client: ApiClient,
  name: string,
  folder: string,
  versionId: string
): Promise<SitePath> {
  return client.request('POST', `${pathOf(name, folder)}/current`, {
    schema: SitePathSchema,
    body: { versionId },
  })
}

/** PATCH …/paths/:folder: take the Path off the site (archived) or put it back. */
export function archivePath(
  client: ApiClient,
  name: string,
  folder: string,
  archived: boolean
): Promise<SitePath> {
  return client.request('PATCH', pathOf(name, folder), {
    schema: SitePathSchema,
    body: { archived },
  })
}

export async function deletePath(
  client: ApiClient,
  name: string,
  folder: string
): Promise<{ name: string; path: string; deleted: true }> {
  await client.request('DELETE', pathOf(name, folder))
  return { name, path: folder, deleted: true }
}

/** A Path with its owners and publishers, as those on the site see it. */
export type PathWithRoles = SitePath & { owners: SiteRoleMembers; publishers: SiteRoleMembers }

const pathWithRoles = <T extends SitePath>(path: T): T & PathWithRoles => {
  if (!path.owners) {
    throw new CliError(`You can't see who owns /${path.folder}/`, {
      hint: "Only those on the site see its Paths' owners and publishers.",
    })
  }
  return {
    ...path,
    owners: path.owners,
    publishers: path.publishers ?? { emails: [], groups: [] },
  }
}

/** The Path with its owners and publishers. */
export async function getPathRoles(
  client: ApiClient,
  name: string,
  folder: string
): Promise<PathDetail & PathWithRoles> {
  return pathWithRoles(await getPath(client, name, folder))
}

/** Change a Path's owners or publishers (as `setRoles` does a site's): PATCH the whole new list. */
export async function setPathRoles(
  client: ApiClient,
  name: string,
  folder: string,
  which: RoleList,
  change: AudienceChange
): Promise<PathWithRoles> {
  const current = await getPathRoles(client, name, folder)
  const path = await client.request('PATCH', pathOf(name, folder), {
    schema: SitePathSchema,
    body: { [which]: editRoleInput(current[which], change) },
  })
  return pathWithRoles(path)
}

export interface PathFiles extends VersionFiles {
  name: string
  /** the Path's folder */
  path: string
  url: string
  /** the version the Path serves */
  current: boolean
}

/** The files in a version of the Path (`versionId`, or the one it serves); paths in the folder. */
export async function pathVersionFiles(
  client: ApiClient,
  name: string,
  folder: string,
  versionId?: string
): Promise<PathFiles> {
  const path = await getPath(client, name, folder)
  const id = versionId ?? path.currentVersionId
  if (!id) throw new CliError(`/${path.folder}/ of ${name} has no published version yet`)
  const files = await client.request(
    'GET',
    `${sitePath(name)}/versions/${encodeURIComponent(id)}/files`,
    { schema: VersionFilesSchema, query: { path: path.folder } }
  )
  return {
    name,
    path: path.folder,
    url: path.url,
    current: id === path.currentVersionId,
    ...files,
  }
}

// --- groups ---

const groupPath = (slug: string) => `/api/groups/${encodeURIComponent(slug)}`

/**
 * Every group on the Fling, or (`mine`) the caller's own; by slug. With `members`, only the groups
 * whose members are exactly those addresses.
 */
export async function listGroups(
  client: ApiClient,
  opts: { mine?: boolean; members?: readonly string[] } = {}
): Promise<GroupSummary[]> {
  const res = await client.request('GET', '/api/groups', {
    schema: GroupListSchema,
    query: {
      mine: opts.mine ? 1 : undefined,
      members: opts.members ? splitEmails(opts.members).join(',') : undefined,
    },
  })
  return res.groups
}

export function getGroup(client: ApiClient, slug: string): Promise<GroupDetail> {
  return client.request('GET', groupPath(slug), { schema: GroupDetailSchema })
}

export function createGroup(client: ApiClient, input: CreateGroupRequest): Promise<GroupDetail> {
  return client.request('POST', '/api/groups', { schema: GroupDetailSchema, body: input })
}

/** Add people to a group the caller owns, then take people out. */
export function changeGroupMembers(
  client: ApiClient,
  slug: string,
  change: GroupMembersRequest
): Promise<GroupDetail> {
  return client.request('POST', `${groupPath(slug)}/members`, {
    schema: GroupDetailSchema,
    body: change,
  })
}

export function renameGroup(client: ApiClient, slug: string, name: string): Promise<GroupDetail> {
  return client.request('PATCH', groupPath(slug), { schema: GroupDetailSchema, body: { name } })
}

export async function deleteGroup(
  client: ApiClient,
  slug: string
): Promise<{ slug: string; deleted: true }> {
  await client.request('DELETE', groupPath(slug))
  return { slug, deleted: true }
}

/**
 * Whether the instance has groups, by its stored metadata: its `groups` capability, or — when the
 * stored copy predates the flag — yes, and the server decides. No instance at all: no.
 */
export function groupsEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.groups, instance)
}

export async function archiveSite(
  client: ApiClient,
  name: string,
  opts: { unarchive?: boolean } = {}
): Promise<Site> {
  const raw = await client.request(
    'POST',
    `${sitePath(name)}/${opts.unarchive ? 'unarchive' : 'archive'}`
  )
  return siteAfter(client, name, raw)
}

export async function deleteSite(
  client: ApiClient,
  name: string
): Promise<{ name: string; deleted: true }> {
  await client.request('DELETE', sitePath(name))
  return { name, deleted: true }
}

export type ShareResult =
  | { name: string; action: 'existing' | 'created' | 'refreshed'; shareUrl: string }
  | { name: string; action: 'revoked'; shareUrl: null }

/**
 * Share link management. Without flags: return the current link, or create one. `refresh` rotates
 * (the old link stops working); `revoke` removes it.
 */
export async function share(
  client: ApiClient,
  name: string,
  opts: { refresh?: boolean; revoke?: boolean } = {}
): Promise<ShareResult> {
  if (opts.revoke) {
    await client.request('DELETE', `${sitePath(name)}/share`)
    return { name, action: 'revoked', shareUrl: null }
  }
  let hadLink = false
  if (!opts.refresh) {
    const site = await getSite(client, name)
    if (site.shareUrl) return { name, action: 'existing', shareUrl: site.shareUrl }
  } else hadLink = true
  const res = await client.request('POST', `${sitePath(name)}/share`, {
    schema: ShareResponseSchema,
  })
  return { name, action: hadLink ? 'refreshed' : 'created', shareUrl: res.shareUrl }
}

// --- comments ---

/** GET …/comments — the site's comments (oldest first), optionally one page's. */
export function listComments(
  client: ApiClient,
  name: string,
  opts: { path?: string } = {}
): Promise<CommentList> {
  return client.request('GET', `${sitePath(name)}/comments`, {
    schema: CommentListSchema,
    query: { path: opts.path },
  })
}

/** Start a thread on a page, or reply to one. */
export function addComment(
  client: ApiClient,
  name: string,
  input: { body: string; path?: string; parentId?: string }
): Promise<Comment> {
  return client.request('POST', `${sitePath(name)}/comments`, {
    schema: CommentSchema,
    body: input,
  })
}

/** Change the text of a comment you wrote. */
export function editComment(
  client: ApiClient,
  name: string,
  id: string,
  body: string
): Promise<Comment> {
  return client.request('PATCH', `${sitePath(name)}/comments/${encodeURIComponent(id)}`, {
    schema: CommentSchema,
    body: { body },
  })
}

/** Resolve a thread, or reopen it. */
export function resolveComment(
  client: ApiClient,
  name: string,
  id: string,
  resolved: boolean
): Promise<Comment> {
  return client.request('PATCH', `${sitePath(name)}/comments/${encodeURIComponent(id)}`, {
    schema: CommentSchema,
    body: { resolved },
  })
}

/** Add your reaction to a comment (`on`), or take it back. */
export function reactToComment(
  client: ApiClient,
  name: string,
  id: string,
  emoji: string,
  on: boolean
): Promise<Comment> {
  const path = `${sitePath(name)}/comments/${encodeURIComponent(id)}/reactions/${encodeURIComponent(emoji)}`
  return client.request(on ? 'PUT' : 'DELETE', path, { schema: CommentSchema })
}

export async function deleteComment(
  client: ApiClient,
  name: string,
  id: string
): Promise<{ name: string; id: string; deleted: true }> {
  await client.request('DELETE', `${sitePath(name)}/comments/${encodeURIComponent(id)}`)
  return { name, id, deleted: true }
}

/** A site's suggested edits (or one Path's, with `path`) and what you may do with them. */
export function listSuggestions(
  client: ApiClient,
  name: string,
  opts: { path?: string } = {}
): Promise<SuggestionList> {
  return client.request('GET', `${sitePath(name)}/suggestions`, {
    schema: SuggestionListSchema,
    query: { path: opts.path },
  })
}

/** Drop a suggestion you made, or reject one as an owner or publisher of its page. */
export async function deleteSuggestion(client: ApiClient, name: string, id: string): Promise<void> {
  await client.request('DELETE', `${sitePath(name)}/suggestions/${encodeURIComponent(id)}`)
}

/**
 * Whether the instance has comments, by its stored metadata: its `comments` capability, or — when
 * the stored copy predates the flag (fetched by an older login) — yes, and the server decides.
 * No instance at all: no.
 */
export function commentsEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.comments, instance)
}

// --- notifications ---

/**
 * Whether the instance has notifications, by its stored metadata: its `notifications` capability,
 * or — when the stored copy predates the flag — yes, and the server decides (a 404 from it says
 * none). No instance at all: no.
 */
export function notificationsEnabled(
  instance: Pick<InstanceMetadata, 'capabilities'> | null | undefined
): boolean {
  return gateOn(GATES.notifications, instance)
}

/** A 404 from the notifications API: the instance has none (or predates them). */
async function notificationsCall<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    if (err instanceof CliApiError && err.status === 404) {
      throw new CliError(`${name} has no notifications`)
    }
    throw err
  }
}

/** GET /api/me/notifications: the events, the channels that are on, and the effective values. */
export function getNotifications(client: ApiClient, name = 'This Fling') {
  return notificationsCall(name, () =>
    client.request('GET', '/api/me/notifications', { schema: NotificationSettingsSchema })
  )
}

/** PUT /api/me/notifications: change `muted` and cells; returns the settings after. */
export function setNotifications(
  client: ApiClient,
  change: { muted?: boolean; cells?: readonly CellChange[] },
  name = 'This Fling'
): Promise<NotificationSettings> {
  return notificationsCall(name, () =>
    client.request('PUT', '/api/me/notifications', {
      schema: NotificationSettingsSchema,
      body: preferencesUpdateOf(change),
    })
  )
}

/** GET /api/me/notifications/sent: what was sent to the user in the last 30 days, newest first. */
export async function listSentNotifications(
  client: ApiClient,
  name = 'This Fling'
): Promise<SentNotification[]> {
  const res = await notificationsCall(name, () =>
    client.request('GET', '/api/me/notifications/sent', { schema: SentNotificationListSchema })
  )
  return res.sent
}
