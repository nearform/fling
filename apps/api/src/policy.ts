/**
 * Who may do what to a site: one pure function, `can(actor, action, site)`. Every route and MCP
 * tool that touches a site asks it (through `requireSite` in sites.ts); nothing else decides
 * access, and no key layout implies it. What is not about a site (the admins' actions, and what
 * an impersonating admin may not do to the user's account) is `canInstance`, at the end.
 *
 * Actors are resolved against the site into a set of roles (`rolesOf`), and may do what any of
 * them allows (one person can be an admin and a publisher, and then deploys and changes settings):
 * - `owner`: a signed-in member the site's owners name (`site.owners`), by email or through one of
 *   their groups. Owners are equal: whoever created the site (`site.email`) is an owner only while
 *   the owners name them.
 * - `publisher`: a signed-in member the site's publishers name (`site.publishers`), the same way.
 *   A guest is never an owner or a publisher, even through a group.
 * - `viewer`: a signed-in user in the site's audience (`site.audience`), by email or through one
 *   of their groups. The actor's `groups` are loaded (`actorOn` in sites.ts) only for a site
 *   whose owners or publishers name groups, or a restricted one whose audience does.
 * - `member`: any other signed-in user whose standing is `member` (auth/standing.ts: the email
 *   policy admits them, they are an admin, or they hold a member invitation).
 * - `guest`: any other signed-in user whose standing is `guest` (`guest` on the actor): someone
 *   from outside the email policy, invited to review what is shared with them. Standing is
 *   rechecked on every request, so whoever the API sees signed in is admitted now.
 * - `admin`, `admin-token`: an admin (ADMIN_EMAILS), through their browser session or through an
 *   API key or OAuth token (`admin` on the actor).
 * - `share`: whoever holds the site's current share link (`s--<token>`). A revoked or rotated
 *   token is `anonymous`.
 * - `anonymous`: nobody we know.
 * A user who holds none of owner, publisher, admin or viewer is a `member` or a `guest`.
 *
 * What a role may do depends on the site's access (`accessOf`): `public`, `private` (signed-in
 * members), or `restricted` (private and limited to its owners, publishers and viewers; with an
 * empty audience, its owners and publishers alone: the `only_me` access level). The audience is
 * kept while a site is public, and ignored.
 *
 * The edge enforces `site.view` on its own (it serves sites without calling the API), from the
 * visibility in the route table and, for a restricted site, a site pass the edge mints from the
 * API's say-so (`/auth/login` asks `can(…, 'site.view', …)` here): tests/policy.test.ts runs the
 * real site router against this table so the two cannot drift.
 *
 * Whoever can see a site signed in may pull it (`site.pull`): download its current version's
 * files, to change them and publish again if they may deploy, or to start from them.
 *
 * Owners publish, roll back, and change everything about the site: its access and settings, its
 * owners and publishers, its share link; they archive and delete it. Publishers publish and roll
 * back, and read the site and its versions, but get no share link and change nothing else (a
 * deploy that would change the site's access or settings needs those actions too: publication.ts).
 *
 * Admins administer every site: with any credential they open, read and review any site,
 * restricted ones included; from their browser session they also change it as an owner would
 * (access, settings, owners and publishers, archive, roll back, share link, delete, anyone's
 * comment), so a key or token that leaked cannot. Nobody but an owner or a publisher deploys: a
 * version is never published in someone else's name. Whatever an admin may do only because they
 * are one is audited (`byAdminOnly`, used by
 * `resolveSite` and the site-pass handoff in sites.ts). Notifications ask policy with an actor
 * that carries no `admin`, so admins hear only about what they would without it.
 *
 * Groups (a named list of people an audience can name) are `canGroup`: any signed-in user lists
 * them, sees their members and uses them in an audience; only the group's owner, who made it,
 * changes or deletes it.
 */
import type { CommentAuthor, SuggestLevel } from '@fling/shared'
import type { GroupRecord, SiteRecord } from './store/types.ts'

/** How an admin is signed in: their browser session, or an API key or OAuth token. */
export type AdminVia = 'session' | 'token'

export type Actor =
  /** `groups`: the ids of the user's groups, when policy needs them (`actorOn` in sites.ts) */
  /** `guest`: their standing is `guest` (auth/standing.ts) */
  /** `admin`: they are an admin, and how they are signed in (never while impersonating) */
  | {
      kind: 'user'
      email: string
      groups?: readonly string[]
      guest?: true
      admin?: AdminVia
      /** they are in another app's frame (auth/embed.ts): EMBED_ACTIONS at most */
      embed?: true
    }
  | { kind: 'share'; token: string }
  | { kind: 'anonymous' }

export type Role =
  | 'owner'
  | 'publisher'
  | 'admin'
  | 'admin-token'
  | 'viewer'
  | 'member'
  | 'guest'
  | 'share'
  | 'anonymous'

export const ROLES: readonly Role[] = [
  'owner',
  'publisher',
  'admin',
  'admin-token',
  'viewer',
  'member',
  'guest',
  'share',
  'anonymous',
]

/** What policy needs to know about a site. */
export type PolicySite = Pick<
  SiteRecord,
  'owners' | 'publishers' | 'visibility' | 'shareToken' | 'audience' | 'restricted' | 'suggest'
>

/**
 * Who may see a site: anyone, signed-in members, or (restricted) its owners, publishers and
 * audience.
 */
export type Access = 'public' | 'private' | 'restricted'

export const ACCESSES: readonly Access[] = ['public', 'private', 'restricted']

type AccessFields = Pick<SiteRecord, 'visibility' | 'audience' | 'restricted'>

/**
 * Whether the site, while private, is limited to its owner and audience. A record from before
 * access levels has no `restricted`: it is, exactly when its audience names someone.
 */
export const restrictsToAudience = (site: Omit<AccessFields, 'visibility'>): boolean =>
  site.restricted ?? site.audience.emails.length + site.audience.groups.length > 0

/**
 * Private and restricted: only its owners and publishers and the people in its audience (if any)
 * see the site.
 */
export const isRestricted = (site: AccessFields): boolean =>
  site.visibility === 'private' && restrictsToAudience(site)

export const accessOf = (site: AccessFields): Access =>
  site.visibility === 'public' ? 'public' : isRestricted(site) ? 'restricted' : 'private'

/**
 * Every action on a site. API routes and MCP tools map onto them:
 *
 *   site.view        open the served site (edge; `/auth/login` refreshes the cookie for it, and
 *                    hands a restricted site's viewers a site pass)
 *   site.read        GET /api/sites/:name (its audience, owners and publishers included),
 *                    fling_info, fling_check_name "yours"
 *   version.list     the versions in GET /api/sites/:name and fling_info
 *   version.read     GET …/versions/:id/files, fling_files; with site.pull, pulling a version
 *                    other than the current one (viewers never saw those)
 *   site.pull        GET …/pull, fling_read_files, `fling pull`: download the current version's
 *                    files to change and publish again (pull.ts). Anyone signed in who can see the
 *                    site; share-link holders can't, as the API needs a sign-in
 *   site.deploy      POST …/deploys, …/finalize, fling_publish, fling_upload_*; also what makes a
 *                    claimed name "yours" rather than "taken"
 *   site.rollback    POST …/current, fling_rollback
 *   site.settings    PATCH { spa }; a deploy that changes `spa`
 *   site.visibility  PATCH { visibility }, fling_set_visibility; with site.audience, PATCH
 *                    { access } and fling_set_access (a new site's `access` is its creator's); a
 *                    deploy that changes `visibility` or a never-live site's `access`
 *   site.audience    PATCH { audience }, fling_set_audience
 *   site.owners      PATCH { owners }
 *   site.publishers  PATCH { publishers }
 *   site.archive     POST …/archive, …/unarchive, fling_archive
 *   site.delete      DELETE /api/sites/:name, fling_delete
 *   site.keep        PUT …/keep, fling_keep, `fling keep`: exempt the site from the archive policy
 *                    (archive-policy.ts), or stop exempting it
 *   site.thumbnail   PUT …/thumbnail: the home page's thumbnail, taken by the browser of an owner
 *                    or publisher who opens the site page (reading it is site.view)
 *   share.read       fling_share returning the existing link
 *   share.create     POST …/share (create or rotate), fling_share (refresh)
 *   share.revoke     DELETE …/share, fling_share (revoke)
 *   comment.read        GET …/comments, fling_comments_list (and the review page); POST …/live,
 *                       a ticket into the site's live room (live.ts)
 *   comment.create      POST …/comments, fling_comment_add (a thread or a reply)
 *   comment.resolve     PATCH …/comments/:id { resolved }, fling_comment_resolve (any thread)
 *   comment.edit.own    PATCH …/comments/:id { body }, fling_comment_edit: change the text of a
 *                       comment the actor wrote (`canEditComment`); nobody edits anyone else's.
 *                       PATCH …/comments/:id { anchor }: move or resize the pin of a thread the
 *                       actor wrote, under the same rule
 *   comment.react       PUT, DELETE …/comments/:id/reactions/:emoji, fling_comment_react: add
 *                       or take back one's own reaction to a comment
 *   comment.delete      DELETE …/comments/:id, fling_comment_delete: anyone's comment
 *   comment.delete.own  the same, for a comment the actor wrote (`canDeleteComment`)
 *   response.read.all   see everyone's responses to a form whose visibility is `own`
 *                       (`canSeeResponse`): GET …/comments, GET …/responses and their MCP tools.
 *                       Without it, a reviewer sees only their own responses to such a form
 *   site.secrets        GET, PUT, DELETE …/secrets: list the site secrets (by name, never a
 *                       value), set and remove them. Owners and publishers: whoever can deploy
 *                       a server can read a secret through it anyway. Not a Path's publishers
 *   site.logs           GET …/logs: the site server's log. Owners, publishers, and admins from
 *                       their browser session
 *   site.server         PUT /api/admin/sites/:name/server: stop or start the site's server, and
 *                       its limits. Admins only, from their browser session (audited)
 *   data.read           GET …/data…, fling_data, `fling data`: the site's data and files as its
 *                       server keeps them (servers/data-api.ts): the summary, documents, files,
 *                       download links, the export. Owners, and admins with any credential
 *                       (audited, as reading someone else's data). Publishers who aren't owners
 *                       deploy code that uses the data, but don't read it
 *   data.write          PUT, DELETE …/data…, the import: change or delete documents and files, or
 *                       everything. Owners, and admins from their browser session (audited)
 *   site.suggestions    PATCH { suggest }: who can suggest edits (suggest.ts in @fling/shared).
 *                       Owners, and admins from their browser session (audited)
 *   site.webhooks       GET, POST …/webhooks, PATCH, DELETE …/webhooks/:id, …/test, …/deliveries,
 *                       …/rotate, …/secret: the site's webhooks (webhooks/). Owners, and admins
 *                       from their browser session (audited). Revealing a secret is the owners'
 *                       alone, and rotating or revealing one needs a browser session whoever asks
 *                       (webhooks/index.ts), so no API key, CLI or MCP token ever reads one
 *   site.suggest        suggest edits to the site's pages (suggestions.ts), and change or drop
 *                       one's own. Depends on the site's setting (`suggest`, `canSuggest`): `off`
 *                       (the default) lets nobody, its owners included; otherwise its owners and
 *                       publishers, and of everyone else signed in who can open it, `everyone`
 *                       lets all and `people` those it names, by address or through a group.
 *                       Never a guest, a share-link holder or anyone signed out. An admin is no
 *                       exception: they suggest where the setting would let them as anyone
 *   suggestion.take     take suggestions in (a publish that carries them) or reject them: the
 *                       owners and publishers, whatever the setting, so what was suggested before
 *                       it was turned off can still be dealt with. Not admins: like `site.deploy`,
 *                       taking a suggestion in publishes, and nobody publishes in someone else's
 *                       name; rejecting one goes with taking it in, the author's call
 *
 * Comments are the conversation around a site, so everyone who can see a site by signing in
 * takes part: owners, publishers and members (on a restricted site, only its owners, publishers
 * and viewers) read, write, react and resolve (resolving is reversible, and review threads are
 * closed by whoever addressed them), edit and delete what they wrote; only owners delete anyone's. Guests take part where they are viewers, and on public
 * sites; a private site that isn't restricted is the members', so a guest gets nothing there,
 * not even `site.view`.
 * Admins take part in every site's comments, and from their browser session delete anyone's.
 * Share-link holders get nothing yet. Guest commenting (a name, kept in a signed per-site
 * cookie, as a `{ kind: 'guest' }` author) will turn on `comment.read` and `comment.create`
 * for `share`, and `comment.edit.own` and `comment.delete.own` once a guest can be recognised
 * again.
 */
export const ACTIONS = [
  'site.view',
  'site.read',
  'version.list',
  'version.read',
  'site.pull',
  'site.deploy',
  'site.rollback',
  'site.settings',
  'site.visibility',
  'site.audience',
  'site.owners',
  'site.publishers',
  'site.archive',
  'site.delete',
  'site.keep',
  'site.thumbnail',
  'site.metrics.read',
  'share.read',
  'share.create',
  'share.revoke',
  'comment.read',
  'comment.create',
  'comment.resolve',
  'comment.edit.own',
  'comment.react',
  'comment.delete',
  'comment.delete.own',
  'response.read.all',
  'site.secrets',
  'site.logs',
  'site.server',
  'data.read',
  'data.write',
  'site.suggestions',
  'site.webhooks',
  'site.suggest',
  'suggestion.take',
] as const

export type Action = (typeof ACTIONS)[number]

const isAdmin = (role: Role) => role === 'admin' || role === 'admin-token'
/** An owner, or an admin with any credential: what only owners otherwise read. */
const ownerOrAdmin = (role: Role) => role === 'owner' || isAdmin(role)
/** An owner, a publisher, or an admin with any credential: reading the site and its versions. */
const onTheSite = (role: Role) => role === 'owner' || role === 'publisher' || isAdmin(role)
/** An owner, or an admin in their browser session: changing the site. */
const ownerOrAdminSession = (role: Role) => role === 'owner' || role === 'admin'
/**
 * Signed in and able to see the site: its owners and publishers, any admin and its viewers, on a
 * site that isn't restricted any member, and on a public one any guest.
 */
const signedIn = (role: Role, access: Access) =>
  role === 'owner' ||
  role === 'publisher' ||
  isAdmin(role) ||
  role === 'viewer' ||
  (role === 'member' && access !== 'restricted') ||
  (role === 'guest' && access === 'public')

/**
 * What a rule may read beyond the role and the access: who can suggest edits (`level`, absent
 * `off`), and whether the actor is a guest or is named by the setting. Only `site.suggest` reads it.
 */
interface RuleFacts {
  suggest: SuggestLevel
  guest: boolean
  namedToSuggest: boolean
}

/**
 * `site.suggest` for one of the actor's roles: never with the setting off or for a guest; always
 * for an owner or a publisher; else signed in and able to see the site, and let in by the level.
 */
function canSuggest(role: Role, access: Access, facts: RuleFacts): boolean {
  if (facts.suggest === 'off' || facts.guest) return false
  if (role === 'owner' || role === 'publisher') return true
  if (!signedIn(role, access)) return false
  return facts.suggest === 'everyone' || facts.namedToSuggest
}

const RULES: Record<Action, (role: Role, access: Access, facts: RuleFacts) => boolean> = {
  // Public: anyone. Private: any signed-in user, or anyone with the share link. Restricted: its
  // owners, publishers and viewers, or anyone with the share link.
  'site.view': (role, access) => access === 'public' || role === 'share' || signedIn(role, access),
  'site.read': onTheSite,
  // A site's views and pushes (views.ts): what its owners and publishers see, never its viewers.
  'site.metrics.read': onTheSite,
  'version.list': onTheSite,
  'version.read': onTheSite,
  'site.pull': signedIn,
  'site.deploy': role => role === 'owner' || role === 'publisher',
  'site.rollback': role => role === 'publisher' || ownerOrAdminSession(role),
  'site.settings': ownerOrAdminSession,
  'site.visibility': ownerOrAdminSession,
  'site.audience': ownerOrAdminSession,
  'site.owners': ownerOrAdminSession,
  'site.publishers': ownerOrAdminSession,
  'site.archive': ownerOrAdminSession,
  'site.delete': ownerOrAdminSession,
  'site.keep': ownerOrAdminSession,
  'site.thumbnail': role => role === 'publisher' || ownerOrAdminSession(role),
  'share.read': ownerOrAdmin,
  'share.create': ownerOrAdminSession,
  'share.revoke': ownerOrAdminSession,
  'comment.read': signedIn,
  'comment.create': signedIn,
  'comment.resolve': signedIn,
  'comment.edit.own': signedIn,
  'comment.react': signedIn,
  'comment.delete': ownerOrAdminSession,
  'comment.delete.own': signedIn,
  'response.read.all': ownerOrAdmin,
  'site.secrets': role => role === 'owner' || role === 'publisher',
  'site.logs': role => role === 'owner' || role === 'publisher' || role === 'admin',
  'site.server': role => role === 'admin',
  'data.read': ownerOrAdmin,
  'data.write': ownerOrAdminSession,
  'site.suggestions': ownerOrAdminSession,
  'site.webhooks': ownerOrAdminSession,
  'site.suggest': canSuggest,
  'suggestion.take': role => role === 'owner' || role === 'publisher',
}

/** Whether a list of people and groups names the user, by address or through one of `groups`. */
const names = (
  list: { emails: readonly string[]; groups: readonly string[] },
  email: string,
  groups: readonly string[]
) => list.emails.includes(email) || list.groups.some(g => groups.includes(g))

/**
 * The actor's roles on this site, the strongest first: owner, publisher, admin (or admin-token),
 * viewer; a user who holds none of them is a member or a guest.
 */
export function rolesOf(actor: Actor, site: PolicySite): Role[] {
  switch (actor.kind) {
    case 'user': {
      const groups = actor.groups ?? []
      const roles: Role[] = []
      if (!actor.guest) {
        if (names(site.owners, actor.email, groups)) roles.push('owner')
        else if (names(site.publishers, actor.email, groups)) roles.push('publisher')
      }
      if (actor.admin) roles.push(actor.admin === 'session' ? 'admin' : 'admin-token')
      if (names(site.audience, actor.email, groups)) roles.push('viewer')
      if (roles.length === 0) roles.push(actor.guest ? 'guest' : 'member')
      return roles
    }
    case 'share':
      return [site.shareToken !== null && actor.token === site.shareToken ? 'share' : 'anonymous']
    case 'anonymous':
      return ['anonymous']
  }
}

/** The actor's strongest role on this site (`rolesOf`). */
export const roleOf = (actor: Actor, site: PolicySite): Role => rolesOf(actor, site)[0] as Role

/**
 * What policy asks about a Path (PathRecord): the site, as far as access goes (who sees it), with
 * the Path's own owners and publishers, where the site's owners are owners too. So publishing to a
 * Path, rolling it back, changing its owners or deleting it are the site actions asked of this,
 * and the site's publishers do none of them to a Path that isn't theirs. Making a new Path is
 * `site.deploy` on the site itself.
 */
export function pathPolicySite<S extends PolicySite>(
  site: S,
  path: Pick<SiteRecord, 'owners' | 'publishers'>
): S {
  return {
    ...site,
    owners: {
      emails: [...site.owners.emails, ...path.owners.emails],
      groups: [...site.owners.groups, ...path.owners.groups],
    },
    publishers: path.publishers,
  }
}

/**
 * All a user may do in another app's frame (auth/embed.ts), and then only what their roles allow:
 * see the site and take part in its review. Never manage or publish it, nor take suggestions in.
 */
export const EMBED_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  'site.view',
  'comment.read',
  'comment.create',
  'comment.resolve',
  'comment.edit.own',
  'comment.react',
  'comment.delete.own',
  'response.read.all',
  'site.suggest',
])

export function can(actor: Actor, action: Action, site: PolicySite): boolean {
  if (actor.kind === 'user' && actor.embed && !EMBED_ACTIONS.has(action)) return false
  const access = accessOf(site)
  const facts = factsOf(actor, site)
  return rolesOf(actor, site).some(role => RULES[action](role, access, facts))
}

function factsOf(actor: Actor, site: PolicySite): RuleFacts {
  const suggest = site.suggest ?? { level: 'off', emails: [], groups: [] }
  const user = actor.kind === 'user' ? actor : undefined
  return {
    suggest: suggest.level,
    guest: user?.guest === true,
    namedToSuggest:
      user !== undefined &&
      suggest.level === 'people' &&
      names(suggest, user.email, user.groups ?? []),
  }
}

/**
 * The actions that change a site (or its comments): an admin does them to another user's site
 * only from their browser session, and `resolveSite` audits each one. The rest only read.
 */
export const SITE_CHANGES: ReadonlySet<Action> = new Set<Action>([
  'site.deploy',
  'site.rollback',
  'site.settings',
  'site.visibility',
  'site.audience',
  'site.owners',
  'site.publishers',
  'site.archive',
  'site.delete',
  'site.keep',
  'site.thumbnail',
  'share.create',
  'share.revoke',
  'comment.delete',
  'data.write',
  'site.suggestions',
  'site.webhooks',
  'suggestion.take',
  // Not changes, but what only a browser session may do: reading a site's logs as an admin,
  // audited like one. Admins never get a site's secrets.
  'site.secrets',
  'site.logs',
])

/**
 * True when the actor may do `action` to the site only because they are an admin: what is audited.
 */
export function byAdminOnly(actor: Actor, action: Action, site: PolicySite): boolean {
  if (actor.kind !== 'user' || !actor.admin) return false
  const { admin: _admin, ...plain } = actor
  return can(actor, action, site) && !can(plain, action, site)
}

/**
 * A signed-in user as an actor; a request's user carries `guest` when their standing is,
 * `admin` when they are one and `embed` in another app's frame.
 */
export const userActor = (user: {
  email: string
  guest?: true
  admin?: AdminVia
  embed?: true
}): Extract<Actor, { kind: 'user' }> => ({
  kind: 'user',
  email: user.email,
  ...(user.guest ? { guest: true as const } : {}),
  ...(user.admin ? { admin: user.admin } : {}),
  ...(user.embed ? { embed: true as const } : {}),
})

/** Whether the actor wrote a comment. Guests can't be recognised yet (no guest identity). */
export function isAuthor(actor: Actor, author: CommentAuthor): boolean {
  return actor.kind === 'user' && author.kind === 'user' && author.email === actor.email
}

/** May the actor delete this comment: anyone's (`comment.delete`), or their own. */
export function canDeleteComment(
  actor: Actor,
  site: PolicySite,
  comment: { author: CommentAuthor }
): boolean {
  return (
    can(actor, 'comment.delete', site) ||
    (isAuthor(actor, comment.author) && can(actor, 'comment.delete.own', site))
  )
}

/**
 * May the actor change this comment's text or move its pin: only its author (`comment.edit.own`),
 * so words are never put in someone else's mouth, admins included.
 */
export function canEditComment(
  actor: Actor,
  site: PolicySite,
  comment: { author: CommentAuthor }
): boolean {
  return isAuthor(actor, comment.author) && can(actor, 'comment.edit.own', site)
}

/**
 * May the actor see this comment as far as forms go: anything but a response to an `own` form
 * (`ownForm`) is for every reader; such a response only for its author and those with
 * `response.read.all`.
 */
export function canSeeResponse(
  actor: Actor,
  site: PolicySite,
  comment: { author: CommentAuthor; response?: unknown },
  ownForm: boolean
): boolean {
  if (comment.response === undefined || !ownForm) return true
  return isAuthor(actor, comment.author) || can(actor, 'response.read.all', site)
}

// --- groups ---

/**
 * Every action on a group. Groups are not secret: every member of the instance may know them, so
 * a refusal is a 403, not a 404.
 *
 *   group.read    GET /api/groups[?members=…], GET /api/groups/:slug (members included),
 *                 fling_groups, fling_group_show; naming the group in a site's audience
 *   group.manage  PATCH /api/groups/:slug { name }, POST …/members, fling_group_rename,
 *                 fling_group_members
 *   group.delete  DELETE /api/groups/:slug, fling_group_delete
 *
 * Making a group needs a signed-in user who isn't a guest (`account.group.create`; its maker
 * becomes the owner), and listing them `account.groups.read`. A guest may be a member of groups
 * but reads none: an audience naming one is all they see of it. There are no co-managers, and
 * admins get no rights over groups: they act on one only by impersonating its owner. The one
 * exception is a reserved group, one whose slug `SERVERS` names (being in it lets people publish
 * site servers): only an admin, owner or not, deletes it, and only an admin makes one
 * (`admin.groups.reserved`), so no member can claim the slug for themselves.
 */
export const GROUP_ACTIONS = ['group.read', 'group.manage', 'group.delete'] as const

export type GroupAction = (typeof GROUP_ACTIONS)[number]

/** What policy needs to know about a group. */
export type PolicyGroup = Pick<GroupRecord, 'owner'> & {
  /** its slug is one `SERVERS` names (`groups:<slug>`) */
  reserved?: boolean
}

export function canGroup(actor: Actor, action: GroupAction, group: PolicyGroup): boolean {
  if (actor.kind !== 'user' || actor.guest) return false
  if (action === 'group.delete' && group.reserved) return actor.admin !== undefined
  return action === 'group.read' || actor.email === group.owner
}

// --- the instance: admins, and what an impersonating admin may not do ---

/**
 * Who is asking, for actions that are about the instance or the caller's own account rather than
 * a site. `email` is the effective user: while an admin impersonates someone, it is that someone,
 * and `impersonator` is the admin.
 */
export interface Principal {
  email: string
  /** the effective user is in ADMIN_EMAILS (never true while impersonating: admins can't be) */
  admin: boolean
  /** how the request authenticated */
  via: 'session' | 'api_key' | 'oauth' | 'embed'
  /** the admin acting as `email` (a browser session only) */
  impersonator?: string
  /** the effective user's standing is `guest` (auth/standing.ts; never an admin) */
  guest: boolean
}

/**
 * - `admin`: an admin in their own browser session.
 * - `admin-token`: an admin through an API key or OAuth token (the CLI, MCP).
 * - `impersonating`: an admin acting as another user (always a browser session). Acting as a
 *   guest, they are held to the guest's rules as well.
 * - `guest`: a user whose standing is `guest`.
 * - `user`: anyone else.
 */
export type PrincipalRole = 'admin' | 'admin-token' | 'impersonating' | 'guest' | 'user'

export const PRINCIPAL_ROLES: readonly PrincipalRole[] = [
  'admin',
  'admin-token',
  'impersonating',
  'guest',
  'user',
]

/**
 * Actions on the instance and on the caller's own account:
 *
 *   admin.users.list         GET /api/admin/users
 *   admin.sites.list         GET /api/admin/sites: every site's listing (the site directory)
 *   admin.audit.read         GET /api/admin/audit
 *   admin.mail.read          GET /api/admin/mail: the mail settings and the sending health
 *   admin.mail.test          POST /api/admin/mail/test: send a test email (browser session only)
 *   admin.settings.read      GET /api/admin/settings: the configuration, secrets by name only
 *   admin.impersonate        POST /api/admin/impersonate (then `impersonationRefusal` on the target)
 *   admin.impersonate.stop   POST /api/admin/impersonate/stop
 *   admin.invitations.read   GET /api/admin/invitations: the invitation directory
 *   admin.invitations.manage POST /api/admin/invitations (invite an address as a member) and
 *                            DELETE /api/admin/invitations/:email (revoke): browser session only,
 *                            an invitation lets someone in
 *   admin.access.end         POST /api/admin/users/:email/end-access: deny someone and end their
 *                            sessions, API keys and app connections, and …/restore-access: lift
 *                            the deny; browser session only, a leaked key or token must not be
 *                            able to lock people out or let them back in
 *   account.site.create      claim a new site name (a first deploy: publication.ts)
 *   account.group.create     POST /api/groups, fling_group_create
 *   account.groups.read      GET /api/groups[/:slug], fling_groups, fling_group_show
 *   admin.groups.reserved    POST /api/groups, fling_group_create, for a slug `SERVERS` names
 *                            (`groups:<slug>`): an admin, with any credential
 *   account.invite           invite an outside address as a guest by naming it in an audience or
 *                            a group
 *   account.key.create       GET /auth/cli: mint an API key (`fling login`)
 *   account.oauth.approve    /oauth/authorize and /api/oauth/requests/…: approve (or deny) an app
 *   account.revoke           DELETE /api/keys/:id, /api/connections/:id
 *   account.notifications.change  PUT /api/me/notifications (and fling_notifications_set)
 *   account.notifications.sent    GET /api/me/notifications/sent: the mail sent to them
 *   server.publish           make a version with a site server live (publication.ts), as far as
 *                            the user's standing goes; `SERVERS` narrows it (`canPublishServer`)
 *   admin.viewers.resolve    POST /api/admin/sites/:name/viewers/resolve: who a viewer id is
 *                            (audited as `viewer.resolved`)
 *   admin.deleted.read       GET /api/admin/deleted: the deleted sites and Paths kept (deletion.ts)
 *   admin.deleted.restore    POST /api/admin/deleted/:siteId/restore and …/paths/:pathId/restore:
 *                            browser session only, a restore puts back what someone took down
 *   admin.deleted.purge      DELETE /api/admin/deleted/:siteId and …/paths/:pathId: delete what
 *                            was kept for good; browser session only, it can't be undone
 *   admin.archive.read       GET /api/admin/archive-policy: the archive policy's settings, switch,
 *                            preview and recent actions (archive-policy.ts)
 *   admin.archive.write      PUT /api/admin/archive-policy: turn it live or back to dry run;
 *                            browser session only, going live archives and deletes sites
 *
 * Admins see every site's listing (`admin.sites.list`: its name, owner, dates, state and access
 * level), and administer the sites themselves through `can` (the `admin` and `admin-token`
 * roles, above). An impersonating admin is the user, with the user's rights. Impersonation is for seeing and
 * doing what the user sees and does with their sites, never for creating anything that outlives
 * it in their name: no API keys, no app approvals, no other impersonation; and not for undoing
 * what they set up either (revoking their keys or apps), nor changing what they hear about
 * (preferences are their consent), nor reading the mail sent to them (admins never read other
 * people's mail). Starting one needs the admin's browser session: a key or token that leaked must
 * not be able to become someone else. Nor may an impersonating admin invite anyone: an invitation
 * outlives the session.
 *
 * Guests review what is shared with them and nothing else: they create no sites or groups, list
 * no groups, invite no one, and hold no API keys or app connections (none that outlive what was
 * shared with them). They keep their own account's settings.
 */
export const INSTANCE_ACTIONS = [
  'admin.users.list',
  'admin.sites.list',
  'admin.audit.read',
  'admin.mail.read',
  'admin.mail.test',
  'admin.settings.read',
  'admin.impersonate',
  'admin.impersonate.stop',
  'admin.invitations.read',
  'admin.invitations.manage',
  'admin.access.end',
  'admin.routes.read',
  'admin.routes.write',
  'admin.usage.read',
  'admin.usage.write',
  'account.site.create',
  'account.group.create',
  'account.groups.read',
  'admin.groups.reserved',
  'account.invite',
  'account.key.create',
  'account.oauth.approve',
  'account.revoke',
  'account.notifications.change',
  'account.notifications.sent',
  'server.publish',
  'admin.viewers.resolve',
  'admin.deleted.read',
  'admin.deleted.restore',
  'admin.deleted.purge',
  'admin.archive.read',
  'admin.archive.write',
] as const

export type InstanceAction = (typeof INSTANCE_ACTIONS)[number]

const isAdminRole = (role: PrincipalRole) => role === 'admin' || role === 'admin-token'
const notImpersonating = (role: PrincipalRole) => role !== 'impersonating'
const notGuest = (role: PrincipalRole) => role !== 'guest'
/** Their own, not a guest's: no impersonating, no guests. */
const ownMember = (role: PrincipalRole) => notImpersonating(role) && notGuest(role)

const INSTANCE_RULES: Record<InstanceAction, (role: PrincipalRole) => boolean> = {
  'admin.users.list': isAdminRole,
  'admin.sites.list': isAdminRole,
  'admin.audit.read': isAdminRole,
  'admin.mail.read': isAdminRole,
  // Sending is never automatic: a leaked key or token must not be able to send mail.
  'admin.mail.test': role => role === 'admin',
  'admin.settings.read': isAdminRole,
  'admin.impersonate': role => role === 'admin',
  'admin.impersonate.stop': role => role === 'impersonating',
  'admin.invitations.read': isAdminRole,
  'admin.invitations.manage': role => role === 'admin',
  'admin.access.end': role => role === 'admin',
  'admin.routes.read': isAdminRole,
  'admin.usage.read': isAdminRole,
  // Choosing the format rewrites every site's routes: a browser session's admin only.
  'admin.routes.write': role => role === 'admin',
  // Turning view counting on or off reaches every site: a browser session's admin only.
  'admin.usage.write': role => role === 'admin',
  'account.site.create': notGuest,
  'account.group.create': notGuest,
  'account.groups.read': notGuest,
  // A group SERVERS names lets its members publish site servers: only an admin makes one.
  'admin.groups.reserved': isAdminRole,
  'account.invite': ownMember,
  'account.key.create': ownMember,
  'account.oauth.approve': ownMember,
  'account.revoke': notImpersonating,
  'account.notifications.change': notImpersonating,
  'account.notifications.sent': notImpersonating,
  'server.publish': notGuest,
  'admin.viewers.resolve': isAdminRole,
  'admin.deleted.read': isAdminRole,
  // A leaked key or token must not be able to put back what someone took down.
  'admin.deleted.restore': role => role === 'admin',
  // Nor delete for good what an admin could still put back.
  'admin.deleted.purge': role => role === 'admin',
  'admin.archive.read': isAdminRole,
  // Going live archives and deletes people's sites: a leaked key or token must not start it.
  'admin.archive.write': role => role === 'admin',
}

export function principalRole(p: Principal): PrincipalRole {
  if (p.impersonator !== undefined) return 'impersonating'
  if (p.admin) return p.via === 'session' ? 'admin' : 'admin-token'
  return p.guest ? 'guest' : 'user'
}

export function canInstance(p: Principal, action: InstanceAction): boolean {
  // Another app's frame shows sites and their reviews, nothing of the account or the instance.
  if (p.via === 'embed') return false
  const rule = INSTANCE_RULES[action]
  const role = principalRole(p)
  // An admin acting as a guest may do only what both may.
  return rule(role) && (role !== 'impersonating' || !p.guest || rule('guest'))
}

/** Who the instance lets publish a site server (`SERVERS`, config.ts). */
export type ServersSetting =
  | { kind: 'off' }
  | { kind: 'admins' }
  | { kind: 'members' }
  | { kind: 'groups'; slugs: string[] }

/**
 * May this principal make a version with a site server live: `server.publish`, and the instance's
 * `SERVERS` names them: `admins` (an admin, by their email: an admin acting through a token
 * publishes as one too), `members` (anyone who isn't a guest), or `groups:<slug>,…` (a member of
 * one of them; `groups` are the slugs of the groups the user is in). `off`: nobody.
 */
export function canPublishServer(
  p: Principal,
  setting: ServersSetting,
  groups: readonly string[]
): boolean {
  if (!canInstance(p, 'server.publish')) return false
  switch (setting.kind) {
    case 'off':
      return false
    case 'admins':
      return p.admin
    case 'members':
      return true
    case 'groups':
      return setting.slugs.some(s => groups.includes(s))
  }
}

export type ImpersonationRefusal = 'no_such_user' | 'self' | 'admin'

/**
 * Whom an admin (`admin.impersonate`) may not become: someone who isn't a user, themselves, or
 * another admin (whose session would be an admin's again). null: allowed.
 */
export function impersonationRefusal(
  p: Principal,
  target: { email: string; admin: boolean } | null
): ImpersonationRefusal | null {
  if (!target) return 'no_such_user'
  if (target.email === p.email) return 'self'
  if (target.admin) return 'admin'
  return null
}
