import { deflateSync, strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { MAX_FILES } from '../src/limits.ts'
import { readZipSite, ZipError } from '../src/zip.ts'

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

interface RawEntry {
  name: string
  /** the bytes as stored: deflated when `method` is 8 */
  data: Uint8Array
  method: 0 | 8
  /** the size the central directory declares */
  originalSize: number
  /** point the central directory at another entry's local header (by index) */
  sharesWith?: number
}

/** A zip built by hand, so its central directory can say what a crafted one says. */
function rawZip(entries: RawEntry[]): Uint8Array {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const offsets: number[] = []
  let offset = 0
  entries.forEach((e, i) => {
    if (e.sharesWith !== undefined) {
      offsets[i] = offsets[e.sharesWith] as number
      return
    }
    const name = enc.encode(e.name)
    const head = new Uint8Array(30 + name.length)
    const v = new DataView(head.buffer)
    v.setUint32(0, 0x04034b50, true)
    v.setUint16(4, 20, true)
    v.setUint16(8, e.method, true)
    v.setUint32(18, e.data.length, true)
    v.setUint32(22, e.originalSize, true)
    v.setUint16(26, name.length, true)
    head.set(name, 30)
    offsets[i] = offset
    locals.push(head, e.data)
    offset += head.length + e.data.length
  })
  const central: Uint8Array[] = []
  let centralSize = 0
  entries.forEach((e, i) => {
    const name = enc.encode(e.name)
    const shared = e.sharesWith === undefined ? e : (entries[e.sharesWith] as RawEntry)
    const head = new Uint8Array(46 + name.length)
    const v = new DataView(head.buffer)
    v.setUint32(0, 0x02014b50, true)
    v.setUint16(4, 20, true)
    v.setUint16(6, 20, true)
    v.setUint16(10, shared.method, true)
    v.setUint32(20, shared.data.length, true)
    v.setUint32(24, e.originalSize, true)
    v.setUint16(28, name.length, true)
    v.setUint32(42, offsets[i] as number, true)
    head.set(name, 46)
    central.push(head)
    centralSize += head.length
  })
  const end = new Uint8Array(22)
  const v = new DataView(end.buffer)
  v.setUint32(0, 0x06054b50, true)
  v.setUint16(8, entries.length, true)
  v.setUint16(10, entries.length, true)
  v.setUint32(12, centralSize, true)
  v.setUint32(16, offset, true)
  const parts = [...locals, ...central, end]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function zipError(data: Uint8Array): ZipError {
  try {
    readZipSite(data)
  } catch (error) {
    if (error instanceof ZipError) return error
    throw error
  }
  throw new Error('expected a ZipError')
}

describe('readZipSite', () => {
  it('reads a site: single top folder unwrapped, junk and dotfiles skipped, sorted', () => {
    const zip = zipSync({
      'site/index.html': strToU8('<h1>hi</h1>'),
      'site/css/a.css': strToU8('a{}'),
      'site/.env': strToU8('X=1'),
      'site/.DS_Store': strToU8('junk'),
      'site/Thumbs.db': strToU8('junk'),
      '__MACOSX/site/._index.html': strToU8('junk'),
      'site/stored.txt': [strToU8('stored'), { level: 0 }],
    })
    const site = readZipSite(zip)
    expect(site.files.map(f => f.path)).toEqual(['css/a.css', 'index.html', 'stored.txt'])
    expect(text(site.files[1]?.bytes as Uint8Array)).toBe('<h1>hi</h1>')
    expect(text(site.files[2]?.bytes as Uint8Array)).toBe('stored')
    expect(site.skippedDotfiles).toEqual(['site/.env'])
  })

  it('refuses paths that escape the folder, and empty, corrupt or too-many-file zips', () => {
    expect(
      zipError(zipSync({ 'index.html': strToU8('ok'), '../evil.html': strToU8('x') })).message
    ).toMatch(/escape its folder/)
    expect(zipError(zipSync({ 'dir/': new Uint8Array() })).message).toMatch(/no files/)
    expect(zipError(strToU8('not a zip')).message).toMatch(/Could not read the zip/)
    const many: Record<string, Uint8Array> = {}
    for (let i = 0; i <= MAX_FILES; i++) many[`f${i}.txt`] = new Uint8Array()
    expect(zipError(zipSync(many)).message).toMatch(/more than 5000 files/)
  })

  it('refuses an entry that inflates past its declared size, without inflating it all', () => {
    // 200 MB of zeros deflate to about 200 KB; the entry claims 10 bytes.
    const bomb = deflateSync(new Uint8Array(200 * 1024 * 1024))
    const zip = rawZip([
      { name: 'index.html', data: strToU8('ok'), method: 0, originalSize: 2 },
      { name: 'big.bin', data: bomb, method: 8, originalSize: 10 },
    ])
    const started = performance.now()
    expect(zipError(zip).message).toMatch(/more than the limits allow/)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('refuses entries that share one compressed stream', () => {
    // 200 entries each re-reading 20 MB of zeros: 4 GB of inflating if each were read whole.
    const stream = deflateSync(new Uint8Array(20 * 1024 * 1024))
    const entries: RawEntry[] = [{ name: 'f0.bin', data: stream, method: 8, originalSize: 1 }]
    for (let i = 1; i < 200; i++)
      entries.push({ name: `f${i}.bin`, data: stream, method: 8, originalSize: 1, sharesWith: 0 })
    const started = performance.now()
    expect(zipError(rawZip(entries))).toBeInstanceOf(ZipError)
    expect(performance.now() - started).toBeLessThan(500)
    // Declaring the true size, within the limits, the overlap is what refuses it.
    const honest = entries.slice(0, 3).map(e => ({ ...e, originalSize: 20 * 1024 * 1024 }))
    expect(zipError(rawZip(honest)).message).toMatch(/entries overlap/)
  })
})
