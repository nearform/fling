/**
 * fling_read_files on the remote MCP server: a version's files, inline, for an agent that can't
 * download them. Who may read is pull's (`pullable`, pull.ts: `site.pull`); the paging, encoding
 * and wording are shared with the local server (read-files.ts in @fling/shared). A version with a
 * server comes with its config (`server`, its fling.json), which is no published file; like its
 * bundle, only for its owners, publishers and admins.
 *
 * With `suggestions`, someone who takes the site's suggested edits in, reading the version being
 * served, gets the page's html files with the open ones that still fit spliced in (as a pull does,
 * suggestion-service.ts `suggestionsToPull`), and their ids for fling_publish's `suggestions`.
 */
import { createHash } from 'node:crypto'
import { applySuggestions, type Chain } from '@fling/doc/html'
import {
  encodeForAgent,
  MCP_READ_MAX_BYTES,
  pageOfFiles,
  type ReadFile,
  type ServerConfig,
  type Suggestion,
  siteObjectKey,
} from '@fling/shared'
import { mapLimit } from '../lib/concurrency.ts'
import { conflict } from '../lib/errors.ts'
import { pullable } from '../pull.ts'
import type { User } from '../store/types.ts'
import { suggestionsToPull } from '../suggestion-service.ts'
import type { Deps } from '../types.ts'
import { normalizeFolder } from './publish.ts'

const READ_CONCURRENCY = 8

export async function readFiles(
  deps: Deps,
  user: User,
  name: string,
  opts: {
    versionId?: string
    path?: string
    paths?: readonly string[]
    cursor?: string
    suggestions?: boolean
  }
): Promise<{
  name: string
  versionId: string
  path?: string
  files: ReadFile[]
  missing: string[]
  nextCursor?: string
  /** the version's server config (its fling.json, never a published file) */
  server?: ServerConfig
  suggestions?: { took: Suggestion[]; stale: string[] }
}> {
  const path = opts.path === undefined ? undefined : normalizeFolder(opts.path)
  const { site, target, actor, storage, versionId, files, server } = await pullable(
    deps,
    user,
    name,
    {
      ...(opts.versionId ? { versionId: opts.versionId } : {}),
      ...(path === undefined ? {} : { path }),
    }
  )
  const { page, tooLarge, missing, nextCursor } = pageOfFiles(files, {
    paths: opts.paths,
    cursor: opts.cursor,
    budget: MCP_READ_MAX_BYTES,
  })
  const offered =
    opts.suggestions && versionId === target.current
      ? await suggestionsToPull(deps, actor, target)
      : null
  const prefix = path === undefined ? '' : `${path}/`
  const byFile = new Map<string, (Suggestion & { chain: Chain })[]>()
  for (const s of offered?.suggestions ?? []) {
    byFile.set(s.file, [...(byFile.get(s.file) ?? []), s])
  }
  const took: Suggestion[] = []
  const stale: string[] = [...(offered?.stale ?? [])]
  const read = await mapLimit(page, READ_CONCURRENCY, async f => {
    let bytes = await deps.blobs.get(siteObjectKey(storage, versionId, f.path))
    if (!bytes) throw conflict(`"${f.path}" of version ${versionId} is missing`, 'missing_file')
    let { path: p, size, contentType, sha256 } = f
    const list = byFile.get(`${prefix}${f.path}`)
    if (list) {
      const out = await applySuggestions(new TextDecoder().decode(bytes), list)
      stale.push(...out.stale.map(s => s.id))
      if (out.applied.length > 0) {
        took.push(...out.applied)
        bytes = new TextEncoder().encode(out.output)
        size = bytes.byteLength
        sha256 = createHash('sha256').update(bytes).digest('hex')
      }
    }
    return { path: p, size, contentType, sha256, ...encodeForAgent(f.path, bytes) }
  })
  const big = tooLarge.map(({ path: p, size, contentType, sha256 }) => ({
    path: p,
    size,
    contentType,
    sha256,
    tooLarge: true as const,
  }))
  return {
    name: site.name,
    versionId,
    ...(path === undefined ? {} : { path }),
    files: [...read, ...big].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    missing,
    ...(nextCursor ? { nextCursor } : {}),
    ...(server ? { server } : {}),
    ...(offered ? { suggestions: { took, stale } } : {}),
  }
}
