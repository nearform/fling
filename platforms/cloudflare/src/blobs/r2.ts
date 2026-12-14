/**
 * R2 Blobs over the Worker's R2 binding. R2 could presign S3-style URLs, but only with S3 API keys,
 * which a Worker otherwise never needs; so presigned URLs point at the Worker's own routes instead
 * (the scheme in @fling/api/blobs/signed-url, the same one FsBlobs uses in dev):
 *
 * - `PUT /blob-upload/<key>?exp=&sig=` (`handleUpload`) verifies the signature, then streams the
 *   body into R2 with the signed SHA-256, which R2 checks before it stores anything. A sized
 *   upload (`?exp=&size=&sig=`, a site file) streams when it declares exactly the signed
 *   Content-Length, which the runtime holds the body to, and is otherwise read up to that size;
 *   either way an object of any other length is refused, or deleted again if R2 stored one.
 * - `GET /blob-download/<key>?exp=&sig=` (`handleDownload`) verifies the signature, then streams
 *   the object out of R2 with the signed Content-Type and Content-Disposition, if any.
 *
 * A site's page reaches both from its own origin, so they answer CORS for the sites domain
 * (`sites`, @fling/api/blobs/cors). R2 itself is never reached by a browser, so the bucket needs
 * no CORS rule.
 */
import type { R2Bucket, R2ObjectBody } from '@cloudflare/workers-types'
import type {
  BlobListPage,
  Blobs,
  PresignedPut,
  PresignGetOptions,
  PresignPutOptions,
  PresignSizedPutOptions,
} from '@fling/api/blobs'
import { preflight, type SiteOrigins, withCors } from '@fling/api/blobs/cors'
import {
  downloadHeaders,
  downloadOf,
  keyFromPath,
  signDownload,
  signSizedUpload,
  signUpload,
  sizedUploadOf,
  verifyDownload,
  verifySizedUpload,
  verifyUpload,
} from '@fling/api/blobs/signed-url'
import { bodyUpTo } from '@fling/api/lib/body'

/** Where the Worker mounts `handleUpload` and `handleDownload`. */
export const UPLOAD_ROUTE = '/blob-upload'
export const DOWNLOAD_ROUTE = '/blob-download'

/** Objects up to this size are copied through memory; larger ones stream. */
const BUFFER_COPY_BYTES = 1024 * 1024

type FixedLengthStreamClass = new (
  length: number
) => { readable: R2Readable; writable: Parameters<R2Readable['pipeTo']>[0] }
type R2Readable = R2ObjectBody['body']

/** R2's cap on keys per `delete` and objects per `list` page. */
const PAGE = 1000

const forbidden = (message: string, status = 403) =>
  Response.json(
    { error: { code: status === 403 ? 'forbidden' : 'bad_request', message } },
    { status }
  )

export class R2Blobs implements Blobs {
  constructor(
    private bucket: R2Bucket,
    private signer: {
      /** HMAC key for upload URLs (the session secret) */
      secret: string
      /** the origin the Worker serves `UPLOAD_ROUTE` on (the app origin) */
      baseUrl: string
      /** where sites are served, whose pages may reach the routes (CORS) */
      sites?: SiteOrigins
      now?: () => number
    }
  ) {}

  async presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut> {
    return signUpload({ ...this.signer, route: UPLOAD_ROUTE }, key, opts)
  }

  async presignSizedPut(key: string, opts: PresignSizedPutOptions): Promise<PresignedPut> {
    return signSizedUpload({ ...this.signer, route: UPLOAD_ROUTE }, key, opts)
  }

  async presignGet(key: string, opts: PresignGetOptions = {}): Promise<string> {
    return signDownload({ ...this.signer, route: DOWNLOAD_ROUTE }, key, opts)
  }

  /** The download route: `GET <DOWNLOAD_ROUTE>/<key>?exp=&sig=` from a `presignGet` URL. */
  async handleDownload(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return preflight(request, this.signer.sites)
    return withCors(request, await this.download(request), this.signer.sites)
  }

  private async download(request: Request): Promise<Response> {
    const signed = downloadOf(request, DOWNLOAD_ROUTE)
    if (request.method !== 'GET' || signed === null) return forbidden('Not a download', 404)
    if (!verifyDownload(this.signer, signed)) return forbidden('Bad signature')
    const object = await this.bucket.get(signed.key)
    if (!object) return forbidden('No such object', 404)
    return new Response(object.body as never, {
      status: 200,
      headers: downloadHeaders(signed, object.size),
    })
  }

  /** The upload route: `PUT <UPLOAD_ROUTE>/<key>?exp=&sig=` from a `presignPut` URL. */
  async handleUpload(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return preflight(request, this.signer.sites)
    return withCors(request, await this.upload(request), this.signer.sites)
  }

  private async upload(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const key = keyFromPath(url.pathname, UPLOAD_ROUTE)
    if (request.method !== 'PUT' || key === null) return forbidden('Not an upload', 404)
    const sized = sizedUploadOf(request, UPLOAD_ROUTE)
    if (sized) return this.sizedUpload(request, sized)
    const signed = {
      key,
      exp: url.searchParams.get('exp') ?? undefined,
      sig: url.searchParams.get('sig') ?? undefined,
      contentType: request.headers.get('content-type') ?? '',
      cacheControl: request.headers.get('cache-control') ?? '',
      checksum: request.headers.get('x-amz-checksum-sha256') ?? '',
    }
    if (!verifyUpload(this.signer, signed)) return forbidden('Bad signature')
    const sha256 = Buffer.from(signed.checksum, 'base64')
    if (sha256.length !== 32) return forbidden('Bad checksum', 400)
    // R2 needs the body's length up front to stream it; without Content-Length, buffer it.
    const body = request.headers.has('content-length')
      ? (request.body ?? new Uint8Array())
      : new Uint8Array(await request.arrayBuffer())
    try {
      // (DOM and workers-types each declare their own ReadableStream.)
      await this.bucket.put(key, body as unknown as Parameters<R2Bucket['put']>[1], {
        sha256: sha256.toString('hex'),
        httpMetadata: { contentType: signed.contentType, cacheControl: signed.cacheControl },
      })
    } catch (err) {
      // R2 refuses a body whose SHA-256 is not the one given (and stores nothing).
      if (err instanceof Error && /sha-?256|checksum|digest/i.test(err.message)) {
        return forbidden('Body does not match the signed checksum', 400)
      }
      throw err
    }
    return new Response(null, { status: 200 })
  }

  /** A sized upload: the declared length is the signed one, and so is what R2 stored. */
  private async sizedUpload(
    request: Request,
    sized: NonNullable<ReturnType<typeof sizedUploadOf>>
  ): Promise<Response> {
    if (!verifySizedUpload(this.signer, sized)) return forbidden('Bad signature')
    const declared = request.headers.get('content-length')
    if (declared !== null && declared !== String(sized.size)) {
      return forbidden('Not the size signed', 400)
    }
    // Without a Content-Length, R2 can't stream the body: read it, no further than the size.
    const body = declared === null ? await bodyUpTo(request, sized.size) : request.body
    if (body === null && declared === null) return forbidden('Not the size signed', 400)
    const stored = await this.bucket.put(
      sized.key,
      (body ?? new Uint8Array()) as unknown as Parameters<R2Bucket['put']>[1],
      { httpMetadata: { contentType: sized.contentType } }
    )
    if (!stored || stored.size !== sized.size) {
      await this.bucket.delete(sized.key)
      return forbidden('Not the size signed', 400)
    }
    return new Response(null, { status: 200 })
  }

  async head(key: string) {
    const object = await this.bucket.head(key)
    if (!object) return null
    return {
      size: object.size,
      ...(object.httpMetadata?.contentType ? { contentType: object.httpMetadata.contentType } : {}),
      updated: object.uploaded.toISOString(),
    }
  }

  async list(
    prefix: string,
    opts: { cursor?: string; limit?: number } = {}
  ): Promise<BlobListPage> {
    const page = await this.bucket.list({ prefix, cursor: opts.cursor, limit: opts.limit ?? PAGE })
    const items = page.objects.map(o => ({
      key: o.key,
      size: o.size,
      updated: o.uploaded.toISOString(),
    }))
    return page.truncated ? { items, cursor: page.cursor } : { items }
  }

  async put(
    key: string,
    body: Uint8Array,
    opts: { contentType?: string; cacheControl?: string } = {}
  ) {
    await this.bucket.put(key, body, {
      httpMetadata: { contentType: opts.contentType, cacheControl: opts.cacheControl },
    })
  }

  async get(key: string): Promise<Uint8Array | null> {
    const object = await this.bucket.get(key)
    return object ? new Uint8Array(await object.arrayBuffer()) : null
  }

  async putJson(key: string, value: unknown) {
    await this.put(key, new TextEncoder().encode(JSON.stringify(value)), {
      contentType: 'application/json',
    })
  }

  async getJson<T>(key: string): Promise<T | null> {
    const object = await this.bucket.get(key)
    return object ? ((await object.json()) as T) : null
  }

  /**
   * R2 bindings have no server-side copy: read the object and put it back with its httpMetadata.
   * Small objects are buffered; a large one streams through a FixedLengthStream (R2 only takes
   * streams of known length), so a run of concurrent copies never holds 25 MB files in memory.
   */
  async copy(from: string, to: string) {
    const object = await this.bucket.get(from)
    if (!object) throw new Error(`copy: no object at ${from}`)
    const options = { httpMetadata: object.httpMetadata }
    const Fixed = (globalThis as { FixedLengthStream?: FixedLengthStreamClass }).FixedLengthStream
    if (object.size <= BUFFER_COPY_BYTES || !Fixed) {
      await this.bucket.put(to, await object.arrayBuffer(), options)
      return
    }
    const sized = new Fixed(object.size)
    await Promise.all([
      object.body.pipeTo(sized.writable),
      this.bucket.put(to, sized.readable, options),
    ])
  }

  async delete(key: string) {
    await this.bucket.delete(key)
  }

  async deletePrefix(prefix: string) {
    if (!prefix.endsWith('/')) throw new Error('deletePrefix needs a `dir/` prefix')
    let cursor: string | undefined
    for (;;) {
      const page = await this.bucket.list({ prefix, cursor, limit: PAGE })
      if (page.objects.length) await this.bucket.delete(page.objects.map(o => o.key))
      if (!page.truncated) return
      cursor = page.cursor
    }
  }
}
