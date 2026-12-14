/**
 * CORS for the core's signed blob routes (FsBlobs', R2Blobs' and HostUploads'): a page on a site
 * (`<scheme>://<label>.<sites domain>`) uploads a site file to, and downloads one from, a URL its
 * server handed it, and those URLs are on the app origin. The signature is what authorises a
 * request, and no cookie is ever read, so CORS only lets a site's page see the answer: the origin
 * is echoed for a site's own origin and nothing else. Stores reached directly (S3, Cloud Storage,
 * Blob Storage, Spaces) get the same rule from their platform's Terraform.
 */
import { parseLabel } from '@fling/shared'

/** Where sites are served: what a site's origin looks like. */
export interface SiteOrigins {
  sitesDomain: string
  siteScheme: string
}

/** The methods a site's page may use on a signed route. */
const METHODS = 'GET, HEAD, PUT'
/** How long a browser may keep a preflight's answer, in seconds. */
const MAX_AGE = '3600'

/** Whether `origin` is a site's (`<scheme>://<label>.<sites domain>`, no path). */
export function isSiteOrigin(origin: string | null | undefined, sites: SiteOrigins): boolean {
  if (!origin) return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.origin !== origin || url.protocol !== `${sites.siteScheme}:`) return false
  const suffix = `.${sites.sitesDomain}`
  if (!url.host.endsWith(suffix)) return false
  return parseLabel(url.host.slice(0, -suffix.length)) !== null
}

/** The CORS headers for a request from a site's page; none for any other origin. */
export function corsHeaders(request: Request, sites?: SiteOrigins): Record<string, string> {
  const origin = request.headers.get('origin')
  if (!sites || !isSiteOrigin(origin, sites)) return {}
  return {
    'access-control-allow-origin': origin as string,
    'access-control-expose-headers': 'content-length, content-type, content-disposition',
    vary: 'origin',
  }
}

/** The answer to a preflight (OPTIONS): what a site's page may send. */
export function preflight(request: Request, sites?: SiteOrigins): Response {
  const headers = corsHeaders(request, sites)
  if (!headers['access-control-allow-origin']) return new Response(null, { status: 403 })
  return new Response(null, {
    status: 204,
    headers: {
      ...headers,
      'access-control-allow-methods': METHODS,
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': MAX_AGE,
    },
  })
}

/** `response` with the CORS headers for `request` added. */
export function withCors(request: Request, response: Response, sites?: SiteOrigins): Response {
  const headers = corsHeaders(request, sites)
  if (!headers['access-control-allow-origin']) return response
  const out = new Response(response.body, response)
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v)
  return out
}
