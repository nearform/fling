/**
 * The facts the Guide quotes (`{{fact:<key>}}`), read from the constants that decide them, so a
 * limit or a name changes in the guide the moment it changes in the code. A fact the shared
 * package cannot import (the CLI's) is pinned here, and a test in apps/web compares it with the
 * real value.
 */
import { ARCHIVE_PREVIEW_DAYS } from './archive-policy.ts'
import { AUDIENCE_EMAILS_MAX, AUDIENCE_GROUPS_MAX } from './audience.ts'
import {
  COMMENT_MAX_CHARS,
  COMMENTS_PER_SITE_MAX,
  MENTIONS_MAX,
  REACTIONS,
  REACTIONS_PER_COMMENT_MAX,
  RESPONSES_PER_SITE_MAX,
} from './comments.ts'
import { CLI_PACKAGE, REPO_SLUG, REPO_URL, WHY_SITE_NAME } from './distribution.ts'
import { FORM_PATTERN_MAX, FORM_PATTERN_TEXT_MAX, FORMS_MAX } from './forms.ts'
import { GROUP_MEMBERS_MAX } from './groups.ts'
import {
  MAX_DEPLOY_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_PATH_BYTES,
  MAX_PATH_FOLDER_LENGTH,
  MAX_PATHS_PER_SITE,
} from './limits.ts'
import { MAX_MARKDOWN_BYTES, MAX_RENDERED_MARKDOWN } from './markdown.ts'
import { MCP_PUBLISH_MAX_BYTES, MCP_UPLOAD_TTL_SECONDS } from './mcp-tools.ts'
import { METRIC_DAYS, METRIC_MONTHS, METRIC_WEEKS } from './metrics.ts'
import { MAIL_TESTS_PER_HOUR } from './notifications.ts'
import { EDGE_SERVER_READ_TIMEOUT_SECONDS, SITE_PASS_TTL_SECONDS } from './route-keys.ts'
import { SITE_NAME_MAX } from './site-labels.ts'
import { OWNER_EMAILS_MAX, PUBLISHER_EMAILS_MAX } from './site-roles.ts'
import {
  SERVER_BUNDLE_MAX_BYTES,
  SERVER_LOG_DAYS,
  SERVER_PROBE_TIMEOUT_MS,
  SITE_SECRET_MAX_BYTES,
  SITE_SECRETS_MAX,
} from './site-server.ts'
import { WEBHOOK_DISABLE_AFTER, WEBHOOKS_PER_SITE_MAX } from './webhooks.ts'

const mb = (bytes: number) => `${bytes / (1024 * 1024)} MB`
/** A count as the Guide writes it (`1,000`). */
export const guideCount = (n: number) => n.toLocaleString('en-GB')
const count = guideCount

/**
 * Facts that live in other packages, checked against them: the CLI's by apps/web/tests/guide.test.ts,
 * the API's by apps/api/tests/guide-facts.test.ts.
 */
export const PINNED_GUIDE_FACTS = {
  /** the oldest Node the CLI runs on (apps/cli/package.json `engines.node`) */
  'node-version': '22',
  /** how long the audit log keeps an entry (`AUDIT_TTL_DAYS`) */
  'audit-days': '180 days',
  /** how long an admin's impersonation lasts (`IMPERSONATION_TTL_SECONDS`) */
  'impersonation-ttl': 'an hour',
  /** how long an API key may go unused, unless the instance says otherwise (`API_KEY_IDLE_DAYS`) */
  'api-key-idle': '90 days',
  /** how long an invitation's sign-in link works (`INVITATION_LINK_TTL_SECONDS`) */
  'invite-link-ttl': '7 days',
  /** new outside addresses one person may invite a day, unless the instance says otherwise (`INVITES_PER_DAY`) */
  'invites-per-day': '20',
  /** how long an address that bounced or complained gets no mail (`SUPPRESSION_MS`) */
  'suppression-days': '30 days',
  /** a site server's wall time per request, unless the instance says otherwise (`SERVER_TIMEOUT_SECONDS`) */
  'server-timeout': '30 seconds',
  /** the largest request body a site server takes, unless the instance says otherwise (`SERVER_BODY_BYTES`) */
  'server-body-max': '10 MB',
  /** requests a second to one site's server, unless the instance says otherwise (`SERVER_RPS`) */
  'server-rps': '100',
  /** the most site data one site keeps, unless the instance says otherwise (`SITE_DATA_BYTES`) */
  'site-data-max': '100 MB',
  /** the most site files one site keeps, unless the instance says otherwise (`SITE_FILES_BYTES`) */
  'site-files-max': '1 GB',
  /** the largest site file, unless the instance says otherwise (`SITE_FILE_BYTES`) */
  'site-file-max': '25 MB',
  /** the largest site data document (`DOCUMENT_MAX_BYTES`) */
  'site-document-max': '64 KB',
  /** the most HTML pages a version can have and still count views (`MAX_COUNTED_PAGES`) */
  'counted-pages-max': '2,000',
  /** the largest HTML page a version can have and still count views (`MAX_COUNTED_BYTES`) */
  'counted-page-max-size': '5 MB',
  /** the most a suggested edit's new contents may weigh (@fling/doc's `MAX_AFTER_BYTES`) */
  'suggestion-max': '64 KB',
  /** the suggestions a site or Path keeps waiting at once (`SUGGESTIONS_PER_TARGET_MAX`) */
  'suggestions-max': '500',
  /** the suggestions one person keeps waiting on a site or Path (`SUGGESTIONS_PER_AUTHOR_MAX`) */
  'suggestions-per-person-max': '100',
  /** what a site's or Path's suggestions weigh together (`SUGGESTIONS_BYTES_PER_TARGET_MAX`) */
  'suggestions-size-max': '4 MB',
  /** how long a webhook's receiver has to answer (`WEBHOOK_TIMEOUT_MS`) */
  'webhook-timeout': '10 seconds',
  /** the retries of a failed webhook delivery, and the wait before each (`WEBHOOK_RETRY_MINUTES`) */
  'webhook-retries': '1, 5, 15, 60, 180 and 360 minutes',
} as const

export const GUIDE_FACTS: Readonly<Record<string, string>> = {
  'max-deploy': mb(MAX_DEPLOY_BYTES),
  'max-file': mb(MAX_FILE_BYTES),
  'max-files': count(MAX_FILES),
  'max-path': `${count(MAX_PATH_BYTES)} bytes`,
  'max-inline': mb(MCP_PUBLISH_MAX_BYTES),
  /** how long an upload (fling_upload_begin) stays open */
  'upload-window': `${MCP_UPLOAD_TTL_SECONDS / 60} minutes`,
  'max-paths': count(MAX_PATHS_PER_SITE),
  /**
   * the live Paths a site may have: the code's default here; the web app puts the instance's own
   * (`limits.pathsPerSite`, PATHS_PER_SITE_MAX) in its place (apps/web/src/guide/context.ts)
   */
  'paths-per-site': count(MAX_PATHS_PER_SITE),
  'max-folder': count(MAX_PATH_FOLDER_LENGTH),
  'site-name-max': count(SITE_NAME_MAX),
  'mail-tests-per-hour': count(MAIL_TESTS_PER_HOUR),
  'markdown-max-size': mb(MAX_MARKDOWN_BYTES),
  'markdown-max-files': count(MAX_RENDERED_MARKDOWN),
  'access-revoke-delay': `${SITE_PASS_TTL_SECONDS / 60} minutes`,
  'audience-emails-max': count(AUDIENCE_EMAILS_MAX),
  'audience-groups-max': count(AUDIENCE_GROUPS_MAX),
  'group-members-max': count(GROUP_MEMBERS_MAX),
  'owner-emails-max': count(OWNER_EMAILS_MAX),
  'publisher-emails-max': count(PUBLISHER_EMAILS_MAX),
  'comments-max': count(COMMENTS_PER_SITE_MAX),
  'comment-max-chars': count(COMMENT_MAX_CHARS),
  'mentions-max': count(MENTIONS_MAX),
  reactions: REACTIONS.join(' '),
  'reactions-max': count(REACTIONS_PER_COMMENT_MAX),
  'forms-max': count(FORMS_MAX),
  'form-pattern-max': count(FORM_PATTERN_MAX),
  'form-pattern-text-max': count(FORM_PATTERN_TEXT_MAX),
  'responses-max': count(RESPONSES_PER_SITE_MAX),
  'cli-package': CLI_PACKAGE,
  'repo-slug': REPO_SLUG,
  'repo-url': REPO_URL,
  'why-site': WHY_SITE_NAME,
  'server-bundle-max': mb(SERVER_BUNDLE_MAX_BYTES),
  'site-secrets-max': count(SITE_SECRETS_MAX),
  'site-secret-max-size': `${SITE_SECRET_MAX_BYTES / 1024} KB`,
  'server-log-days': `${SERVER_LOG_DAYS} days`,
  'server-probe-timeout': `${SERVER_PROBE_TIMEOUT_MS / 1000} seconds`,
  'server-timeout-ceiling': `${EDGE_SERVER_READ_TIMEOUT_SECONDS} seconds`,
  'metric-days': `${METRIC_DAYS} days`,
  'metric-weeks': `${METRIC_WEEKS} weeks`,
  'metric-months': `${METRIC_MONTHS} months`,
  /** how far ahead Admin → Archive policy's preview looks */
  'archive-preview-days': `${ARCHIVE_PREVIEW_DAYS} days`,
  'webhooks-per-site-max': count(WEBHOOKS_PER_SITE_MAX),
  'webhook-disable-after': count(WEBHOOK_DISABLE_AFTER),
  ...PINNED_GUIDE_FACTS,
}
