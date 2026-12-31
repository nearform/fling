/**
 * Records: the domain persistence behind the `Store` interface, written once over the Table port
 * (`../table/types.ts`). The memory and DynamoDB deployments differ only in the Table they pass.
 *
 * Key layout. Sites are site-centric (a site's partition owns its versions and its comments);
 * access is policy's business (policy.ts), not the keys'.
 *
 *   pk                     sk                            item
 *   SITE#<siteId>          SITE                          site (email = creator, owners, publishers,
 *                                                        name, visibility, spa, archived,
 *                                                        currentVersionId, shareToken, …)
 *   SITE#<siteId>          VERSION#<versionId>           version (status, fileCount, totalBytes, …)
 *   SITE#<siteId>          COMMENT#<commentId>           comment (parentId, path, versionId, body,
 *                                                        author, resolvedAt, response?, …); ids
 *                                                        sort by time, but a page-kind response's
 *                                                        (`R<hash>`), so the core sorts by createdAt
 *   SITE#<siteId>          REACTION#<commentId>#<emoji>#<who>
 *                                                        a reaction (author, createdAt): one per
 *                                                        person, emoji and comment, so adding is a
 *                                                        put and removing a delete; deleted with
 *                                                        its comment. Not under COMMENT#, which
 *                                                        lists comments alone
 *   SITE#<siteId>          SECRET#<name>                 site secret (sealed value, setBy, setAt):
 *                                                        listed by prefix, deleted with the site
 *   SITE#<siteId>          METRIC#<D|W|M>#<bucket>       a day's, ISO week's or month's views and
 *                                                        pushes (views.ts): atomic adds; 29 days,
 *                                                        9 weeks, 13 months
 *   SITE#<siteId>          ACTIVITY                      last view, last push, first count (since)
 *   METRICS                <D|W|M>#<bucket>              every site's views and pushes together, as a
 *                                                        site's buckets (one add per flush)
 *   SERVERS               SITE#<siteId>                 a site whose current version has a server
 *                                                        (name): what SERVERS_MAX_SITES counts
 *   SITE#<siteId>          LIVE#<connectionId>           a connection to the site's live room (peer,
 *                                                        connectedAt) — 2 h; only hubs that keep
 *                                                        connections in the store write them
 *   LIVE#<connectionId>    LIVE                          live connection lookup → the same record,
 *                                                        written with it (a hub knows only the
 *                                                        connection id when it closes)
 *   SITE#<siteId>          WATCH#<connectionId>          a socket watching a named room of the
 *                                                        site's data (room, connectedAt) — 2 h;
 *                                                        stored as LIVE# is, by the same hubs
 *   WATCH#<connectionId>   WATCH                         watcher lookup → the same record
 *   USER#<email>           SITE#<name>                   site index: a copy of the site record (a
 *                                                        projection) under its creator, so the
 *                                                        sites a user created are one query
 *   USER#<email>           ROLE#<siteId>                 role item: a copy of the site record and
 *                                                        the role (owner, publisher) the address
 *                                                        holds on it, for everyone but the creator
 *                                                        (whose index item stands in), so the sites
 *                                                        a user owns or publishes are one query
 *   USER#<email>           SHARED#<siteId>               direct grant: the email is in the audience
 *                                                        of someone else's site — a projection of
 *                                                        `audience` carrying the site's listing
 *                                                        (name, owner, createdAt, updatedAt,
 *                                                        archived, live, restricted), so the sites
 *                                                        shared with a user are one query
 *   SITES                  SITE#<name>                   site directory: the site's listing (as a
 *                                                        grant) and access level, written with the
 *                                                        site (migration 0004 backfilled it), so
 *                                                        an admin lists every site from one
 *                                                        partition
 *   NAME#<name>            NAME                          site name claim → { name, email, siteId,
 *                                                        createdAt } (names are global, first
 *                                                        come, first served); how a site is found
 *   USER#<email>           PROFILE                       user (name, picture, userSlug,
 *                                                        lastSignInAt, …)
 *   USERS                  USER#<email>                  users index: what the admin's users list
 *                                                        shows (name, createdAt, lastSignInAt, …),
 *                                                        written with the user when the name, the
 *                                                        picture or the sign-in's UTC day changes
 *                                                        (lastSignInAt: the day's first; migration
 *                                                        0003 backfilled it), so users list by one
 *                                                        query
 *   SLUG#<userSlug>        SLUG                          slug claim → email (unique userSlug)
 *   USER#<email>           KEY#<id>                      api key (name, hash, createdAt, lastUsedAt)
 *   APIKEY#<sha256>        APIKEY                        api key lookup → { email, id }
 *
 * Groups (a named list of people that audiences name by id):
 *
 *   GROUP#<groupId>        GROUP                         group (slug, name, owner, size, …)
 *   GROUP#<groupId>        MEMBER#<email>                a member
 *   GROUP#<groupId>        SITE#<siteId>                 a site whose audience names the group,
 *                                                        with the site's listing (as a grant):
 *                                                        what deleting the group updates, and how
 *                                                        its members find the site
 *   GROUP#<groupId>        ROLE#<siteId>                 role item: a copy of the site record and
 *                                                        the role the group holds on it, so its
 *                                                        members find the site, and deleting the
 *                                                        group can take it out of the roles
 *   USER#<email>           GROUP#<groupId>               membership: written with the member item,
 *                                                        so a user's groups (what policy reads) are
 *                                                        one query
 *   USER#<email>           OWNS#<groupId>                a copy of the group, for its owner's list
 *   GROUPS                 GROUP#<groupId>               the instance's group directory: a copy of
 *                                                        the group, so every group lists by one query
 *   GROUPNAME#<slug>       NAME                          slug claim → { slug, groupId, owner,
 *                                                        createdAt }; how a group is found
 *
 * Invitations and sign-in links (people outside the email policy; auth/standing.ts reads them):
 *
 *   INVITE#<email>         INVITE                        invitation (role, invitedBy, via, siteId
 *                                                        or groupId, createdAt, revokedAt): one per
 *                                                        address
 *   INVITES                INVITE#<email>                invitation directory: a copy, written with
 *                                                        it, so the admins list invitations by one
 *                                                        query
 *   MAGIC#<sha256>         MAGIC                         sign-in link (email, return) — 15 min or 7
 *                                                        days; taken with a conditional delete
 *                                                        (single use)
 *   MAGIC#<sha256>         USED                          written as the link is taken, until it
 *                                                        would have expired: tells "used" from
 *                                                        "expired"
 *   USER#<email>           NINVITE#<day>                 new addresses the user invited by sharing
 *                                                        that day — 2 days
 *   MAGICRATE#<email>      <hour>                        sign-in links asked for the address that
 *                                                        hour — 2 h
 *   MAGICRATE              <minute>                      sign-in links asked of the instance that
 *                                                        minute — 1 h
 *   REVOKED                <dueAt>#<mac>                 a revocation on the edge's revocation list
 *                                                        (mac, revokedAt), until it comes off it:
 *                                                        sorted by when, so the due ones are one
 *                                                        query
 *   MAINTAIN               DUE#<dueAt>#<siteId>          maintenance a site has due then (name):
 *                                                        sorted by when, so the due ones are one
 *                                                        query
 *   MAINTAIN               CURSOR                        how far the sweep of the site directory
 *                                                        has gone (after, lapStartedAt)
 *   ROUTES                 FORMAT                        the route table's format an admin chose,
 *                                                        and the rewrite into it (route-format.ts)
 *   VIEWS                  COUNTING                      view counting on or off, and its rollout
 *                                                        to every live site (views.ts)
 *   ARCHIVE                POLICY                        the archive policy's switch (live or dry
 *                                                        run) and what maintenance saw of view
 *                                                        counting (archive-policy.ts)
 *
 * An invitation and its directory copy are written together, each write conditioned on the
 * `updatedAt` read (or on there being none), so racing invites of one address store one.
 *
 * A site's record, its index item, its directory item and (on creation) its claim are written in
 * one transaction. `putSite` rewrites the directory item with the site whenever its listing or
 * access level changed.
 *
 * Revisions: every `putSite` writes the site with the next `revision`, conditioned on the stored
 * record still having the one the caller read (a record without one counts as 0, and is replaced
 * only while it still has none, so records from before revisions need no migration). A save of a
 * copy read before another save, or of a site deleted meanwhile, writes nothing and throws
 * `SiteChanged`; the caller reads the site again and decides afresh (`writeSite`, sites.ts). So a
 * request that read the site at its start (a finalize, a rollback, a thumbnail) never undoes what
 * an owner or admin changed while it ran. Code from before revisions, after a rollback by one
 * release, writes back the revision it read unchanged, so its saves are unguarded until the newer
 * code is back.
 *
 * Direct grants and group-site items (v2) carry a copy of the site's listing (`SharedListing`),
 * so Shared with me reads no site. `putSite` compares the site with the one stored (the record
 * its condition guards) and keeps them in step: emails and groups that leave the audience lose
 * their item, those that join gain one, and when a listed field changed (a deploy or rollback,
 * archive or unarchive, an audience or visibility change) every item is rewritten. Nothing is
 * written when nothing listed changed. The caps (100 addresses, 10 groups) bound that to a
 * handful of transactions. Removals go in the site's own transaction (the site, its index item and
 * as many grant and group-site writes as fit in 25 operations) when they fit, else first, in their
 * own batches, while the stored site still names them; the rest follow in batches. So an
 * interrupted write can leave an item missing, or with an out-of-date listing, until the site is
 * next saved (every save changes `updatedAt`, so it rewrites them all), but never one for someone
 * the stored audience doesn't name. A save that overlaps the trailing batches of another can: an
 * item the audience no longer backs, which lists the site's name to that user until the audience
 * next names and drops them, or the site is deleted. Policy reads the audience, never these items,
 * so opening such a site is still refused. No release wrote v1 items (name and owner only), only development
 * builds, so no migration fills them in: Shared with me reads the site for any item without a
 * listing.
 *
 * Role items (site Record v3) follow the same pattern: `putSite` compares the roles of the stored
 * site with the new ones, deletes the items of those who lost their role first, then rewrites
 * every holder's item with the site (each is a full copy, so every save changes it), batched with
 * the grants. An interrupted write can leave an item missing or out of date until the next save,
 * and two saves racing can leave an item for someone who no longer holds a role: listing reads
 * the copy and asks policy, so such a site is not listed, and opening it is refused. `ROLE#` is a
 * prefix of its own, so code from before role items (and migration 0002) never reads or deletes
 * them. A site has no role items until its roles name someone besides its creator, so no
 * migration is needed: the creator's index item lists it to them.
 *
 * Rolling back one release (to code from before site Record v3): that code reads a v3 site,
 * passing `owners` and `publishers` through, and treats the creator as the only owner, so
 * co-owners and publishers lose their rights until the newer code is back. Writing the site it
 * keeps the fields but not the role items, which then carry an older copy of the site; the next
 * save by the newer code rewrites them all.
 *
 * A group's record, its two copies and (on creation) its claim are written in one transaction with
 * as many member changes as fit; the rest follow in batches of 12 (a member item and its
 * membership always together), so an interrupted change can leave `size` and some members out of
 * step until the group is written again.
 *
 * EXPAND PHASE (migration 0001; see its header for the deploy and rollback story). Before this
 * layout a site lived only at USER#<email>/SITE#<name>, which is why the index item keeps that
 * key and the full record: code from before it reads the index item as the site. Its versions
 * lived at USER#<email>/VERSION#<siteId>#<versionId> ("legacy versions"). Until the contract step
 * (migration 0002, run by hand, then a release that drops the code marked LEGACY here):
 * - versions are written to both places;
 * - reads take both into account, because a Lambda rolled back to the old code writes only the
 *   old keys: the newer of the site record and its index item wins (`updatedAt`), and versions
 *   are the union of both places (a complete copy beats a pending one).
 * So data is fully visible before 0001 has run, during it, after it, and across a rollback and
 * roll-forward of the Lambda.
 *
 * OAuth authorization server and remote MCP (these expire through `expiresAt`, which the Table
 * hides once passed; callers check it too):
 *
 *   OAUTHCLIENT#<clientId> CLIENT                        DCR client — 90 days, pushed out by each
 *                                                        authorization
 *   OAUTHREQ#<id>          REQ                           pending consent request — 10 min
 *   EMBED#<sha256>         EMBED                         a connected app's one-use address for a
 *                                                        frame (email, grantId, site, path, mode)
 *                                                        — 60 s; taken as a code is
 *   OAUTHCODE#<sha256>     CODE                          authorization code — 60 s; taken with a
 *                                                        conditional delete (single use)
 *   USER#<email>           GRANT#<id>                    connection/grant (client, current
 *                                                        refreshHash, lastUsedAt) — sliding 30
 *                                                        days
 *   REFRESH#<sha256>       REFRESH                       refresh token → { grantId, email, usedAt }
 *                                                        — 30 days; usedAt set on rotation
 *                                                        (conditional), reuse revokes the grant
 *   FINALIZE#<storage>     VERSION#<versionId>           a finalize in progress (owner): claimed
 *                                                        ifAbsent, released by its owner; lapses
 *                                                        at its expiresAt
 *   UPLOAD#<id>            UPLOAD                        chunked MCP upload (owner, site name) —
 *                                                        1 h; parts are in blobs under uploads/<id>/
 *   UPLOAD#<id>            FILE#<path>                   one uploaded file: encoding, part count —
 *                                                        1 h
 *   AUDIT                  <sortable id>                 an admin action (impersonation start and
 *                                                        stop) — 180 days; ids sort by time, so the
 *                                                        latest are one reverse query
 *
 * Deleted sites (deletion.ts; no expiry: kept until an admin restores or purges one):
 *
 *   DELETED                SITE#<siteId>                 a deleted site (name, owner, deletedBy,
 *                                                        deletedAt, bytes, its Paths, restoring?,
 *                                                        purging?)
 *   DELETED                PATH#<pathId>                 a Path deleted on its own (its site's id
 *                                                        and name, folder, …)
 *   DELETED                AT#<deletedAt>#<id>           a copy, so they list newest first by one
 *                                                        reverse query
 *   DELETEDNAME#<name>     <deletedAt>#<id>              a copy under the site's name, so one
 *                                                        name's deletes (its Paths' too) are one
 *                                                        query, and no other name's
 *   DELETED                TOTALS                        sites, Paths and bytes the records add up
 *                                                        to, by atomic adds after each record is
 *                                                        written or removed (Admin → Usage)
 *
 * Notifications (the outbox: the queue the drainer works through, by key and prefix only):
 *
 *   USER#<email>           NOTIFYPREFS                   preferences: muted and the recipient's own
 *                                                        cells (overrides only)
 *   NOTIFY#<eventId>       EVENT                         an event, written once (ifAbsent): its
 *                                                        derived id makes a retried request a
 *                                                        no-op — 30 days
 *   NDUE#<minute>          FANOUT#<eventId>              an event still to fan out, and how far it
 *                                                        got; written with the event — 30 days
 *   USER#<email>           NPEND#<ch>#<site|->#<eventId> a notification pending for the recipient,
 *                                                        under the batch it folds into — 7 days
 *   USER#<email>           NBATCH#<ch>#<site|->          the pointer to the recipient's open batch
 *                                                        (due minute) and the cool-down after a send
 *   NDUE#<minute>          <ch>#<email>#<site|->         a batch due at that minute (state, lease,
 *                                                        attempts) — 8 days past due
 *   NOTIFY                 CURSOR                        the last minute fully drained
 *   NOTIFY                 STATS#<hour>                  the drainer's counters — 48 h
 *   NOTIFY                 FAILURE#<sortable id>         a failed send (batch id, event keys,
 *                                                        reason; no address) — 48 h
 *   NOTIFY                 RATE#<minute>                 messages the instance sent that minute — 1 h
 *   USER#<email>           NRATE#<hour>                  messages sent to the recipient that hour
 *                                                        — 2 h
 *   USER#<email>           NTEST#<hour>                  test emails the admin sent that hour — 2 h
 *   USER#<email>           NSENT#<sortable id>           a message that went out — 30 days
 *   SUPPRESS#<email>       SUPPRESS                      an address not to send to
 *
 * Webhooks (the second outbox: deliveries the webhook drainer works through, by key and prefix
 * only):
 *
 *   SITE#<siteId>          WEBHOOK#<id>                  a webhook (url, sealed secret, events,
 *                                                        active, failure streak, last delivery):
 *                                                        listed by prefix, deleted with the site
 *   SITE#<siteId>          WHEVENT#<eventId>             an event queued, written once (ifAbsent)
 *                                                        with its deliveries: its derived id makes
 *                                                        a retried request a no-op — 8 days
 *   WHDUE#<minute>         <webhookId>#<eventId>         one event to one webhook, its message
 *                                                        frozen (state, lease, attempts) — 8 days
 *                                                        past due
 *   SITE#<siteId>          WHLOG#<webhookId>#<sortable id>
 *                                                        one attempt (event, status or error,
 *                                                        duration; no body) — 7 days
 *   WEBHOOK                CURSOR                        the last minute fully drained
 *
 * A delivery's lease, its finish and its move to a later minute are conditioned as a batch's are
 * (below), so a drainer that lost its lease changes nothing.
 *
 * Folding: a pending notification joins the batch its pointer names while that batch is `due`
 * (the pending item and the unchanged batch, conditioned on its state, in one transaction), so
 * nothing joins a batch a drainer has leased. Otherwise it opens a batch: the pointer (conditioned
 * on the value read, or absent), the batch and the pending item in one transaction, so two
 * fan-outs racing for one recipient open one batch. A lease is a conditional update (the batch is
 * `due`, or its expired lease is still the one read); finishing and rescheduling are conditioned
 * on the lease token, so a drainer that lost its lease changes nothing.
 *
 * Every item also carries `type` (its kind; not the API-key lookup) and `v` (see evolution.ts).
 * MIGRATION#<id> items belong to the migration runner (migrations/runner.ts).
 *
 * Conditional writes guard the races that matter: slug claims, and first-deploy site creation,
 * which writes the NAME# claim with the site in one transaction. Deleting a site removes its
 * partition, its index item and its claim (if the claim is still this site's); archiving keeps
 * the claim. The API key and its lookup are written/deleted together. Version manifests are not
 * records (they can be large); they live in blobs.
 */
import {
  type ChannelId,
  type CommentAnchor,
  type CommentAuthor,
  knownCells,
  type NotificationPreferences,
  type WebhookEventType,
  type WebhookLastDelivery,
} from '@fling/shared'
import { dayOf, metricRanges, monthOf, weekOf } from '@fling/shared/metrics'
import { mapLimit } from '../lib/concurrency.ts'
import { newId, newSortableId } from '../lib/ids.ts'
import {
  ConditionFailed,
  compareSk,
  encodeCursor,
  fieldEquals,
  ifAbsent,
  ifExists,
  type Table,
  type TableItem,
  type TransactOp,
} from '../table/types.ts'
import { decode, encode, type Kind } from './evolution.ts'
import {
  type ApiKeyRecord,
  type ArchivePolicyRecord,
  type AuditRecord,
  type AuthCodeRecord,
  addMinutes,
  type BatchPointerRecord,
  type BatchRef,
  type BatchSent,
  type CommentEdit,
  type CommentRecord,
  type Day,
  type DeletedSiteRecord,
  type DeletedTotals,
  directoryOf,
  type EmbedTicketRecord,
  type FanOutRecord,
  type GrantRecord,
  type GroupRecord,
  type GroupSiteRecord,
  type Hour,
  type InvitationRecord,
  isLiveInvitation,
  type LiveConnectionRecord,
  listingOf,
  type MaintenanceCursorRecord,
  type MaintenanceDueRecord,
  type Minute,
  minuteStart,
  type NameClaim,
  NOTIFY_COUNTERS,
  type NotificationBatchRecord,
  type NotificationEventRecord,
  type NotificationPreferencesRecord,
  type NotifyCounter,
  type NotifyFailureRecord,
  type NotifyStats,
  type OAuthClientRecord,
  type OAuthRequestRecord,
  type PathRecord,
  type PendingNotificationRecord,
  type ReactionRecord,
  type RefreshTokenRecord,
  type ResponseUpdate,
  type RevocationRecord,
  type RouteFormatRecord,
  type SentNotificationRecord,
  type SharedListing,
  type SignInLinkRecord,
  type SiteActivityRecord,
  SiteChanged,
  type SiteCounts,
  type SiteDirectoryRecord,
  type SiteGrantRecord,
  type SiteMetricRecord,
  type SiteRecord,
  type SiteRef,
  type SiteRoleName,
  type SiteRoleRecord,
  type SiteSecretRecord,
  type Store,
  type SuppressionRecord,
  slugCandidate,
  type UploadFileRecord,
  type UploadRecord,
  type User,
  type UserSummary,
  type VersionRecord,
  type ViewCountingRecord,
  type WatchConnectionRecord,
  type WebhookDeliveryRecord,
  type WebhookDeliveryRef,
  type WebhookLogRecord,
  type WebhookRecord,
  type WebhookStreak,
} from './types.ts'

/**
 * A webhook delivery's or attempt's event type, stored as `eventType`: an item's `type` is its
 * record kind (evolution.ts `encode`), which `decode` strips.
 */
type StoredEvent<T extends { type: WebhookEventType }> = Omit<T, 'type'> & {
  eventType: WebhookEventType
}
function storedEvent<T extends { type: WebhookEventType }>(record: T): StoredEvent<T> {
  const { type, ...rest } = record
  return { ...rest, eventType: type }
}
function readEvent<T extends { type: WebhookEventType }>(stored: StoredEvent<T>): T {
  const { eventType, ...rest } = stored
  return { ...rest, type: eventType } as unknown as T
}

const userPk = (email: string) => `USER#${email}`
const sitePk = (siteId: string) => `SITE#${siteId}`
const groupPk = (groupId: string) => `GROUP#${groupId}`

const key = {
  user: (email: string) => ({ pk: userPk(email), sk: 'PROFILE' }),
  userIndex: (email: string) => ({ pk: 'USERS', sk: `USER#${email}` }),
  audit: (id: string) => ({ pk: 'AUDIT', sk: id }),
  slug: (slug: string) => ({ pk: `SLUG#${slug}`, sk: 'SLUG' }),
  apiKey: (email: string, id: string) => ({ pk: userPk(email), sk: `KEY#${id}` }),
  apiKeyRef: (hash: string) => ({ pk: `APIKEY#${hash}`, sk: 'APIKEY' }),
  name: (name: string) => ({ pk: `NAME#${name}`, sk: 'NAME' }),
  site: (siteId: string) => ({ pk: sitePk(siteId), sk: 'SITE' }),
  siteIndex: (email: string, name: string) => ({ pk: userPk(email), sk: `SITE#${name}` }),
  siteDirectory: (name: string) => ({ pk: 'SITES', sk: `SITE#${name}` }),
  siteGrant: (email: string, siteId: string) => ({ pk: userPk(email), sk: `SHARED#${siteId}` }),
  version: (siteId: string, id: string) => ({ pk: sitePk(siteId), sk: `VERSION#${id}` }),
  path: (siteId: string, folder: string) => ({ pk: sitePk(siteId), sk: `PATH#${folder}` }),
  pathDeploy: (siteId: string, versionId: string, folder: string) => ({
    pk: sitePk(siteId),
    sk: `PATHDEPLOY#${versionId}#${folder}`,
  }),
  group: (id: string) => ({ pk: groupPk(id), sk: 'GROUP' }),
  groupDirectory: (id: string) => ({ pk: 'GROUPS', sk: `GROUP#${id}` }),
  groupOwned: (email: string, id: string) => ({ pk: userPk(email), sk: `OWNS#${id}` }),
  groupName: (slug: string) => ({ pk: `GROUPNAME#${slug}`, sk: 'NAME' }),
  groupMember: (id: string, email: string) => ({ pk: groupPk(id), sk: `MEMBER#${email}` }),
  membership: (email: string, id: string) => ({ pk: userPk(email), sk: `GROUP#${id}` }),
  groupSite: (id: string, siteId: string) => ({ pk: groupPk(id), sk: `SITE#${siteId}` }),
  groupRole: (id: string, siteId: string) => ({ pk: groupPk(id), sk: `ROLE#${siteId}` }),
  comment: (siteId: string, id: string) => ({ pk: sitePk(siteId), sk: `COMMENT#${id}` }),
  reaction: (siteId: string, commentId: string, emoji: string, author: CommentAuthor) => ({
    pk: sitePk(siteId),
    sk: `REACTION#${commentId}#${emoji}#${author.kind === 'user' ? `U:${author.email}` : `G:${author.name}`}`,
  }),
  live: (siteId: string, connectionId: string) => ({
    pk: sitePk(siteId),
    sk: `LIVE#${connectionId}`,
  }),
  liveRef: (connectionId: string) => ({ pk: `LIVE#${connectionId}`, sk: 'LIVE' }),
  watch: (siteId: string, connectionId: string) => ({
    pk: sitePk(siteId),
    sk: `WATCH#${connectionId}`,
  }),
  watchRef: (connectionId: string) => ({ pk: `WATCH#${connectionId}`, sk: 'WATCH' }),
  siteSecret: (siteId: string, name: string) => ({ pk: sitePk(siteId), sk: `SECRET#${name}` }),
  siteMetric: (siteId: string, size: SiteMetricRecord['size'], bucket: string) => ({
    pk: sitePk(siteId),
    sk: `METRIC#${size}#${bucket}`,
  }),
  siteActivity: (siteId: string) => ({ pk: sitePk(siteId), sk: 'ACTIVITY' }),
  instanceMetric: (size: SiteMetricRecord['size'], bucket: string) => ({
    pk: 'METRICS',
    sk: `${size}#${bucket}`,
  }),
  serverSite: (siteId: string) => ({ pk: 'SERVERS', sk: `SITE#${siteId}` }),
  /** LEGACY (expand phase): where versions lived before the site-centric keys */
  legacyVersion: (email: string, siteId: string, id: string) => ({
    pk: userPk(email),
    sk: `VERSION#${siteId}#${id}`,
  }),
  oauthClient: (clientId: string) => ({ pk: `OAUTHCLIENT#${clientId}`, sk: 'CLIENT' }),
  oauthRequest: (id: string) => ({ pk: `OAUTHREQ#${id}`, sk: 'REQ' }),
  authCode: (hash: string) => ({ pk: `OAUTHCODE#${hash}`, sk: 'CODE' }),
  embedTicket: (hash: string) => ({ pk: `EMBED#${hash}`, sk: 'EMBED' }),
  grant: (email: string, id: string) => ({ pk: userPk(email), sk: `GRANT#${id}` }),
  refresh: (hash: string) => ({ pk: `REFRESH#${hash}`, sk: 'REFRESH' }),
  upload: (id: string) => ({ pk: `UPLOAD#${id}`, sk: 'UPLOAD' }),
  finalizeClaim: (storage: string, versionId: string) => ({
    pk: `FINALIZE#${storage}`,
    sk: `VERSION#${versionId}`,
  }),
  uploadFile: (uploadId: string, path: string) => ({
    pk: `UPLOAD#${uploadId}`,
    sk: `FILE#${path}`,
  }),
  notifyPrefs: (email: string) => ({ pk: userPk(email), sk: 'NOTIFYPREFS' }),
  notifyEvent: (id: string) => ({ pk: `NOTIFY#${id}`, sk: 'EVENT' }),
  fanOut: (minute: Minute, eventId: string) => ({ pk: duePk(minute), sk: `FANOUT#${eventId}` }),
  pending: (email: string, channel: ChannelId, siteId: string | null, eventId: string) => ({
    pk: userPk(email),
    sk: `${pendingPrefix(channel, siteId)}${eventId}`,
  }),
  batchPointer: (email: string, channel: ChannelId, siteId: string | null) => ({
    pk: userPk(email),
    sk: `NBATCH#${channel}#${siteKey(siteId)}`,
  }),
  batch: (b: BatchRef) => ({
    pk: duePk(b.due),
    sk: `${b.channel}#${b.email}#${siteKey(b.siteId)}`,
  }),
  notifyCursor: () => ({ pk: 'NOTIFY', sk: 'CURSOR' }),
  notifyStats: (hour: Hour) => ({ pk: 'NOTIFY', sk: `STATS#${hour}` }),
  notifyFailure: (id: string) => ({ pk: 'NOTIFY', sk: `FAILURE#${id}` }),
  instanceRate: (minute: Minute) => ({ pk: 'NOTIFY', sk: `RATE#${minute}` }),
  recipientRate: (email: string, hour: Hour) => ({ pk: userPk(email), sk: `NRATE#${hour}` }),
  mailTests: (email: string, hour: Hour) => ({ pk: userPk(email), sk: `NTEST#${hour}` }),
  sent: (email: string, id: string) => ({ pk: userPk(email), sk: `NSENT#${id}` }),
  suppression: (email: string) => ({ pk: `SUPPRESS#${email}`, sk: 'SUPPRESS' }),
  webhook: (siteId: string, id: string) => ({ pk: sitePk(siteId), sk: `WEBHOOK#${id}` }),
  webhookEvent: (siteId: string, eventId: string) => ({
    pk: sitePk(siteId),
    sk: `WHEVENT#${eventId}`,
  }),
  webhookDelivery: (d: WebhookDeliveryRef) => ({
    pk: `WHDUE#${d.due}`,
    sk: `${d.webhookId}#${d.eventId}`,
  }),
  webhookLog: (siteId: string, webhookId: string, id: string) => ({
    pk: sitePk(siteId),
    sk: `WHLOG#${webhookId}#${id}`,
  }),
  webhookCursor: () => ({ pk: 'WEBHOOK', sk: 'CURSOR' }),
  invitation: (email: string) => ({ pk: `INVITE#${email}`, sk: 'INVITE' }),
  invitationDirectory: (email: string) => ({ pk: 'INVITES', sk: `INVITE#${email}` }),
  signInLink: (hash: string) => ({ pk: `MAGIC#${hash}`, sk: 'MAGIC' }),
  signInLinkUsed: (hash: string) => ({ pk: `MAGIC#${hash}`, sk: 'USED' }),
  invitationCount: (email: string, day: Day) => ({ pk: userPk(email), sk: `NINVITE#${day}` }),
  signInLinkRate: (email: string, hour: Hour) => ({ pk: `MAGICRATE#${email}`, sk: hour }),
  signInLinkInstanceRate: (minute: Minute) => ({ pk: 'MAGICRATE', sk: minute }),
  revocation: (r: { dueAt: string; mac: string }) => ({ pk: 'REVOKED', sk: `${r.dueAt}#${r.mac}` }),
  maintenanceDue: (d: { dueAt: string; siteId: string }) => ({
    pk: 'MAINTAIN',
    sk: `DUE#${d.dueAt}#${d.siteId}`,
  }),
  maintenanceCursor: () => ({ pk: 'MAINTAIN', sk: 'CURSOR' }),
  routeFormat: () => ({ pk: 'ROUTES', sk: 'FORMAT' }),
  deleted: (kind: DeletedSiteRecord['kind'], id: string) => ({
    pk: 'DELETED',
    sk: `${kind === 'site' ? 'SITE' : 'PATH'}#${id}`,
  }),
  deletedAt: (r: DeletedSiteRecord) => ({
    pk: 'DELETED',
    sk: `AT#${r.deletedAt}#${deletedId(r)}`,
  }),
  deletedName: (r: DeletedSiteRecord) => ({
    pk: `DELETEDNAME#${r.name}`,
    sk: `${r.deletedAt}#${deletedId(r)}`,
  }),
  deletedTotals: () => ({ pk: 'DELETED', sk: 'TOTALS' }),
  viewCounting: () => ({ pk: 'VIEWS', sk: 'COUNTING' }),
  archivePolicy: () => ({ pk: 'ARCHIVE', sk: 'POLICY' }),
}

const reactionKey = (r: ReactionRecord) => key.reaction(r.siteId, r.commentId, r.emoji, r.author)

/** A deleted-site record's id: the site's, or the Path's storage id. */
function deletedId(r: Pick<DeletedSiteRecord, 'kind' | 'siteId' | 'pathId'>) {
  return r.kind === 'path' ? (r.pathId as string) : r.siteId
}

/** The outbox's partition for a minute. */
function duePk(minute: Minute) {
  return `NDUE#${minute}`
}
/** A batch's site in keys: `-` for events batched apart from any site. */
function siteKey(siteId: string | null) {
  return siteId ?? '-'
}
function pendingPrefix(channel: ChannelId, siteId: string | null) {
  return `NPEND#${channel}#${siteKey(siteId)}#`
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** How long outbox items live, from the time each names (§5.3 of the notifications design). */
const TTL = {
  event: 30 * DAY_MS,
  pending: 7 * DAY_MS,
  /** past its due minute: longer than a pending item lives, so a batch outlasts its items */
  batch: 8 * DAY_MS,
  stats: 48 * HOUR_MS,
  sent: 30 * DAY_MS,
  instanceRate: HOUR_MS,
  /** a webhook event's marker, and a delivery past its due minute: past the last retry */
  webhookDelivery: 8 * DAY_MS,
  webhookLog: 7 * DAY_MS,
  hourly: 2 * HOUR_MS,
  daily: 2 * DAY_MS,
}
const after = (at: string | Date, ms: number) => new Date(new Date(at).getTime() + ms).toISOString()
const minuteAfter = (minute: Minute, ms: number) => after(minuteStart(minute), ms)
/** How many times queueNotification re-reads after losing a race before it gives up. */
const QUEUE_ATTEMPTS = 10

/** The most operations one transaction takes (the Table port's limit). */
const TRANSACT_MAX = 25

/** How many single-item deletes run at once when clearing a set of items. */
const DELETE_CONCURRENCY = 10
/** How many single-item reads run at once when looking up a set of items. */
const READ_CONCURRENCY = 10

/** The slug claim's fields. */
interface GroupNameClaim {
  slug: string
  groupId: string
  owner: string
  createdAt: string
}

const bySlug = (groups: GroupRecord[]) => groups.sort((a, b) => compareSk(a.slug, b.slug))

/** Every listing field, so a field added to `SharedListing` can't be left out of the comparison. */
const LISTING_FIELDS = Object.keys({
  siteId: true,
  name: true,
  owner: true,
  createdAt: true,
  updatedAt: true,
  archived: true,
  live: true,
  restricted: true,
  thumbnailAt: true,
} satisfies Record<keyof SharedListing, true>) as (keyof SharedListing)[]

const sameListing = (a: SharedListing, b: SharedListing) =>
  LISTING_FIELDS.every(field => a[field] === b[field])

/**
 * `head`, then `pairs` (operations that must land together), as transactions of at most
 * TRANSACT_MAX: the first holds `head` and as many pairs as fit.
 */
function batches(head: TransactOp[], pairs: [TransactOp, TransactOp][]): TransactOp[][] {
  const out: TransactOp[][] = []
  let batch = [...head]
  for (const pair of pairs) {
    if (batch.length + 2 > TRANSACT_MAX) {
      out.push(batch)
      batch = []
    }
    batch.push(...pair)
  }
  if (batch.length) out.push(batch)
  return out
}

/**
 * Who holds a role item on the site, and which role: `USER#` and `GROUP#` partitions by key, an
 * owner before a publisher (someone in both is an owner). The creator has none: their index item
 * stands in for it.
 */
function roleHolders(site: SiteRecord | null): Map<string, SiteRoleName> {
  const out = new Map<string, SiteRoleName>()
  if (!site) return out
  const add = (list: SiteRecord['owners'], role: SiteRoleName) => {
    for (const email of list.emails) {
      const k = userPk(email)
      if (email !== site.email && !out.has(k)) out.set(k, role)
    }
    for (const id of list.groups) {
      const k = groupPk(id)
      if (!out.has(k)) out.set(k, role)
    }
  }
  add(site.owners, 'owner')
  add(site.publishers, 'publisher')
  return out
}

const roleKey = (holder: string, siteId: string) => ({ pk: holder, sk: `ROLE#${siteId}` })

const newestFirst = <T extends { createdAt: string }>(xs: T[]) =>
  xs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))

/**
 * LEGACY (expand phase): of two copies of one version, the complete one (versions only ever go
 * pending → complete), else the first.
 */
function newerVersion(a: VersionRecord | null, b: VersionRecord | null) {
  if (!a) return b
  if (!b) return a
  return b.status === 'complete' && a.status !== 'complete' ? b : a
}

/** The users index item's fields for a user. */
const summaryOf = (user: User): UserSummary => ({
  email: user.email,
  name: user.name,
  picture: user.picture,
  userSlug: user.userSlug,
  createdAt: user.createdAt,
  lastSignInAt: user.lastSignInAt ?? null,
  ...(user.accessDeniedAt ? { accessDeniedAt: user.accessDeniedAt } : {}),
})

/** Whether `a` (absent: never) falls on the same UTC day as `b`. */
function sameUtcDay(a: string | undefined, b: string) {
  const day = (iso: string | undefined) => {
    const t = iso === undefined ? Number.NaN : Date.parse(iso)
    return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10)
  }
  const dayA = day(a)
  return dayA !== null && dayA === day(b)
}

/** Run a write whose failed condition just means "no": returns false instead of throwing. */
async function unless(write: Promise<unknown>): Promise<boolean> {
  try {
    await write
    return true
  } catch (err) {
    if (err instanceof ConditionFailed) return false
    throw err
  }
}

export class Records implements Store {
  constructor(private table: Table) {}

  private async read<T>(kind: Kind, k: { pk: string; sk: string }): Promise<T | null> {
    const item = await this.table.get(k.pk, k.sk)
    return item ? decode<T>(kind, item) : null
  }

  /** Every live item of `pk` under `skPrefix`, in sk byte order. */
  private async list<T>(kind: Kind, pk: string, skPrefix: string): Promise<T[]> {
    const out: T[] = []
    let cursor: string | undefined
    do {
      const page = await this.table.query(pk, { skPrefix, cursor })
      for (const item of page.items) out.push(decode<T>(kind, item))
      cursor = page.cursor
    } while (cursor)
    return out
  }

  private deleteAll(keys: { pk: string; sk: string }[]) {
    return mapLimit(keys, DELETE_CONCURRENCY, k => this.table.delete(k.pk, k.sk))
  }

  // --- users ---

  getUser(email: string) {
    return this.read<User>('user', key.user(email))
  }

  async upsertUser(
    input: { email: string; name: string; picture: string | null; preferredSlug: string },
    now: string
  ) {
    const existing = await this.getUser(input.email)
    if (existing) {
      const user: User = {
        ...existing,
        name: input.name,
        picture: input.picture,
        updatedAt: now,
        lastSignInAt: now,
      }
      // The record always, so its lastSignInAt is exact (invitations read it); the index item only
      // when what it shows changed: the name, the picture, or the day (UTC) of the last sign-in.
      // The index is never read here. Every write of it writes the record too, in one transact,
      // so after either write the index has the record's name and picture and a lastSignInAt on
      // the record's day; a record-only write keeps both, as it changes neither and stays on that
      // day. Pairs stored by writes of both at once, and by migration 0003 (which copied the
      // record's own lastSignInAt), start that way. So when the record already shows this name
      // and picture from earlier today, so does the index. That holds only while nothing changed
      // the record since it was read: the record-only write is conditional on its `updatedAt`
      // (every write sets it to its `now`, so only another sign-in in the same millisecond could
      // slip past), and on a race falls back to writing both. The slug and createdAt never change
      // after creation, so the whole record is written over the live one.
      const indexCurrent =
        existing.name === input.name &&
        (existing.picture ?? null) === input.picture &&
        sameUtcDay(existing.lastSignInAt, now)
      if (
        indexCurrent &&
        (await unless(
          this.table.put(
            encode('user', key.user(user.email), user),
            fieldEquals('updatedAt', existing.updatedAt)
          )
        ))
      ) {
        return user
      }
      const written = await unless(
        this.table.transact([
          { put: encode('user', key.user(user.email), user), cond: ifExists },
          { put: encode('userindex', key.userIndex(user.email), summaryOf(user)) },
        ])
      )
      if (written) return user
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      const userSlug = slugCandidate(input.preferredSlug, attempt)
      const user: User = {
        email: input.email,
        name: input.name,
        picture: input.picture,
        userSlug,
        createdAt: now,
        updatedAt: now,
        lastSignInAt: now,
      }
      try {
        await this.table.transact([
          { put: encode('slug', key.slug(userSlug), { email: input.email }), cond: ifAbsent },
          { put: encode('user', key.user(input.email), user), cond: ifAbsent },
          { put: encode('userindex', key.userIndex(input.email), summaryOf(user)) },
        ])
        return user
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
        // Either the slug is taken or a concurrent login created this user.
        const raced = await this.getUser(input.email)
        if (raced) return raced
      }
    }
    throw new Error('Could not allocate a unique user slug')
  }

  async endUserAccess(email: string, at: string) {
    const { pk, sk } = key.user(email)
    if (
      !(await unless(
        this.table.update(pk, sk, { set: { accessEndedAt: at, accessDeniedAt: at } }, ifExists)
      ))
    ) {
      return false
    }
    await this.markUserIndexDenied(email, at)
    return true
  }

  async restoreUserAccess(email: string) {
    const { pk, sk } = key.user(email)
    if (
      !(await unless(this.table.update(pk, sk, { set: { accessDeniedAt: undefined } }, ifExists)))
    ) {
      return false
    }
    await this.markUserIndexDenied(email, undefined)
    return true
  }

  /**
   * The users index's copy of the deny, for the admins' list only: the user record decides, so
   * this is written after it, and an index item that is missing is left so.
   */
  private async markUserIndexDenied(email: string, at: string | undefined) {
    const { pk, sk } = key.userIndex(email)
    await unless(this.table.update(pk, sk, { set: { accessDeniedAt: at } }, ifExists))
  }

  async listUsers(opts: { prefix?: string; limit: number; cursor?: string }) {
    const page = await this.table.query('USERS', {
      skPrefix: `USER#${opts.prefix ?? ''}`,
      limit: opts.limit,
      cursor: opts.cursor,
    })
    return {
      users: page.items.map(i => decode<UserSummary>('userindex', i)),
      ...(page.cursor ? { cursor: page.cursor } : {}),
    }
  }

  // --- site secrets and server sites ---

  async listSiteSecrets(siteId: string) {
    return this.list<SiteSecretRecord>('sitesecret', sitePk(siteId), 'SECRET#')
  }

  async putSiteSecret(secret: SiteSecretRecord, max: number) {
    const k = key.siteSecret(secret.siteId, secret.name)
    const item = encode('sitesecret', k, secret)
    if (await this.table.get(k.pk, k.sk)) {
      await this.table.put(item)
      return true
    }
    // A count read then a conditional write: two new names racing may both pass at the cap.
    if ((await this.listSiteSecrets(secret.siteId)).length >= max) return false
    try {
      await this.table.put(item, ifAbsent)
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
      await this.table.put(item)
    }
    return true
  }

  async deleteSiteSecret(siteId: string, name: string) {
    const k = key.siteSecret(siteId, name)
    try {
      await this.table.delete(k.pk, k.sk, ifExists)
      return true
    } catch (err) {
      if (err instanceof ConditionFailed) return false
      throw err
    }
  }

  async markServerSite(siteId: string, name: string, on: boolean) {
    const k = key.serverSite(siteId)
    if (on) await this.table.put(encode('serversite', k, { siteId, name }))
    else await this.table.delete(k.pk, k.sk)
  }

  async serverSites(siteId: string) {
    const items = await this.list<{ siteId: string }>('serversite', 'SERVERS', 'SITE#')
    return { count: items.length, listed: items.some(i => i.siteId === siteId) }
  }

  // --- audit ---

  async addAuditEntry(entry: AuditRecord) {
    await this.table.put(encode('audit', key.audit(entry.id), entry), ifAbsent)
  }

  async listAuditEntries(limit: number) {
    const page = await this.table.query('AUDIT', { reverse: true, limit })
    return page.items.map(i => decode<AuditRecord>('audit', i))
  }

  // --- API keys ---

  async createApiKey(apiKey: ApiKeyRecord) {
    await this.table.transact([
      { put: encode('apikey', key.apiKey(apiKey.email, apiKey.id), apiKey), cond: ifAbsent },
      {
        put: encode('apikeyref', key.apiKeyRef(apiKey.hash), {
          email: apiKey.email,
          id: apiKey.id,
        }),
        cond: ifAbsent,
      },
    ])
  }

  async findApiKeyByHash(hash: string) {
    const ref = await this.read<{ email: string; id: string }>('apikeyref', key.apiKeyRef(hash))
    return ref ? this.read<ApiKeyRecord>('apikey', key.apiKey(ref.email, ref.id)) : null
  }

  async listApiKeys(email: string) {
    return newestFirst(await this.list<ApiKeyRecord>('apikey', userPk(email), 'KEY#'))
  }

  async deleteApiKey(email: string, id: string) {
    const apiKey = await this.read<ApiKeyRecord>('apikey', key.apiKey(email, id))
    if (!apiKey) return false
    await this.table.transact([
      { delete: key.apiKey(email, id) },
      { delete: key.apiKeyRef(apiKey.hash) },
    ])
    return true
  }

  async touchApiKey(email: string, id: string, at: string) {
    const { pk, sk } = key.apiKey(email, id)
    await unless(this.table.update(pk, sk, { set: { lastUsedAt: at } }))
  }

  // --- sites and name claims ---

  getNameClaim(name: string) {
    return this.read<NameClaim>('name', key.name(name))
  }

  async findSite(name: string) {
    const claim = await this.getNameClaim(name)
    if (!claim) return null
    const [record, index] = await Promise.all([
      this.read<SiteRecord>('site', key.site(claim.siteId)),
      this.read<SiteRecord>('site', key.siteIndex(claim.email, name)),
    ])
    // A copy of another site (a stale index item) holds nothing. LEGACY (expand phase): the index
    // item may be the newer copy (written by a rolled-back Lambda, or the only one before 0001).
    const copies = [record, index].filter((s): s is SiteRecord => s?.id === claim.siteId)
    return copies.reduce<SiteRecord | null>(
      (newest, s) => (newest && newest.updatedAt >= s.updatedAt ? newest : s),
      null
    )
  }

  async listSites(email: string) {
    const sites = await this.list<SiteRecord>('site', userPk(email), 'SITE#')
    return sites.sort((a, b) => a.name.localeCompare(b.name))
  }

  listRoleSites(email: string) {
    return this.list<SiteRoleRecord>('siterole', userPk(email), 'ROLE#')
  }

  listGroupRoleSites(groupId: string) {
    return this.list<SiteRoleRecord>('siterole', groupPk(groupId), 'ROLE#')
  }

  async createSite(site: SiteRecord) {
    const claim: NameClaim = {
      name: site.name,
      email: site.email,
      siteId: site.id,
      createdAt: site.createdAt,
    }
    try {
      await this.table.transact([
        { put: encode('name', key.name(site.name), claim), cond: ifAbsent },
        { put: encode('site', key.site(site.id), site), cond: ifAbsent },
        { put: encode('site', key.siteIndex(site.email, site.name), site), cond: ifAbsent },
        { put: encode('sitedirectory', key.siteDirectory(site.name), directoryOf(site)) },
      ])
      return site
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
      const existing = await this.findSite(site.name)
      if (existing?.email === site.email) return existing
      const owner = await this.getNameClaim(site.name)
      if (owner && owner.email !== site.email) return null
      throw err
    }
  }

  async putSite(site: SiteRecord, opts: { ifCurrentVersion?: string } = {}) {
    // The stored site this save may replace: the one the condition below guards, and the one the
    // other items are kept in step with. A save of a copy read before another save fails here,
    // before anything is written, so a stale audience or role list never brings back the items
    // that save removed.
    const { stored, record } = await this.storedSite(site)
    if (!stored) throw new SiteChanged()
    if (opts.ifCurrentVersion !== undefined && stored.currentVersionId !== opts.ifCurrentVersion) {
      throw new ConditionFailed()
    }
    // Absent counts as 0: a record without a revision is replaced only while it still has none.
    const read = site.revision || undefined
    if ((stored.revision || undefined) !== read) throw new SiteChanged()
    const next: SiteRecord = { ...site, revision: (read ?? 0) + 1 }
    const before = stored.audience
    const after = next.audience
    const listing = listingOf(next)
    const relist = !sameListing(listingOf(stored), listing)
    const entry = directoryOf(next)
    const rewriteDirectory = relist || directoryOf(stored).access !== entry.access
    const removed: TransactOp[] = [
      ...before.emails
        .filter(email => !after.emails.includes(email) && email !== next.email)
        .map(email => ({ delete: key.siteGrant(email, next.id) })),
      ...before.groups
        .filter(groupId => !after.groups.includes(groupId))
        .map(groupId => ({ delete: key.groupSite(groupId, next.id) })),
    ]
    const holders = roleHolders(next)
    for (const holder of roleHolders(stored).keys()) {
      if (!holders.has(holder)) removed.push({ delete: roleKey(holder, next.id) })
    }
    const written: TransactOp[] = [
      ...after.emails
        .filter(email => email !== next.email && (relist || !before.emails.includes(email)))
        .map(email => {
          const grant: SiteGrantRecord = { email, ...listing }
          return { put: encode('sitegrant', key.siteGrant(email, next.id), grant) }
        }),
      ...after.groups
        .filter(groupId => relist || !before.groups.includes(groupId))
        .map(groupId => {
          const item: GroupSiteRecord = { groupId, ...listing }
          return { put: encode('groupsite', key.groupSite(groupId, next.id), item) }
        }),
      ...[...holders].map(([holder, role]) => {
        const item: SiteRoleRecord = { ...next, role }
        return { put: encode('siterole', roleKey(holder, next.id), item) }
      }),
    ]
    // The record is the copy guarded. LEGACY (expand phase): a site with only its index item
    // guards that instead, and gains its record only while it still has none.
    const guard = fieldEquals('revision', read)
    const head: TransactOp[] = [
      { put: encode('site', key.site(next.id), next), cond: record ? guard : ifAbsent },
      {
        put: encode('site', key.siteIndex(next.email, next.name), next),
        ...(record ? {} : { cond: guard }),
      },
      ...(rewriteDirectory
        ? [{ put: encode('sitedirectory', key.siteDirectory(next.name), entry) }]
        : []),
    ]
    // Removals go in the site's own transaction when they fit, so they land only with it. When
    // there are more, they land first in their own batches, while the stored site still names
    // them, so an interrupted write never leaves an item for someone outside the stored audience
    // (the header has the rest of the story).
    let ops: TransactOp[] = [...head, ...removed, ...written]
    if (head.length + removed.length > TRANSACT_MAX) {
      for (let i = 0; i < removed.length; i += TRANSACT_MAX) {
        await this.table.transact(removed.slice(i, i + TRANSACT_MAX))
      }
      ops = [...head, ...written]
    }
    try {
      await this.table.transact(ops.slice(0, TRANSACT_MAX))
    } catch (err) {
      // The site's own ops are the only conditional ones: someone saved it since the read above.
      if (err instanceof ConditionFailed) throw new SiteChanged()
      throw err
    }
    site.revision = next.revision
    for (let i = TRANSACT_MAX; i < ops.length; i += TRANSACT_MAX) {
      await this.table.transact(ops.slice(i, i + TRANSACT_MAX))
    }
  }

  /**
   * The site as stored, by its id: the newer of its record and its index item, and the record.
   * LEGACY (expand phase): the index item may be the newer copy, as in `findSite`, or the only one.
   */
  private async storedSite(site: SiteRecord) {
    const [record, index] = await Promise.all([
      this.read<SiteRecord>('site', key.site(site.id)),
      this.read<SiteRecord>('site', key.siteIndex(site.email, site.name)),
    ])
    const copies = [record, index].filter((s): s is SiteRecord => s?.id === site.id)
    const stored = copies.reduce<SiteRecord | null>(
      (newest, s) => (newest && newest.updatedAt >= s.updatedAt ? newest : s),
      null
    )
    return { stored, record: record?.id === site.id ? record : null }
  }

  listSiteGrants(email: string) {
    return this.list<SiteGrantRecord>('sitegrant', userPk(email), 'SHARED#')
  }

  async getSiteById(siteId: string) {
    return this.read<SiteRecord>('site', key.site(siteId))
  }

  async hasSiteRecords(siteId: string) {
    const pk = sitePk(siteId)
    if (await this.table.get(pk, 'SITE')) return true
    for (const skPrefix of ['VERSION#', 'PATH#', 'COMMENT#']) {
      if ((await this.table.query(pk, { skPrefix, limit: 1 })).items.length > 0) return true
    }
    return false
  }

  // --- deleted sites ---

  async putDeletedSite(record: DeletedSiteRecord) {
    const written = await unless(
      this.table.transact([
        {
          put: encode('deletedsite', key.deleted(record.kind, deletedId(record)), record),
          cond: ifAbsent,
        },
        { put: encode('deletedsite', key.deletedAt(record), record) },
        { put: encode('deletedsite', key.deletedName(record), record) },
      ])
    )
    if (written) await this.addDeletedTotals(record, 1)
    return written
  }

  getDeletedSite(kind: DeletedSiteRecord['kind'], id: string) {
    return this.read<DeletedSiteRecord>('deletedsite', key.deleted(kind, id))
  }

  async listDeletedSites(opts: {
    name?: string
    limit: number
    cursor?: string
    order?: 'newest' | 'oldest'
  }) {
    const paging = {
      reverse: opts.order !== 'oldest',
      limit: opts.limit,
      ...(opts.cursor ? { cursor: opts.cursor } : {}),
    }
    const page =
      opts.name === undefined
        ? await this.table.query('DELETED', { skPrefix: 'AT#', ...paging })
        : await this.table.query(`DELETEDNAME#${opts.name}`, paging)
    return {
      records: page.items.map(i => decode<DeletedSiteRecord>('deletedsite', i)),
      ...(page.cursor ? { cursor: page.cursor } : {}),
    }
  }

  async oldestDeletedSites(opts: { limit: number; after?: DeletedSiteRecord }) {
    const page = await this.table.query('DELETED', {
      skPrefix: 'AT#',
      limit: opts.limit,
      ...(opts.after ? { cursor: encodeCursor(key.deletedAt(opts.after).sk) } : {}),
    })
    return page.items.map(i => decode<DeletedSiteRecord>('deletedsite', i))
  }

  async markRestoring(
    record: DeletedSiteRecord,
    restoring: NonNullable<DeletedSiteRecord['restoring']>
  ) {
    const k = key.deleted(record.kind, deletedId(record))
    // Never while a purge is under way: the condition is what keeps the two apart.
    const notPurging = fieldEquals('purging', undefined)
    return unless(this.table.update(k.pk, k.sk, { set: { restoring } }, notPurging))
  }

  async markPurging(record: DeletedSiteRecord, purging: NonNullable<DeletedSiteRecord['purging']>) {
    const k = key.deleted(record.kind, deletedId(record))
    const notRestoring = fieldEquals('restoring', undefined)
    return unless(this.table.update(k.pk, k.sk, { set: { purging } }, notRestoring))
  }

  async deleteDeletedSite(record: DeletedSiteRecord) {
    const removed = await unless(
      this.table.transact([
        { delete: key.deleted(record.kind, deletedId(record)), cond: ifExists },
        { delete: key.deletedAt(record) },
        { delete: key.deletedName(record) },
      ])
    )
    if (removed) await this.addDeletedTotals(record, -1)
    return removed
  }

  async deletedTotals(): Promise<DeletedTotals> {
    const item = await this.table.get(key.deletedTotals().pk, key.deletedTotals().sk)
    const n = (field: string) => Math.max(0, Number(item?.[field] ?? 0) || 0)
    return { sites: n('sites'), paths: n('paths'), bytes: n('bytes') }
  }

  /**
   * Add a record to the totals (`sign` 1) or take it off (-1). After the record's own write, not
   * in its transaction (a transaction can't add), so a crash between the two leaves the totals
   * off by one record: they are a guide, and read as never below zero.
   */
  private async addDeletedTotals(record: DeletedSiteRecord, sign: 1 | -1) {
    const add: Record<string, number> = { bytes: sign * record.bytes }
    add[record.kind === 'site' ? 'sites' : 'paths'] = sign
    const k = key.deletedTotals()
    for (;;) {
      try {
        await this.table.update(k.pk, k.sk, { add })
        return
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
      }
      const item = encode('deletedtotals', k, { sites: 0, paths: 0, ...add })
      if (await unless(this.table.put(item, ifAbsent))) return
    }
  }

  async knownEmails(emails: readonly string[]) {
    const found = await mapLimit([...emails], READ_CONCURRENCY, async email =>
      (await this.table.get('USERS', key.userIndex(email).sk)) ? email : null
    )
    return new Set(found.filter((e): e is string => e !== null))
  }

  async deleteSite(site: SiteRecord) {
    // Its Paths' versions, then the partition (versions, Paths and anything else a site owns), so
    // an interrupted delete leaves the site findable and the delete can be repeated.
    for (const path of await this.listPaths(site.id)) {
      const versions = await this.table.query(sitePk(path.id))
      const legacy = await this.table.query(userPk(site.email), { skPrefix: `VERSION#${path.id}#` })
      await this.deleteAll([...versions.items, ...legacy.items])
    }
    const owned = await this.table.query(sitePk(site.id))
    const legacy = await this.table.query(userPk(site.email), {
      skPrefix: `VERSION#${site.id}#`,
    })
    const rest = owned.items.filter(i => i.sk !== 'SITE')
    const grants = site.audience.emails.map(email => key.siteGrant(email, site.id))
    const groups = site.audience.groups.map(groupId => key.groupSite(groupId, site.id))
    const roles = [...roleHolders(site).keys()].map(holder => roleKey(holder, site.id))
    await this.deleteAll([
      ...rest,
      ...legacy.items,
      ...grants,
      ...groups,
      ...roles,
      key.serverSite(site.id),
    ])
    // Release the name claim and the directory item only if they are this site's (or absent). If
    // another site holds the name, the site is still deleted and the holder's items kept.
    const ops: TransactOp[] = [
      { delete: key.site(site.id) },
      { delete: key.siteIndex(site.email, site.name) },
    ]
    const ours = fieldEquals('siteId', site.id, { orAbsent: true })
    const named: TransactOp[] = [
      { delete: key.siteDirectory(site.name), cond: ours },
      { delete: key.name(site.name), cond: ours },
    ]
    if (!(await unless(this.table.transact([...ops, ...named])))) await this.table.transact(ops)
  }

  // --- groups ---

  /** The group, its directory copy and its owner's copy. */
  private groupOps(group: GroupRecord, cond?: typeof ifAbsent): TransactOp[] {
    return [
      { put: encode('group', key.group(group.id), group), ...(cond ? { cond } : {}) },
      { put: encode('group', key.groupDirectory(group.id), group) },
      { put: encode('group', key.groupOwned(group.owner, group.id), group) },
    ]
  }

  /** A member item and its membership, added or removed together. */
  private memberPairs(
    group: GroupRecord,
    members: { add: readonly string[]; remove: readonly string[] },
    at: string
  ): [TransactOp, TransactOp][] {
    const added = members.add.map((email): [TransactOp, TransactOp] => [
      {
        put: encode('groupmember', key.groupMember(group.id, email), {
          groupId: group.id,
          email,
          addedAt: at,
        }),
      },
      {
        put: encode('membership', key.membership(email, group.id), {
          groupId: group.id,
          email,
          addedAt: at,
        }),
      },
    ])
    const removed = members.remove.map((email): [TransactOp, TransactOp] => [
      { delete: key.groupMember(group.id, email) },
      { delete: key.membership(email, group.id) },
    ])
    return [...added, ...removed]
  }

  async createGroup(group: GroupRecord, members: readonly string[]) {
    const claim: GroupNameClaim = {
      slug: group.slug,
      groupId: group.id,
      owner: group.owner,
      createdAt: group.createdAt,
    }
    const pairs = this.memberPairs(group, { add: members, remove: [] }, group.createdAt)
    const [first = [], ...rest] = batches(
      [
        { put: encode('groupname', key.groupName(group.slug), claim), cond: ifAbsent },
        ...this.groupOps(group, ifAbsent),
      ],
      pairs
    )
    try {
      await this.table.transact(first)
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
      if (await this.read<GroupNameClaim>('groupname', key.groupName(group.slug))) return null
      throw err
    }
    for (const batch of rest) await this.table.transact(batch)
    return group
  }

  async findGroup(slug: string) {
    const claim = await this.read<GroupNameClaim>('groupname', key.groupName(slug))
    if (!claim) return null
    const group = await this.read<GroupRecord>('group', key.group(claim.groupId))
    return group?.slug === slug ? group : null
  }

  async getGroups(ids: readonly string[]) {
    const found = await mapLimit([...ids], READ_CONCURRENCY, id =>
      this.read<GroupRecord>('group', key.group(id))
    )
    return found.filter((g): g is GroupRecord => g !== null)
  }

  async listGroups() {
    return bySlug(await this.list<GroupRecord>('group', 'GROUPS', 'GROUP#'))
  }

  async listOwnedGroups(email: string) {
    return bySlug(await this.list<GroupRecord>('group', userPk(email), 'OWNS#'))
  }

  async listGroupMembers(groupId: string) {
    const members = await this.list<{ email: string }>('groupmember', groupPk(groupId), 'MEMBER#')
    return members.map(m => m.email)
  }

  async isNamedAnywhere(email: string) {
    const [grants, memberships] = await Promise.all([
      this.table.query(userPk(email), { skPrefix: 'SHARED#', limit: 1 }),
      this.table.query(userPk(email), { skPrefix: 'GROUP#', limit: 1 }),
    ])
    return grants.items.length + memberships.items.length > 0
  }

  async listMemberships(email: string) {
    const items = await this.list<{ groupId: string }>('membership', userPk(email), 'GROUP#')
    return items.map(m => m.groupId)
  }

  async putGroup(
    group: GroupRecord,
    members?: { add: readonly string[]; remove: readonly string[] }
  ) {
    const pairs = members ? this.memberPairs(group, members, group.updatedAt) : []
    for (const batch of batches(this.groupOps(group), pairs)) await this.table.transact(batch)
  }

  listGroupSites(groupId: string) {
    return this.list<GroupSiteRecord>('groupsite', groupPk(groupId), 'SITE#')
  }

  async deleteGroup(group: GroupRecord) {
    // Members, memberships and site items first, so an interrupted delete leaves the group
    // findable and the delete can be repeated.
    const [members, sites, roles] = await Promise.all([
      this.listGroupMembers(group.id),
      this.listGroupSites(group.id),
      this.listGroupRoleSites(group.id),
    ])
    await this.deleteAll([
      ...members.flatMap(email => [
        key.membership(email, group.id),
        key.groupMember(group.id, email),
      ]),
      ...sites.map(s => key.groupSite(group.id, s.siteId)),
      ...roles.map(s => key.groupRole(group.id, s.id)),
    ])
    await this.table.transact([
      { delete: key.group(group.id) },
      { delete: key.groupDirectory(group.id) },
      { delete: key.groupOwned(group.owner, group.id) },
      {
        delete: key.groupName(group.slug),
        cond: fieldEquals('groupId', group.id, { orAbsent: true }),
      },
    ])
  }

  // --- versions ---

  async getVersion(site: SiteRef, id: string) {
    const [version, legacy] = await Promise.all([
      this.read<VersionRecord>('version', key.version(site.id, id)),
      this.read<VersionRecord>('version', key.legacyVersion(site.email, site.id, id)),
    ])
    return newerVersion(version, legacy)
  }

  async putVersion(site: SiteRef, version: VersionRecord) {
    await this.table.transact([
      { put: encode('version', key.version(site.id, version.id), version) },
      { put: encode('version', key.legacyVersion(site.email, site.id, version.id), version) },
    ])
  }

  /** In version-id byte order. */
  async listVersions(site: SiteRef) {
    const [versions, legacy] = await Promise.all([
      this.list<VersionRecord>('version', sitePk(site.id), 'VERSION#'),
      this.list<VersionRecord>('version', userPk(site.email), `VERSION#${site.id}#`),
    ])
    const byId = new Map<string, VersionRecord>()
    for (const v of [...versions, ...legacy]) {
      byId.set(v.id, newerVersion(byId.get(v.id) ?? null, v) as VersionRecord)
    }
    return [...byId.values()].sort((a, b) => compareSk(a.id, b.id))
  }

  async moveVersion(site: SiteRef, from: VersionRecord['status'], version: VersionRecord) {
    return unless(
      this.table.transact([
        {
          put: encode('version', key.version(site.id, version.id), version),
          cond: fieldEquals('status', from),
        },
        { put: encode('version', key.legacyVersion(site.email, site.id, version.id), version) },
      ])
    )
  }

  async deleteVersion(site: SiteRef, id: string) {
    await this.table.transact([
      { delete: key.version(site.id, id) },
      { delete: key.legacyVersion(site.email, site.id, id) },
    ])
  }

  // --- Paths ---

  getPath(siteId: string, folder: string) {
    return this.read<PathRecord>('path', key.path(siteId, folder))
  }

  listPaths(siteId: string) {
    return this.list<PathRecord>('path', sitePk(siteId), 'PATH#')
  }

  createPath(path: PathRecord) {
    return unless(
      this.table.put(encode('path', key.path(path.siteId, path.folder), path), ifAbsent)
    )
  }

  async putPath(path: PathRecord, opts: { ifCurrentVersion?: string } = {}) {
    const item = encode('path', key.path(path.siteId, path.folder), path)
    if (opts.ifCurrentVersion === undefined) return this.table.put(item)
    await this.table.put(item, fieldEquals('currentVersionId', opts.ifCurrentVersion))
  }

  async deletePath(site: SiteRef, path: PathRecord) {
    // Its versions first (both copies), so an interrupted delete leaves the Path findable and the
    // delete can be repeated.
    const versions = await this.table.query(sitePk(path.id))
    const legacy = await this.table.query(userPk(site.email), { skPrefix: `VERSION#${path.id}#` })
    await this.deleteAll([...versions.items, ...legacy.items])
    await this.table.delete(
      key.path(path.siteId, path.folder).pk,
      key.path(path.siteId, path.folder).sk
    )
  }

  async notePathDeploy(siteId: string, versionId: string, folder: string, expiresAt: string) {
    const item = { siteId, versionId, folder, expiresAt }
    await this.table.put(encode('pathdeploy', key.pathDeploy(siteId, versionId, folder), item))
  }

  async pathDeploys(siteId: string, versionId: string) {
    const items = await this.list<{ folder: string }>(
      'pathdeploy',
      sitePk(siteId),
      `PATHDEPLOY#${versionId}#`
    )
    return items.map(i => i.folder)
  }

  // --- comments ---

  createComment(comment: CommentRecord) {
    return unless(
      this.table.put(encode('comment', key.comment(comment.siteId, comment.id), comment), ifAbsent)
    )
  }

  getComment(siteId: string, id: string) {
    return this.read<CommentRecord>('comment', key.comment(siteId, id))
  }

  /** In id byte order. */
  listComments(siteId: string) {
    return this.list<CommentRecord>('comment', sitePk(siteId), 'COMMENT#')
  }

  async updateResponse(siteId: string, id: string, respondent: string, update: ResponseUpdate) {
    const { pk, sk } = key.comment(siteId, id)
    try {
      const item = await this.table.update(
        pk,
        sk,
        { set: update },
        fieldEquals('respondent', respondent)
      )
      return decode<CommentRecord>('comment', item)
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async editComment(siteId: string, id: string, edit: CommentEdit) {
    const { pk, sk } = key.comment(siteId, id)
    try {
      const item = await this.table.update(pk, sk, { set: edit }, ifExists)
      return decode<CommentRecord>('comment', item)
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async moveCommentPin(siteId: string, id: string, anchor: CommentAnchor) {
    const { pk, sk } = key.comment(siteId, id)
    try {
      const item = await this.table.update(pk, sk, { set: { anchor } }, ifExists)
      return decode<CommentRecord>('comment', item)
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async resolveComment(
    siteId: string,
    id: string,
    resolution: Pick<CommentRecord, 'resolvedAt' | 'resolvedBy'>
  ) {
    const { pk, sk } = key.comment(siteId, id)
    try {
      const item = await this.table.update(pk, sk, { set: resolution }, ifExists)
      return decode<CommentRecord>('comment', item)
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async deleteComment(siteId: string, id: string) {
    const comment = await this.getComment(siteId, id)
    if (!comment) return false
    // Replies first, so an interrupted delete leaves the thread to delete again. A reply written
    // while its thread is deleted is an orphan: lists drop it, deleting the site removes it.
    // Reactions before their comments, for the same reason.
    const replies =
      comment.parentId === null
        ? (await this.listComments(siteId)).filter(c => c.parentId === id)
        : []
    const doomed = new Set([id, ...replies.map(r => r.id)])
    const reactions =
      replies.length > 0
        ? (await this.listReactions(siteId)).filter(r => doomed.has(r.commentId))
        : await this.listReactions(siteId, id)
    await this.deleteAll(reactions.map(reactionKey))
    await this.deleteAll(replies.map(r => key.comment(siteId, r.id)))
    const { pk, sk } = key.comment(siteId, id)
    return (await this.table.delete(pk, sk)) !== null
  }

  putReaction(reaction: ReactionRecord) {
    const k = reactionKey(reaction)
    return unless(this.table.put(encode('reaction', k, reaction), ifAbsent))
  }

  async deleteReaction(siteId: string, commentId: string, emoji: string, author: CommentAuthor) {
    const { pk, sk } = key.reaction(siteId, commentId, emoji, author)
    return (await this.table.delete(pk, sk)) !== null
  }

  listReactions(siteId: string, commentId?: string) {
    const prefix = commentId === undefined ? 'REACTION#' : `REACTION#${commentId}#`
    return this.list<ReactionRecord>('reaction', sitePk(siteId), prefix)
  }

  // --- live rooms ---

  async putLiveConnection(c: LiveConnectionRecord) {
    await this.table.transact([
      { put: encode('live', key.live(c.siteId, c.connectionId), c) },
      { put: encode('liveref', key.liveRef(c.connectionId), c) },
    ])
  }

  getLiveConnection(connectionId: string) {
    return this.read<LiveConnectionRecord>('liveref', key.liveRef(connectionId))
  }

  listLiveConnections(siteId: string) {
    return this.list<LiveConnectionRecord>('live', sitePk(siteId), 'LIVE#')
  }

  async deleteLiveConnection(connectionId: string) {
    const c = await this.getLiveConnection(connectionId)
    if (!c) return null
    // The room's item first: a lookup left behind by an interrupted delete expires on its own.
    const room = key.live(c.siteId, connectionId)
    const ref = key.liveRef(connectionId)
    await this.table.delete(room.pk, room.sk)
    await this.table.delete(ref.pk, ref.sk)
    return c
  }

  async putWatchConnection(c: WatchConnectionRecord) {
    await this.table.transact([
      { put: encode('watch', key.watch(c.siteId, c.connectionId), c) },
      { put: encode('watchref', key.watchRef(c.connectionId), c) },
    ])
  }

  getWatchConnection(connectionId: string) {
    return this.read<WatchConnectionRecord>('watchref', key.watchRef(connectionId))
  }

  listWatchConnections(siteId: string) {
    return this.list<WatchConnectionRecord>('watch', sitePk(siteId), 'WATCH#')
  }

  async deleteWatchConnection(connectionId: string) {
    const c = await this.getWatchConnection(connectionId)
    if (!c) return null
    // The site's item first: a lookup left behind by an interrupted delete expires on its own.
    const site = key.watch(c.siteId, connectionId)
    const ref = key.watchRef(connectionId)
    await this.table.delete(site.pk, site.sk)
    await this.table.delete(ref.pk, ref.sk)
    return c
  }

  // --- OAuth ---

  async putOAuthClient(client: OAuthClientRecord) {
    await this.table.put(encode('oauthclient', key.oauthClient(client.clientId), client))
  }

  getOAuthClient(clientId: string) {
    return this.read<OAuthClientRecord>('oauthclient', key.oauthClient(clientId))
  }

  async putOAuthRequest(req: OAuthRequestRecord) {
    await this.table.put(encode('oauthreq', key.oauthRequest(req.id), req))
  }

  getOAuthRequest(id: string) {
    return this.read<OAuthRequestRecord>('oauthreq', key.oauthRequest(id))
  }

  async deleteOAuthRequest(id: string) {
    const { pk, sk } = key.oauthRequest(id)
    await this.table.delete(pk, sk)
  }

  async putAuthCode(code: AuthCodeRecord) {
    await this.table.put(encode('oauthcode', key.authCode(code.hash), code))
  }

  async takeAuthCode(hash: string) {
    // Conditional, so exactly one of two concurrent exchanges of a code gets it back.
    const { pk, sk } = key.authCode(hash)
    try {
      const item = await this.table.delete(pk, sk, ifExists)
      return item ? decode<AuthCodeRecord>('oauthcode', item) : null
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async putEmbedTicket(ticket: EmbedTicketRecord) {
    await this.table.put(encode('embedticket', key.embedTicket(ticket.hash), ticket), ifAbsent)
  }

  async takeEmbedTicket(hash: string) {
    const { pk, sk } = key.embedTicket(hash)
    try {
      const item = await this.table.delete(pk, sk, ifExists)
      return item ? decode<EmbedTicketRecord>('embedticket', item) : null
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async createGrant(grant: GrantRecord, refresh: RefreshTokenRecord) {
    await this.table.transact([
      { put: encode('grant', key.grant(grant.email, grant.id), grant), cond: ifAbsent },
      { put: encode('refresh', key.refresh(refresh.hash), refresh), cond: ifAbsent },
    ])
  }

  getGrant(email: string, id: string) {
    return this.read<GrantRecord>('grant', key.grant(email, id))
  }

  async listGrants(email: string) {
    return newestFirst(await this.list<GrantRecord>('grant', userPk(email), 'GRANT#'))
  }

  async deleteGrant(email: string, id: string) {
    const { pk, sk } = key.grant(email, id)
    return (await this.table.delete(pk, sk)) !== null
  }

  rotateGrant(grant: GrantRecord, refresh: RefreshTokenRecord) {
    return unless(
      this.table.transact([
        { put: encode('grant', key.grant(grant.email, grant.id), grant), cond: ifExists },
        { put: encode('refresh', key.refresh(refresh.hash), refresh), cond: ifAbsent },
      ])
    )
  }

  async touchGrant(email: string, id: string, at: string) {
    const { pk, sk } = key.grant(email, id)
    await unless(this.table.update(pk, sk, { set: { lastUsedAt: at } }))
  }

  getRefreshToken(hash: string) {
    return this.read<RefreshTokenRecord>('refresh', key.refresh(hash))
  }

  async claimRefreshToken(hash: string, at: string) {
    const { pk, sk } = key.refresh(hash)
    try {
      const item = await this.table.update(
        pk,
        sk,
        { set: { usedAt: at } },
        fieldEquals('usedAt', undefined)
      )
      return { record: decode<RefreshTokenRecord>('refresh', item), reused: false }
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
      const record = await this.getRefreshToken(hash)
      return record ? { record, reused: true } : null
    }
  }

  // --- chunked MCP uploads ---

  async putUpload(upload: UploadRecord) {
    await this.table.put(encode('upload', key.upload(upload.id), upload))
  }

  getUpload(id: string) {
    return this.read<UploadRecord>('upload', key.upload(id))
  }

  async claimFinalize(storage: string, versionId: string, owner: string, until: string) {
    const k = key.finalizeClaim(storage, versionId)
    try {
      await this.table.put(encode('finalizeclaim', k, { owner, expiresAt: until }), ifAbsent)
      return true
    } catch (err) {
      if (err instanceof ConditionFailed) return false
      throw err
    }
  }

  async releaseFinalize(storage: string, versionId: string, owner: string) {
    const k = key.finalizeClaim(storage, versionId)
    try {
      await this.table.delete(k.pk, k.sk, fieldEquals('owner', owner))
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err
    }
  }

  async deleteUpload(id: string) {
    const files = await this.listUploadFiles(id)
    await this.deleteAll([key.upload(id), ...files.map(f => key.uploadFile(id, f.path))])
  }

  async putUploadFile(file: UploadFileRecord) {
    await this.table.put(encode('uploadfile', key.uploadFile(file.uploadId, file.path), file))
  }

  async appendUploadPart(file: Omit<UploadFileRecord, 'parts' | 'bytes'>, bytes = 0) {
    const k = key.uploadFile(file.uploadId, file.path)
    for (;;) {
      // Common case: the file exists with this encoding; count the part atomically.
      try {
        const item = await this.table.update(
          k.pk,
          k.sk,
          { add: { parts: 1, bytes }, set: { ...file, type: 'uploadfile' } },
          fieldEquals('encoding', file.encoding)
        )
        return Number(item.parts)
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
      }
      const existing = await this.table.get(k.pk, k.sk)
      if (existing && existing.encoding !== file.encoding) return null
      if (existing) continue // created meanwhile by a concurrent append
      // Absent: create it at one part. Losing that race to another append means it exists now.
      const created = { ...file, parts: 1, bytes } satisfies UploadFileRecord
      if (await unless(this.table.put(encode('uploadfile', k, created), ifAbsent))) return 1
    }
  }

  /** In path byte order. */
  listUploadFiles(uploadId: string) {
    return this.list<UploadFileRecord>('uploadfile', `UPLOAD#${uploadId}`, 'FILE#')
  }

  // --- notifications: preferences ---

  async getNotificationPreferences(email: string) {
    const prefs = await this.read<NotificationPreferencesRecord>(
      'notifyprefs',
      key.notifyPrefs(email)
    )
    return prefs ? { ...prefs, cells: knownCells(prefs.cells) } : null
  }

  async putNotificationPreferences(
    email: string,
    prefs: NotificationPreferences,
    at: string,
    previous: string | null
  ) {
    const record: NotificationPreferencesRecord = {
      email,
      muted: prefs.muted,
      cells: knownCells(prefs.cells),
      updatedAt: at,
    }
    const written = await unless(
      this.table.put(
        encode('notifyprefs', key.notifyPrefs(email), record),
        previous === null ? ifAbsent : fieldEquals('updatedAt', previous)
      )
    )
    return written ? record : null
  }

  // --- notifications: events and fan-out ---

  putNotificationEvent(event: Omit<NotificationEventRecord, 'expiresAt'>, due: Minute) {
    const expiresAt = after(event.createdAt, TTL.event)
    const fanOut: FanOutRecord = {
      eventId: event.id,
      due,
      createdAt: event.createdAt,
      expiresAt,
    }
    return unless(
      this.table.transact([
        {
          put: encode('notifyevent', key.notifyEvent(event.id), { ...event, expiresAt }),
          cond: ifAbsent,
        },
        { put: encode('fanout', key.fanOut(due, event.id), fanOut), cond: ifAbsent },
      ])
    )
  }

  getNotificationEvent(id: string) {
    return this.read<NotificationEventRecord>('notifyevent', key.notifyEvent(id))
  }

  async listDueNotifications(minute: Minute) {
    const fanOuts: FanOutRecord[] = []
    const batches: NotificationBatchRecord[] = []
    let cursor: string | undefined
    do {
      const page = await this.table.query(duePk(minute), { cursor })
      for (const item of page.items) {
        if (item.sk.startsWith('FANOUT#')) fanOuts.push(decode<FanOutRecord>('fanout', item))
        else batches.push(decode<NotificationBatchRecord>('nbatch', item))
      }
      cursor = page.cursor
    } while (cursor)
    return { fanOuts, batches }
  }

  async saveFanOutProgress(minute: Minute, eventId: string, after: string) {
    const { pk, sk } = key.fanOut(minute, eventId)
    await unless(this.table.update(pk, sk, { set: { after } }))
  }

  async moveFanOut(
    from: Minute,
    to: Minute,
    eventId: string,
    changes: { after?: string; attempts?: number } = {}
  ) {
    const fanOut = await this.read<FanOutRecord>('fanout', key.fanOut(from, eventId))
    if (!fanOut || from === to) return
    const moved: FanOutRecord = { ...fanOut, ...changes, due: to }
    await this.table.transact([
      { delete: key.fanOut(from, eventId), cond: ifExists },
      { put: encode('fanout', key.fanOut(to, eventId), moved) },
    ])
  }

  async finishFanOut(minute: Minute, eventId: string) {
    const { pk, sk } = key.fanOut(minute, eventId)
    await this.table.delete(pk, sk)
  }

  // --- notifications: pending notifications and batches ---

  getBatchPointer(email: string, channel: ChannelId, siteId: string | null) {
    return this.read<BatchPointerRecord>('nbatchptr', key.batchPointer(email, channel, siteId))
  }

  private readBatch(b: BatchRef) {
    return this.read<NotificationBatchRecord>('nbatch', key.batch(b))
  }

  async queueNotification(
    item: Omit<PendingNotificationRecord, 'expiresAt'>,
    queueAt: Minute,
    floor?: Minute
  ) {
    const earliest = floor && floor > queueAt ? floor : queueAt
    const { email, channel, batchSiteId: siteId } = item
    const pendingKey = key.pending(email, channel, siteId, item.eventId)
    const pending = encode('npending', pendingKey, {
      ...item,
      expiresAt: after(item.createdAt, TTL.pending),
    })
    for (let attempt = 0; attempt < QUEUE_ATTEMPTS; attempt++) {
      const pointer = await this.getBatchPointer(email, channel, siteId)
      const open = pointer?.due
        ? await this.readBatch({ email, channel, siteId, due: pointer.due })
        : null
      let batch: NotificationBatchRecord
      let ops: TransactOp[]
      // A due batch before the floor is stranded (no drain reads its minute again): a new batch
      // takes over, and finds its pending notifications under the same prefix.
      if (open?.state === 'due' && (!floor || open.due >= floor)) {
        // Fold: the batch is rewritten as read, only while it is still due.
        batch = open
        ops = [
          { put: pending, cond: ifAbsent },
          { put: encode('nbatch', key.batch(open), open), cond: fieldEquals('state', 'due') },
        ]
      } else {
        const coolDown = pointer?.coolDownUntil
        const due =
          coolDown && coolDown > minuteStart(earliest).toISOString()
            ? ceilMinute(coolDown)
            : earliest
        batch = {
          id: newId(),
          email,
          channel,
          siteId,
          due,
          state: 'due',
          attempts: 0,
          createdAt: item.createdAt,
          expiresAt: minuteAfter(due, TTL.batch),
        }
        const next: BatchPointerRecord = {
          email,
          channel,
          siteId,
          due,
          ...(coolDown ? { coolDownUntil: coolDown } : {}),
          expiresAt: batch.expiresAt,
        }
        ops = [
          { put: pending, cond: ifAbsent },
          { put: encode('nbatch', key.batch(batch), batch), cond: ifAbsent },
          {
            put: encode('nbatchptr', key.batchPointer(email, channel, siteId), next),
            cond: pointer ? fieldEquals('due', pointer.due) : ifAbsent,
          },
        ]
      }
      try {
        await this.table.transact(ops)
        return { batch, opened: batch !== open, queued: true }
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
      }
      if (await this.table.get(pendingKey.pk, pendingKey.sk)) {
        const pointer = await this.getBatchPointer(email, channel, siteId)
        const current = pointer?.due
          ? await this.readBatch({ email, channel, siteId, due: pointer.due })
          : null
        if (current) return { batch: current, opened: false, queued: false }
      }
    }
    throw new Error('queueNotification: the batch kept changing; try again')
  }

  async leaseNotificationBatch(b: BatchRef, now: string, leaseUntil: string) {
    const batch = await this.readBatch(b)
    if (!batch) return null
    let cond: ReturnType<typeof fieldEquals>
    if (batch.state === 'due') cond = fieldEquals('state', 'due')
    else if (batch.leaseUntil !== undefined && batch.leaseUntil <= now) {
      cond = fieldEquals('lease', batch.lease)
    } else return null
    const { pk, sk } = key.batch(b)
    try {
      const item = await this.table.update(
        pk,
        sk,
        { set: { state: 'leased', lease: newId(), leaseUntil } },
        cond
      )
      return decode<NotificationBatchRecord>('nbatch', item)
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async listPendingNotifications(email: string, channel: ChannelId, siteId: string | null) {
    const items = await this.list<PendingNotificationRecord>(
      'npending',
      userPk(email),
      pendingPrefix(channel, siteId)
    )
    return items.sort((a, b) => compareSk(a.eventId, b.eventId))
  }

  /** Whether the batch is still under the lease the caller holds. */
  private async holdsLease(batch: NotificationBatchRecord) {
    const stored = await this.readBatch(batch)
    return stored !== null && stored.state === 'leased' && stored.lease === batch.lease
  }

  async finishNotificationBatch(
    batch: NotificationBatchRecord,
    done: {
      eventIds: readonly string[]
      coolDownUntil: string | null
      sent?: Omit<SentNotificationRecord, 'expiresAt'>
    }
  ) {
    const { email, channel, siteId } = batch
    const pointerKey = key.batchPointer(email, channel, siteId)
    const closePointer: TransactOp = done.coolDownUntil
      ? {
          put: encode('nbatchptr', pointerKey, {
            email,
            channel,
            siteId,
            coolDownUntil: done.coolDownUntil,
            expiresAt: after(done.coolDownUntil, DAY_MS),
          } satisfies BatchPointerRecord),
          cond: fieldEquals('due', batch.due),
        }
      : { delete: pointerKey, cond: fieldEquals('due', batch.due) }
    const head: TransactOp[] = [
      { delete: key.batch(batch), cond: fieldEquals('lease', batch.lease) },
      ...(done.sent
        ? [
            {
              put: encode('nsent', key.sent(email, done.sent.id), {
                ...done.sent,
                expiresAt: after(done.sent.sentAt, TTL.sent),
              }),
            },
          ]
        : []),
    ]
    const deletes: TransactOp[] = done.eventIds.map(id => ({
      delete: key.pending(email, channel, siteId, id),
    }))
    const room = TRANSACT_MAX - head.length - 1
    // Pending items beyond one transaction go first, while the lease still holds the batch.
    const extra = deletes.slice(room)
    if (extra.length > 0) {
      if (!(await this.holdsLease(batch))) return false
      for (let i = 0; i < extra.length; i += TRANSACT_MAX) {
        await this.table.transact(extra.slice(i, i + TRANSACT_MAX))
      }
    }
    const last = deletes.slice(0, room)
    if (await unless(this.table.transact([...head, closePointer, ...last]))) return true
    if (!(await this.holdsLease(batch))) return false
    // The pointer names a newer batch (opened while this one was leased): leave it, but carry the
    // cool-down over to it.
    if (!(await unless(this.table.transact([...head, ...last])))) return false
    if (done.coolDownUntil) {
      const { pk, sk } = pointerKey
      await unless(this.table.update(pk, sk, { set: { coolDownUntil: done.coolDownUntil } }))
    }
    return true
  }

  async markNotificationBatchSent(batch: NotificationBatchRecord, sent: BatchSent) {
    const { pk, sk } = key.batch(batch)
    return unless(this.table.update(pk, sk, { set: { sent } }, fieldEquals('lease', batch.lease)))
  }

  async rescheduleNotificationBatch(
    batch: NotificationBatchRecord,
    to: Minute,
    attempts: number,
    floor?: Minute
  ) {
    if (to <= batch.due)
      throw new Error('rescheduleNotificationBatch: move a batch to a later minute')
    const { email, channel, siteId } = batch
    const pointer = await this.getBatchPointer(email, channel, siteId)
    const moved: NotificationBatchRecord = {
      id: batch.id,
      email,
      channel,
      siteId,
      due: to,
      state: 'due',
      attempts,
      createdAt: batch.createdAt,
      expiresAt: minuteAfter(to, TTL.batch),
    }
    const next: BatchPointerRecord = {
      email,
      channel,
      siteId,
      due: to,
      ...(pointer?.coolDownUntil ? { coolDownUntil: pointer.coolDownUntil } : {}),
      expiresAt: moved.expiresAt,
    }
    const release: TransactOp = {
      delete: key.batch(batch),
      cond: fieldEquals('lease', batch.lease),
    }
    // The pointer names this batch, no batch, or a stranded one (due before the floor): this batch
    // moves and the pointer follows it. Otherwise another batch is open for the recipient and
    // site, and it sends these notifications too.
    const takesPointer =
      !pointer?.due || pointer.due === batch.due || (floor !== undefined && pointer.due < floor)
    if (takesPointer) {
      const written = await unless(
        this.table.transact([
          release,
          { put: encode('nbatch', key.batch(moved), moved), cond: ifAbsent },
          {
            put: encode('nbatchptr', key.batchPointer(email, channel, siteId), next),
            cond: pointer ? fieldEquals('due', pointer.due) : ifAbsent,
          },
        ])
      )
      if (written) return 'moved'
      if (!(await this.holdsLease(batch))) return 'lost'
      // The pointer changed meanwhile: a newer batch holds these notifications.
    }
    return (await unless(this.table.transact([release]))) ? 'merged' : 'lost'
  }

  async getNotifyCursor() {
    const cursor = await this.read<{ minute: Minute }>('notifycursor', key.notifyCursor())
    return cursor?.minute ?? null
  }

  setNotifyCursor(minute: Minute, previous: Minute | null) {
    return unless(
      this.table.put(
        encode('notifycursor', key.notifyCursor(), { minute }),
        previous === null ? ifAbsent : fieldEquals('minute', previous)
      )
    )
  }

  // --- webhooks: the webhooks themselves ---

  listWebhooks(siteId: string) {
    return this.list<WebhookRecord>('webhook', sitePk(siteId), 'WEBHOOK#')
  }

  getWebhook(siteId: string, id: string) {
    return this.read<WebhookRecord>('webhook', key.webhook(siteId, id))
  }

  putWebhook(webhook: WebhookRecord, previous: string | null) {
    return unless(
      this.table.put(
        encode('webhook', key.webhook(webhook.siteId, webhook.id), webhook),
        previous === null ? ifAbsent : fieldEquals('updatedAt', previous)
      )
    )
  }

  async deleteWebhook(siteId: string, id: string) {
    const { pk, sk } = key.webhook(siteId, id)
    await this.table.delete(pk, sk)
  }

  async recordWebhookDelivery(
    siteId: string,
    id: string,
    last: WebhookLastDelivery,
    streak: WebhookStreak
  ) {
    const { pk, sk } = key.webhook(siteId, id)
    try {
      const item = await this.table.update(
        pk,
        sk,
        {
          set: { lastDelivery: last, ...(streak === 'reset' ? { failures: 0 } : {}) },
          ...(streak === 'add' ? { add: { failures: 1 } } : {}),
        },
        ifExists
      )
      const webhook = decode<WebhookRecord>('webhook', item)
      return { ...webhook, failures: Number(webhook.failures ?? 0) }
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  // --- webhooks: deliveries ---

  queueWebhookDeliveries(
    siteId: string,
    eventId: string,
    deliveries: readonly Omit<WebhookDeliveryRecord, 'expiresAt' | 'state' | 'attempts' | 'due'>[],
    due: Minute
  ) {
    if (deliveries.length === 0) return Promise.resolve(false)
    if (deliveries.length >= TRANSACT_MAX) {
      throw new Error('queueWebhookDeliveries: too many deliveries for one event')
    }
    const expiresAt = minuteAfter(due, TTL.webhookDelivery)
    const ops: TransactOp[] = [
      {
        put: encode('whevent', key.webhookEvent(siteId, eventId), { eventId, expiresAt }),
        cond: ifAbsent,
      },
      ...deliveries.map(d => {
        const record: WebhookDeliveryRecord = { ...d, due, state: 'due', attempts: 0, expiresAt }
        return {
          put: encode('whdelivery', key.webhookDelivery(record), storedEvent(record)),
          cond: ifAbsent,
        }
      }),
    ]
    return unless(this.table.transact(ops))
  }

  async listDueWebhookDeliveries(minute: Minute) {
    const listed = await this.list<StoredEvent<WebhookDeliveryRecord>>(
      'whdelivery',
      `WHDUE#${minute}`,
      ''
    )
    return listed.map(readEvent)
  }

  async leaseWebhookDelivery(ref: WebhookDeliveryRef, now: string, leaseUntil: string) {
    const k = key.webhookDelivery(ref)
    const item = await this.table.get(k.pk, k.sk)
    if (!item) return null
    const delivery = readEvent(decode<StoredEvent<WebhookDeliveryRecord>>('whdelivery', item))
    let cond: ReturnType<typeof fieldEquals>
    if (delivery.state === 'due') cond = fieldEquals('state', 'due')
    else if (delivery.leaseUntil !== undefined && delivery.leaseUntil <= now) {
      cond = fieldEquals('lease', delivery.lease)
    } else return null
    try {
      const leased = await this.table.update(
        k.pk,
        k.sk,
        { set: { state: 'leased', lease: newId(), leaseUntil } },
        cond
      )
      return readEvent(decode<StoredEvent<WebhookDeliveryRecord>>('whdelivery', leased))
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async rescheduleWebhookDelivery(delivery: WebhookDeliveryRecord, to: Minute, attempts: number) {
    if (to <= delivery.due) {
      throw new Error('rescheduleWebhookDelivery: move a delivery to a later minute')
    }
    const { lease: _lease, leaseUntil: _until, ...rest } = delivery
    const moved: WebhookDeliveryRecord = {
      ...rest,
      due: to,
      state: 'due',
      attempts,
      expiresAt: minuteAfter(to, TTL.webhookDelivery),
    }
    return unless(
      this.table.transact([
        { delete: key.webhookDelivery(delivery), cond: fieldEquals('lease', delivery.lease) },
        {
          put: encode('whdelivery', key.webhookDelivery(moved), storedEvent(moved)),
          cond: ifAbsent,
        },
      ])
    )
  }

  async finishWebhookDelivery(delivery: WebhookDeliveryRecord) {
    const { pk, sk } = key.webhookDelivery(delivery)
    return unless(this.table.delete(pk, sk, fieldEquals('lease', delivery.lease)))
  }

  async addWebhookLog(entry: Omit<WebhookLogRecord, 'id' | 'expiresAt'>) {
    const id = newSortableId(new Date(entry.at))
    const record: WebhookLogRecord = { ...entry, id, expiresAt: after(entry.at, TTL.webhookLog) }
    await this.table.put(
      encode('whlog', key.webhookLog(entry.siteId, entry.webhookId, id), storedEvent(record))
    )
  }

  async listWebhookLogs(siteId: string, webhookId: string, limit: number) {
    const page = await this.table.query(sitePk(siteId), {
      skPrefix: `WHLOG#${webhookId}#`,
      reverse: true,
      limit,
    })
    return page.items.map(i => readEvent(decode<StoredEvent<WebhookLogRecord>>('whlog', i)))
  }

  async getWebhookCursor() {
    const cursor = await this.read<{ minute: Minute }>('webhookcursor', key.webhookCursor())
    return cursor?.minute ?? null
  }

  setWebhookCursor(minute: Minute, previous: Minute | null) {
    return unless(
      this.table.put(
        encode('webhookcursor', key.webhookCursor(), { minute }),
        previous === null ? ifAbsent : fieldEquals('minute', previous)
      )
    )
  }

  // --- notifications: records, counters and suppression ---

  /**
   * Add to a counter item, creating it (with `fields` and `expiresAt`) when absent: an update
   * never creates an item, so a miss puts it, and losing that race means it exists now.
   */
  private async bump(
    k: { pk: string; sk: string },
    kind: Kind,
    add: Record<string, number>,
    fields: Record<string, unknown>,
    expiresAt: string
  ): Promise<TableItem> {
    for (;;) {
      try {
        return await this.table.update(k.pk, k.sk, { add })
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err
      }
      const item = encode(kind, k, { ...fields, ...add, expiresAt })
      if (await unless(this.table.put(item, ifAbsent))) return item
    }
  }

  private async count(k: { pk: string; sk: string }, expiresAt: string) {
    const item = await this.bump(k, 'counter', { count: 1 }, {}, expiresAt)
    return Number(item.count)
  }

  async addNotifyStats(hour: Hour, counts: Partial<Record<NotifyCounter, number>>) {
    const add = Object.fromEntries(Object.entries(counts).filter(([, n]) => n)) as Record<
      string,
      number
    >
    if (Object.keys(add).length === 0) return
    const zero = Object.fromEntries(NOTIFY_COUNTERS.map(c => [c, 0]))
    await this.bump(
      key.notifyStats(hour),
      'notifystats',
      add,
      { hour, ...zero },
      after(`${hour}:00:00.000Z`, TTL.stats)
    )
  }

  async listNotifyStats(since: Hour) {
    const stats = await this.list<NotifyStats>('notifystats', 'NOTIFY', 'STATS#')
    return stats
      .filter(s => s.hour >= since)
      .map(s => ({
        ...(Object.fromEntries(NOTIFY_COUNTERS.map(c => [c, Number(s[c] ?? 0)])) as Record<
          NotifyCounter,
          number
        >),
        hour: s.hour,
      }))
  }

  async addNotifyFailure(failure: Omit<NotifyFailureRecord, 'id' | 'expiresAt'>) {
    const id = newSortableId(new Date(failure.at))
    const record: NotifyFailureRecord = { ...failure, id, expiresAt: after(failure.at, TTL.stats) }
    await this.table.put(encode('notifyfailure', key.notifyFailure(id), record))
  }

  async listNotifyFailures(limit: number) {
    const page = await this.table.query('NOTIFY', { skPrefix: 'FAILURE#', reverse: true, limit })
    return page.items.map(i => decode<NotifyFailureRecord>('notifyfailure', i))
  }

  async listSentNotifications(email: string, limit: number) {
    const page = await this.table.query(userPk(email), {
      skPrefix: 'NSENT#',
      reverse: true,
      limit,
    })
    return page.items.map(i => decode<SentNotificationRecord>('nsent', i))
  }

  getSuppression(email: string) {
    return this.read<SuppressionRecord>('suppression', key.suppression(email))
  }

  /** Store a suppression; one with `expiresAt` lapses then. */
  async putSuppression(suppression: SuppressionRecord) {
    await this.table.put(encode('suppression', key.suppression(suppression.email), suppression))
  }

  countRecipientSend(email: string, hour: Hour) {
    return this.count(key.recipientRate(email, hour), after(`${hour}:00:00.000Z`, TTL.hourly))
  }

  async recipientSends(email: string, hour: Hour) {
    const k = key.recipientRate(email, hour)
    const item = await this.table.get(k.pk, k.sk)
    return item ? Number(item.count) : 0
  }

  countInstanceSend(minute: Minute) {
    return this.count(key.instanceRate(minute), minuteAfter(minute, TTL.instanceRate))
  }

  countMailTest(email: string, hour: Hour) {
    return this.count(key.mailTests(email, hour), after(`${hour}:00:00.000Z`, TTL.hourly))
  }

  async mailTests(email: string, hour: Hour) {
    const k = key.mailTests(email, hour)
    const item = await this.table.get(k.pk, k.sk)
    return item ? Number(item.count) : 0
  }

  // --- invitations and sign-in links ---

  getInvitation(email: string) {
    return this.read<InvitationRecord>('invitation', key.invitation(email))
  }

  async putInvitation(input: Omit<InvitationRecord, 'updatedAt' | 'revokedAt'>) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const existing = await this.getInvitation(input.email)
      if (isLiveInvitation(existing) && (existing.role === 'member' || input.role === 'guest')) {
        return { invitation: existing, changed: false }
      }
      // Two writes in one millisecond would share `updatedAt`: step past the one read.
      const updatedAt =
        existing && existing.updatedAt >= input.createdAt
          ? after(existing.updatedAt, 1)
          : input.createdAt
      const invitation: InvitationRecord = { ...input, updatedAt }
      const cond = existing ? fieldEquals('updatedAt', existing.updatedAt) : ifAbsent
      const written = await unless(
        this.table.transact([
          { put: encode('invitation', key.invitation(input.email), invitation), cond },
          {
            put: encode('invitationdirectory', key.invitationDirectory(input.email), invitation),
          },
        ])
      )
      if (written) return { invitation, changed: true }
    }
    throw new Error('Could not store the invitation: it kept changing')
  }

  async listInvitations(opts: { prefix?: string; limit: number; cursor?: string }) {
    const page = await this.table.query('INVITES', {
      skPrefix: `INVITE#${opts.prefix ?? ''}`,
      limit: opts.limit,
      cursor: opts.cursor,
    })
    return {
      invitations: page.items.map(i => decode<InvitationRecord>('invitationdirectory', i)),
      ...(page.cursor ? { cursor: page.cursor } : {}),
    }
  }

  async revokeInvitation(email: string, at: string) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const existing = await this.getInvitation(email)
      if (!existing || existing.revokedAt !== undefined) return existing
      const updatedAt = existing.updatedAt >= at ? after(existing.updatedAt, 1) : at
      const revoked: InvitationRecord = { ...existing, revokedAt: at, updatedAt }
      const written = await unless(
        this.table.transact([
          {
            put: encode('invitation', key.invitation(email), revoked),
            cond: fieldEquals('updatedAt', existing.updatedAt),
          },
          { put: encode('invitationdirectory', key.invitationDirectory(email), revoked) },
        ])
      )
      if (written) return revoked
    }
    throw new Error('Could not revoke the invitation: it kept changing')
  }

  async putSignInLink(link: SignInLinkRecord) {
    await this.table.put(encode('signinlink', key.signInLink(link.hash), link), ifAbsent)
  }

  getSignInLink(hash: string) {
    return this.read<SignInLinkRecord>('signinlink', key.signInLink(hash))
  }

  async consumeSignInLink(hash: string) {
    const link = await this.getSignInLink(hash)
    if (!link) return null
    // The delete is conditional, so of two clicks racing exactly one signs in; the marker goes
    // with it.
    try {
      await this.table.transact([
        { delete: key.signInLink(hash), cond: ifExists },
        {
          put: encode('signinlinkused', key.signInLinkUsed(hash), {
            hash,
            expiresAt: link.expiresAt,
          }),
        },
      ])
      return link
    } catch (err) {
      if (err instanceof ConditionFailed) return null
      throw err
    }
  }

  async signInLinkUsed(hash: string) {
    const { pk, sk } = key.signInLinkUsed(hash)
    return (await this.table.get(pk, sk)) !== null
  }

  countInvitation(email: string, day: Day) {
    return this.count(key.invitationCount(email, day), after(`${day}T00:00:00.000Z`, TTL.daily))
  }

  async invitationsOn(email: string, day: Day) {
    const k = key.invitationCount(email, day)
    const item = await this.table.get(k.pk, k.sk)
    return item ? Number(item.count) : 0
  }

  countSignInLinkRequest(email: string, hour: Hour) {
    return this.count(key.signInLinkRate(email, hour), after(`${hour}:00:00.000Z`, TTL.hourly))
  }

  countSignInLinkInstance(minute: Minute) {
    return this.count(key.signInLinkInstanceRate(minute), minuteAfter(minute, TTL.instanceRate))
  }

  async putRevocation(revocation: RevocationRecord) {
    await this.table.put(encode('revocation', key.revocation(revocation), revocation))
  }

  async dueRevocations(now: string, limit: number) {
    const page = await this.table.query('REVOKED', { limit })
    return page.items
      .map(i => decode<RevocationRecord>('revocation', i))
      .filter(r => r.dueAt <= now)
  }

  async deleteRevocation(revocation: RevocationRecord) {
    const k = key.revocation(revocation)
    await this.table.delete(k.pk, k.sk)
  }

  async queueMaintenance(due: MaintenanceDueRecord) {
    await this.table.put(encode('maintenancedue', key.maintenanceDue(due), due))
  }

  async dueMaintenance(now: string, limit: number) {
    const page = await this.table.query('MAINTAIN', { skPrefix: 'DUE#', limit })
    return page.items
      .map(i => decode<MaintenanceDueRecord>('maintenancedue', i))
      .filter(d => d.dueAt <= now)
  }

  async deleteMaintenance(due: MaintenanceDueRecord) {
    const k = key.maintenanceDue(due)
    await this.table.delete(k.pk, k.sk)
  }

  async getMaintenanceCursor() {
    const k = key.maintenanceCursor()
    const item = await this.table.get(k.pk, k.sk)
    return item ? decode<MaintenanceCursorRecord>('maintenancecursor', item) : null
  }

  async putMaintenanceCursor(cursor: MaintenanceCursorRecord) {
    await this.table.put(encode('maintenancecursor', key.maintenanceCursor(), cursor))
  }

  // --- site metrics ---

  async addSiteCounts(
    siteId: string,
    at: Date,
    counts: Partial<SiteCounts>,
    expiry: Record<SiteMetricRecord['size'], string>
  ) {
    const add = await this.addBuckets(
      (size, bucket) => key.siteMetric(siteId, size, bucket),
      at,
      counts,
      expiry
    )
    if (!add) return
    const when = at.toISOString()
    const set: Record<string, string> = {}
    if (add.views) set.lastViewAt = when
    if (add.pushes) set.lastPushAt = when
    const k = key.siteActivity(siteId)
    for (;;) {
      if (await unless(this.table.update(k.pk, k.sk, { set }))) return
      const item = encode('siteactivity', k, { since: when, ...set } satisfies SiteActivityRecord)
      if (await unless(this.table.put(item, ifAbsent))) return
    }
  }

  /** Add `counts` to the day, week and month of `at` at `keyOf`; the adds, or null for none. */
  private async addBuckets(
    keyOf: (size: SiteMetricRecord['size'], bucket: string) => { pk: string; sk: string },
    at: Date,
    counts: Partial<SiteCounts>,
    expiry: Record<SiteMetricRecord['size'], string>
  ): Promise<Record<string, number> | null> {
    const add: Record<string, number> = {}
    if (counts.views) add.views = counts.views
    if (counts.pushes) add.pushes = counts.pushes
    if (Object.keys(add).length === 0) return null
    const buckets: [SiteMetricRecord['size'], string][] = [
      ['D', dayOf(at)],
      ['W', weekOf(at)],
      ['M', monthOf(at)],
    ]
    for (const [size, bucket] of buckets) {
      await this.bump(
        keyOf(size, bucket),
        'sitemetric',
        add,
        { size, bucket, views: 0, pushes: 0 },
        expiry[size]
      )
    }
    return add
  }

  private async listBuckets(pk: string, prefix: string) {
    const buckets = await this.list<SiteMetricRecord>('sitemetric', pk, prefix)
    return buckets.map(b => ({ ...b, views: Number(b.views), pushes: Number(b.pushes) }))
  }

  async getSiteMetrics(siteId: string) {
    return {
      buckets: await this.listBuckets(sitePk(siteId), 'METRIC#'),
      activity: await this.getSiteActivity(siteId),
    }
  }

  async getSitesMetrics(siteIds: readonly string[], now: Date) {
    const { days, weeks, months } = metricRanges(now)
    const shown: (readonly [SiteMetricRecord['size'], string])[] = [
      ...days.map(d => ['D', d] as const),
      ...weeks.map(w => ['W', w.week] as const),
      ...months.map(m => ['M', m] as const),
    ]
    const each = shown.length + 1
    const items = await this.table.getMany(
      siteIds.flatMap(id => [
        ...shown.map(([size, bucket]) => key.siteMetric(id, size, bucket)),
        key.siteActivity(id),
      ])
    )
    return siteIds.map((_, i) => {
      const mine = items.slice(i * each, (i + 1) * each)
      const activity = mine[shown.length]
      return {
        buckets: mine
          .slice(0, shown.length)
          .filter(item => item !== null && item !== undefined)
          .map(item => {
            const b = decode<SiteMetricRecord>('sitemetric', item)
            return { ...b, views: Number(b.views), pushes: Number(b.pushes) }
          }),
        activity: activity ? decode<SiteActivityRecord>('siteactivity', activity) : null,
      }
    })
  }

  async getSiteActivity(siteId: string) {
    const k = key.siteActivity(siteId)
    const item = await this.table.get(k.pk, k.sk)
    return item ? decode<SiteActivityRecord>('siteactivity', item) : null
  }

  async addInstanceCounts(
    at: Date,
    counts: Partial<SiteCounts>,
    expiry: Record<SiteMetricRecord['size'], string>
  ) {
    await this.addBuckets((size, bucket) => key.instanceMetric(size, bucket), at, counts, expiry)
  }

  getInstanceMetrics() {
    return this.listBuckets('METRICS', '')
  }

  async getRouteFormat() {
    const k = key.routeFormat()
    const item = await this.table.get(k.pk, k.sk)
    return item ? decode<RouteFormatRecord>('routeformat', item) : null
  }

  async putRouteFormat(record: RouteFormatRecord, ifSetAt?: string | null) {
    const cond =
      ifSetAt === undefined
        ? undefined
        : ifSetAt === null
          ? ifAbsent
          : fieldEquals('setAt', ifSetAt)
    return unless(this.table.put(encode('routeformat', key.routeFormat(), record), cond))
  }

  async getViewCounting() {
    const k = key.viewCounting()
    const item = await this.table.get(k.pk, k.sk)
    return item ? decode<ViewCountingRecord>('viewcounting', item) : null
  }

  async putViewCounting(record: ViewCountingRecord, ifSetAt?: string | null) {
    const cond =
      ifSetAt === undefined
        ? undefined
        : ifSetAt === null
          ? ifAbsent
          : fieldEquals('setAt', ifSetAt)
    return unless(this.table.put(encode('viewcounting', key.viewCounting(), record), cond))
  }

  async getArchivePolicy() {
    const k = key.archivePolicy()
    const item = await this.table.get(k.pk, k.sk)
    return item ? decode<ArchivePolicyRecord>('archivepolicy', item) : null
  }

  async updateArchivePolicy(fields: Partial<ArchivePolicyRecord>) {
    const k = key.archivePolicy()
    const set = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
    for (;;) {
      if (await unless(this.table.update(k.pk, k.sk, { set }))) return
      const first: ArchivePolicyRecord = { live: false, ...set }
      if (await unless(this.table.put(encode('archivepolicy', k, first), ifAbsent))) return
    }
  }

  async pageSites(opts: { after?: string | null; limit: number; prefix?: string }) {
    // A query's cursor is the last sk it returned (table/types.ts), so a page resumes after a
    // name even when that site is gone.
    const page = await this.table.query('SITES', {
      skPrefix: `SITE#${opts.prefix ?? ''}`,
      limit: opts.limit,
      ...(opts.after ? { cursor: encodeCursor(key.siteDirectory(opts.after).sk) } : {}),
    })
    return {
      sites: page.items.map(i => decode<SiteDirectoryRecord>('sitedirectory', i)),
      more: page.cursor !== undefined,
    }
  }
}

/** The minute an instant falls in, rounded up: the first minute that starts at or after it. */
function ceilMinute(at: string): Minute {
  const minute = at.slice(0, 16)
  return minuteStart(minute).toISOString() === at ? minute : addMinutes(minute, 1)
}
