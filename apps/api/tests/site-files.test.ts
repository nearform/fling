/**
 * Site files over the core's adapters (MemoryTable, FsBlobs through the app's signed routes): keys
 * stay inside the site, links bind one upload's size and type, downloads are attachments unless the
 * type is shown inline, and usage reserves a link's size, then settles on the object's real one.
 * What each store binds is the Blobs conformance suite's.
 */
import { describe, expect, it } from 'vitest'
import {
  DOWNLOAD_LINK_MAX_SECONDS,
  dispositionOf,
  SETTLE_GRACE_SECONDS,
  SiteFiles,
  siteFilesOf,
  siteFilesPrefix,
  UPLOAD_LINK_SECONDS,
} from '../src/servers/site-files.ts'
import { type Env, setup } from './helpers.ts'

const bytes = (s: string) => new TextEncoder().encode(s)

function filesOf(env: Env, siteId = 'S1', quota = { quotaBytes: 1000, fileBytes: 100 }) {
  return new SiteFiles(env.table, env.blobs, {
    siteId,
    ...quota,
    now: () => env.deps.clock.now(),
  })
}

const upload = (env: Env, link: { url: string; headers: Record<string, string> }, body: string) =>
  env.app.request(link.url, { method: 'PUT', headers: link.headers, body: bytes(body) })

/** Past an upload link's life and its grace, when its reservation is settled. */
const SETTLE_MS = (UPLOAD_LINK_SECONDS + SETTLE_GRACE_SECONDS) * 1000 + 1000

describe('site files', () => {
  it('upload through a link of exactly the size and type, then head, get and download it', async () => {
    const env = setup()
    const files = filesOf(env)
    const link = await files.uploadUrl('avatars/ada.png', { size: 5, type: 'image/png' })
    expect(link.method).toBe('PUT')
    expect(link.headers).toEqual({ 'content-type': 'image/png' })
    expect(Date.parse(link.expires) - env.deps.clock.now().getTime()).toBe(
      UPLOAD_LINK_SECONDS * 1000
    )
    expect((await upload(env, link, 'toolong')).ok).toBe(false)
    expect((await upload(env, link, 'pixel')).status).toBe(200)
    expect(await files.head('avatars/ada.png')).toMatchObject({ size: 5, type: 'image/png' })
    expect(new TextDecoder().decode((await files.get('avatars/ada.png'))?.body)).toBe('pixel')
    const down = await files.downloadUrl('avatars/ada.png')
    expect(Date.parse(down?.expires ?? '') - env.deps.clock.now().getTime()).toBe(300_000)
    const res = await env.app.request(down?.url ?? '')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-disposition')).toBe('inline')
    expect(await res.text()).toBe('pixel')
  })

  it('serves anything but images, audio, video and PDF as an attachment', async () => {
    const env = setup()
    const files = filesOf(env)
    await files.put('pages/evil.html', bytes('<script>1</script>'), { type: 'text/html' })
    const res = await env.app.request((await files.downloadUrl('pages/evil.html'))?.url ?? '')
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="evil.html"/)
    expect(res.headers.get('content-type')).toBe('text/html')
    await res.arrayBuffer()
    expect(dispositionOf('a/b.svg', 'image/svg+xml')).toMatch(/^attachment/)
    for (const type of ['image/jpeg', 'audio/mpeg', 'video/mp4', 'application/pdf']) {
      expect(dispositionOf('x', type)).toBe('inline')
    }
    expect(dispositionOf('r/naïve "x".txt', 'text/plain')).toBe(
      `attachment; filename="na_ve _x_.txt"; filename*=UTF-8''na%C3%AFve%20%22x%22.txt`
    )
  })

  it('makes download links of up to an hour, and none for a missing file', async () => {
    const env = setup()
    const files = filesOf(env)
    await files.put('a.txt', bytes('a'), { type: 'text/plain' })
    const long = await files.downloadUrl('a.txt', { expiresIn: DOWNLOAD_LINK_MAX_SECONDS })
    expect(Date.parse(long?.expires ?? '') - env.deps.clock.now().getTime()).toBe(3_600_000)
    await expect(
      files.downloadUrl('a.txt', { expiresIn: DOWNLOAD_LINK_MAX_SECONDS + 1 })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_expiry' })
    expect(await files.downloadUrl('missing.txt')).toBeNull()
  })

  it('refuses keys outside the rules', async () => {
    const env = setup()
    const files = filesOf(env)
    for (const key of [
      '',
      '/a',
      'a/../b',
      '..',
      './a',
      'a//b',
      'a/',
      'a\0b',
      'x'.repeat(513),
      '\ud800',
    ]) {
      await expect(files.put(key, bytes('x'))).rejects.toMatchObject({
        status: 400,
        code: 'invalid_key',
      })
    }
    // 512 characters, in segments a filesystem takes (FsBlobs is a store too).
    const longest = `${'x'.repeat(254)}/${'y'.repeat(255)}/z`
    await files.put(longest, bytes('x'))
    await files.put('a b/ünïcode.é', bytes('x'))
    expect((await files.list()).items.map(i => i.key).sort()).toEqual(
      ['a b/ünïcode.é', longest].sort()
    )
  })

  it('refuses a file over the per-file limit with too_large', async () => {
    const env = setup()
    const files = filesOf(env)
    await expect(
      files.uploadUrl('big.bin', { size: 101, type: 'image/png' })
    ).rejects.toMatchObject({ status: 413, code: 'too_large' })
    await expect(files.put('big.bin', new Uint8Array(101))).rejects.toMatchObject({
      status: 413,
      code: 'too_large',
    })
    await expect(files.uploadUrl('t.bin', { size: 1, type: 'not a type' })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_type',
    })
  })

  it('reserves a link’s size, refuses one over quota, and settles on the real size', async () => {
    const env = setup()
    const files = filesOf(env, 'S1', { quotaBytes: 150, fileBytes: 100 })
    const used = await files.uploadUrl('one.bin', { size: 80, type: 'application/octet-stream' })
    expect((await files.usage()).bytes).toBe(80)
    await expect(
      files.uploadUrl('two.bin', { size: 80, type: 'application/octet-stream' })
    ).rejects.toMatchObject({ status: 413, code: 'quota_exceeded' })
    expect((await upload(env, used, 'x'.repeat(80))).status).toBe(200)
    // Not due yet: the reservation stands, until it is.
    const waiting = await files.settle()
    expect(waiting.done).toBe(true)
    expect(Date.parse(waiting.next ?? '')).toBeGreaterThan(env.deps.clock.now().getTime())
    expect(await files.usage()).toMatchObject({ bytes: 80 })
    env.advance(SETTLE_MS)
    expect(await files.settle()).toEqual({ done: true })
    expect(await files.usage()).toMatchObject({ bytes: 80, files: 1 })
    expect((await env.table.query(`su#S1`, { skPrefix: 'fp#' })).items).toEqual([])
  })

  it('gives back an unused link’s reservation once it is due, when the quota needs it', async () => {
    const env = setup()
    const files = filesOf(env, 'S1', { quotaBytes: 150, fileBytes: 100 })
    await files.uploadUrl('one.bin', { size: 100, type: 'application/octet-stream' })
    await expect(
      files.uploadUrl('two.bin', { size: 100, type: 'application/octet-stream' })
    ).rejects.toMatchObject({ code: 'quota_exceeded' })
    env.advance(SETTLE_MS)
    await files.uploadUrl('two.bin', { size: 100, type: 'application/octet-stream' })
    expect(await files.usage()).toMatchObject({ bytes: 100, files: 0 })
  })

  it('counts a server’s put, overwrite and delete at once', async () => {
    const env = setup()
    const files = filesOf(env, 'S1', { quotaBytes: 100, fileBytes: 100 })
    await files.put('a.csv', bytes('x'.repeat(60)), { type: 'text/csv' })
    expect(await files.usage()).toMatchObject({ bytes: 60, files: 1 })
    // An overwrite needs room only for what it adds.
    await files.put('a.csv', bytes('x'.repeat(90)), { type: 'text/csv' })
    expect(await files.usage()).toMatchObject({ bytes: 90, files: 1 })
    await expect(files.put('b.csv', bytes('x'.repeat(20)))).rejects.toMatchObject({
      code: 'quota_exceeded',
    })
    expect(await files.head('a.csv')).toMatchObject({ size: 90, type: 'text/csv' })
    await files.delete('a.csv')
    await files.delete('never.csv')
    expect(await files.usage()).toMatchObject({ bytes: 0, files: 0 })
    expect(await files.head('a.csv')).toBeNull()
    expect(await files.get('a.csv')).toBeNull()
  })

  it('lists a prefix in key order, a page at a time, with keys inside the site', async () => {
    const env = setup()
    const files = filesOf(env)
    for (const k of ['p/a', 'p/b', 'p/c/d', 'q/e']) await files.put(k, bytes(k))
    const keys: string[] = []
    let cursor: string | undefined
    do {
      const page = await files.list({ prefix: 'p/', limit: 2, ...(cursor ? { cursor } : {}) })
      keys.push(...page.items.map(i => i.key))
      cursor = page.cursor
    } while (cursor)
    expect(keys).toEqual(['p/a', 'p/b', 'p/c/d'])
    await expect(files.list({ prefix: '../' })).rejects.toMatchObject({ code: 'invalid_key' })
  })

  it("keeps each site's files apart", async () => {
    const env = setup()
    const one = filesOf(env, 'S1')
    const two = filesOf(env, 'S2')
    await one.put('shared.txt', bytes('one'))
    expect(await two.get('shared.txt')).toBeNull()
    expect((await two.list()).items).toEqual([])
    expect(await two.usage()).toMatchObject({ bytes: 0, files: 0 })
    expect(await env.blobs.head(`${siteFilesPrefix('S1')}shared.txt`)).toMatchObject({ size: 3 })
  })

  it('deletes everything a site has, a step at a time', async () => {
    const env = setup()
    const files = filesOf(env)
    for (let i = 0; i < 5; i++) await files.put(`f${i}.txt`, bytes(String(i)))
    await files.uploadUrl('pending.bin', { size: 10, type: 'application/octet-stream' })
    let steps = 0
    while (!(await files.deleteAll({ limit: 2 })).done) steps++
    expect(steps).toBeGreaterThan(0)
    expect((await files.list()).items).toEqual([])
    expect((await env.table.query('su#S1')).items).toEqual([])
  })

  it("takes its quotas from the instance, or an admin's raise for the site", async () => {
    const env = setup()
    const { filesBytes, fileBytes } = env.config.servers
    expect(filesBytes).toBe(1024 * 1024 * 1024)
    expect(fileBytes).toBe(25 * 1024 * 1024)
    const plain = await siteFilesOf(env.deps, env.table, env.blobs, {
      id: 'S1',
      name: 's1',
    }).usage()
    expect(plain).toMatchObject({ quotaBytes: filesBytes, fileBytes })
    const raised = siteFilesOf(env.deps, env.table, env.blobs, {
      id: 'S1',
      name: 's1',
      server: { filesBytes: 5, fileBytes: 2 },
    })
    expect(await raised.usage()).toMatchObject({ quotaBytes: 5, fileBytes: 2 })
  })
})
