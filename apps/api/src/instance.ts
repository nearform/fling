/**
 * The instance metadata (`GET /.well-known/fling`, contract in @fling/shared/instance): every value
 * comes from config, so the CLI, the MCP servers and the web build stay instance-agnostic. Also the
 * wording the remote MCP server renders its tool descriptions with.
 */
import {
  type ChannelId,
  CORE_CAPABILITIES,
  INSTANCE_METADATA_VERSION,
  type InstanceAuth,
  type InstanceMetadata,
} from '@fling/shared'
// The release this build is: `pnpm release` sets the root package.json's version, and each
// platform's bundler (esbuild on AWS, wrangler on Cloudflare) inlines it at build time.
import rootPackage from '../../../package.json'
import { signInProviders } from './auth/oidc.ts'
import { slackOn } from './slack/config.ts'
import { suggestEditsOn } from './suggestions.ts'
import { webhooksOn } from './webhooks/sign.ts'

/** The release this server runs: `release` in the metadata and the `Fling-Release` header. */
export const RELEASE: string | undefined = rootPackage.version || undefined

import type { Config } from './config.ts'

/**
 * The sign-in methods people see (the instance's OIDC providers, or dev-login in local dev) and who
 * they let in. Every provider, and dev login, applies the same email policy, so they publish the
 * same domains: clients describe and complete addresses alike on every instance.
 */
function authInfo(config: Config): InstanceAuth {
  const allowed = {
    emailDomains: config.allowedEmailDomains,
    // Only that there are invited addresses: the metadata is public, the addresses are not.
    ...(config.allowedEmails.length > 0 && { invitedEmails: true }),
  }
  const providers = signInProviders(config)
  const [only] = providers
  if (only) {
    return {
      kind: 'oidc',
      displayName: providers.map(p => p.displayName).join(' or '),
      ...(providers.length === 1 && { issuer: only.issuer }),
      providers: providers.map(p => ({ id: p.id, displayName: p.displayName, issuer: p.issuer })),
      ...allowed,
    }
  }
  return { kind: 'dev', displayName: 'Dev login', ...allowed }
}

/**
 * The channels that are on: `email` with a mail driver. Notifications (the hub and the settings)
 * are on when at least one is.
 */
export function notificationChannels(config: Pick<Config, 'mail'>): ChannelId[] {
  return config.mail ? ['email'] : []
}

function notificationCapabilities(config: Config) {
  const channels = notificationChannels(config)
  return { notifications: channels.length > 0, email: channels.includes('email') }
}

/** What the instance offers beyond its config: what the platform's deps give it. */
export interface InstanceWays {
  /** site servers reach their site data and files (`serverDataOn`, servers/data-route.ts) */
  serverData?: boolean
  /** site data is on and the instance has live rooms (`siteRealtimeOn`, servers/data-route.ts) */
  realtime?: boolean
}

export function instanceMetadata(config: Config, ways: InstanceWays = {}): InstanceMetadata {
  return {
    version: INSTANCE_METADATA_VERSION,
    name: config.instanceName,
    appOrigin: config.appOrigin,
    sitesDomain: config.sitesDomain,
    siteScheme: config.siteScheme,
    auth: authInfo(config),
    brand: config.brand,
    capabilities: {
      ...CORE_CAPABILITIES,
      comments: config.comments,
      // A site's forms and their responses (forms.ts in @fling/shared): responses are comments.
      forms: config.comments,
      // Suggested edits on html sites (SUGGESTIONS): part of review, so on with comments only.
      suggestEdits: suggestEditsOn(config),
      // Review mode's rooms: live rooms, for a site's comments.
      live: config.comments && config.live,
      ...notificationCapabilities(config),
      // Sites and review pages inside another app (EMBED_ORIGINS).
      embed: config.embedOrigins.length > 0,
      // People invited from outside the email policy, and the sign-in links they use (INVITES).
      invites: config.invites,
      // Pages count their views (SITE_VIEW_COUNTS); a site's metrics show views only with it.
      viewCounts: config.viewCounts,
      // Site servers (SERVERS), and whether they reach the internet (SERVERS_EGRESS).
      servers: config.servers.publish.kind !== 'off',
      serversEgress: config.servers.publish.kind !== 'off' && config.servers.egress === 'open',
      // Site data and site files: servers on and the platform gave them a way in (Deps.serverData).
      siteData: ways.serverData === true,
      siteFiles: ways.serverData === true,
      // Change pings over the live rooms: site data on, and live rooms with a hub (Deps.live).
      siteRealtime: ways.serverData === true && ways.realtime === true,
      // A deleted site's files are kept and an admin can restore it (SITE_DELETE, deletion.ts).
      recoverableDeletes: config.siteDelete === 'soft',
      // Sites nobody uses are archived (ARCHIVE_INACTIVE_DAYS, archive-policy.ts): the keep flag.
      archivePolicy: config.archivePolicy.inactiveDays > 0,
      // The policy purges deleted sites (PURGE_DELETED_DAYS), archiving or not.
      purgeDeleted: config.archivePolicy.purgeDeletedDays > 0,
      // Site webhooks (WEBHOOKS, with SITE_SECRETS_KEY to seal their secrets; webhooks/).
      webhooks: webhooksOn(config),
      // Links posted in the instance's Slack workspace get a rich preview (slack/).
      slackUnfurls: slackOn(config),
    },
    installCommand: config.installCommand,
    defaultAccess: config.siteDefaultAccess,
    limits: { pathsPerSite: config.pathsPerSite },
    ...(RELEASE ? { release: RELEASE } : {}),
  }
}
