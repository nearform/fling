/**
 * Signed blob URLs for backends that can't presign their own (FsBlobs in dev/tests, R2Blobs on
 * Cloudflare, which has no S3 keys): the URL points at a route of our own, `<baseUrl><route>/<key>
 * ?exp=&sig=`, signed with an HMAC of the session secret.
 *
 * - **Uploads** (`signUpload`): the HMAC covers key, expiry, Content-Type, Cache-Control and the
 *   body's SHA-256. The client sends the checksum as `x-amz-checksum-sha256` (base64), exactly as
 *   it does for an S3 presigned PUT, so one client works against every backend. Verifying the
 *   signature is this module's job; checking the body against the checksum is the route's (it
 *   holds the bytes).
 * - **Sized uploads** (`signSizedUpload`): the HMAC covers key, expiry, Content-Type and the
 *   body's size, which the URL carries as `size`. The route checks the body is exactly that long.
 * - **Downloads** (`signDownload`): the HMAC covers the method, key and expiry, and the
 *   Content-Disposition and Content-Type to serve when the URL names them (`rscd`, `rsct`), so a
 *   download URL can never be used to upload, nor for another object, nor served otherwise.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type {
  PresignedPut,
  PresignGetOptions,
  PresignPutOptions,
  PresignSizedPutOptions,
} from './types.ts'

export interface UrlSigner {
  /** HMAC key (the session secret) */
  secret: string
  /** origin the route is reachable on, e.g. http://localhost:47101 */
  baseUrl: string
  /** path the route is mounted at, e.g. `/dev-upload` */
  route: string
  now?: () => number
}

/** What a signed upload request carries, as the route reads it. */
export interface SignedUploadRequest {
  key: string
  exp: string | undefined
  sig: string | undefined
  contentType: string
  cacheControl: string
  /** the `x-amz-checksum-sha256` header (base64) */
  checksum: string
}

/** What a signed sized upload carries, as the route reads it (`sizedUploadOf`). */
export interface SignedSizedUploadRequest {
  key: string
  exp: string | undefined
  sig: string | undefined
  contentType: string
  /** the `size` the URL names */
  size: number
}

/** What a signed download request carries, as the route reads it. */
export interface SignedDownloadRequest {
  key: string
  exp: string | undefined
  sig: string | undefined
  /** the Content-Disposition the URL names (`rscd`) */
  disposition?: string
  /** the Content-Type the URL names (`rsct`) */
  contentType?: string
}

const DEFAULT_EXPIRES_IN = 900

const hmac = (secret: string, message: string) =>
  createHmac('sha256', secret).update(message).digest('base64url')

const uploadMessage = (key: string, exp: number, type: string, cache: string, sha: string) =>
  `${key}\n${exp}\n${type}\n${cache}\n${sha}`

const sizedMessage = (key: string, exp: number, type: string, size: number) =>
  `SIZED\n${key}\n${exp}\n${type}\n${size}`

const downloadMessage = (key: string, exp: number, disposition?: string, type?: string) =>
  disposition === undefined && type === undefined
    ? `GET\n${key}\n${exp}`
    : `GET\n${key}\n${exp}\n${disposition ?? ''}\n${type ?? ''}`

const expiry = (signer: Pick<UrlSigner, 'now'>, expiresIn = DEFAULT_EXPIRES_IN) =>
  Math.floor((signer.now ?? Date.now)() / 1000) + expiresIn

const urlFor = (
  signer: UrlSigner,
  key: string,
  exp: number,
  sig: string,
  params: Record<string, string | undefined> = {}
) => {
  const extra = Object.entries(params)
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => `&${k}=${encodeURIComponent(v)}`)
    .join('')
  return `${signer.baseUrl}${signer.route}/${key.split('/').map(encodeURIComponent).join('/')}?exp=${exp}${extra}&sig=${sig}`
}

/** Whether `sig` is the HMAC of `message` and `exp` has not passed. */
function verify(
  signer: Pick<UrlSigner, 'secret' | 'now'>,
  exp: string | undefined,
  sig: string | undefined,
  message: (exp: number) => string
): boolean {
  const now = signer.now ?? Date.now
  const at = Number(exp)
  if (!sig || !Number.isFinite(at) || at < Math.floor(now() / 1000)) return false
  const expected = Buffer.from(hmac(signer.secret, message(at)))
  const given = Buffer.from(sig)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export function signUpload(signer: UrlSigner, key: string, opts: PresignPutOptions): PresignedPut {
  const exp = expiry(signer, opts.expiresIn)
  const checksum = Buffer.from(opts.sha256, 'hex').toString('base64')
  const sig = hmac(
    signer.secret,
    uploadMessage(key, exp, opts.contentType, opts.cacheControl, checksum)
  )
  return {
    url: urlFor(signer, key, exp, sig),
    headers: {
      'content-type': opts.contentType,
      'cache-control': opts.cacheControl,
      'x-amz-checksum-sha256': checksum,
    },
  }
}

/** Whether the request's signature is good and unexpired (the body is not checked here). */
export function verifyUpload(
  signer: Pick<UrlSigner, 'secret' | 'now'>,
  input: SignedUploadRequest
): boolean {
  return verify(signer, input.exp, input.sig, exp =>
    uploadMessage(input.key, exp, input.contentType, input.cacheControl, input.checksum)
  )
}

/** A PUT URL for one body of exactly `size` bytes and `contentType`. */
export function signSizedUpload(
  signer: UrlSigner,
  key: string,
  opts: PresignSizedPutOptions
): PresignedPut {
  const exp = expiry(signer, opts.expiresIn)
  const sig = hmac(signer.secret, sizedMessage(key, exp, opts.contentType, opts.size))
  return {
    url: urlFor(signer, key, exp, sig, { size: String(opts.size) }),
    headers: { 'content-type': opts.contentType },
  }
}

/**
 * The sized upload a request to `route` carries, or null when it is not one (no `size` in the
 * URL: a digest upload, `verifyUpload`'s).
 */
export function sizedUploadOf(request: Request, route: string): SignedSizedUploadRequest | null {
  const url = new URL(request.url)
  const key = keyFromPath(url.pathname, route)
  const size = url.searchParams.get('size')
  if (key === null || size === null || !/^\d{1,15}$/.test(size)) return null
  return {
    key,
    exp: url.searchParams.get('exp') ?? undefined,
    sig: url.searchParams.get('sig') ?? undefined,
    contentType: request.headers.get('content-type') ?? '',
    size: Number(size),
  }
}

/** Whether a sized upload's signature is good and unexpired (the body is not checked here). */
export function verifySizedUpload(
  signer: Pick<UrlSigner, 'secret' | 'now'>,
  input: SignedSizedUploadRequest
): boolean {
  return verify(signer, input.exp, input.sig, exp =>
    sizedMessage(input.key, exp, input.contentType, input.size)
  )
}

/** A GET URL for one object, good for `expiresIn` seconds (default 15 minutes). */
export function signDownload(signer: UrlSigner, key: string, opts: PresignGetOptions = {}) {
  const exp = expiry(signer, opts.expiresIn)
  const { contentDisposition: rscd, contentType: rsct } = opts
  const sig = hmac(signer.secret, downloadMessage(key, exp, rscd, rsct))
  return urlFor(signer, key, exp, sig, { rscd, rsct })
}

/** What a download request to `route` carries, or null when the path is not under it. */
export function downloadOf(request: Request, route: string): SignedDownloadRequest | null {
  const url = new URL(request.url)
  const key = keyFromPath(url.pathname, route)
  if (key === null) return null
  const q = (name: string) => url.searchParams.get(name) ?? undefined
  return {
    key,
    exp: q('exp'),
    sig: q('sig'),
    disposition: q('rscd'),
    contentType: q('rsct'),
  }
}

/** Whether a download request's signature is good and unexpired. */
export function verifyDownload(
  signer: Pick<UrlSigner, 'secret' | 'now'>,
  input: SignedDownloadRequest
): boolean {
  return verify(signer, input.exp, input.sig, exp =>
    downloadMessage(input.key, exp, input.disposition, input.contentType)
  )
}

/**
 * The headers a core route serves a signed download with: the signed Content-Type and
 * Content-Disposition, else bytes as an attachment. Never sniffed, never cached, and sandboxed,
 * so nothing a route serves runs as a page on the origin it is served from.
 */
export function downloadHeaders(input: SignedDownloadRequest, size: number) {
  return {
    'content-type': input.contentType ?? 'application/octet-stream',
    'content-length': String(size),
    'content-disposition': input.disposition ?? 'attachment',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox',
  }
}

/** The key a signed URL path names, given the route it is mounted at. */
export const keyFromPath = (path: string, route: string) => {
  if (!path.startsWith(`${route}/`)) return null
  try {
    return decodeURIComponent(path.slice(route.length + 1))
  } catch {
    return null
  }
}
