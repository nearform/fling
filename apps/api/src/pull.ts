/**
 * Pull: a version's files, for someone who will change some or all of them and publish again
 * (`GET /api/sites/:name/pull`). Publishing on the pulled
 * version as the base sends only what changed (publication.ts).
 *
 * Who may pull is policy's (`site.pull`): anyone signed in who can see the site, for its current
 * version while it is live and not archived. Any other version, or an archived site's, also needs
 * `version.read` (owners, publishers, admins): viewers never saw those. A refusal is a 404 like a
 * missing site.
 *
 * The bytes never pass through the API (a buffered Lambda response is capped well below a site's
 * size): the API answers with each file's path, size, type and SHA-256, and a short-lived signed GET
 * for its bytes (`Blobs.presignGet`). The version's forms config (forms.ts) comes with them, so
 * the client can write `fling.forms.json` back into the folder. So does its server's config, for a
 * version with a server (`server`: the secrets and health path its `fling.json` declared), so the
 * client can write `fling.json` back: it is a build input, never one of the files. A publish on
 * the version pulled that keeps its bundle keeps that config anyway (publication.ts).
 *
 * A version's server is its owners', publishers' and admins' (`version.read`): its bundle
 * (`FLING_DIR`, `_fling/server.mjs`, with whatever its source inlined from `server/`) and its
 * config come only to them. A viewer pulls the site's files without them, as a visitor sees it.
 *
 * With `path`, the pull is of that Path of the site (paths.ts): its version (the current one
 * unless `versionId` names another), on the same terms with the Path's roles (`pathPolicySite`)
 * for other versions. Its files are the Path's, named within it (`pullable`) and, in the API's
 * answer, by site path (`<path>/…`).
 *
 * With `suggestions`, someone who takes the target's suggested edits in (`suggestion.take`) and
 * pulls its current version also gets the open ones that still fit it, to splice into the files
 * and name in the deploy that publishes them (suggestion-service.ts `suggestionsToPull`).
 *
 * Listing a version's files (`versionFiles`) is reading its versions (`version.read`), for the
 * site's or a Path's, with no download.
 */
import {
  FLING_DIR,
  type ManifestFile,
  PULL_URL_TTL_SECONDS,
  type PullResponse,
  type ServerConfig,
  siteObjectKey,
  type VersionFiles,
} from '@fling/shared'
import { manifestKey } from './blobs/types.ts'
import { readForms } from './forms.ts'
import { mapLimit } from './lib/concurrency.ts'
import { notFound } from './lib/errors.ts'
import { requireTarget } from './paths.ts'
import { type Actor, can } from './policy.ts'
import { configOf } from './servers/index.ts'
import { detectGeneratedIndex, requireSiteAs, type StoredManifest } from './sites.ts'
import type { SiteRecord, User } from './store/types.ts'
import { suggestionsToPull } from './suggestion-service.ts'
import { type Target, targetOf } from './target.ts'
import type { Deps } from './types.ts'

const PRESIGN_CONCURRENCY = 32

const FLING_PREFIX = FLING_DIR.slice(1)

const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0

/**
 * The version the user may pull of the site named `name`, or with `path` of that Path (the current
 * one unless `versionId` names another), where its files are stored (`storage`), and its files,
 * sorted by path (a Path's named within it).
 */
export async function pullable(
  deps: Deps,
  user: User,
  name: string,
  opts: { versionId?: string; path?: string } = {}
): Promise<{
  site: SiteRecord
  target: Target
  /** the user resolved against the site */
  actor: Actor
  storage: string
  versionId: string
  files: ManifestFile[]
  server?: ServerConfig
}> {
  const { site, actor } = await requireSiteAs(deps, user, name, 'site.pull')
  const path = opts.path === undefined ? null : await deps.store.getPath(site.id, opts.path)
  if (opts.path !== undefined && !path) throw notFound(`/${opts.path}/ of "${name}" is not a Path`)
  const target = targetOf(site, path ?? undefined)
  const { what } = target
  const versionId = opts.versionId ?? target.current
  const current = versionId !== null && versionId === target.current && !target.archived
  if (!versionId || (!current && !can(actor, 'version.read', target.policy))) {
    throw notFound(
      opts.versionId ? `No version ${opts.versionId} for ${what}` : `${what} is not live`
    )
  }
  const version = current ? null : await deps.store.getVersion(target.ref, versionId)
  if (!current && version?.status !== 'complete') {
    throw notFound(`No version ${versionId} for ${what}`)
  }
  const manifest = await deps.blobs.getJson<StoredManifest>(manifestKey(target.storage, versionId))
  if (!manifest) throw notFound(`The files of version ${versionId} of ${what} are gone`)
  // A Path never has a server; the site's version says what its fling.json declared.
  const record = path ? null : (version ?? (await deps.store.getVersion(target.ref, versionId)))
  const mark = record?.server
  const builds = can(actor, 'version.read', target.policy)
  return {
    site,
    target,
    actor,
    storage: target.storage,
    versionId,
    files: manifest.files.filter(f => builds || !f.path.startsWith(FLING_PREFIX)).sort(byPath),
    ...(mark && builds ? { server: configOf(mark) } : {}),
  }
}

/**
 * GET /api/sites/:name/pull — the files to download, each with a signed URL, the forms and server
 * config; with `suggestions`, the target's suggested edits to take in, when the user takes them in
 * and pulls the current version (suggestion-service.ts `suggestionsToPull`).
 */
export async function pull(
  deps: Deps,
  user: User,
  name: string,
  opts: { versionId?: string; path?: string; suggestions?: boolean } = {}
): Promise<PullResponse> {
  const { target, actor, storage, versionId, files, server } = await pullable(
    deps,
    user,
    name,
    opts
  )
  const suggested =
    opts.suggestions && versionId === target.current
      ? await suggestionsToPull(deps, actor, target)
      : null
  const expiresAt = new Date(deps.clock.now().getTime() + PULL_URL_TTL_SECONDS * 1000)
  const forms = await readForms(deps, storage, versionId)
  const prefix = opts.path === undefined ? '' : `${opts.path}/`
  const signed = await mapLimit(files, PRESIGN_CONCURRENCY, async f => ({
    path: `${prefix}${f.path}`,
    size: f.size,
    contentType: f.contentType,
    sha256: f.sha256,
    url: await deps.blobs.presignGet(siteObjectKey(storage, versionId, f.path), {
      expiresIn: PULL_URL_TTL_SECONDS,
    }),
  }))
  return {
    versionId,
    ...(opts.path !== undefined ? { path: opts.path } : {}),
    files: signed,
    expiresAt: expiresAt.toISOString(),
    ...(forms ? { forms } : {}),
    ...(server ? { server } : {}),
    ...(suggested ? { suggestions: suggested.suggestions, staleSuggestions: suggested.stale } : {}),
  }
}

/**
 * GET /api/sites/:name/versions/:versionId/files (with `path`, of that Path): one complete
 * version of the target, its files by path (a Path's named within it), for whoever may read its
 * versions (`version.read`).
 */
export async function versionFiles(
  deps: Deps,
  user: User,
  name: string,
  versionId: string,
  folder?: string
): Promise<VersionFiles> {
  const { target } = await requireTarget(deps, user, name, folder, 'version.read')
  const { what } = target
  const version = await deps.store.getVersion(target.ref, versionId)
  if (version?.status !== 'complete') {
    throw notFound(`No version ${versionId} ${target.path ? 'of' : 'for'} ${what}`)
  }
  const manifest = await deps.blobs.getJson<StoredManifest>(manifestKey(target.storage, versionId))
  if (!manifest) throw notFound(`Manifest for version ${versionId} of ${what} is gone`)
  const files = manifest.files
    .map(f => ({ path: f.path, size: f.size, contentType: f.contentType }))
    .sort(byPath)
  return {
    versionId,
    files,
    totalBytes: files.reduce((n, f) => n + f.size, 0),
    generatedIndex:
      manifest.generatedIndex ??
      (await detectGeneratedIndex(deps, target.storage, versionId, manifest.files)),
  }
}
