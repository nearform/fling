/**
 * Groups: named lists of people that a site's audience can name (the `groups` capability). Any
 * signed-in user but a guest makes one and becomes its owner (`account.group.create`, checked by
 * the routes and the MCP server); policy.ts (`canGroup`) decides the rest: every member of the
 * instance lists groups, sees their members and uses them in an audience, and only the owner
 * renames one, changes its members or deletes it. Guests may be members, and read none. The groups
 * `SERVERS` names (`reservedSlugs`) are an admin's to make and delete: their members publish site
 * servers. Renaming changes a group's name, never its slug.
 *
 * Groups are not secret, so an unknown slug is a 404 and a refusal a 403. Members are addresses the
 * instance would let sign in, or outside ones the owner invites as guests by adding them
 * (`checkAddresses` and `inviteGuests`, invitations.ts, as for audiences), at most
 * GROUP_MEMBERS_MAX. Clients
 * name a group by slug; audiences store its id, so deleting a group first takes it out of the
 * audiences that name it (`dropGroup` in sites.ts), except where it is the only entry: there it
 * stays, matching nobody, so the site stays restricted to its owner.
 */
import {
  type CreateGroupRequest,
  CreateGroupRequestSchema,
  GROUP_MEMBERS_MAX,
  type GroupDetail,
  type GroupMembersRequest,
  GroupMembersRequestSchema,
  type GroupSummary,
  isValidGroupSlug,
} from '@fling/shared'
import { checkAddresses, guestsAmong, inviteGuests, inviterOf } from './invitations.ts'
import { badRequest, conflict, forbidden, notFound } from './lib/errors.ts'
import { newId } from './lib/ids.ts'
import { actingOf, notifyMembersAdded } from './notifications/notify.ts'
import {
  canGroup,
  canInstance,
  type GroupAction,
  type PolicyGroup,
  type Principal,
  userActor,
} from './policy.ts'
import { renewLiveToken } from './servers/index.ts'
import { dropGroup, writeSite } from './sites.ts'
import type { GroupRecord, User } from './store/types.ts'
import type { Deps } from './types.ts'

const summaryOf = (g: GroupRecord): GroupSummary => ({
  slug: g.slug,
  name: g.name,
  owner: g.owner,
  size: g.size,
  createdAt: g.createdAt,
  updatedAt: g.updatedAt,
})

/**
 * The slugs `SERVERS` names (`groups:<slug>,…`): being in one of these groups lets people publish
 * site servers, so only an admin makes or deletes one (`admin.groups.reserved`, `canGroup`). A
 * group that already holds such a slug keeps working.
 */
export function reservedSlugs(deps: Deps): readonly string[] {
  const setting = deps.config.servers.publish
  return setting.kind === 'groups' ? setting.slugs : []
}

/** The group as policy sees it: its owner, and whether `SERVERS` names its slug. */
const asPolicyGroup = (deps: Deps, group: GroupRecord): PolicyGroup => ({
  owner: group.owner,
  ...(reservedSlugs(deps).includes(group.slug) ? { reserved: true } : {}),
})

const reservedMessage = (slug: string) =>
  `The group "${slug}" is the one whose members may publish site servers here (SERVERS): only an admin makes or deletes it`

const REFUSALS: Record<Exclude<GroupAction, 'group.read'>, string> = {
  'group.manage': 'Only its owner can change the group',
  'group.delete': 'Only its owner can delete the group',
}

/** The group with this slug, if the user may do `action` to it: else 404 (none) or 403. */
export async function requireGroup(
  deps: Deps,
  user: User,
  slug: string,
  action: GroupAction
): Promise<GroupRecord> {
  const group = isValidGroupSlug(slug) ? await deps.store.findGroup(slug) : null
  if (!group) throw notFound(`No group named "${slug}"`)
  const policyGroup = asPolicyGroup(deps, group)
  if (!canGroup(userActor(user), action, policyGroup)) {
    if (action === 'group.delete' && policyGroup.reserved) {
      throw forbidden(reservedMessage(group.slug), 'group_reserved')
    }
    throw forbidden(`${REFUSALS[action as keyof typeof REFUSALS]} (${group.owner})`)
  }
  return group
}

/**
 * GET /api/groups — every group on the instance, or (`mine`) the user's own; by slug. With
 * `members`, only the groups whose members are exactly those people (`groupsWithMembers`).
 */
export async function listGroups(
  deps: Deps,
  user: User,
  opts: { mine?: boolean; members?: readonly string[] } = {}
): Promise<GroupSummary[]> {
  const groups = opts.members
    ? (await groupsWithMembers(deps, opts.members)).filter(
        g => !opts.mine || g.owner === user.email
      )
    : opts.mine
      ? await deps.store.listOwnedGroups(user.email)
      : await deps.store.listGroups()
  return groups
    .filter(g => canGroup(userActor(user), 'group.read', asPolicyGroup(deps, g)))
    .map(summaryOf)
}

/**
 * The groups whose members are exactly `emails`, by slug: the groups each address is in
 * (memberships, one query per address), intersected, then those whose `size` is the number of
 * addresses. No scan, so it answers "is there already a group of these people?" at any size.
 */
export async function groupsWithMembers(
  deps: Deps,
  emails: readonly string[]
): Promise<GroupRecord[]> {
  const wanted = [...new Set(emails.map(e => e.trim().toLowerCase()).filter(Boolean))]
  if (wanted.length === 0 || wanted.length > GROUP_MEMBERS_MAX) return []
  let common = new Set(await deps.store.listMemberships(wanted[0] as string))
  for (const email of wanted.slice(1)) {
    if (common.size === 0) return []
    const before = common
    common = new Set((await deps.store.listMemberships(email)).filter(id => before.has(id)))
  }
  const groups = await deps.store.getGroups([...common])
  return groups.filter(g => g.size === wanted.length).sort((a, b) => a.slug.localeCompare(b.slug))
}

async function detailOf(deps: Deps, user: User, group: GroupRecord): Promise<GroupDetail> {
  const members = await deps.store.listGroupMembers(group.id)
  const [known, guests] = await Promise.all([
    deps.store.knownEmails(members),
    guestsAmong(deps, members),
  ])
  return {
    ...summaryOf(group),
    members: members.map(email => ({
      email,
      known: known.has(email),
      ...(guests.has(email) ? { guest: true } : {}),
    })),
    canManage: canGroup(userActor(user), 'group.manage', asPolicyGroup(deps, group)),
  }
}

/** GET /api/groups/:slug — the group and its members, each with whether they have signed in. */
export async function groupDetail(deps: Deps, user: User, slug: string): Promise<GroupDetail> {
  return detailOf(deps, user, await requireGroup(deps, user, slug, 'group.read'))
}

const capped = (n: number) => {
  if (n > GROUP_MEMBERS_MAX) throw badRequest(`A group holds at most ${GROUP_MEMBERS_MAX} people`)
}

/**
 * POST /api/groups — a new group, owned by the user. A slug `SERVERS` names is an admin's to take
 * (403 `group_reserved`).
 */
export async function createGroup(
  deps: Deps,
  user: User,
  input: CreateGroupRequest,
  principal: Principal
): Promise<GroupDetail> {
  const { slug, name, members = [] } = CreateGroupRequestSchema.parse(input)
  if (reservedSlugs(deps).includes(slug) && !canInstance(principal, 'admin.groups.reserved')) {
    throw forbidden(reservedMessage(slug), 'group_reserved')
  }
  const emails = [...new Set(members)]
  capped(emails.length)
  const inviter = inviterOf(principal)
  const outside = await checkAddresses(deps, emails, inviter)
  const now = deps.clock.now().toISOString()
  const group: GroupRecord = {
    id: newId(),
    slug,
    name,
    owner: user.email,
    size: emails.length,
    createdAt: now,
    updatedAt: now,
  }
  const created = await deps.store.createGroup(group, emails)
  if (!created) throw conflict(`There is already a group named "${slug}"`, 'group_taken')
  await inviteGuests(deps, inviter, outside, { via: 'group', groupId: created.id })
  await notifyMembersAdded(deps, user.email, created, emails, actingOf(principal))
  return detailOf(deps, user, created)
}

/** PATCH /api/groups/:slug { name } — the owner renames it (the slug stays). */
export async function renameGroup(
  deps: Deps,
  user: User,
  slug: string,
  name: string
): Promise<GroupDetail> {
  const group = await requireGroup(deps, user, slug, 'group.manage')
  group.name = name
  group.updatedAt = deps.clock.now().toISOString()
  await deps.store.putGroup(group)
  return detailOf(deps, user, group)
}

/**
 * POST /api/groups/:slug/members { add?, remove? } — the owner adds people, then takes people out.
 * Taking someone out shuts them out of the sites it opens at once for the API, and within a site
 * pass's lifetime at the edge, and renews the site data token of each live server on a site the
 * group holds a role on. The people added hear of it (`group.member_added`); those taken
 * out don't.
 */
export async function changeMembers(
  deps: Deps,
  user: User,
  slug: string,
  input: GroupMembersRequest,
  principal: Principal
): Promise<GroupDetail> {
  const change = GroupMembersRequestSchema.parse(input)
  const group = await requireGroup(deps, user, slug, 'group.manage')
  const removing = new Set(change.remove ?? [])
  const adding = [...new Set(change.add ?? [])].filter(e => !removing.has(e))
  const current = new Set(await deps.store.listGroupMembers(group.id))
  const add = adding.filter(e => !current.has(e))
  const inviter = inviterOf(principal)
  const outside = await checkAddresses(deps, add, inviter)
  const remove = [...removing].filter(e => current.has(e))
  const size = current.size + add.length - remove.length
  capped(size)
  group.size = size
  group.updatedAt = deps.clock.now().toISOString()
  await deps.store.putGroup(group, { add, remove })
  if (remove.length > 0) await renewTokens(deps, group)
  await inviteGuests(deps, inviter, outside, { via: 'group', groupId: group.id })
  await notifyMembersAdded(deps, user.email, group, add, actingOf(principal))
  return detailOf(deps, user, group)
}

/**
 * The people taken out of a group that holds a role on sites (owners, publishers) no longer may
 * read those sites' servers' site data tokens: each live server is given a new one.
 */
async function renewTokens(deps: Deps, group: GroupRecord) {
  for (const item of await deps.store.listGroupRoleSites(group.id)) {
    const site = await deps.store.findSite(item.name)
    if (site?.id !== item.id || !site.server?.live) continue
    await writeSite(deps, site, s => renewLiveToken(deps, s), { touch: false })
  }
}

/**
 * DELETE /api/groups/:slug — the owner deletes it (a group whose slug `SERVERS` names: an admin,
 * 403 `group_reserved` to anyone else), first taking it out of the audiences that name
 * others too. Anyone it let in loses access; no site opens up.
 */
export async function deleteGroup(deps: Deps, user: User, slug: string): Promise<void> {
  const group = await requireGroup(deps, user, slug, 'group.delete')
  await dropGroup(deps, group.id)
  await deps.store.deleteGroup(group)
}
