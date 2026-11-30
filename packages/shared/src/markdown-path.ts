/**
 * Which site paths are Markdown, the files Fling serves rendered (markdown.ts), which of them
 * go-live renders, which stands in as a folder's home page, and so whether a folder of files has
 * a home page at all (`hasHomePage`). Kept apart from the renderer so clients can ask without
 * bundling it.
 */

export const MARKDOWN_EXTENSION = /\.(md|markdown)$/i

/** Whether a site path is a Markdown file (`.md` or `.markdown`, any case). */
export const isMarkdownPath = (path: string): boolean => MARKDOWN_EXTENSION.test(path)

/** Publish renders at most this many Markdown files per version. */
export const MAX_RENDERED_MARKDOWN = 200
/** Publish renders only Markdown files up to this size, in bytes. */
export const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024

/**
 * The Markdown files go-live renders, in the order given: those of at most MAX_MARKDOWN_BYTES, the
 * first MAX_RENDERED_MARKDOWN of them. The rest are served as they are.
 */
export const renderedMarkdownFiles = <F extends { path: string; size: number }>(
  files: readonly F[]
): F[] =>
  files
    .filter(f => isMarkdownPath(f.path) && f.size <= MAX_MARKDOWN_BYTES)
    .slice(0, MAX_RENDERED_MARKDOWN)

const HOME_PAGE_NAMES = [/^index\.(md|markdown)$/i, /^readme\.(md|markdown)$/i]

/**
 * For a version's files (site-relative, no leading slash), the folders that have no `index.html`
 * but have Markdown to stand in for one, mapped to that Markdown file's path. A folder is one that
 * directly holds a file; the root is `''`, others have no trailing slash (`docs/guide`). The
 * stand-in is `index.md`, else `README.md` (either name in any case, `.md` or `.markdown`), else
 * the folder's only Markdown file.
 */
export function markdownHomePages(files: readonly string[]): Map<string, string> {
  const folders = new Map<string, string[]>()
  for (const path of files) {
    const slash = path.lastIndexOf('/')
    const folder = slash === -1 ? '' : path.slice(0, slash)
    const names = folders.get(folder) ?? []
    names.push(path.slice(slash + 1))
    folders.set(folder, names)
  }
  const pages = new Map<string, string>()
  for (const [folder, names] of folders) {
    if (names.includes('index.html')) continue
    const markdown = names.filter(isMarkdownPath).sort()
    const chosen =
      HOME_PAGE_NAMES.map(pattern => markdown.find(name => pattern.test(name))).find(Boolean) ??
      (markdown.length === 1 ? markdown[0] : undefined)
    if (chosen) pages.set(folder, folder ? `${folder}/${chosen}` : chosen)
  }
  return pages
}

/**
 * Whether a folder of files (folder-relative paths) has a home page at its root: an `index.html`,
 * or, where Markdown is rendered (the `markdown` capability), the Markdown that stands in for one
 * (markdownHomePages) when go-live renders it (renderedMarkdownFiles). Without one the root URL
 * 404s, so publishing asks whether to generate a listing of the HTML pages. The one rule for the
 * API, the remote MCP server, the CLI, the local MCP server and the web app.
 */
export function hasHomePage(
  files: readonly { path: string; size: number }[],
  markdown: boolean
): boolean {
  if (files.some(f => f.path === 'index.html')) return true
  if (!markdown) return false
  const home = markdownHomePages(files.map(f => f.path)).get('')
  return home !== undefined && renderedMarkdownFiles(files).some(f => f.path === home)
}
