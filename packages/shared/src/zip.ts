/**
 * A zip of a site, read into its files: the one set of rules for every zip Fling takes, the CLI's
 * (`fling deploy site.zip`) and the core's (a sandbox upload, mcp/publish.ts).
 *
 * - Zip-slip safe: an absolute name, a drive letter, `..` or a NUL refuses the whole zip.
 * - Within the shared limits (`MAX_FILE_BYTES` per file, `MAX_DEPLOY_BYTES` and `MAX_FILES` in
 *   all), checked against the sizes the zip declares before anything is inflated. Each entry is
 *   then inflated a small chunk at a time and stopped as soon as it passes its declared size (or
 *   the running total passes the limit), and entries whose data overlap are refused, so a zip
 *   bomb costs neither memory nor time.
 * - Skips folders, `__MACOSX/`, OS junk (`Thumbs.db`, `desktop.ini`) and dotfiles. Dot entries
 *   worth telling the user about come back in `skippedDotfiles`; `.DS_Store`, `._*` and `.git/`
 *   are skipped silently.
 * - Unwraps a single top-level folder (`site/index.html` → `index.html`), repeatedly.
 *
 * Imported as `@fling/shared/zip`, not from the package index, so only what reads zips bundles
 * fflate.
 */
import { Inflate, strFromU8 } from 'fflate'
import { MAX_DEPLOY_BYTES, MAX_FILE_BYTES, MAX_FILES } from './limits.ts'

/** Why a zip can't be read as a site; the message is said to the user as is. */
export class ZipError extends Error {
  override name = 'ZipError'
}

export interface ZipSite {
  /** the site's files, by site path, sorted */
  files: { path: string; bytes: Uint8Array }[]
  /** dot entries left out (once per file / dot-folder) */
  skippedDotfiles: string[]
}

const JUNK_FILES = new Set(['thumbs.db', 'desktop.ini'])

const formatBytes = (n: number) =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`

/**
 * The site path for a zip entry name, `null` to skip it (folders, `__MACOSX/`, dotfiles, OS junk),
 * or `'unsafe'` for names that would escape the folder (absolute, drive letters, `..`).
 */
export function zipEntryPath(name: string): string | null | 'unsafe' {
  const normalised = name.replace(/\\/g, '/')
  if (normalised.includes('\0')) return 'unsafe'
  if (normalised.startsWith('/') || /^[a-zA-Z]:/.test(normalised)) return 'unsafe'
  const segments = normalised.split('/').filter(s => s !== '' && s !== '.')
  if (segments.includes('..')) return 'unsafe'
  if (normalised.endsWith('/') || segments.length === 0) return null
  if (segments[0] === '__MACOSX') return null
  if (segments.some(s => s.startsWith('.'))) return null
  if (JUNK_FILES.has((segments.at(-1) ?? '').toLowerCase())) return null
  return segments.join('/')
}

/** Drop a single top-level folder shared by every path (repeatedly: `a/b/index.html` → `index.html`). */
export function unwrapSingleFolder(paths: string[]): string[] {
  let current = paths
  for (;;) {
    const first = current[0]?.split('/')[0]
    if (!first || !current.every(p => p.includes('/') && p.split('/')[0] === first)) return current
    current = current.map(p => p.slice(first.length + 1))
  }
}

/**
 * A dot entry in a zip worth telling the user about (`.env`, `site/.npmrc`, `.vscode/`), or null.
 * `.git/` and macOS junk (`.DS_Store`, `._*`, anything under `__MACOSX/`) are skipped silently.
 */
export function zipDotEntry(name: string): string | null {
  const segments = name
    .replace(/\\/g, '/')
    .split('/')
    .filter(s => s !== '' && s !== '.')
  if (segments[0] === '__MACOSX') return null
  const i = segments.findIndex(s => s.startsWith('.'))
  if (i === -1) return null
  const seg = segments[i] as string
  if (seg === '.DS_Store' || seg === '.git' || seg.startsWith('._')) return null
  return i < segments.length - 1 ? `${segments.slice(0, i + 1).join('/')}/` : segments.join('/')
}

/** How much compressed data is inflated at a time, so a lying entry is caught within one chunk. */
const INFLATE_CHUNK = 4096

const u16 = (d: Uint8Array, at: number) => (d[at] ?? 0) | ((d[at + 1] ?? 0) << 8)
const u32 = (d: Uint8Array, at: number) => (u16(d, at) | (u16(d, at + 2) << 16)) >>> 0
const u64 = (d: Uint8Array, at: number) => u32(d, at) + u32(d, at + 4) * 2 ** 32

class Corrupt extends Error {}

interface CentralEntry {
  name: string
  method: number
  /** compressed size */
  size: number
  /** the size it declares it inflates to */
  originalSize: number
  /** where its local header starts */
  offset: number
}

/** The zip's central directory, Zip64 included. Throws `Corrupt`. */
function centralDirectory(data: Uint8Array): CentralEntry[] {
  let end = data.length - 22
  while (end >= 0 && u32(data, end) !== 0x06054b50) {
    if (data.length - end > 65558) end = -1
    else end--
  }
  if (end < 0) throw new Corrupt('invalid zip data')
  let count = u16(data, end + 8)
  let at = u32(data, end + 16)
  const zip64 = end >= 20 && u32(data, end - 20) === 0x07064b50
  if (zip64) {
    const z = u64(data, end - 12)
    if (u32(data, z) === 0x06064b50) {
      count = u64(data, z + 32)
      at = u64(data, z + 48)
    }
  }
  const entries: CentralEntry[] = []
  for (let i = 0; i < count; i++) {
    if (at + 46 > data.length || u32(data, at) !== 0x02014b50) throw new Corrupt('invalid zip data')
    const nameLength = u16(data, at + 28)
    const extraLength = u16(data, at + 30)
    const nameAt = at + 46
    const latin1 = !(u16(data, at + 8) & 2048)
    const name = strFromU8(data.subarray(nameAt, nameAt + nameLength), latin1)
    let size = u32(data, at + 20)
    let originalSize = u32(data, at + 24)
    let offset = u32(data, at + 42)
    const extraAt = nameAt + nameLength
    if (zip64 && (size === 0xffffffff || originalSize === 0xffffffff || offset === 0xffffffff)) {
      for (let x = extraAt; x + 4 <= extraAt + extraLength; x += 4 + u16(data, x + 2)) {
        if (u16(data, x) !== 1) continue
        let field = x + 4
        // Zip64 lists only the sizes that overflowed, in this order.
        if (originalSize === 0xffffffff) {
          originalSize = u64(data, field)
          field += 8
        }
        if (size === 0xffffffff) {
          size = u64(data, field)
          field += 8
        }
        if (offset === 0xffffffff) offset = u64(data, field)
        break
      }
    }
    entries.push({ name, method: u16(data, at + 10), size, originalSize, offset })
    at = extraAt + extraLength + u16(data, at + 32)
  }
  return entries
}

/**
 * An entry's bytes, inflated a chunk at a time and never past `limit`: a zip's declared sizes can
 * lie, and inflating stops as soon as the output passes them. Throws `ZipError` past the limit.
 */
function inflateEntry(compressed: Uint8Array, method: number, limit: number): Uint8Array {
  const tooBig = () => new ZipError('The zip expands to more than the limits allow')
  if (method === 0) {
    if (compressed.length > limit) throw tooBig()
    return compressed.slice()
  }
  if (method !== 8) throw new Corrupt(`unknown compression type ${method}`)
  const chunks: Uint8Array[] = []
  let length = 0
  const inflate = new Inflate(chunk => {
    length += chunk.length
    if (length > limit) throw tooBig()
    chunks.push(chunk)
  })
  let at = 0
  do {
    const next = Math.min(at + INFLATE_CHUNK, compressed.length)
    inflate.push(compressed.subarray(at, next), next === compressed.length)
    at = next
  } while (at < compressed.length)
  const out = new Uint8Array(length)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}

/** Read a zip into the site's files (see the module comment). Throws `ZipError`. */
export function readZipSite(data: Uint8Array): ZipSite {
  const unsafe: string[] = []
  const skippedDotfiles: string[] = []
  let declared = 0
  let count = 0
  const wanted: CentralEntry[] = []
  try {
    for (const file of centralDirectory(data)) {
      const path = zipEntryPath(file.name)
      if (path === 'unsafe') {
        unsafe.push(file.name)
        continue
      }
      if (path === null) {
        const dot = zipDotEntry(file.name)
        if (dot && !skippedDotfiles.includes(dot)) skippedDotfiles.push(dot)
        continue
      }
      count++
      declared += file.originalSize
      if (file.originalSize > MAX_FILE_BYTES)
        throw new ZipError(
          `${path} in the zip is ${formatBytes(file.originalSize)}; the limit is ${formatBytes(MAX_FILE_BYTES)} per file`
        )
      if (declared > MAX_DEPLOY_BYTES)
        throw new ZipError(
          `The zip expands to more than ${formatBytes(MAX_DEPLOY_BYTES)}, the limit per deploy`
        )
      if (count > MAX_FILES) throw new ZipError(`The zip has more than ${MAX_FILES} files`)
      wanted.push(file)
    }
  } catch (error) {
    if (error instanceof ZipError) throw error
    throw new ZipError(`Could not read the zip: ${(error as Error).message}`)
  }
  if (unsafe.length)
    throw new ZipError(
      `Refusing to extract the zip: it has paths that escape its folder (${unsafe.slice(0, 3).join(', ')})`
    )

  // Where each entry's data lies. Entries that overlap (several pointing at one compressed
  // stream) are refused: no real zip has them, and each would inflate the same bytes again.
  const ranges = wanted.map(file => {
    const start = file.offset + 30 + u16(data, file.offset + 26) + u16(data, file.offset + 28)
    if (u32(data, file.offset) !== 0x04034b50 || start + file.size > data.length)
      throw new ZipError(`Could not read the zip: ${file.name} is truncated`)
    return { file, header: file.offset, start, end: start + file.size }
  })
  const byOffset = [...ranges].sort((a, b) => a.header - b.header)
  for (let i = 1; i < byOffset.length; i++) {
    const prev = byOffset[i - 1] as (typeof byOffset)[number]
    if ((byOffset[i] as (typeof byOffset)[number]).header < prev.end)
      throw new ZipError('Could not read the zip: its entries overlap')
  }

  // Later entries with the same name replace earlier ones, keeping the first one's place.
  const entries = new Map<string, Uint8Array>()
  let total = 0
  try {
    for (const { file, start, end } of ranges) {
      // The declared sizes can lie: hold the inflated bytes to them and to the shared limits.
      const limit = Math.min(file.originalSize, MAX_FILE_BYTES, MAX_DEPLOY_BYTES - total)
      const bytes = inflateEntry(data.subarray(start, end), file.method, limit)
      total += bytes.length
      entries.set(file.name, bytes)
    }
  } catch (error) {
    if (error instanceof ZipError) throw error
    throw new ZipError(`Could not read the zip: ${(error as Error).message}`)
  }

  const names = [...entries.keys()]
  if (names.length === 0) throw new ZipError('The zip has no files to fling')
  const unwrapped = unwrapSingleFolder(names.map(n => zipEntryPath(n) as string))
  const files = names.map((name, i) => ({
    path: unwrapped[i] as string,
    bytes: entries.get(name) as Uint8Array,
  }))
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files, skippedDotfiles }
}
