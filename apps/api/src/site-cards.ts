/**
 * Site cards: what a site's address shows in a conversation, to someone who can open the site
 * (title, access, when it was published and by whom). Slack's previews (slack/unfurl.ts) draw them
 * for whoever posted the link; a connected app asks for them as each of its readers
 * (`POST /api/cards`, `siteCards`).
 *
 * - **Which site**: a site's own host (`<name>.<sites domain>`, any page), or its review or site
 *   page on the app (`/review/<name>`, `/sites/<name>`). A share link, or any other page, names none.
 * - **Whose eyes**: `site.view` for that user, without admin rights. A site they can't open, an
 *   archived one, one with nothing live and a name nobody holds all give the same nothing.
 */
import {
  isValidSiteName,
  parseLabel,
  reviewUrl,
  type SiteCardData,
  siteLabel,
  siteUrl,
} from '@fling/shared'
import type { Config } from './config.ts'
import { mapLimit } from './lib/concurrency.ts'
import { can } from './policy.ts'
import { siteActor } from './sites.ts'
import { accessOfSite, type SiteRecord, type User } from './store/types.ts'
import type { Deps } from './types.ts'

/** What an address names: a site, the page of it, and whether it is its review page. */
export interface SiteLink {
  name: string
  path: string
  review: boolean
}

/** The site an address names, if it names one (see the header). */
export function siteLinkOf(
  config: Pick<Config, 'sitesDomain' | 'appOrigin'>,
  raw: string
): SiteLink | null {
  if (!URL.canParse(raw)) return null
  const url = new URL(raw)
  const suffix = `.${config.sitesDomain}`
  if (url.host.endsWith(suffix)) {
    const label = parseLabel(url.host.slice(0, -suffix.length))
    if (label?.kind !== 'site') return null
    return { name: label.name, path: `${url.pathname}${url.search}${url.hash}`, review: false }
  }
  if (url.origin !== new URL(config.appOrigin).origin) return null
  // A site's name needs no escaping, so one that is escaped is not looked at.
  const page = /^\/(review|sites)\/([^/]+)\/?$/.exec(url.pathname)
  const name = page?.[2]
  if (!name || !isValidSiteName(name)) return null
  const review = page[1] === 'review'
  const path = review ? url.searchParams.get('path') : null
  return { name, path: path?.startsWith('/') ? path : '/', review }
}

/** The live site of that name, if the user can open it as themselves; else null. */
export async function openSite(deps: Deps, user: User, name: string): Promise<SiteRecord | null> {
  const site = await deps.store.findSite(name)
  if (!site || site.archived || !site.currentVersionId) return null
  const { admin: _admin, ...plain } = user
  return can(await siteActor(deps, plain, site), 'site.view', site) ? site : null
}

/** What a card says of a live site. */
export async function cardFacts(deps: Deps, site: SiteRecord) {
  const { config, store } = deps
  const version = site.currentVersionId ? await store.getVersion(site, site.currentVersionId) : null
  const publisher = version?.publishedBy ? await store.getUser(version.publishedBy) : null
  return {
    name: site.name,
    siteUrl: siteUrl(siteLabel(site.name), config.sitesDomain, `${config.siteScheme}:`),
    ...(version?.title ? { title: version.title } : {}),
    access: accessOfSite(site),
    publishedAt: version?.createdAt ?? site.updatedAt,
    ...(version?.publishedBy ? { publishedBy: publisher?.name || version.publishedBy } : {}),
  }
}

/** Sites read at once for one request's cards. */
const CARD_READS = 5

/** `POST /api/cards`: a card for each address, in order; null where the user has none to see. */
export async function siteCards(
  deps: Deps,
  user: User,
  urls: readonly string[]
): Promise<(SiteCardData | null)[]> {
  const { config } = deps
  const links = urls.map(url => siteLinkOf(config, url))
  const names = [...new Set(links.flatMap(l => (l ? [l.name] : [])))]
  const facts = new Map(
    await mapLimit(names, CARD_READS, async name => {
      const site = await openSite(deps, user, name)
      return [name, site ? { site, facts: await cardFacts(deps, site) } : null] as const
    })
  )
  return links.map(link => {
    const found = link ? facts.get(link.name) : null
    if (!link || !found) return null
    const { siteUrl: url, ...rest } = found.facts
    return {
      ...rest,
      url,
      ...(config.comments ? { reviewUrl: reviewUrl(config.appOrigin, link.name) } : {}),
      path: link.path,
      review: link.review,
      ...(found.site.thumbnail ? { thumbnail: { updatedAt: found.site.thumbnail.updatedAt } } : {}),
    }
  })
}
