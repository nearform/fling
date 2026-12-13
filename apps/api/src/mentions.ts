/**
 * Mentions: who a comment on a site may mention (`@<email>`, `mentionsIn` in @fling/shared), for
 * the suggestions (`sitePeople` in comments.ts, `GET /api/sites/:name/people`), for adding and
 * editing a comment, and for the delivery of `comment.mention`.
 *
 * Only people who can see the site, as its visibility, audience and `restricted` stand now, are
 * mentioned: policy decides (`can(<them>, 'comment.read', site)`), with them as a request of theirs
 * would be (their standing, so a lapsed or uninvited address is nobody; their groups where the site
 * reads them; never an admin's rights, as for any actor built for notifications). A mention of
 * anyone else stays plain text: it is not notified and is reported back as ignored.
 *
 * The suggestions come only from the site's own people: its owners and publishers, those of its
 * live Paths, its audience, the members of the groups those name, and whoever commented on it,
 * each kept only if policy lets them read its comments. So the list never names someone the site
 * doesn't, and never lists the instance's users.
 */
import { SITE_PEOPLE_MAX } from '@fling/shared'
import { standingOf } from './auth/standing.ts'
import { type Actor, can } from './policy.ts'
import { actorOn } from './sites.ts'
import type { SiteRecord, SiteRoleList } from './store/types.ts'
import type { Deps } from './types.ts'

/** Addresses read for the suggestions at most, before policy filters them (each costs reads). */
const CANDIDATES_MAX = SITE_PEOPLE_MAX * 2

/** Whether `email` can see the site and its comments now, so a mention may reach them. */
export async function canBeMentioned(
  deps: Deps,
  site: SiteRecord,
  email: string
): Promise<boolean> {
  const standing = await standingOf(deps, email)
  if (standing === 'none') return false
  const actor: Actor = {
    kind: 'user',
    email,
    ...(standing === 'guest' ? { guest: true as const } : {}),
  }
  return can(await actorOn(deps, actor, site), 'comment.read', site)
}

/** The mentions of `emails` that reach someone (`allowed`) and those that don't (`ignored`). */
export async function sortMentions(
  deps: Deps,
  site: SiteRecord,
  emails: readonly string[]
): Promise<{ allowed: string[]; ignored: string[] }> {
  const checked = await Promise.all(
    emails.map(async email => [email, await canBeMentioned(deps, site, email)] as const)
  )
  return {
    allowed: checked.filter(([, ok]) => ok).map(([email]) => email),
    ignored: checked.filter(([, ok]) => !ok).map(([email]) => email),
  }
}

/** The addresses the site names: roles, audience, live Paths' roles, their groups and commenters. */
export async function siteCandidates(deps: Deps, site: SiteRecord): Promise<string[]> {
  const lists: SiteRoleList[] = [site.owners, site.publishers, site.audience]
  if (site.paths) {
    for (const path of await deps.store.listPaths(site.id)) {
      if (!path.archived) lists.push(path.owners, path.publishers)
    }
  }
  const found = new Set<string>()
  for (const list of lists) for (const email of list.emails) found.add(email.toLowerCase())
  const groups = [...new Set(lists.flatMap(l => l.groups))].sort()
  for (const members of await Promise.all(groups.map(g => deps.store.listGroupMembers(g)))) {
    for (const email of members) found.add(email.toLowerCase())
  }
  for (const c of await deps.store.listComments(site.id)) {
    if (c.author.kind === 'user') found.add(c.author.email.toLowerCase())
  }
  return [...found]
    .filter(e => e.includes('@'))
    .sort()
    .slice(0, CANDIDATES_MAX)
}
