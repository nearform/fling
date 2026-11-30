/**
 * What a rollback did, worded once for the CLI (`fling rollback`) and both MCP servers
 * (`fling_rollback`). A rollback makes the version current but leaves an archived site or Path
 * archived (publication.ts `goLive`), and an archived site hides its Paths, so an archived target
 * is not served until one of its owners unarchives it: the message says so rather than claiming
 * the version is being served.
 */

export interface RolledBack {
  name: string
  /** the Path's folder, for a Path rollback */
  folder?: string
  versionId: string
  /** what keeps it from being served: the site archived, or the Path; null when it is served */
  archived: 'site' | 'path' | null
  /** where it is served, said after the version while it is (the MCP tools give it) */
  url?: string
}

export function describeRollback({ name, folder, versionId, archived, url }: RolledBack): string {
  const at = url === undefined ? '' : `: ${url}`
  if (folder === undefined) {
    return archived === null
      ? `${name} now serves version ${versionId}${at}`
      : `${name}'s current version is now ${versionId}, but ${name} is archived: it is not served until one of its owners unarchives it`
  }
  const target = `/${folder}/ of ${name}`
  if (archived === null) {
    return `${target} now serves version ${versionId}${at} (the rest of the site untouched)`
  }
  const why =
    archived === 'path'
      ? `the Path is archived: it is not served until one of its owners unarchives it`
      : `${name} is archived: the Path is not served until one of the site's owners unarchives it`
  return `${target}'s current version is now ${versionId}, but ${why}`
}
