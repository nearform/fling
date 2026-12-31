// Instance metadata: what a Fling deployment says about itself at `GET /.well-known/fling` on its
// app origin. Published artifacts (the CLI, the MCP servers, the web build) carry no instance
// values; they read these instead. Browser-safe (zod only).
//
// Versioned for evolution: `version` only goes up for a change old clients cannot read, every
// object is loose (unknown fields are kept, never rejected), and new fields are optional. A client
// accepts any document that has the fields it needs.

import { z } from 'zod'
import {
  type DefaultAccessLevel,
  DefaultAccessLevelSchema,
  LEGACY_DEFAULT_ACCESS,
} from './access.ts'
import { MAX_PATHS_PER_SITE } from './limits.ts'

export const INSTANCE_METADATA_PATH = '/.well-known/fling'
export const INSTANCE_METADATA_VERSION = 1
/** `Cache-Control` max-age of the metadata, in seconds. */
export const INSTANCE_METADATA_MAX_AGE = 300

/**
 * The response header carrying the release the server runs (the metadata's `release`), on every
 * response of the API, sign-in and MCP routes, so clients learn of a new release from any call.
 */
export const RELEASE_HEADER = 'Fling-Release'

/** `#rgb` or `#rrggbb`: the only colour syntax brand config accepts (it ends up in CSS). */
export const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

const color = z.string().regex(HEX_COLOR_RE)

/**
 * One way to sign in to an instance: an OpenID Connect issuer. A browser starts it at
 * `/auth/login?provider=<id>&return=<url>`.
 */
export const SignInProviderSchema = z.looseObject({
  /** `google` or `oidc` today; clients pass it back as is. */
  id: z.string().min(1),
  /** "Sign in with <displayName>". */
  displayName: z.string().min(1),
  issuer: z.string().optional(),
})
export type SignInProvider = z.infer<typeof SignInProviderSchema>

/**
 * How people sign in. `kind` names the method: `oidc` (OpenID Connect) or `dev` (local dev login);
 * clients must tolerate kinds they don't know. `providers` lists the sign-in providers in the
 * order to offer them, one button each; `displayName` names them all for copy ("your Google or
 * Example SSO account"), and `issuer` is there when there is exactly one. A verified email gets in
 * if its domain is in `emailDomains`, or if it is one of the instance's invited addresses
 * (`invitedEmails`: there are some; the addresses themselves are never published). The policy is
 * the same whichever provider someone signs in with.
 */
export const InstanceAuthSchema = z.looseObject({
  kind: z.string().min(1),
  displayName: z.string().min(1),
  issuer: z.string().optional(),
  providers: z.array(SignInProviderSchema).optional(),
  emailDomains: z.array(z.string()).default([]),
  invitedEmails: z.boolean().optional(),
})
export type InstanceAuth = z.infer<typeof InstanceAuthSchema>

/**
 * The buttons a login page shows: each provider, or, from a server that lists none, the one method
 * it names (no `id`: `/auth/login` starts it without one).
 */
export function signInChoices(
  auth: Pick<InstanceAuth, 'kind' | 'displayName' | 'issuer' | 'providers'>
): { id?: string; displayName: string; issuer?: string }[] {
  if (auth.providers?.length) return auth.providers
  return [{ displayName: auth.displayName, ...(auth.issuer && { issuer: auth.issuer }) }]
}

/**
 * The colours a deployment may set; the web derives every shade from these. `primary` backs
 * primary buttons and active states (with `primaryContent` on it), `accent` is links and focus,
 * `ink` is text and the dark chrome, `highlight` a decorative third colour.
 */
export const BrandColorsSchema = z.looseObject({
  primary: color.optional(),
  primaryContent: color.optional(),
  accent: color.optional(),
  ink: color.optional(),
  highlight: color.optional(),
})
export type BrandColors = z.infer<typeof BrandColorsSchema>

/** Looks. Every field is optional: without them the web's neutral default theme applies. */
export const InstanceBrandSchema = z.looseObject({
  /** https: or data: URL of the logo mark shown before the name (light theme). */
  logoUrl: z.string().optional(),
  /** The same for the dark theme; defaults to `logoUrl`. */
  logoDarkUrl: z.string().optional(),
  faviconUrl: z.string().optional(),
  colors: BrandColorsSchema.default({}),
})
export type InstanceBrand = z.infer<typeof InstanceBrandSchema>

/**
 * The limits an instance sets lower than the code's own. `pathsPerSite`: the most live Paths
 * (published, not archived) one site may have (`PATHS_PER_SITE_MAX`); missing (older servers):
 * MAX_PATHS_PER_SITE (`pathsPerSiteOf`).
 */
export const InstanceLimitsSchema = z.looseObject({
  pathsPerSite: z.number().int().positive().optional().catch(undefined),
})
export type InstanceLimits = z.infer<typeof InstanceLimitsSchema>

export const InstanceMetadataSchema = z.looseObject({
  version: z.number().int().min(1),
  /** Display name, e.g. "Fling". */
  name: z.string().min(1),
  /** e.g. `https://fling.example.test` (no trailing slash) */
  appOrigin: z.string().url(),
  /** host[:port] sites hang off: a site is `<name>.<sitesDomain>` */
  sitesDomain: z.string().min(1),
  siteScheme: z.enum(['http', 'https']),
  auth: InstanceAuthSchema,
  brand: InstanceBrandSchema.default({ colors: {} }),
  /** Feature flags: a client hides what is missing or false. */
  capabilities: z.record(z.string(), z.boolean()).default({}),
  /** How to install the CLI, e.g. `npm install -g <package>`. */
  installCommand: z.string().min(1),
  /**
   * The access level a new site gets when its first deploy names none (`SITE_DEFAULT_ACCESS`).
   * Missing (older servers) or unknown: `members` (`defaultAccessOf`).
   */
  defaultAccess: DefaultAccessLevelSchema.optional().catch(undefined),
  /** Limits the instance sets (InstanceLimitsSchema). Missing on older servers. */
  limits: InstanceLimitsSchema.optional().catch(undefined),
  /**
   * The Fling release the server runs, e.g. `0.7.0` (the root package.json's version, built in).
   * Missing on servers built before releases were stamped.
   */
  release: z.string().min(1).optional().catch(undefined),
})
export type InstanceMetadata = z.infer<typeof InstanceMetadataSchema>

/**
 * What every instance has. Features an instance can turn off are added by its config (`comments`,
 * COMMENTS; `forms`, forms and their responses on the review page (forms.ts), on with comments;
 * `live`; `notifications`, the hub and its settings, on when at least one channel is;
 * `email`, the email channel, on with a mail driver; `invites`, invitations from outside the email
 * policy and the emailed sign-in links they use, INVITES); missing means unsupported.
 */
export const CORE_CAPABILITIES = {
  /** the remote MCP connector at `/mcp` */
  remoteMcp: true,
  shareLinks: true,
  publicSites: true,
  archive: true,
  rollback: true,
  /** a private site can be limited to listed people (its audience) */
  audiences: true,
  /** named lists of people (groups.ts) that any member can use in an audience */
  groups: true,
  /** the five access levels (access.ts), `only_me` among them, set with `access` */
  accessLevels: true,
  /** a site's owners and publishers, people and groups (site-roles.ts), set with `owners`/`publishers` */
  siteRoles: true,
  /** a deploy can publish one top-level folder of a site, as its Path (`DeployRequest.path`) */
  pathPublish: true,
  /**
   * Paths: top-level folders of a site with their own versions, rollback, owners and publishers
   * (`/api/sites/:name/paths…`, `fling paths`, `fling_paths`); a home page with a Paths block lists
   * them, as does `/_fling-paths.json`
   */
  paths: true,
  /** Markdown files are served rendered as pages (GitHub-flavoured), their source at `?raw=1` */
  markdown: true,
  /**
   * whoever can see a site signed in may download its files (`GET /api/sites/:name/pull`,
   * `fling pull`, `fling_read_files`), and a deploy can build on the version pulled, sending only
   * what changed (`DeployRequest.base`)
   */
  pull: true,
  /**
   * a live preview of each site's home page on its site page, and a thumbnail of it in the site
   * lists, taken by its owners' and publishers' browsers (thumbnails.ts)
   */
  thumbnails: true,
  /** the user guide in the web app at `/guide` (guide.ts), readable signed out */
  guide: true,
  /**
   * a site's metrics (metrics.ts): its pushes, and its views where `viewCounts` is on, per day,
   * week and month, with when it was last viewed and last pushed (`GET /api/sites/:name/metrics`,
   * `fling stats`, `fling_stats`), for its owners, publishers and admins
   */
  metrics: true,
  /**
   * files Claude made in its code-execution sandbox upload from there (sandbox-upload.ts):
   * fling_upload_begin returns a script that PUTs them, zipped, to a signed URL on the app host
   */
  sandboxUpload: true,
  /**
   * an app connected by OAuth may read its user's lists of sites, their thumbnails and site cards
   * with its access token (connected-apps.ts), besides `/mcp`
   */
  connectedApps: true,
} as const

/**
 * The capabilities an instance switches on or off in its configuration (apps/api/src/instance.ts),
 * on top of CORE_CAPABILITIES. With them, every capability name a client may meet.
 */
export const CONFIGURED_CAPABILITIES = [
  'comments',
  'forms',
  /**
   * owners let people suggest edits to an html site's pages on the review page (suggest.ts:
   * `suggest` on PATCH /api/sites/:name), and take them in with a publish (`SUGGESTIONS`, on with
   * comments)
   */
  'suggestEdits',
  'live',
  'notifications',
  'email',
  'invites',
  /** pages count their views (SITE_VIEW_COUNTS): a site's metrics have views as well as pushes */
  'viewCounts',
  /** site servers (site-server.ts): a version's `_fling/server.mjs`, run for `/api/*` */
  'servers',
  /** a site server may reach the internet (`SERVERS_EGRESS=open`); without it, nothing outside */
  'serversEgress',
  /**
   * a site server keeps documents in its site data (`db` of the server helpers): servers are on
   * and the platform gives them a way in (off on AWS with `SERVERS_EGRESS=none`)
   */
  'siteData',
  /** a site server keeps files beside its site, reached by short-lived links (`files`): as siteData */
  'siteFiles',
  /** a site's pages hear its site data change (change pings over the live rooms) */
  'siteRealtime',
  /** a deleted site's files are kept and an admin can restore it (`SITE_DELETE`, deletion.ts) */
  'recoverableDeletes',
  /**
   * sites nobody views or publishes are archived (`ARCHIVE_INACTIVE_DAYS`, archive-policy.ts): the
   * keep flag, and a site page's "Will be archived on …"
   */
  'archivePolicy',
  /**
   * the archive policy purges deleted sites (`PURGE_DELETED_DAYS`, archive-policy.ts), with or
   * without archiving: what offers an admin fling_admin_archive_policy where only that is on
   */
  'purgeDeleted',
  /**
   * the instance's Slack app is set up (`SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`): a site's link
   * posted in its workspace by someone who can open the site gets a rich preview
   */
  'slackUnfurls',
  /**
   * a site's owners point webhooks at their own systems (`WEBHOOKS`, webhooks.ts): signed
   * messages for its form responses, suggested edits, publishes and comments
   */
  'webhooks',
  /**
   * a connected app may show a site or its review page in a frame, signed in as its user
   * (`EMBED_ORIGINS`, connected-apps.ts)
   */
  'embed',
] as const

/** Every capability name an instance may advertise. */
export const CAPABILITY_NAMES: readonly string[] = [
  ...Object.keys(CORE_CAPABILITIES),
  ...CONFIGURED_CAPABILITIES,
]

/** The access level the instance gives a new site when its first deploy names none. */
export const defaultAccessOf = (
  instance: Partial<Pick<InstanceMetadata, 'defaultAccess'>> | null | undefined
): DefaultAccessLevel => instance?.defaultAccess ?? LEGACY_DEFAULT_ACCESS

/** The most live Paths a site may have on the instance: its `limits.pathsPerSite`, else the code's. */
export const pathsPerSiteOf = (
  instance: Partial<Pick<InstanceMetadata, 'limits'>> | null | undefined
): number => instance?.limits?.pathsPerSite ?? MAX_PATHS_PER_SITE

/** `https://<name>.sites.example.test/` — a site's URL on an instance. */
export function instanceSiteUrl(
  instance: Pick<InstanceMetadata, 'sitesDomain' | 'siteScheme'>,
  label: string
): string {
  return `${instance.siteScheme}://${label}.${instance.sitesDomain}/`
}

/** `https://<name>.sites.example.test`, for copy. */
export function instanceSitesPattern(
  instance: Pick<InstanceMetadata, 'sitesDomain' | 'siteScheme'>
) {
  return `${instance.siteScheme}://<name>.${instance.sitesDomain}`
}

/** `@example.test` / `@a.test or @b.test`, or null when any verified email may sign in. */
export function emailDomainsPhrase(auth: Pick<InstanceAuth, 'emailDomains'>): string | null {
  const domains = auth.emailDomains.map(d => `@${d}`)
  if (domains.length === 0) return null
  return domains.length === 1
    ? (domains[0] as string)
    : `${domains.slice(0, -1).join(', ')} or ${domains.at(-1)}`
}

/**
 * The accounts that may sign in, for copy: `@example.test accounts`, `invited accounts`,
 * `@example.test accounts and invited accounts`, or null when any verified email may sign in.
 */
export function allowedAccountsPhrase(
  auth: Pick<InstanceAuth, 'emailDomains' | 'invitedEmails'>
): string | null {
  const domains = emailDomainsPhrase(auth)
  const parts = [domains && `${domains} accounts`, auth.invitedEmails && 'invited accounts']
  return parts.filter(Boolean).join(' and ') || null
}

/**
 * Who may open a private site, for copy: "anyone signed in to Fling (@example.test accounts)".
 */
export function privateAudience(instance: Pick<InstanceMetadata, 'name' | 'auth'>): string {
  const accounts = allowedAccountsPhrase(instance.auth)
  return `anyone signed in to ${instance.name}${accounts ? ` (${accounts})` : ''}`
}

/** The metadata URL of the instance at `serverUrl`. */
export function instanceMetadataUrl(serverUrl: string): string {
  return `${serverUrl.replace(/\/+$/, '')}${INSTANCE_METADATA_PATH}`
}
