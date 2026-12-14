/**
 * CORS on the core's signed blob routes: a site's page may upload a site file to, and download one
 * from, the URLs its server handed it; no other origin gets an answer it can read.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSiteOrigin } from '../src/blobs/cors.ts'
import { FsBlobs } from '../src/blobs/fs.ts'
import { HostUploads } from '../src/blobs/host-uploads.ts'

const sites = { sitesDomain: 'sites.example.test', siteScheme: 'https' }

describe('isSiteOrigin', () => {
  it("takes a site's origin on the sites domain", () => {
    expect(isSiteOrigin('https://board.sites.example.test', sites)).toBe(true)
  })

  it('refuses any other origin', () => {
    for (const origin of [
      null,
      'null',
      'http://board.sites.example.test',
      'https://sites.example.test',
      'https://a.b.sites.example.test',
      'https://board.sites.example.test.evil.test',
      'https://evil.test',
      'https://board.sites.example.test/path',
    ]) {
      expect(isSiteOrigin(origin, sites)).toBe(false)
    }
  })
})

describe("HostUploads' routes", () => {
  const store = new FsBlobs(mkdtempSync(join(tmpdir(), 'fling-cors-')), '', 's'.repeat(40))
  const host = new HostUploads(store, {
    secret: 'u'.repeat(40),
    baseUrl: 'https://app.example.test',
    sites,
  })
  const site = 'https://board.sites.example.test'

  it("answer a site's preflight for a PUT with a Content-Type", async () => {
    const { url } = await host.presignSizedPut('site-data/S/a.txt', {
      size: 2,
      contentType: 'text/plain',
    })
    const res = await host.handle(
      new Request(url, {
        method: 'OPTIONS',
        headers: {
          origin: site,
          'access-control-request-method': 'PUT',
          'access-control-request-headers': 'content-type',
        },
      })
    )
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(site)
    expect(res.headers.get('access-control-allow-methods')).toContain('PUT')
    expect(res.headers.get('access-control-allow-headers')).toContain('content-type')
  })

  it("let a site's page read an upload's and a download's answer", async () => {
    const signed = await host.presignSizedPut('site-data/S/a.txt', {
      size: 2,
      contentType: 'text/plain',
    })
    const put = await host.handle(
      new Request(signed.url, {
        method: 'PUT',
        headers: { ...signed.headers, origin: site },
        body: 'hi',
      })
    )
    expect(put.status).toBe(200)
    expect(put.headers.get('access-control-allow-origin')).toBe(site)
    const url = await host.presignGet('site-data/S/a.txt', { contentDisposition: 'inline' })
    const get = await host.handle(new Request(url, { headers: { origin: site } }))
    expect(get.headers.get('access-control-allow-origin')).toBe(site)
    expect(get.headers.get('content-disposition')).toBe('inline')
    expect(await get.text()).toBe('hi')
  })

  it('give any other origin nothing it can read', async () => {
    const url = await host.presignGet('site-data/S/a.txt')
    const get = await host.handle(new Request(url, { headers: { origin: 'https://evil.test' } }))
    expect(get.headers.get('access-control-allow-origin')).toBeNull()
    const pre = await host.handle(
      new Request(url, { method: 'OPTIONS', headers: { origin: 'https://evil.test' } })
    )
    expect(pre.status).toBe(403)
  })
})
