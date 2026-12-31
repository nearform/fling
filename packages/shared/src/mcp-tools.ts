/**
 * The Fling MCP tool catalogue: names, titles, descriptions and zod input shapes shared by the
 * local server (`fling mcp`, apps/cli) and the remote connector (`POST /mcp`, apps/api), so both
 * describe the same operations the same way. Browser-safe (zod only).
 *
 * The local server reads files from disk (`fling_deploy {path}`); the remote one can't, so it takes
 * content inline (`fling_publish`, or the chunked `fling_upload_*` trio for bigger sites).
 *
 * Descriptions are templates: they name the instance, where its sites live and who can open a
 * private site. Each server renders them with `mcpToolsFor(mcpWording(instance))` — the remote one
 * from its config, the local one from the instance the CLI is logged in to.
 */
import { z } from 'zod'
import { ACCESS_LEVELS, type DefaultAccessLevel } from './access.ts'
import type { PathDetail, SitePath, VersionFiles } from './api.ts'
import { ADMIN_ARCHIVE_POLICY_PATH, ARCHIVE_PREVIEW_DAYS } from './archive-policy.ts'
import { AUDIENCE_EMAILS_MAX, AUDIENCE_GROUPS_MAX } from './audience.ts'
import {
  ADDRESS_COMMENTS,
  ANCHOR_QUOTE_MAX,
  authorLabel,
  COMMENT_MAX_CHARS,
  type CommentList,
  type CommentThread,
  commentThreads,
  MENTIONS_MAX,
  REACTION_NAMES,
  REACTIONS,
  reactionsLine,
  reviewUrl,
} from './comments.ts'
import {
  ADMIN_DELETED_PATH,
  DELETED_PAGE,
  DELETED_PAGE_MAX,
  DeletedOrderSchema,
} from './deletion.ts'
import {
  FORMS_FILE,
  FORMS_TITLE_MAX,
  type FormsSummary,
  formsSummaryLines,
  progressLines,
  type ResponsesExport,
} from './forms.ts'
import { FORM_TEMPLATE_DESCRIPTIONS, FORM_TEMPLATE_NAMES } from './forms-templates.ts'
import { GROUP_MEMBERS_MAX, GROUP_NAME_MAX, GROUP_SLUG_RULES } from './groups.ts'
import { instanceGuideUrl } from './guide.ts'
import { SITE_NAME_MAX } from './hosts.ts'
import {
  defaultAccessOf,
  type InstanceMetadata,
  instanceSitesPattern,
  pathsPerSiteOf,
  privateAudience,
} from './instance.ts'
import { MAX_FILES, MAX_PATH_FOLDER_LENGTH } from './limits.ts'
import { METRIC_DAYS, METRIC_MONTHS, type SiteMetrics, type SitesMetrics } from './metrics.ts'
import { CellChangeSchema } from './notifications.ts'
import { PATHS_OPTIONS, PATHS_PLACEHOLDERS } from './paths-index.ts'
import { PATHS_TEMPLATE_DESCRIPTIONS, PATHS_TEMPLATE_NAMES } from './paths-templates.ts'
import { MCP_READ_MAX_BYTES } from './read-files.ts'
import { SERVER_BUNDLE, SERVER_PREFIX } from './route-keys.ts'
import {
  INLINE_LARGE,
  SANDBOX_UPLOAD_OUTCOMES as OUT,
  SANDBOX_BLOCKED_NOTE,
} from './sandbox-upload.ts'
import {
  OWNER_EMAILS_MAX,
  PUBLISHER_EMAILS_MAX,
  PUBLISHER_GROUPS_MAX,
  whoHolds,
} from './site-roles.ts'
import {
  SERVER_BUNDLE_MAX_BYTES,
  SERVER_CONFIG_FILE,
  SERVER_HELPER_MODULE,
  SERVER_LOG_DAYS,
  ServerConfigSchema,
} from './site-server.ts'
import { SITE_LIST_PAGE_MAX, SITE_SORTS } from './site-sort.ts'
import { SUGGEST_LEVELS } from './suggest.ts'
import { isStorableText, STORABLE_TEXT_RULE } from './text.ts'
import {
  type CreatedWebhook,
  WEBHOOK_EVENTS,
  WEBHOOK_URL_MAX,
  WEBHOOKS_PER_SITE_MAX,
  type Webhook,
  type WebhookDelivery,
  webhookEventsText,
  webhookOutcomeText,
  webhookStateText,
} from './webhooks.ts'

/** fling_publish: total decoded bytes per call (fits a ~6 MB request once base64-encoded). */
export const MCP_PUBLISH_MAX_BYTES = 4 * 1024 * 1024
/** fling_upload_file: max `content` length (characters, as sent) per call. */
export const MCP_UPLOAD_CHUNK_MAX_CHARS = 4 * 1024 * 1024
/** Chunked uploads expire this long after fling_upload_begin. */
export const MCP_UPLOAD_TTL_SECONDS = 60 * 60
/** Files per chunked upload. */
export const MCP_UPLOAD_MAX_FILES = 1000

export interface McpToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  title: string
  description: string
  inputSchema: S
  annotations: McpToolAnnotations
}

const tool = <S extends z.ZodRawShape>(def: McpToolDef<S>) => def

/** The instance-specific words in the descriptions. */
export interface McpWording {
  /** The instance's display name, e.g. "Fling". */
  name: string
  /** `https://<name>.sites.example.test` */
  sitesPattern: string
  /** Who can open a private site: "anyone signed in to Fling (@example.test accounts)". */
  privateAudience: string
  /** How the user signs in: "their Example SSO account". */
  signIn: string
  /** Where people review a site in the browser: `https://fling.example.test/review/<name>`. */
  reviewPattern: string
  /**
   * Who can open a new site that names no access level (the instance's `defaultAccess`); unset
   * when the wording names no one instance.
   */
  defaultAccess?: DefaultAccessLevel
  /**
   * The instance invites people from outside by sharing (the `invites` capability): an outside
   * address in an audience or a group is invited as a guest, a reviewer.
   */
  invites?: boolean
  /** The instance's user guide (`https://fling.example.test/guide`), when it has one. */
  guide?: string
  /**
   * The most live Paths one site may have on the instance (`limits.pathsPerSite`, else
   * MAX_PATHS_PER_SITE); unset when the wording names no one instance.
   */
  pathsPerSite?: number
  /**
   * Whether an admin can recover what is deleted (the `recoverableDeletes` capability); unset when
   * the wording names no one instance.
   */
  recoverableDeletes?: boolean
}

/** What a delete means on the instance, for the delete tool's description. */
const deleteOutcome = (w: McpWording) =>
  w.recoverableDeletes === undefined
    ? 'Where the Fling keeps deleted sites (`recoverableDeletes`) an admin can recover it; elsewhere it cannot be undone.'
    : w.recoverableDeletes
      ? `${w.name} keeps deleted sites: an admin can recover it.`
      : `${w.name} deletes for good: it cannot be undone.`

const GENERIC_REVIEW = "the site's review page in the Fling web app (/review/<name>)"

/** Wording for an instance; without one (not logged in yet) it stays generic. */
export function mcpWording(
  instance?:
    | (Pick<InstanceMetadata, 'name' | 'sitesDomain' | 'siteScheme' | 'auth'> &
        Partial<Pick<InstanceMetadata, 'appOrigin' | 'defaultAccess' | 'capabilities' | 'limits'>>)
    | null
): McpWording {
  if (!instance) {
    return {
      name: 'Fling',
      sitesPattern: 'https://<name>.<sites domain>',
      privateAudience: 'people signed in to this Fling',
      signIn: 'the Fling sign-in page',
      reviewPattern: GENERIC_REVIEW,
    }
  }
  return {
    name: instance.name,
    sitesPattern: instanceSitesPattern(instance),
    privateAudience: privateAudience(instance),
    signIn: `their ${instance.auth.displayName} account`,
    reviewPattern: instance.appOrigin ? reviewUrl(instance.appOrigin, '<name>') : GENERIC_REVIEW,
    defaultAccess: defaultAccessOf(instance),
    invites: instance.capabilities?.invites === true,
    pathsPerSite: pathsPerSiteOf(instance),
    recoverableDeletes: instance.capabilities?.recoverableDeletes === true,
    ...(instanceGuideUrl(instance) ? { guide: instanceGuideUrl(instance) } : {}),
  }
}

/** What the servers say about the instance's user guide, when it has one. */
export const GUIDE_NOTE = (w: McpWording) =>
  w.guide
    ? `When the user asks how to do something with ${w.name} (connect an assistant, share a site, team sites, comments), answer, then point them at its guide, ${w.guide}, which covers every feature by assistant, command line and web app.`
    : undefined

/**
 * Which addresses an audience or a group takes, for copy: ones that can sign in, and on an
 * instance that invites by sharing, ones from outside, invited as reviewers.
 */
export const addressRule = (w: Pick<McpWording, 'name' | 'invites'>) =>
  w.invites
    ? `Each address must be one that can sign in to ${w.name}, or one from outside it, which is invited ` +
      'as a reviewer (a guest who signs in with an emailed link and sees only what is shared with them; a ' +
      'few a day per person, else `too_many_invites`).'
    : `Each address must be one that can sign in to ${w.name}.`

/** Who can open a new site that names no access level, for copy. */
const defaultAccessPhrase = (w: McpWording) =>
  w.defaultAccess === 'members'
    ? `open to ${w.privateAudience}`
    : w.defaultAccess === 'only_me'
      ? 'visible only to the user'
      : "given the Fling's default (only the user, unless the Fling is set up otherwise)"

/**
 * What both servers tell the agent about access levels: ask before the first publish, the levels,
 * the default, and that re-publishing never changes them.
 */
export const ACCESS_NOTE = (w: McpWording) =>
  'Before publishing a new site, ask the user who should be able to open it, unless they already said, and pass ' +
  '`access`: `only_me` (only the user), `members` (' +
  w.privateAudience +
  '), `groups` or `people` (only the groups in `groups`, by slug, and the addresses in `emails`; one site may ' +
  'name both), or `public` (anyone, no sign-in; only if the user asks). Without `access` a new site is ' +
  `${defaultAccessPhrase(w)}. Re-publishing never changes who can open an existing site: use fling_set_access ` +
  'for that. Share links (fling_share) open a site to anyone who has them.'

// --- shared wording -----------------------------------------------------------------------------

const NAME_REQUIRED =
  'Publishing needs a name: if the user did not give one, propose a short descriptive one (e.g. "q3-report") ' +
  'and confirm it with them first (fling_check_name tells you whether it is free). If the name is taken by someone ' +
  'else the call fails with free suggestions — offer those to the user and retry with the one they pick.'

/** Files Claude made in its sandbox go up from the sandbox, never through the conversation. */
const SANDBOX_FIRST =
  'Files you wrote with code execution (in your sandbox) go up from there: call fling_upload_begin, run the ' +
  '`script` it returns in your sandbox, then fling_upload_finish. Never re-send their contents here, and never ' +
  'pass sandbox paths (this server cannot read them). Without code execution (no shell tool), pass the content ' +
  `inline; if it is large (${INLINE_LARGE}), first suggest the user turns code execution on and say why: ` +
  'inline means re-typing every file, which is slow, costly and can corrupt it, while with code execution the ' +
  'files upload directly.'

/** Shown to Claude wherever files are sent (no override exists, so don't let it look for one). */
export const NEVER_PUBLISHED =
  'Fling never publishes dotfiles, gitignored files, secret files (keys, certs, credentials) or files that contain ' +
  'secrets (API keys, tokens, private keys, passwords in database URLs); it stops and tells you which file and line. ' +
  'Remove the secret (or leave the file out) and retry — there is no way to override this.'

const ENCODING =
  '`encoding` is "utf8" (default, for text: HTML, CSS, JS, SVG, JSON, Markdown…) or "base64" (binary: images, fonts, PDFs).'

const LIST_HTML =
  'If the files have no home page at the root (an index.html, or a Markdown index.md, README.md or lone .md file ' +
  'that the Fling renders in its place) but do include HTML pages, the call does not publish: it reports how ' +
  'many HTML pages there are and asks you to check with the user. Ask them whether to generate an index.html ' +
  'listing those pages (retry with `listHtml: true`) or to publish without one (`listHtml: false` — the site root ' +
  'will 404, the pages still work at their own paths), then retry.'

const listHtml = z
  .boolean()
  .optional()
  .describe(
    'Only matters when there is no root index.html: true → generate an index.html linking every HTML page; false → publish without one (root 404s). Omit until the user has decided'
  )

const siteName = z.string().min(1).max(200).describe('Site name, e.g. "q3-report"')

const webhookId = z.string().min(1).max(64)

/** The webhook events, for the tools' descriptions. */
const WEBHOOK_EVENTS_LIST = WEBHOOK_EVENTS.join(', ')

/** A publish result's hints (PublishHintSchema in api.ts) as the tools' text says them; '' without any. */
export function describePublishHints(hints: readonly { message: string }[] | undefined): string {
  if (!hints?.length) return ''
  return `\nWorth doing:\n- ${hints.map(h => h.message).join('\n- ')}`
}

/**
 * What both servers add to a refusal because the site has as many live Paths as its instance
 * allows (413 `too_large` with `pathsPerSite`, paths.ts in the API): propose, never act.
 */
export const PATHS_LIMIT_NOTE =
  "List the site's Paths (fling_paths) and show the user the ones updated longest ago; propose archiving some " +
  '(an archived Path keeps its files and versions and no longer counts), and archive only the ones the user ' +
  "agrees to, with `fling paths archive <site> <folder>` or on the Path's page in the web app. Never archive or " +
  'delete a Path on your own. Or publish to one of its existing Paths instead.'

/** How many live Paths a site may have, for the fling_paths description. */
const pathsLimitSentence = (w: Pick<McpWording, 'name' | 'pathsPerSite'>) =>
  `A site may have ${w.pathsPerSite === undefined ? 'as many live Paths as its Fling allows' : `up to ${w.pathsPerSite.toLocaleString('en-GB')} live Paths on ${w.name}`} (published and not archived; archived ones don't count).`

/** Whether an error body (`{ error: { code, … } }`'s `error`) is the live Paths limit's refusal. */
export const isPathsLimitError = (error: { code?: unknown; pathsPerSite?: unknown } | undefined) =>
  error?.code === 'too_large' && typeof error.pathsPerSite === 'number'

/** fling_list's line for a page with more after it; '' at the end (no cursor). */
export function describeMoreSites(cursor: string | null | undefined): string {
  return cursor
    ? `\nMore sites: call fling_list again with cursor: ${cursor} (and the same sort and limit)`
    : ''
}

/** A path publish (publish-path.ts): the Path at one top-level folder of the site. */
export const PATH_PUBLISH_NOTE =
  'With `path` (one top-level folder, e.g. "PAY-412"), the files are published as that folder\'s Path: they go to ' +
  '<site>/PAY-412/… (give their paths relative to the folder, its page being "index.html"), and the rest of the ' +
  'site is untouched. A Path has its own versions, rollback, owners and publishers, and is made on first use ' +
  "(you own it). Use it for one plan, spec, report or week's page on a shared team site; teammates publishing " +
  "other Paths never collide. fling_paths lists a site's Paths. The site's home page lists them by default when " +
  'it has no index.html, or as a custom page with a Paths block (fling_paths_template); an index.html without a ' +
  'block lists none: settle which with the user (see fling_paths).'

/** Changing an existing site from what is live (pull.ts in apps/api; the `pull` capability). */
export const PULL_NOTE =
  'To change a site that is already published (fix a typo, update a page, add one), start from what is live, not ' +
  'from scratch: read its files with fling_read_files, then call fling_publish with `base` (the `versionId` it ' +
  'returned) and only the files you changed or added, plus `remove` for files to delete; every other file stays as ' +
  'it is. If someone published the site in between, it fails with base_changed: read the files again and redo the ' +
  'changes, rather than publishing without `base` over theirs.'

const base = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe(
    'The versionId fling_read_files returned: publish only what changed on top of it. `files` then holds only the files you changed or added, and every other file of the site is kept. Fails with base_changed if the site has changed since. Not with `path`'
  )

const remove = z
  .array(z.string().min(1).max(1024))
  .max(MAX_FILES)
  .optional()
  .describe('With `base`: the paths of the files to delete from the site')

const publishPath = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .describe(
    'Publish as the Path at this top-level folder of the site, e.g. "PAY-412" (served at <site>/PAY-412/); the rest of the site is untouched. File paths are relative to it. Omit to publish the site itself'
  )

const sitePath = z
  .string()
  .min(1)
  .max(1024)
  .describe(
    'Site-relative path with forward slashes, e.g. "index.html", "css/app.css", "img/logo.png". The root page must be "index.html". No dotfiles (".env", ".well-known/…")'
  )

/** An address a tool is given, as storable text (text.ts). */
const address = z
  .string()
  .min(3)
  .max(254)
  .refine(isStorableText, `An address ${STORABLE_TEXT_RULE}`)
const emails = z.array(address).max(AUDIENCE_EMAILS_MAX)
const groupSlugs = z.array(z.string().min(1).max(100)).max(AUDIENCE_GROUPS_MAX)
/** An edit to a site's owners or publishers, as fling_set_audience edits its audience. */
const roleChange = {
  add: z.array(address).max(PUBLISHER_EMAILS_MAX).optional(),
  remove: z.array(address).max(PUBLISHER_EMAILS_MAX).optional(),
  set: z.array(address).max(PUBLISHER_EMAILS_MAX).optional(),
  addGroups: z.array(z.string().min(1).max(100)).max(PUBLISHER_GROUPS_MAX).optional(),
  removeGroups: z.array(z.string().min(1).max(100)).max(PUBLISHER_GROUPS_MAX).optional(),
  setGroups: z.array(z.string().min(1).max(100)).max(PUBLISHER_GROUPS_MAX).optional(),
}
const groupSlug = z.string().min(1).max(100).describe('The group\'s slug, e.g. "design"')
const members = z.array(address).max(GROUP_MEMBERS_MAX)
const groupName = z.string().min(1).max(GROUP_NAME_MAX)

const commentPath = z.string().max(1024)
const commentId = z.string().min(1).max(100)

/** A forms config as an agent sends it; checked with checkFormsConfig, so errors say where. */
const formsConfig = z.record(z.string(), z.unknown())
const formId = z.string().min(1).max(40)

// --- forms (the `forms` capability) ---------------------------------------------------------------

const TEMPLATES_LIST = FORM_TEMPLATE_NAMES.map(
  n => `\`${n}\` (${FORM_TEMPLATE_DESCRIPTIONS[n]})`
).join(', ')

/**
 * How a forms config is written, for the tools that take one: the envelope, the kinds, `paths`,
 * `visibility` and what makes a schema easy to answer.
 */
export const FORMS_FORMAT =
  `A forms config is \`{ title, forms: [...] }\` (the same JSON as a folder's ${FORMS_FILE}): \`title\` (up to ` +
  `${FORMS_TITLE_MAX} characters, e.g. "Labels", "Evals", "Scores") names the feature on the review page; each form ` +
  'has an `id`, a `title`, a `kind` ("page": one response per reviewer per page, which they can change, e.g. a ' +
  'label; "comment": a comment type for flagging a passage, each one a thread), optional `paths` (globs over the ' +
  'pages, e.g. ["**", "!drafts/**"]; omitted, every page), optional `visibility` ("everyone", the default, or ' +
  '"own": reviewers see only their own responses, for blind labelling), a JSON Schema (2020-12, `type: "object"`) ' +
  'and an optional `uiSchema` (react-jsonschema-form). Give choices as `oneOf` of `{ const, title }` with readable ' +
  'titles (never bare codes), mark what must be answered `required`, use `"ui:widget": "radio"` for short choices, ' +
  "and put the rubric in each field's `description`."

/**
 * The hint a publish result carries when the site has no forms (both servers, `forms` capability):
 * the way to structured feedback.
 */
export const FORMS_HINT =
  'To collect labels, ratings, scores or eval judgements, add a form rather than asking reviewers to type codes ' +
  `in comments: fling_forms_template gives a starter config, fling_forms_check checks it, and publishing again ` +
  `with it (\`forms\`, or ${FORMS_FILE} at the top of a deployed folder) puts it on the review page.`

/** What the servers say about forms, when the instance has them. */
export const FORMS_NOTE = (_w: McpWording) =>
  `Forms collect structured feedback on the review page: labels, ratings, scores, eval judgements, A/B ` +
  'preferences, surveys. When the user wants that, ask them what to collect (the options, the scale, whether ' +
  `reviewers should see each other's answers), then write a config (fling_forms_template for a starter, ` +
  'fling_forms_check before publishing) and publish it with the site as `forms`. Reviewers answer on the review ' +
  'page; fling_responses_list shows the responses and how far each form has got. Only answer a form yourself ' +
  '(fling_response_submit) when the user asks, e.g. to pre-label pages for comparison with people.'

/**
 * The forms part of a publish result's text (both servers): the config's title, a line per form
 * with the pages it applies to, and where to follow the responses.
 */
export function describeFormsSummary(summary: FormsSummary, responsesPage: string): string {
  return [
    `Forms (${summary.title}):`,
    ...formsSummaryLines(summary).map(l => `- ${l}`),
    `Responses and progress: ${responsesPage} (or fling_responses_list).`,
  ].join('\n')
}

/** The text of a fling_responses_list result (both servers): progress per form, then the count. */
export function describeResponses(
  exported: ResponsesExport,
  opts: { responsesPage?: string } = {}
): string {
  const name = exported.site.name
  if (!exported.title) {
    return `${name} has no forms on its live version, so there is nothing to answer.${exported.responses.length ? ` (${exported.responses.length} response(s) to earlier forms are kept.)` : ''}`
  }
  return [
    `${exported.title} on ${name}: ${exported.responses.length} response${exported.responses.length === 1 ? '' : 's'}.`,
    ...progressLines(exported).map(l => `- ${l}`),
    ...(opts.responsesPage ? [`Progress and downloads (CSV, JSONL): ${opts.responsesPage}`] : []),
  ].join('\n')
}

// --- Paths (the `paths` capability) --------------------------------------------------------------

const PATHS_TEMPLATES_LIST = PATHS_TEMPLATE_NAMES.map(
  n => `\`${n}\` (${PATHS_TEMPLATE_DESCRIPTIONS[n]})`
).join(', ')

/** How a Paths block is written (paths-index.ts): the markers, placeholders and options. */
export const PATHS_BLOCK_FORMAT =
  "A Paths block is either the bare marker `<!-- fling:paths -->` (Fling's default list, styled by the page) or a " +
  'template pair `<!-- fling:paths sort=updated --> item <!-- fling:empty --> shown when there are none ' +
  '<!-- /fling:paths -->`, whose item repeats once per Path with the placeholders ' +
  `${PATHS_PLACEHOLDERS.map(p => `{{${p}}}`).join(' ')} (HTML-escaped; the \`<!-- fling:empty -->\` part is ` +
  'optional). Put dates in `<time datetime="{{updated}}">{{date}}</time>`: within a week they read as how long ago ' +
  `("2 hours ago") once the page loads. Options go in the opening marker: ${PATHS_OPTIONS.join(', ')}. ` +
  '`<!-- fling:paths-controls -->` places the search and sort controls. Only the first block is filled.'

/**
 * The choice of home page for a site with Paths, for the Paths tools' descriptions: the default
 * listing, a custom page with a Paths block, or a page without one, which lists nothing.
 */
export const PATHS_HOME_CHOICE =
  'A site with Paths has a home page (its root index.html) that can list them. Make the choice explicit with the user: ' +
  '(a) the default: with no root index.html, Fling serves a listing of the live Paths, and a site whose first ' +
  'publish is a Path gets one (the `minimal` template); nothing to do. ' +
  "(b) a custom page: the site's own index.html with a Paths block, which Fling fills with the live Paths whenever " +
  `one changes. Start from fling_paths_template (${PATHS_TEMPLATE_NAMES.join(', ')}), adapt it freely while keeping ` +
  'the block, check it with fling_paths_check, then publish it as the site root (without `path`). ' +
  '(c) an index.html without a Paths block is served as it is and lists no Paths; publishing then says so ' +
  '(the paths_index_missing hint).'

/** What a fling_paths result ends with: what the site's home page does, as far as it is known. */
export type PathsHome = 'block' | 'default' | 'own'

/** The last line of a fling_paths result: what the home page does now, and what to offer. */
export function describePathsHome(home: PathsHome | undefined): string {
  if (home === 'block') {
    return (
      "Home page: the site's index.html has a Paths block, which lists the live Paths. To change how it looks, " +
      'edit that page keeping the block (fling_read_files), check it with fling_paths_check and publish it as ' +
      'the site root (without `path`).'
    )
  }
  if (home === 'default') {
    return (
      "Home page: Fling's default listing of the live Paths (the site has no index.html of its own). For a " +
      'custom page, start from fling_paths_template, check it with fling_paths_check and publish it as the ' +
      "site's index.html (without `path`)."
    )
  }
  if (home === 'own') {
    return (
      "Home page: the site's own index.html, which has no Paths block, so it lists none of them. Offer the user " +
      'a custom page with a block (fling_paths_template) or the default listing (remove index.html: fling_publish ' +
      'with `base` and `remove: ["index.html"]`).'
    )
  }
  return (
    "Home page: if the site's home page has no Paths block, offer a custom one (fling_paths_template) or the " +
    'default (remove index.html: fling_publish with `base` and `remove: ["index.html"]`).'
  )
}

/** One Path, as a line of a fling_paths result. */
function describePathLine(p: SitePath): string {
  const state = p.archived
    ? 'archived'
    : p.currentVersionId
      ? `version ${p.currentVersionId}`
      : 'nothing published'
  return (
    `- /${p.folder}/${p.title ? ` "${p.title}"` : ''}: ${p.url} (${state}, updated ${p.updatedAt}` +
    `${p.canPublish ? ', you can publish it' : ''})`
  )
}

/**
 * The text of a fling_paths result (both servers): a line per Path, then what the home page does
 * (`describePathsHome`).
 */
export function describePaths(
  name: string,
  paths: readonly SitePath[],
  opts: { home?: PathsHome } = {}
): string {
  const head = paths.length
    ? `${paths.length} Path${paths.length === 1 ? '' : 's'} on ${name}:`
    : `${name} has no Paths yet. Publish a folder as one with \`path\` (e.g. "PAY-412").`
  return [head, ...paths.map(describePathLine), describePathsHome(opts.home)].join('\n')
}

/** One webhook, as a line of a fling_webhooks result. */
function describeWebhookLine(w: Webhook): string {
  const last = w.lastDelivery
    ? `last delivery ${webhookOutcomeText(w.lastDelivery)} at ${w.lastDelivery.at}`
    : 'nothing sent yet'
  return `- [${w.id}] ${w.url}: ${webhookEventsText(w.events)}; ${webhookStateText(w)}; ${last}`
}

/** Recent deliveries, newest first, as lines. */
export function describeWebhookDeliveries(deliveries: readonly WebhookDelivery[]): string[] {
  if (deliveries.length === 0) return ['No deliveries yet.']
  return deliveries.map(
    d =>
      `- ${d.at} ${d.type} ${webhookOutcomeText(d)} in ${d.durationMs} ms` +
      (d.attempt > 1 ? ` (attempt ${d.attempt})` : '')
  )
}

/**
 * The text of a fling_webhooks result (both servers): a line per webhook, what to do about one
 * Fling turned off, and with `deliveries` that webhook's recent deliveries.
 */
export function describeWebhooks(
  name: string,
  webhooks: readonly Webhook[],
  opts: { deliveries?: { id: string; list: readonly WebhookDelivery[] } } = {}
): string {
  const lines = webhooks.length
    ? [`${webhooks.length} webhook${webhooks.length === 1 ? '' : 's'} on ${name}:`]
    : [
        `${name} has no webhooks. Add one with fling_webhook_add when the user wants its changes sent to their own system.`,
      ]
  lines.push(...webhooks.map(describeWebhookLine))
  if (webhooks.some(w => !w.active && w.disabledReason === 'failing')) {
    lines.push(
      "Fling turned off a webhook whose deliveries kept failing. Once the user's receiver answers 2xx again, " +
        `they turn it back on in the site's settings, or with \`fling webhooks enable ${name} <id>\`.`
    )
  }
  if (opts.deliveries) {
    lines.push(
      `Recent deliveries of ${opts.deliveries.id}, newest first:`,
      ...describeWebhookDeliveries(opts.deliveries.list)
    )
  }
  return lines.join('\n')
}

/** The text of fling_webhook_add (both servers): the webhook, and the link for its secret. */
export function describeCreatedWebhook(name: string, w: CreatedWebhook): string {
  return [
    `Added webhook ${w.id} to ${name}: Fling POSTs ${webhookEventsText(w.events)} on the site and its Paths to ` +
      `${w.url}, signed to the Standard Webhooks spec (webhook-id, webhook-timestamp, webhook-signature).`,
    `Give the user this link to copy the signing secret into their receiver; only they see it, never you: ${w.secretUrl}`,
    'Once their receiver verifies signatures, send a test message with fling_webhook_test.',
  ].join('\n')
}

/** The text of fling_info with `path` (both servers): the Path, its roles and its versions. */
export function describePathDetail(name: string, path: PathDetail): string {
  const roles = path.owners
    ? [`Owners: ${whoHolds(path.owners)}. Publishers: ${whoHolds(path.publishers)}.`]
    : []
  const versions = path.versions
    .slice(0, 10)
    .map(
      v =>
        `- ${v.id}${v.id === path.currentVersionId ? ' (current)' : ''}: ${v.fileCount} files, ${v.createdAt}${v.publishedBy ? `, by ${v.publishedBy}` : ''}`
    )
  return [
    `/${path.folder}/ of ${name}${path.title ? ` "${path.title}"` : ''}: ${path.url}` +
      `${path.archived ? ' (archived)' : ''}${path.canPublish ? ' — you can publish it' : ''}`,
    ...roles,
    'Versions (newest first; roll back with fling_rollback and this `path`):',
    ...(versions.length ? versions : ['(none)']),
  ].join('\n')
}

/** The text of a fling_paths_check result (both servers). */
export function describePathsCheck(check: {
  ok: boolean
  block: 'bare' | 'template' | null
  options: readonly string[]
  warnings: readonly string[]
  errors: readonly string[]
}): string {
  const head = check.ok
    ? `The page has a ${check.block === 'template' ? 'template' : 'bare'} Paths block${check.options.length ? ` (options: ${check.options.join(', ')})` : ''}: Fling fills it with the live Paths.`
    : 'The page has no Paths block Fling can fill:'
  return [
    head,
    ...check.errors.map(e => `- Error: ${e}`),
    ...check.warnings.map(w => `- Warning: ${w}`),
    ...(check.ok ? ["Publish it as the site's root index.html (without `path`)."] : []),
  ].join('\n')
}

/** A Path's folder, as the Paths tools take it. */
const pathFolder = z
  .string()
  .min(1)
  .max(MAX_PATH_FOLDER_LENGTH + 2)

const encoding = z
  .enum(['utf8', 'base64'])
  .optional()
  .describe('How `content` is encoded: "utf8" (default) for text, "base64" for binary files')

const spa = z
  .boolean()
  .optional()
  .describe(
    'Single-page app: serve index.html for unknown paths (client-side routing). Omit to keep the current setting'
  )

// --- site servers -------------------------------------------------------------------------------

/**
 * What both servers tell the agent about site servers, on an instance that runs them (`servers`).
 * `local`: the local server, which bundles a folder's server.ts; the remote one takes only a
 * dependency-free bundle.
 */
export const SERVERS_NOTE = (w: McpWording, opts: { local?: boolean } = {}) =>
  `${w.name} runs site servers: a small backend inside a site, run for ${SERVER_PREFIX}* on the site's own address, ` +
  'for what a static page cannot do safely: call an API with a key, post to a webhook, keep data off the page, ' +
  'answer per viewer. Its server sees who is calling (the x-fling-viewer header: id, email, guest; null on a public site or through a share link) and reads its site secrets as process.env.NAME. ' +
  (opts.local
    ? `fling_deploy bundles a folder's server.ts (or server.js, or the entry ${SERVER_CONFIG_FILE} names) into ${SERVER_BUNDLE}, with its npm dependencies inside; fling_dev runs the folder locally first. `
    : `fling_publish takes a server already in one file, ${SERVER_BUNDLE}, importing only node:* and ${SERVER_HELPER_MODULE}: start from fling_server_template, and pass ${SERVER_CONFIG_FILE} among the files (or as \`siteServer\`). `) +
  `${SERVER_CONFIG_FILE} declares the secrets it needs and a health path. Never ask for, or pass, a secret's value: ` +
  'ask the user to set it themselves (`fling secrets set <site> NAME`, or on the Server tab of the site page); a deploy ' +
  'that waits for secrets goes live as soon as the last is set; if its server then fails to start it keeps waiting, and each later secret set or removed tries it again. A public site with a server asks first: tell the user ' +
  `anyone could call its ${SERVER_PREFIX}* and use its secrets, and only with their yes repeat the call with \`confirmPublicServer: true\`. ` +
  'If a publish answers server_failed_to_start, read the log lines it returns, fix the server and publish again; ' +
  'fling_logs reads the log of a live one.'

/**
 * What a publish result says about the site server it made live: where it answers, what it may
 * reach, the secrets it runs with, and where its log is.
 */
export function describeServerLive(opts: {
  name: string
  secrets: readonly string[]
  egress: 'open' | 'none'
}): string {
  return (
    `\nIts server answers ${SERVER_PREFIX}* (outbound network: ${opts.egress}; secrets: ` +
    `${opts.secrets.length ? opts.secrets.join(', ') : 'none'}). Call fling_logs with name "${opts.name}" to see ` +
    'its requests and what it prints.'
  )
}

/** The refusals of a publish with a site server that tell the agent what to do next. */
export const SERVER_ERRORS = [
  'public_server',
  'secrets_missing',
  'server_failed_to_start',
  'server_not_bundled',
  'servers_not_allowed',
  'server_on_path',
  'path_conflict',
  'too_many_servers',
] as const

/**
 * A site server's refusal as both servers' tools say it (undefined: not one): what happened and
 * what to do next, with the server's log lines for a start that failed, so the agent can fix it
 * in the same turn.
 */
export function describeServerError(
  code: string | undefined,
  message: string,
  extra: { secrets?: readonly string[]; logs?: readonly string[] } = {},
  opts: { site?: string; retryWith: string; local?: boolean }
): string | undefined {
  const site = opts.site ?? '<site>'
  switch (code) {
    case 'public_server':
      return (
        `Not published yet (public_server): ${message} Tell the user that anyone could call its ${SERVER_PREFIX}* ` +
        `without the page and use its secrets through it, and ask whether to go ahead. Only if they agree, call ` +
        `${opts.retryWith} again with the same arguments plus \`confirmPublicServer: true\`.`
      )
    case 'secrets_missing': {
      const names = extra.secrets?.length ? extra.secrets.join(' ') : 'NAME'
      return (
        `Not live yet (secrets_missing): ${message} Never ask for a secret's value in the conversation: ask the ` +
        `user to set ${extra.secrets?.length === 1 ? 'it' : 'them'} themselves, with \`fling secrets set ${site} ` +
        `--from .env ${names}\` in a terminal (or \`fling secrets set ${site} NAME < file\`), or on the Server tab ` +
        'of the site page. The version goes live as soon as the last one is set: nothing needs publishing again.'
      )
    }
    case 'server_failed_to_start': {
      const logs = extra.logs?.length ? `\nThe server's log:\n${extra.logs.join('\n')}` : ''
      return (
        `Not published (server_failed_to_start): ${message.replace(/ Its log:[\s\S]*$/, '')} Nothing changed for ` +
        `visitors.${logs}\nFix the server from these lines${opts.local ? ' (fling_dev runs it locally)' : ''} and call ` +
        `${opts.retryWith} again.`
      )
    }
    case 'server_not_bundled':
      return (
        `Not published (server_not_bundled): ${message}. ` +
        (opts.local
          ? 'Deploy the folder with its server.ts (or server.js) and fling_deploy bundles it.'
          : `Rewrite ${SERVER_BUNDLE} without npm packages, starting from fling_server_template, or ask the user to deploy the folder with the Fling CLI, which bundles dependencies.`)
      )
    case 'servers_not_allowed':
    case 'server_on_path':
    case 'path_conflict':
    case 'too_many_servers':
      return `Not published (${code}): ${message}.`
    default:
      return undefined
  }
}

/** `fling.json` as a tool argument: the secrets the server needs and its health path. */
const serverConfig = ServerConfigSchema.describe(
  `The site server's ${SERVER_CONFIG_FILE}: \`secrets\` (the names of the site secrets it needs, never their values), \`health\` (a path under ${SERVER_PREFIX} that must answer 2xx before the version goes live) and \`indexes\` (its site data's, by collection: each a field or up to 3 fields its server lists by, e.g. {"posts": ["owner", ["state", "createdAt"]]}; the site's follow the live version's)`
)

const confirmPublicServer = z
  .boolean()
  .optional()
  .describe(
    `Only after the user agreed: publish a server on a public site, where anyone can call its ${SERVER_PREFIX}* and use its secrets. Omit until a publish answers public_server`
  )

// --- metrics (the `metrics` capability) ----------------------------------------------------------

/** An ISO time as the metrics text writes it: `2026-11-22 09:41 UTC`. */
const metricTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`

const counted = (n: number, one: string, many: string) =>
  `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`

/**
 * The text of fling_stats (both servers): totals over the days and the months, when the site (or,
 * without a name, the caller's live sites together) was last viewed and pushed, and a count per
 * day, oldest first. Counts only: there is nobody to name. `instanceName`: the Fling, for the line
 * saying it doesn't count views.
 */
export function describeSiteMetrics(
  m: SiteMetrics | SitesMetrics,
  instanceName = 'this Fling'
): string {
  const views = m.viewCounts
  const both = (c: { views: number; pushes: number }) => {
    const pushes = counted(c.pushes, 'push', 'pushes')
    return views ? `${counted(c.views, 'view', 'views')}, ${pushes}` : pushes
  }
  const subject =
    'name' in m
      ? m.name
      : `Your ${counted(m.sites, 'live site', 'live sites')} together${m.sites < m.of ? ` (the ${m.sites} updated last, of ${m.of})` : ''}`
  const lines = [
    `${subject}, last ${METRIC_DAYS} days: ${both(m.totals.days)}. Last ${METRIC_MONTHS} months: ${both(m.totals.months)}.`,
  ]
  const last = [
    ...(views ? [`last viewed ${m.lastViewAt ? metricTime(m.lastViewAt) : 'never'}`] : []),
    `last pushed ${m.lastPushAt ? metricTime(m.lastPushAt) : 'never'}`,
  ].join('; ')
  lines.push(`${last.charAt(0).toUpperCase()}${last.slice(1)}.`)
  if (m.since === null) lines.push('Nothing counted yet.')
  else lines.push(`Counted since ${m.since.slice(0, 10)}: nothing before that is known.`)
  const first = m.days[0]?.day
  const today = m.days[m.days.length - 1]?.day
  if (first && today) {
    const perDay = m.days.map(d => (views ? `${d.views}/${d.pushes}` : `${d.pushes}`)).join(' ')
    lines.push(
      `${views ? 'Views/pushes' : 'Pushes'} per UTC day, ${first} to ${today} (today last, so far): ${perDay}`
    )
  }
  if (!views) {
    lines.push(
      `${instanceName} doesn't count views (whoever runs it turned view counts off), so these are pushes only.`
    )
  } else if (m.counting === false) {
    lines.push(
      `View counting is off on ${instanceName} (an admin turned it off): the views are those counted before, and no more are counted.`
    )
  }
  lines.push('These are counts only: nothing is recorded about who viewed a site.')
  return lines.join('\n')
}

// --- tools --------------------------------------------------------------------------------------

/** The catalogue, its descriptions rendered with `w`. */
export function mcpToolsFor(w: McpWording) {
  const NAME_RULES =
    `Site names are 1-${SITE_NAME_MAX} chars of lowercase letters, digits and single hyphens, and are ` +
    `one global namespace (first come, first served): the site is served at ${w.sitesPattern}.`

  const VISIBILITY = ACCESS_NOTE(w)

  const isPublic = z
    .boolean()
    .optional()
    .describe(
      'Prefer `access` (a new site) or fling_set_access (an existing one). true → anyone can view; false → private. Omit to keep the current setting'
    )

  const access = z
    .enum(ACCESS_LEVELS)
    .optional()
    .describe(
      `Who can open a new site: only_me, members (${w.privateAudience}), groups, people or public. ` +
        `Ask the user before the first publish; omit for the default (${defaultAccessPhrase(w)}). ` +
        'Ignored when the site already exists'
    )
  const accessEmails = emails
    .optional()
    .describe('With access "people" (or "groups"): the addresses that may open it')
  const accessGroups = groupSlugs
    .optional()
    .describe('With access "groups" (or "people"): the groups, by slug, whose members may open it')

  return {
    whoami: tool({
      name: 'fling_whoami',
      title: 'Who am I',
      description: `Show the signed-in user that ${w.name} acts as.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    list: tool({
      name: 'fling_list',
      title: 'List sites',
      description:
        "List the user's Fling sites with URL, visibility and share link. With `shared: true`, list instead " +
        "the private sites other people have shared with the user (by address, through a group they're in, or with " +
        'everyone who signs in), ' +
        'with URL, review link and owner. Lists every site unless `limit` asks for one page; when more ' +
        'remain, the result gives the `cursor` to call again with.',
      inputSchema: {
        archived: z.boolean().optional().describe('List archived sites instead of live ones'),
        shared: z
          .boolean()
          .optional()
          .describe("List the sites others have shared with the user instead of the user's own"),
        sort: z
          .enum(SITE_SORTS)
          .optional()
          .describe(
            'Order: updated (last updated, newest first; the default), created (newest first) or name (A–Z)'
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(SITE_LIST_PAGE_MAX)
          .optional()
          .describe(
            `List one page of at most this many sites (up to ${SITE_LIST_PAGE_MAX}); omit to list them all`
          ),
        cursor: z
          .string()
          .optional()
          .describe(
            'With limit: the cursor a previous page returned, to list the next page (same order)'
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    info: tool({
      name: 'fling_info',
      title: 'Site details',
      description:
        'Show one site: URL, visibility, share link, current version and version history (ids for fling_rollback). ' +
        "With `path` (one of the site's Paths, from fling_paths), show that Path instead: its URL, owners, " +
        'publishers and its own versions.',
      inputSchema: {
        name: siteName,
        path: pathFolder
          .optional()
          .describe(
            'One of the site\'s Paths, its folder (e.g. "PAY-412"): show it instead of the site'
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    files: tool({
      name: 'fling_files',
      title: 'List site files',
      description:
        "List the files in a site's current version (or in `versionId`, from fling_info): path, size and content " +
        'type, sorted by path. Use it to check what was actually published — e.g. when the user sees a 404, confirm ' +
        'the page exists at that path and that there is a root index.html (without one the site root 404s).',
      inputSchema: {
        name: siteName,
        versionId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Version id (from fling_info); omit for the version being served'),
        path: pathFolder
          .optional()
          .describe(
            'One of the site\'s Paths, its folder (e.g. "PAY-412"): list that Path\'s version (ids from fling_info with this `path`) instead; its files are under the folder'
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    readFiles: tool({
      name: 'fling_read_files',
      title: "Read a site's files",
      description:
        "Read the files of a site's current version (or `versionId`), with their content inline (text as utf8, " +
        `anything else base64), to change some of them and publish again. Returns up to ${MCP_READ_MAX_BYTES / 1024 / 1024} MB ` +
        'a call, in path order: when there is more, pass the returned `cursor` for the next files, or name the ' +
        'files you need in `paths` (fling_files lists them). It returns the `versionId` to pass to fling_publish as ' +
        '`base`. A site with a server also returns `server`, its fling.json (not a published file): publishing on ' +
        'this base with the same _fling/server.mjs keeps it, `siteServer` changes it. The bundle is built, not the ' +
        "server's source, which Fling never stores. " +
        `Anyone who can open the site may read it; publishing needs an owner or publisher. ${PULL_NOTE}`,
      inputSchema: {
        name: siteName,
        paths: z
          .array(z.string().min(1).max(1024))
          .max(MAX_FILES)
          .optional()
          .describe('Only these files (site paths, e.g. "index.html"); omit for all of them'),
        path: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe('The files of this Path of the site, e.g. "PAY-412" (paths relative to it)'),
        cursor: z
          .string()
          .max(20)
          .optional()
          .describe('From the previous call, for the next files'),
        versionId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Version id (from fling_info); omit for the version being served'),
        suggestions: z
          .boolean()
          .optional()
          .describe(
            "Splice the site's open suggested edits into the files (default true, for an owner or publisher reading the version being served); false gives the published files"
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    checkName: tool({
      name: 'fling_check_name',
      title: 'Check a site name',
      description:
        'Check whether a site name can be used before publishing: `available` (a new site), `yours` (publishing ' +
        "updates the user's existing site), `taken` (someone else's — free `suggestions` are returned) or `invalid`. " +
        NAME_RULES,
      inputSchema: { name: z.string().min(1).max(200).describe('Site name to check') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    publish: tool({
      name: 'fling_publish',
      title: 'Publish a site',
      description:
        'Publish a static site to Fling in one call and get back its URL. Pass every file of the site inline in ' +
        `\`files\` (whole site, up to ${MCP_PUBLISH_MAX_BYTES / 1024 / 1024} MB decoded in total; bigger sites: ` +
        `fling_upload_begin / fling_upload_file / fling_upload_finish). ${SANDBOX_FIRST} ${ENCODING} ` +
        'Publishing replaces the whole site with exactly these files (it is not a patch: include unchanged files too), ' +
        `unless \`path\` or \`base\` is given; publishing identical content again is a no-op. ${PATH_PUBLISH_NOTE} ` +
        `${PULL_NOTE} ` +
        `${NAME_REQUIRED} ${NAME_RULES} ${VISIBILITY} ${LIST_HTML} ${NEVER_PUBLISHED} ` +
        'The result includes `warnings`. Share the returned URL with the user; fling_files shows exactly which files ' +
        'the site has. To collect labels, ratings, scores or eval judgements from reviewers, pass `forms` (or include ' +
        `${FORMS_FILE} among the files): see fling_forms_template. A site server (where ${w.name} runs them) is ` +
        `${SERVER_BUNDLE} among the files, one dependency-free module (fling_server_template), with ` +
        `${SERVER_CONFIG_FILE} among the files or as \`siteServer\`.`,
      inputSchema: {
        name: siteName,
        files: z
          .array(
            z.object({
              path: sitePath,
              content: z.string().describe('The file content, encoded as `encoding` says'),
              encoding,
            })
          )
          .max(MAX_FILES)
          .describe(
            'Every file of the site (with `path`: of that folder; with `base`: only those changed or added)'
          ),
        path: publishPath,
        base,
        remove,
        spa,
        access,
        emails: accessEmails,
        groups: accessGroups,
        public: isPublic,
        listHtml,
        forms: formsConfig
          .nullable()
          .optional()
          .describe(
            `The site's forms config (as ${FORMS_FILE}; fling_forms_template, fling_forms_check), for structured feedback on the review page. null removes the forms. Omitted: a publish on a \`base\` keeps the site's forms, a publish with \`path\` leaves them as they are (forms are the site's, never a Path's: \`forms\` with \`path\` is refused), any other publish has none`
          ),
        siteServer: serverConfig.optional(),
        confirmPublicServer,
        suggestions: z
          .array(z.string().min(1).max(64))
          .max(500)
          .optional()
          .describe(
            'With `base`: the ids of the suggested edits fling_read_files spliced in that you kept. Those still open and fitting the base are taken in and credited to the new version'
          ),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }),

    uploadBegin: tool({
      name: 'fling_upload_begin',
      title: 'Start an upload',
      description:
        'Start publishing files without sending them through this conversation. Returns an `uploadId`, and a ' +
        '`script` for your code-execution sandbox: replace `<path>` in it with the folder (or the one file) to ' +
        'publish and run it there. It zips the files and uploads them straight to Fling, then prints one line: ' +
        `\`${OUT.uploaded} …\` → call fling_upload_finish; \`${OUT.blocked} <host>: …\` → your sandbox may not ` +
        `reach that host: ${SANDBOX_BLOCKED_NOTE} \`${OUT.failed} …\` → say what it printed. ` +
        'Without a sandbox, send the files with fling_upload_file instead, for a site too big for one fling_publish ' +
        `call (over ${MCP_PUBLISH_MAX_BYTES / 1024 / 1024} MB, or large binary files). Finish with ` +
        `fling_upload_finish within ${MCP_UPLOAD_TTL_SECONDS / 60} minutes. ` +
        `${NAME_REQUIRED} ${VISIBILITY} ${PATH_PUBLISH_NOTE} With \`base\` (from fling_read_files), send only ` +
        'the files you changed or added, and `remove` the ones to delete: every other file of the site is kept.',
      inputSchema: {
        name: siteName,
        path: publishPath,
        base,
        remove,
        spa,
        access,
        emails: accessEmails,
        groups: accessGroups,
        public: isPublic,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    }),

    uploadFile: tool({
      name: 'fling_upload_file',
      title: 'Upload a file (chunked)',
      description:
        'Add one file to a chunked upload started with fling_upload_begin. Sending the same path again replaces it. ' +
        `A file larger than ${MCP_UPLOAD_CHUNK_MAX_CHARS / 1024 / 1024} MB of content can span calls: send the first ` +
        'part normally, then the following parts in order with `append: true` (same path and encoding; send appends ' +
        `one at a time, not in parallel). ${ENCODING} ${NEVER_PUBLISHED}`,
      inputSchema: {
        uploadId: z.string().min(1).max(100).describe('From fling_upload_begin'),
        path: sitePath,
        content: z
          .string()
          .max(MCP_UPLOAD_CHUNK_MAX_CHARS)
          .describe('The file content (or the next part of it, with `append`)'),
        encoding,
        append: z
          .boolean()
          .optional()
          .describe('Append this content to the file sent earlier with the same path'),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    }),

    uploadFinish: tool({
      name: 'fling_upload_finish',
      title: 'Finish a chunked upload',
      description:
        'Publish everything uploaded (by the sandbox script or with fling_upload_file) as the new version of the site and return its URL. The site ' +
        `becomes exactly the uploaded files (with \`path\`, that Path does; with \`base\`, plus the rest of that version). ${LIST_HTML} The upload stays open, so just call fling_upload_finish ` +
        'again with `listHtml`. The result includes `warnings`.',
      inputSchema: {
        uploadId: z.string().min(1).max(100).describe('From fling_upload_begin'),
        listHtml,
        confirmPublicServer,
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    }),

    share: tool({
      name: 'fling_share',
      title: 'Share link',
      description:
        'Get or create a public share link for a site: anyone with the link can view it without signing in (use it to ' +
        'show a private site to someone who cannot sign in). `refresh` replaces the link (the old one stops working); ' +
        '`revoke` removes it.',
      inputSchema: {
        name: siteName,
        refresh: z.boolean().optional().describe('Rotate the link'),
        revoke: z.boolean().optional().describe('Remove the link'),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    }),

    setAccess: tool({
      name: 'fling_set_access',
      title: 'Set who can open a site',
      description:
        "Set a site's access level: `only_me` (only the user), `members` (" +
        w.privateAudience +
        '), `groups` and `people` (only the user, the groups in `groups` by slug and the addresses in `emails`; ' +
        'both levels take both, and replace the whole audience), or `public` (anyone can open the site; its review ' +
        'page and comments still need sign-in). Only change it when the user asks. ' +
        `${addressRule(w)} Share links still open the site to anyone who has them. Someone who loses access is ` +
        'shut out within 5 minutes; people and groups added are told by email when the instance sends it.',
      inputSchema: {
        name: siteName,
        access: z.enum(ACCESS_LEVELS).describe('only_me, members, groups, people or public'),
        emails: emails.optional().describe('For groups or people: the addresses that may open it'),
        groups: groupSlugs
          .optional()
          .describe('For groups or people: the groups (slugs, fling_groups) whose members may'),
      },
      annotations: { idempotentHint: true, openWorldHint: true },
    }),

    setVisibility: tool({
      name: 'fling_set_visibility',
      title: 'Set visibility',
      description: `Make a site private or public (anyone can open the site; its review page and comments still need sign-in). Making it private gives it back the access it had before (only the user, ${w.privateAudience}, or its audience). fling_set_access sets any level.`,
      inputSchema: { name: siteName, visibility: z.enum(['private', 'public']) },
      annotations: { idempotentHint: true, openWorldHint: true },
    }),

    setAudience: tool({
      name: 'fling_set_audience',
      title: 'Set who can see a private site',
      description:
        `Limit a private site to listed people and groups (its audience), or open it again to ${w.privateAudience}; ` +
        'fling_set_access does the same for whole levels, including only the user. ' +
        '`add` and `remove` change the addresses and `set` replaces them; `addGroups`, `removeGroups` and ' +
        '`setGroups` do the same for groups, by slug (fling_groups lists them); `clear` empties both (then every ' +
        'signed-in member can see it again). The owner always sees the site. ' +
        `${addressRule(w)} The audience only applies while the site is private (fling_set_visibility); share ` +
        'links still open it to anyone. Removing someone takes up to 5 minutes to shut them out. fling_info shows ' +
        'the audience.',
      inputSchema: {
        name: siteName,
        add: emails.optional().describe('Addresses to let in'),
        remove: emails.optional().describe('Addresses to take out'),
        set: emails.optional().describe('Replace the addresses with exactly these'),
        addGroups: groupSlugs.optional().describe('Groups (slugs) to let in'),
        removeGroups: groupSlugs.optional().describe('Groups (slugs) to take out'),
        setGroups: groupSlugs.optional().describe('Replace the groups with exactly these slugs'),
        clear: z
          .boolean()
          .optional()
          .describe('Empty the audience (addresses and groups): every signed-in member sees it'),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    setOwners: tool({
      name: 'fling_set_owners',
      title: "Set a site's owners",
      description:
        'Change who owns a site: people and groups who may do everything the user can with it (publish, roll back, ' +
        'change its access and settings, its owners and publishers, archive and delete it). Only owners change ' +
        'it, and only when the user asks. `add` and `remove` change the addresses and `set` replaces them; ' +
        '`addGroups`, `removeGroups` and `setGroups` do the same for groups, by slug (fling_groups). Only members ' +
        `of ${w.name} may be owners, never guests; a site keeps at least one person (address) as an owner, and ` +
        `has at most ${OWNER_EMAILS_MAX} addresses. Naming a group trusts whoever manages it. fling_info shows ` +
        'the owners and publishers.',
      inputSchema: {
        name: siteName,
        add: roleChange.add.describe('Addresses to make owners'),
        remove: roleChange.remove.describe('Addresses to take out of the owners'),
        set: roleChange.set.describe('Replace the owner addresses with exactly these'),
        addGroups: roleChange.addGroups.describe('Groups (slugs) to make owners'),
        removeGroups: roleChange.removeGroups.describe('Groups (slugs) to take out'),
        setGroups: roleChange.setGroups.describe(
          'Replace the owner groups with exactly these slugs'
        ),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    setPublishers: tool({
      name: 'fling_set_publishers',
      title: "Set a site's publishers",
      description:
        'Change who publishes a site without owning it: people and groups who may deploy new versions and roll ' +
        "back, but not change its access or settings, add owners or delete it. Only the site's owners change it, " +
        'and only when the user asks. `add` and `remove` change the addresses and `set` replaces them; ' +
        '`addGroups`, `removeGroups` and `setGroups` do the same for groups, by slug (fling_groups). Only members ' +
        `of ${w.name} may publish, never guests. Someone who is also an owner stays an owner. fling_info shows ` +
        'the owners and publishers.',
      inputSchema: {
        name: siteName,
        add: roleChange.add.describe('Addresses to make publishers'),
        remove: roleChange.remove.describe('Addresses to take out of the publishers'),
        set: roleChange.set.describe('Replace the publisher addresses with exactly these'),
        addGroups: roleChange.addGroups.describe('Groups (slugs) to make publishers'),
        removeGroups: roleChange.removeGroups.describe('Groups (slugs) to take out'),
        setGroups: roleChange.setGroups.describe(
          'Replace the publisher groups with exactly these slugs'
        ),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    groups: tool({
      name: 'fling_groups',
      title: 'List groups',
      description:
        `List the groups on ${w.name}: named lists of people (a team) that any member can use in a site's ` +
        'audience (fling_set_audience `addGroups`). Each has a slug, a name, a size and an owner; `mine` lists only ' +
        "the user's own. `members` lists only the groups of exactly those people: use it before making a group, " +
        'or to swap a list of addresses in an audience for a group that already holds them.',
      inputSchema: {
        mine: z.boolean().optional().describe('Only the groups the user owns'),
        members: members
          .optional()
          .describe('Only the groups whose members are exactly these addresses'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    groupShow: tool({
      name: 'fling_group_show',
      title: 'Show a group',
      description:
        'Show a group and its members (each marked when they have not signed in yet, and when they are a guest ' +
        'invited from outside), and whether the user owns ' +
        'it (only the owner can change it).',
      inputSchema: { slug: groupSlug },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    groupCreate: tool({
      name: 'fling_group_create',
      title: 'Create a group',
      description:
        `Create a group the user owns: a named list of people that anyone signed in to ${w.name} can see and use ` +
        `in a site's audience, but only the user can change. The slug is ${GROUP_SLUG_RULES}, unique on ` +
        `${w.name}; at most ${GROUP_MEMBERS_MAX} members. ${addressRule(w)}`,
      inputSchema: {
        slug: groupSlug,
        name: groupName.describe('Its display name, e.g. "Design team"'),
        members: members.optional().describe('Addresses to put in it'),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    }),

    groupMembers: tool({
      name: 'fling_group_members',
      title: 'Change who is in a group',
      description:
        'Add people to a group the user owns, or take them out. Every site whose audience names the group follows: ' +
        `someone taken out is shut out within 5 minutes. ${addressRule(w)}`,
      inputSchema: {
        slug: groupSlug,
        add: members.optional().describe('Addresses to add'),
        remove: members.optional().describe('Addresses to take out'),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    groupRename: tool({
      name: 'fling_group_rename',
      title: 'Rename a group',
      description: 'Change the display name of a group the user owns (the slug stays).',
      inputSchema: { slug: groupSlug, name: groupName.describe('The new display name') },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    groupDelete: tool({
      name: 'fling_group_delete',
      title: 'Delete a group',
      description:
        'Permanently delete a group the user owns. Sites whose audience names it keep their restriction, and anyone ' +
        'it let in loses access (a site limited to it alone is left to its owner). Cannot be undone — confirm with the user ' +
        'first and pass `confirm: true`.',
      inputSchema: {
        slug: groupSlug,
        confirm: z.literal(true).describe('Must be true: the user has confirmed the deletion'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
    }),

    archive: tool({
      name: 'fling_archive',
      title: 'Archive or restore a site',
      description:
        'Archive a site (it stops being served and is hidden from lists, but its name, files and versions are kept) ' +
        'or, with `unarchive`, bring it back. Prefer this over deleting.',
      inputSchema: {
        name: siteName,
        unarchive: z.boolean().optional().describe('Restore an archived site'),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    keep: tool({
      name: 'fling_keep',
      title: 'Keep a site from being archived',
      description:
        `${w.name} archives sites nobody has viewed or published for a while, after telling their owners. ` +
        'Keep a site (`keep: true`) to exempt it from that, or stop keeping it (`keep: false`). ' +
        "Only the site's owners can here (an admin keeps anyone's site from its page in the web app). Use it when the user wants a site left alone however rarely it is used.",
      inputSchema: {
        name: siteName,
        keep: z
          .boolean()
          .describe('true: never archive it for disuse; false: treat it like any site'),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    delete: tool({
      name: 'fling_delete',
      title: 'Delete a site',
      description:
        `Delete a site and every version of it: its link stops working and its name is freed. ${deleteOutcome(w)} ` +
        'Tell the user which before you delete, confirm with them first and pass `confirm: true`. Consider ' +
        'fling_archive instead.',
      inputSchema: {
        name: siteName,
        confirm: z.literal(true).describe('Must be true: the user has confirmed the deletion'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
    }),

    adminDeleted: tool({
      name: 'fling_admin_deleted',
      title: 'List deleted sites (admins)',
      description:
        "List the deleted sites and Paths an admin can recover, a page at a time, newest first (or oldest first): name (a Path's folder), owner, who " +
        "deleted it and when, the size kept and a site's Paths. For admins only. When there are more, the result has a `cursor`: pass it back, " +
        'with the same name and order, for the next page. An admin restores one, or deletes it for good, in ' +
        `their browser, at Admin → Deleted (${ADMIN_DELETED_PATH} of the ${w.name} web app, the link in the result); ` +
        'no tool restores or deletes for good.',
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe("Only this site name's deletes and its Paths' (default: every deleted site)"),
        order: DeletedOrderSchema.optional().describe(
          'newest (the default) or oldest first, by when each was deleted'
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(DELETED_PAGE_MAX)
          .optional()
          .describe(`How many on a page (default ${DELETED_PAGE})`),
        cursor: z.string().optional().describe("The previous page's cursor, for the next page"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    adminArchivePolicy: tool({
      name: 'fling_admin_archive_policy',
      title: 'Show the archive policy (admins)',
      description:
        `Show ${w.name}'s archive policy, for admins only: what it archives, deletes and purges (in days), whether ` +
        `it is live or in dry run, why it is paused if it is, what it would or will do in the next ${ARCHIVE_PREVIEW_DAYS} days ` +
        '(each site, its owner and the date) and what it did lately. Read only: an admin turns it live or back to dry run in their browser, at ' +
        `Admin → Archive policy (${ADMIN_ARCHIVE_POLICY_PATH} of the ${w.name} web app, the link in the result); no tool does.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    commentsList: tool({
      name: 'fling_comments_list',
      title: 'List comments',
      description:
        `List the comments people left on a site while reviewing it (${w.reviewPattern}), as threads: each ` +
        'has the page path it is about, the version the site was serving when it was written, its replies, and ' +
        'whether it is resolved; a thread with no `anchor` (no pin) is a page note, about the page as a whole. ' +
        `Anyone signed in to ${w.name} can comment on a site they can open. Resolved threads are left out unless ` +
        '`includeResolved`. To act on feedback: pull the live version (fling_pull, or fling_read_files), change ' +
        'what each thread asks for, publish on the pulled base (fling_deploy, or fling_publish with `base`), ' +
        'reply to each thread (fling_comment_add with `replyTo`) saying what changed, then resolve it ' +
        '(fling_comment_resolve). Leave open any thread you did not address.',
      inputSchema: {
        name: siteName,
        path: commentPath.optional().describe('Only this page, e.g. "/" or "/docs/"'),
        includeResolved: z.boolean().optional().describe('Include resolved threads'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    commentAdd: tool({
      name: 'fling_comment_add',
      title: 'Add a comment',
      description:
        `Comment on a page of a site (shown on its review page, ${w.reviewPattern}), or reply to a thread ` +
        "(`replyTo`: a thread id from fling_comments_list). Comments are signed with the user's name, so only " +
        'write one the user asked for. To mention someone, write @ and their email in the text ' +
        `(\`@ana@example.com\`, at most ${MENTIONS_MAX}): they are emailed if they can see the site; the result ` +
        "names any who can't, and those stay plain text.",
      inputSchema: {
        name: siteName,
        body: z
          .string()
          .min(1)
          .max(COMMENT_MAX_CHARS)
          .describe('The comment (plain text; @ and an email mentions that person)'),
        path: commentPath
          .optional()
          .describe('The page it is about (default "/"); ignored for a reply'),
        replyTo: commentId.optional().describe('Reply to this thread instead of starting one'),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    }),

    commentEdit: tool({
      name: 'fling_comment_edit',
      title: 'Edit a comment',
      description:
        'Change the text of a comment the user wrote (a thread or a reply; ids from fling_comments_list). Only ' +
        'its author can edit a comment, and never a response to a form (a form answered once per page is ' +
        'answered again instead). The comment is marked edited. Only edit one the user asked you to. ' +
        'People it newly mentions (@ and their email) who can see the site are emailed.',
      inputSchema: {
        name: siteName,
        id: commentId.describe('The comment id'),
        body: z.string().min(1).max(COMMENT_MAX_CHARS).describe('The new text (plain text)'),
      },
      annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: false },
    }),

    commentReact: tool({
      name: 'fling_comment_react',
      title: 'React to a comment',
      description:
        `React to a comment (a thread or a reply; ids from fling_comments_list) with one of ${REACTIONS.join(' ')}, ` +
        `given as the emoji or its name (${REACTIONS.map(r => REACTION_NAMES[r]).join(', ')}); ` +
        '`remove: true` takes the reaction back. One of each per person; reacting again changes nothing, ' +
        'and nobody is notified. 👀 says you are looking at a thread, ✅ that it is done.',
      inputSchema: {
        name: siteName,
        id: commentId.describe('The comment id'),
        emoji: z.string().min(1).max(20).describe('The emoji, or its name'),
        remove: z.boolean().optional().describe('Take your reaction back instead'),
      },
      annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: false },
    }),

    commentResolve: tool({
      name: 'fling_comment_resolve',
      title: 'Resolve a comment thread',
      description:
        'Mark a comment thread resolved (e.g. after fixing what it asks for), or reopen it with `reopen: true`. ' +
        'Thread ids come from fling_comments_list.',
      inputSchema: {
        name: siteName,
        id: commentId.describe('The thread id'),
        reopen: z.boolean().optional().describe('Reopen a resolved thread'),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    commentDelete: tool({
      name: 'fling_comment_delete',
      title: 'Delete a comment',
      description:
        'Delete a comment; deleting a thread deletes its replies. People can delete their own comments, and ' +
        "a site's owner anyone's. Cannot be undone: prefer fling_comment_resolve, and confirm with the user first.",
      inputSchema: { name: siteName, id: commentId.describe('The comment id') },
      annotations: { destructiveHint: true, openWorldHint: false },
    }),

    setSuggestions: tool({
      name: 'fling_set_suggestions',
      title: 'Set who can suggest edits to a site',
      description:
        "Set who can suggest edits to an html site's pages, on its review page in the browser: `off` (nobody, " +
        'the default), `people` (its owners and publishers, plus the addresses in `emails` and the groups in ' +
        '`groups`; replaces the whole list) or `everyone` (everyone signed in who can open it). A suggestion ' +
        "changes a page's text, lists or tables only once an owner or publisher takes it in with a publish; its " +
        "Paths follow the site's setting. Only change it when the user asks and has said who: never turn it on " +
        `unasked. ${addressRule(w)}`,
      inputSchema: {
        name: siteName,
        level: z.enum(SUGGEST_LEVELS).describe('off, people or everyone'),
        emails: emails.optional().describe('For people: the addresses that may suggest'),
        groups: groupSlugs
          .optional()
          .describe('For people: the groups (slugs, fling_groups) whose members may suggest'),
      },
      annotations: { idempotentHint: true, openWorldHint: true },
    }),

    suggestionsList: tool({
      name: 'fling_suggestions_list',
      title: 'List suggested edits',
      description:
        `List the edits people suggested to a site's pages on its review page (${w.reviewPattern}): each with ` +
        'its id, page, author, the block before and after, and whether it is still open or stale (its block ' +
        'changed since, so it is left out). To take them in: fling_pull the site (it splices the open ones into ' +
        "the files it writes and lists them), check each against the site's source and make the same change " +
        'there, then fling_deploy on the pulled base, which credits them to the new version. Reject any you ' +
        'disagree with (fling_suggestion_reject). Only people who can suggest on the site, or take suggestions in, see them.',
      inputSchema: {
        name: siteName,
        path: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Only this Path's suggestions (its folder, e.g. PAY-412)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    suggestionReject: tool({
      name: 'fling_suggestion_reject',
      title: 'Reject a suggested edit',
      description:
        'Reject a suggested edit (an id from fling_suggestions_list) so it is never taken in; the next version ' +
        'credits it as rejected. Owners and publishers reject; a suggestion the user made is dropped instead. Only ' +
        'reject one the user, or your check of it against the source, disagrees with.',
      inputSchema: {
        name: siteName,
        id: z.string().min(1).max(64).describe('The suggestion id'),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
    }),

    forms: tool({
      name: 'fling_forms',
      title: "Show a site's forms",
      description:
        "Show the forms config of a site's live version (its fling.forms.json): the title, each form with its kind, " +
        'the pages it applies to, its visibility and its schema. With `path`, only the forms on that page. Use it ' +
        'before changing a config (publish it again with `forms`), or to know the `formId`s for fling_responses_list.',
      inputSchema: {
        name: siteName,
        path: commentPath.optional().describe('Only the forms on this page, e.g. "/" or "/docs/"'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    formsTemplate: tool({
      name: 'fling_forms_template',
      title: 'Start a forms config',
      description:
        `A starter forms config to adapt, for structured feedback on a site's review page: ${TEMPLATES_LIST}. ` +
        "Ask the user what they want collected first, then change the template's options, wording and `paths` to " +
        `fit, check it with fling_forms_check and publish it as \`forms\`. ${FORMS_FORMAT}`,
      inputSchema: {
        template: z.enum(FORM_TEMPLATE_NAMES).describe('Which starter'),
        title: z
          .string()
          .min(1)
          .max(FORMS_TITLE_MAX)
          .optional()
          .describe('The config\'s title, what the review page calls the forms (e.g. "Evals")'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    formsCheck: tool({
      name: 'fling_forms_check',
      title: 'Check a forms config',
      description:
        'Check a forms config before publishing it, as a publish will: the envelope, each schema against JSON ' +
        'Schema 2020-12, the limits and the globs. With `paths` (the site\'s files, e.g. ["index.html", ' +
        '"interviews/1.html"]) it also says which pages each form applies to and warns about globs that match none. ' +
        `Returns \`ok\`, the \`errors\` (each saying where) and a summary. ${FORMS_FORMAT}`,
      inputSchema: {
        forms: formsConfig.describe('The forms config to check'),
        paths: z
          .array(z.string().min(1).max(1024))
          .max(MAX_FILES)
          .optional()
          .describe(
            "The site's file paths (or page paths), to see which pages each form applies to"
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    responsesList: tool({
      name: 'fling_responses_list',
      title: 'List form responses',
      description:
        "List the responses reviewers gave to a site's forms, oldest first: each with its page, form, reviewer, " +
        "when, the version it answered and its `data` (the stored values, as the schema's `const`s), and per form " +
        'how far it has got (its pages, who answered, and where). On a form with visibility "own", only the site\'s ' +
        "owners (and admins) see everyone's. Use it to analyse labels or scores, or to tell the user what is left " +
        'to review; the responses page has CSV and JSONL downloads.',
      inputSchema: {
        name: siteName,
        form: formId.optional().describe('Only this form (its id, from fling_forms)'),
        path: commentPath.optional().describe('Only this page, e.g. "/interviews/1.html"'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    responseSubmit: tool({
      name: 'fling_response_submit',
      title: 'Answer a form',
      description:
        "Answer one of a site's forms on a page, as the user (responses are signed with their name). Only when " +
        'the user asks, for example to pre-label pages with your own judgement so it can be compared with ' +
        "reviewers'; never to fill in reviewers' work. A page-kind form takes one response per person per page: " +
        'answering again replaces it. A comment-kind form starts a thread, pinned to `quote` when given. `data` must ' +
        "fit the form's schema (fling_forms shows it), using the `const` values; a mismatch fails with " +
        "invalid_response and each field's error.",
      inputSchema: {
        name: siteName,
        path: commentPath.describe('The page, e.g. "/" or "/interviews/1.html"'),
        formId: formId.describe('The form (its id, from fling_forms)'),
        data: z.record(z.string(), z.unknown()).describe('The answers, keyed by schema property'),
        quote: z
          .string()
          .min(1)
          .max(ANCHOR_QUOTE_MAX)
          .optional()
          .describe('A comment-kind form: the text on the page the response is about'),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    }),

    notifications: tool({
      name: 'fling_notifications',
      title: 'Notification settings',
      description:
        `Show what ${w.name} tells the user about and how: each event (a site shared with them, added to a ` +
        'group, a comment on their site, a reply in their thread…) with its key and, per channel (email), whether it ' +
        'is on or off, marking the ones the user chose themselves; and whether everything is muted. Use it before ' +
        'fling_notifications_set, or when the user asks why they get (or do not get) emails.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    notificationsSet: tool({
      name: 'fling_notifications_set',
      title: 'Change notification settings',
      description:
        `Change what ${w.name} tells the user about: \`muted: true\` stops everything (false turns it back on, with ` +
        'their choices kept), and `cells` turns single events on or off per channel, or back to the default ' +
        '(`value: "default"`). Event keys come from fling_notifications. Only change what the user asked for. ' +
        'Returns the settings after the change.',
      inputSchema: {
        muted: z.boolean().optional().describe('true: send nothing at all; false: unmute'),
        cells: z
          .array(CellChangeSchema)
          .max(50)
          .optional()
          .describe(
            'Events to change: `{ event, channel, value }`, value "on", "off" or "default"'
          ),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),

    paths: tool({
      name: 'fling_paths',
      title: "List a site's Paths",
      description:
        "List a site's Paths: the top-level folders (e.g. one per ticket, PAY-412) published on their own with " +
        '`path`, each with its title, URL, current version, when it was updated, whether it is archived and whether ' +
        'the user can publish to it. Use it before publishing to a shared team site, to find a Path to change or ' +
        `roll back (fling_info, fling_files and fling_rollback take \`path\`), or when the user asks what is on it. ${pathsLimitSentence(w)} ${PATHS_HOME_CHOICE} ${PATHS_BLOCK_FORMAT}`,
      inputSchema: { name: siteName },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    pathsTemplate: tool({
      name: 'fling_paths_template',
      title: 'Start a Paths home page',
      description:
        'A starter home page (index.html) for a site with Paths, with its Paths block in place: Fling fills it with ' +
        `the site's live Paths. Templates: ${PATHS_TEMPLATES_LIST}. Use it when the user wants a custom home page ` +
        'listing their Paths rather than the default one. Adapt it freely (wording, layout, styling) while keeping ' +
        'the block, check it with fling_paths_check, then publish it as the site root (without `path`). Needs no ' +
        `sign-in. ${PATHS_HOME_CHOICE} ${PATHS_BLOCK_FORMAT}`,
      inputSchema: {
        template: z.enum(PATHS_TEMPLATE_NAMES).describe('Which starter'),
        title: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('The page\'s title and heading (e.g. "Payments plans")'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    pathsCheck: tool({
      name: 'fling_paths_check',
      title: 'Check a Paths home page',
      description:
        "Check a site's home page (index.html) before publishing it, for the Paths block Fling fills with the " +
        "site's Paths: whether there is one, bare or template, its options, and warnings (unknown options or " +
        'placeholders, an unclosed template, an item without a link). Returns `ok`, `errors` and `warnings`. Use it ' +
        `on every custom home page for a site with Paths. Needs no sign-in. ${PATHS_HOME_CHOICE} ${PATHS_BLOCK_FORMAT}`,
      inputSchema: {
        html: z.string().min(1).max(MCP_PUBLISH_MAX_BYTES).describe('The page, as HTML'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    logs: tool({
      name: 'fling_logs',
      title: "Read a site server's log",
      description:
        `Read a site server's log, oldest first: a line per request (method, path, status, duration, the viewer id, ` +
        `the version) and what the server printed (console.log and console.error). Kept ${SERVER_LOG_DAYS} days; for ` +
        "the site's owners and publishers. Use it when a server misbehaves, or after a publish to see it take requests.",
      inputSchema: {
        name: siteName,
        since: z
          .string()
          .regex(/^(\d+[smhd]|\d{4}-\d{2}-\d{2}T[\d:.]+Z?)$/)
          .optional()
          .describe('From this long ago (15m, 1h, 2d) or this ISO time; default 1h'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    data: tool({
      name: 'fling_data',
      title: "A site server's data",
      description:
        "Read and change the data a site's server keeps (its `db` collections and its `files`), for the site's " +
        'owners and admins. `action`: summary (collections with documents, bytes and index states; files; quotas), ' +
        'ls (a page of a collection, by id or `where` on an indexed field), get, put (replace one document with ' +
        "`document`), delete, files (a page of files, by `prefix`), clear (delete every document and file: pass the site's " +
        'name as `confirm`, and only when the user asked). Use it to check what a server stored after a deploy or a test, ' +
        "and when the user asks about their site's data.",
      inputSchema: {
        name: siteName,
        action: z
          .enum(['summary', 'ls', 'get', 'put', 'delete', 'files', 'clear'])
          .describe('What to do; default summary')
          .optional(),
        collection: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('ls, get, put, delete: the collection, e.g. "todos"'),
        id: z.string().min(1).max(128).optional().describe("get, put, delete: the document's id"),
        document: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "put: the whole document, a JSON object (its fields starting with _ are Fling's)"
          ),
        where: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
          .optional()
          .describe('ls: field → value, each an equality, e.g. { "state": "live" }'),
        prefix: z.string().max(512).optional().describe('files: only keys starting with this'),
        limit: z.number().int().min(1).max(100).optional().describe('ls, files: page size'),
        cursor: z.string().optional().describe('ls, files: the cursor of the previous page'),
        confirm: z
          .string()
          .optional()
          .describe("clear: the site's name, confirming every document and file is deleted"),
      },
      annotations: { destructiveHint: true, openWorldHint: false },
    }),

    serverTemplate: tool({
      name: 'fling_server_template',
      title: 'Start a site server',
      description:
        `A site server to start from: a ~30-line ${SERVER_BUNDLE} with no dependencies (a route table with ` +
        `GET ${SERVER_PREFIX}health for the start probe and GET ${SERVER_PREFIX}me for the viewer) and the matching ` +
        `${SERVER_CONFIG_FILE}. Where the Fling has site data, a tiny todo list instead, kept in the site's data ` +
        `(\`db\`, with an index in ${SERVER_CONFIG_FILE}) with upload links for attachments (\`files\`). Add the routes ` +
        `the site needs, without npm packages, and publish both with the site's pages. Its bundle is at most ` +
        `${SERVER_BUNDLE_MAX_BYTES / 1024 / 1024} MB.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    stats: tool({
      name: 'fling_stats',
      title: 'Site metrics',
      description:
        `How a site is doing: its views (page loads) and pushes (versions going live) over the last ${METRIC_DAYS} ` +
        `days and ${METRIC_MONTHS} months, when it was last viewed and last pushed, and a count per day. Counts only: ` +
        'Fling never records who viewed, so answer "who is using it" with numbers, never people. For the ' +
        "site's owners and publishers. Use it when the user asks how a site is doing, whether anyone has looked at it, " +
        'or how often it changes. Without `name`, every live site the user owns or publishes, added up: how their ' +
        'sites are doing overall.',
      inputSchema: {
        name: siteName
          .optional()
          .describe('Site name, e.g. "q3-report"; leave out for all your live sites together'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    webhooks: tool({
      name: 'fling_webhooks',
      title: "List a site's webhooks",
      description:
        "List a site's webhooks: the URLs Fling POSTs a signed JSON message to when something happens on the site " +
        `(${WEBHOOK_EVENTS_LIST}), each with its id, the events it hears, whether it is on (Fling turns one off ` +
        "after its deliveries keep failing) and how its last delivery went. With `id`, also that webhook's recent " +
        "deliveries (when, event, HTTP status, duration): use it when the user's system says it got nothing. For " +
        "the site's owners.",
      inputSchema: {
        name: siteName,
        id: webhookId.optional().describe('A webhook (its id): list its recent deliveries too'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),

    webhookAdd: tool({
      name: 'fling_webhook_add',
      title: 'Add a webhook',
      description:
        "Add a webhook to a site: Fling then POSTs a signed JSON message to `url` for each change on the site's " +
        'root and every Path (form responses, suggested edits and their approval, publishes, comments). Use it when ' +
        'the user wants those changes in their own system (a spreadsheet, a Slack bot, a ticket tracker, a labelling ' +
        `pipeline) rather than polling. The URL must be https and public. At most ${WEBHOOKS_PER_SITE_MAX} per site; ` +
        "for the site's owners. Returns `secretUrl`: give the user that link, where they copy the signing secret " +
        'into their receiver. You never see or handle the secret.',
      inputSchema: {
        name: siteName,
        url: z.string().min(1).max(WEBHOOK_URL_MAX).describe('Where Fling POSTs: an https URL'),
        events: z
          .array(z.enum(WEBHOOK_EVENTS))
          .min(1)
          .max(WEBHOOK_EVENTS.length)
          .optional()
          .describe('Only these events; default all of them'),
      },
      annotations: { openWorldHint: true },
    }),

    webhookRemove: tool({
      name: 'fling_webhook_remove',
      title: 'Remove a webhook',
      description:
        'Remove a webhook (an id from fling_webhooks): Fling stops sending to it at once and its secret is gone. ' +
        'Only when the user asks.',
      inputSchema: { name: siteName, id: webhookId.describe('The webhook (its id)') },
      annotations: { destructiveHint: true, openWorldHint: false },
    }),

    webhookTest: tool({
      name: 'fling_webhook_test',
      title: 'Send a test message',
      description:
        'Send a webhook a `webhook.test` message, signed like the others, within a couple of minutes: to check the ' +
        "user's receiver takes it and verifies the signature. Then fling_webhooks with its `id` shows how it went.",
      inputSchema: { name: siteName, id: webhookId.describe('The webhook (its id)') },
      annotations: { openWorldHint: true },
    }),

    rollback: tool({
      name: 'fling_rollback',
      title: 'Roll back',
      description:
        'Point a site at an earlier version (ids from fling_info). Instant; nothing is uploaded. With `path`, roll ' +
        'back only that Path (ids from fling_info with the same `path`); the rest of the site and its other Paths ' +
        'stay as they are.',
      inputSchema: {
        name: siteName,
        versionId: z.string().min(1).max(100).describe('Version id to serve'),
        path: pathFolder
          .optional()
          .describe(
            'One of the site\'s Paths, its folder (e.g. "PAY-412"): roll back only that Path'
          ),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    }),
  } as const
}

export type McpTools = ReturnType<typeof mcpToolsFor>

/**
 * The catalogue with generic wording: for tool names and input schemas. Servers register
 * `mcpToolsFor(mcpWording(instance))` so the descriptions name the instance.
 */
export const mcpTools: McpTools = mcpToolsFor(mcpWording())

/** Sent at `initialize` by the remote server. */
export const mcpRemoteInstructions = (
  w: McpWording,
  opts: { comments?: boolean; forms?: boolean; notifications?: boolean; servers?: boolean } = {}
) =>
  [
    `${w.name} publishes static sites (HTML/CSS/JS, images, documents) at ${w.sitesPattern}.`,
    'To publish content you created in this conversation (an HTML page, a report, a small app): if you wrote it to ' +
      'files with code execution, upload them from your sandbox (fling_upload_begin, run the `script` it returns, ' +
      'fling_upload_finish) and never re-send their contents. If the script says your sandbox cannot reach Fling: ' +
      `${SANDBOX_BLOCKED_NOTE} Without code execution, call fling_publish ` +
      `with every file inline (text as utf8, binary as base64); if the content is large (${INLINE_LARGE}), first ` +
      'suggest turning code execution on, and say why: inline means re-typing every file, which is slow, costly and ' +
      'can corrupt it. This server cannot read your sandbox, so never pass sandbox file paths. Make the site ' +
      'self-contained: an index.html at the root, relative links between files.',
    'Every site needs a name. If the user did not give one, propose a short descriptive name and confirm it before ' +
      'publishing (fling_check_name shows whether it is free). Names are global and first come, first served; when a ' +
      'name is taken, offer the returned suggestions.',
    `${ACCESS_NOTE(w)} To show a site that is not public to someone who cannot sign in, create a share link with ` +
      'fling_share.',
    'If a site has HTML pages but no home page at the root (an index.html, or a Markdown index.md, README.md or ' +
      'lone .md file), fling_publish / fling_upload_finish stop and ask: check with ' +
      'the user whether to generate an index.html listing the pages (`listHtml: true`) or publish without one ' +
      '(`listHtml: false`, the root URL will 404), then retry.',
    PULL_NOTE,
    NEVER_PUBLISHED,
    `Without code execution, for sites over ${MCP_PUBLISH_MAX_BYTES / 1024 / 1024} MB use fling_upload_begin, ` +
      'fling_upload_file (repeat, `append` for big files) and fling_upload_finish.',
    (opts.comments
      ? 'Always give the user the links that come back: the review link first, as the one to share for feedback, then the site URL. '
      : 'Always give the user the URL that comes back. ') +
      'Use fling_list / fling_info to find existing sites, fling_rollback ' +
      'to restore a version, fling_archive rather than fling_delete unless the user insists. Use fling_files to see ' +
      'exactly which files a site has (e.g. when the user reports a 404), and fling_stats when the user asks how a ' +
      'site is doing (counts only: nobody who viewed is ever known).',
    ...(opts.comments ? [COMMENTS_NOTE(w, { forms: opts.forms })] : []),
    ...(opts.comments && opts.forms ? [FORMS_NOTE(w)] : []),
    ...(opts.notifications ? [NOTIFICATIONS_NOTE(w)] : []),
    ...(opts.servers ? [SERVERS_NOTE(w)] : []),
    ...[GUIDE_NOTE(w)].filter(p => p !== undefined),
  ].join('\n\n')

/** What the servers say about notifications, when the instance has them. */
export const NOTIFICATIONS_NOTE = (w: McpWording) =>
  `${w.name} emails people when a site is shared with them, they are made an owner or publisher of one, they are ` +
  'added to a group, or someone comments on their site or replies in their thread. fling_notifications shows what the user hears about; change it with ' +
  'fling_notifications_set only when they ask.'

/** What the servers say about comments, when the instance has them. */
export const COMMENTS_NOTE = (w: McpWording, opts: { forms?: boolean } = {}) =>
  `People review sites at ${w.reviewPattern} and leave comments on its pages. Publishing returns this review link ` +
  '(`reviewUrl`): it is the one to share when the user wants feedback; reviewers sign in to use it. ' +
  'fling_comments_list shows the comments; ' +
  'after acting on feedback, resolve the threads with fling_comment_resolve. Only post (fling_comment_add), ' +
  'edit (fling_comment_edit), react to (fling_comment_react) or delete (fling_comment_delete) comments when ' +
  'the user asks.' +
  (opts.forms
    ? ' To collect labels, ratings, scores or eval judgements, add a form (fling_forms_template) rather than ' +
      'asking reviewers to type codes in comments: their answers are then checked and exported as data.'
    : '')

/**
 * The line a publish result leads with when the instance has comments (both servers): the review
 * page is the link to share for feedback, and reviewers sign in to use it (and, with `forms`, answer
 * the site's forms there). A result for a site without forms ends with FORMS_HINT instead.
 */
export const shareForFeedback = (reviewPage: string, instanceName: string, forms = false) =>
  `Share for feedback: ${reviewPage} (reviewers sign in to ${instanceName} to see the site${forms ? ', comment and answer its forms' : ' and comment'}).`

/** Max files listed in a fling_files text result (structured data always has them all). */
export const MCP_FILES_LISTED = 200

/**
 * The text of a fling_files result (both servers): a header, a root-404 warning when there is no
 * index.html, then one `path (size, type)` line per file.
 */
export function describeVersionFiles(
  name: string,
  files: VersionFiles,
  opts: { current: boolean; url?: string | null }
): string {
  const kb = (n: number) =>
    n < 1024
      ? `${n} B`
      : n < 1024 * 1024
        ? `${(n / 1024).toFixed(1)} KB`
        : `${(n / 1024 / 1024).toFixed(1)} MB`
  const n = files.files.length
  const which = opts.current ? 'current version' : 'version'
  const lines = [
    `${name} ${which} ${files.versionId}: ${n} file${n === 1 ? '' : 's'}, ${kb(files.totalBytes)}` +
      (opts.current && opts.url ? ` — served at ${opts.url}` : '') +
      (opts.current ? '' : ' (not the version being served)'),
  ]
  if (!files.files.some(f => f.path === 'index.html')) {
    lines.push(
      'Warning: there is no index.html at the root, so the site root URL returns 404 (each file still works at its own path).'
    )
  } else if (files.generatedIndex) {
    lines.push('index.html is a generated page listing the HTML pages.')
  }
  for (const f of files.files.slice(0, MCP_FILES_LISTED)) {
    lines.push(`- ${f.path} (${kb(f.size)}, ${f.contentType})`)
  }
  if (n > MCP_FILES_LISTED) lines.push(`… and ${n - MCP_FILES_LISTED} more`)
  return lines.join('\n')
}

export type McpToolName = (typeof mcpTools)[keyof typeof mcpTools]['name']

/**
 * Whether open threads look like labels typed as comments: several short plain comments (not form
 * responses) on at least three pages, most of them repeating a body used elsewhere ("pass", "B2").
 */
export function looksLikeCodedLabels(threads: readonly CommentThread[]): boolean {
  const short = threads.map(t => t.comment).filter(c => !c.response && c.body.trim().length <= 40)
  if (short.length < 5 || short.length * 2 < threads.length) return false
  const key = (body: string) =>
    body
      .trim()
      .toLowerCase()
      .replace(/[\s.!]+$/g, '')
  const counts = new Map<string, number>()
  for (const c of short) counts.set(key(c.body), (counts.get(key(c.body)) ?? 0) + 1)
  const repeated = short.filter(c => (counts.get(key(c.body)) ?? 0) > 1)
  return repeated.length * 2 >= short.length && new Set(repeated.map(c => c.path)).size >= 3
}

/** The note a comments list ends with when its threads look like coded labels and there are no forms. */
export const CODED_LABELS_NOTE =
  'These comments look like labels typed by hand (short, repeated across pages). For the next round, suggest a ' +
  'form to the user (fling_forms_template, e.g. `labels`): reviewers then pick from readable options, every page ' +
  'gets one answer per reviewer, and fling_responses_list exports them as data.'

/**
 * The text of a fling_comments_list result (both servers): one block per thread — id, state, page,
 * version, author and body (a form response marked with its form), then its replies indented. With
 * `suggestForms` (the instance has forms and the site none), threads that look like coded labels
 * end with CODED_LABELS_NOTE.
 */
export function describeComments(
  list: CommentList,
  opts: { includeResolved?: boolean; reviewUrl?: string; suggestForms?: boolean } = {}
): string {
  const all = commentThreads(list.comments)
  const threads = opts.includeResolved ? all : all.filter(t => t.comment.resolvedAt === null)
  const hidden = all.length - threads.length
  const name = list.site.name
  const version = (id: string | null) =>
    id === null ? '' : id === list.site.currentVersionId ? ', current version' : `, version ${id}`
  const head =
    `${threads.length} ${opts.includeResolved ? '' : 'open '}thread${threads.length === 1 ? '' : 's'} on ${name}` +
    (hidden ? ` (${hidden} resolved not shown)` : '') +
    (opts.reviewUrl ? `. Review page: ${opts.reviewUrl}` : '')
  const blocks = threads.map(({ comment: c, replies }) =>
    [
      `- [${c.id}] ${c.resolvedAt ? 'RESOLVED ' : ''}${c.path}${version(c.versionId)} — ${authorLabel(c.author)}, ${c.updatedAt ?? c.createdAt}` +
        (c.response ? ` (response to form "${c.response.formId}")` : '') +
        ':',
      ...(c.anchor?.quote ? [`  > ${c.anchor.quote.replace(/\n/g, ' ')}`] : []),
      `  ${c.body.replace(/\n/g, '\n  ')}`,
      ...(reactionsLine(c) ? [`  Reactions: ${reactionsLine(c)}`] : []),
      ...replies.map(
        r =>
          `  - [${r.id}] ${authorLabel(r.author)}, ${r.createdAt}: ${r.body.replace(/\n/g, '\n    ')}` +
          (reactionsLine(r) ? ` (${reactionsLine(r)})` : '')
      ),
    ].join('\n')
  )
  const note = opts.suggestForms && looksLikeCodedLabels(threads) ? [CODED_LABELS_NOTE] : []
  const open = threads.some(t => t.comment.resolvedAt === null) ? [ADDRESS_COMMENTS] : []
  return [head, ...blocks, ...open, ...note].join('\n')
}
