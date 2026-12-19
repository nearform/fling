// The CloudFront Function shell (cloudfront-js-2.0, viewer-request, on the sites distribution)
// around the shared routing decision, @fling/shared/site-routing. It reads the request, looks
// routes, revocations and the cookie key up in the associated KeyValueStore and turns the decision into a
// rewritten request (an S3 object key; unknown hosts go to `/_fling/missing`, which S3 404s into
// the error page) or a response, with the cookies it sets (the site pass) and the host's headers
// (a share host's `Referrer-Policy: no-referrer`). A rewrite's headers cannot be applied here: a
// viewer-request function never sees the response. So files S3 serves on a share host keep the
// browser's default referrer policy; adding the header to them would take a viewer-response
// association or a response headers policy on the sites distribution.
//
// edge/build.mjs bundles this into dist/site-router.js, the code deploy.yml publishes, after
// filling `__APP_ORIGIN__` and `__SITE_SCHEME__`. Same syntax rules as site-routing.ts.
//
// An invoke (a site server's `/api/*`) goes on as the request it was, minus the browser's cookies
// and any `x-fling-viewer` it sent, with `x-fling-viewer` set from the decision and
// `x-fling-site` (`<siteId>/<v>[/private]`, serverSiteHeader); to the decision's `target` when it
// names one (the site's Web Function endpoint, signed by origin access control, with the site's
// host as `x-forwarded-host`, waiting up to EDGE_SERVER_READ_TIMEOUT_SECONDS for its answer), else
// to the distribution's own origin. A server's 403 or 404 comes back as a stand-in status that
// server-status.js, the /api/* behaviour's viewer-response function, puts back.

import {
  EDGE_SERVER_READ_TIMEOUT_SECONDS,
  SERVER_SITE_HEADER,
  SITE_HMAC_KVS_KEY,
  VIEWER_HEADER,
} from '@fling/shared/route-keys'
import { routeSiteRequest, serverSiteHeader } from '@fling/shared/site-routing'
import cf from 'cloudfront'
import crypto from 'crypto'

const kvs = cf.kvs()

const APP_ORIGIN = '__APP_ORIGIN__'
const SITE_SCHEME = '__SITE_SCHEME__'

// get() rejects when the key is missing.
function kvsGet(key) {
  return kvs.get(key).then(
    value => value,
    () => null
  )
}

function getCookieKey() {
  return kvsGet(SITE_HMAC_KVS_KEY)
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest('base64url')
}

// The query string as CloudFront parsed it, back into `?k=v&k=v2&flag=`.
function queryString(qs) {
  const out = []
  Object.keys(qs || {}).forEach(k => {
    const q = qs[k]
    const values = q.multiValue ? q.multiValue : [q]
    values.forEach(v => {
      out.push(v.value === undefined || v.value === '' ? `${k}=` : `${k}=${v.value}`)
    })
  })
  return out.length ? `?${out.join('&')}` : ''
}

// A cookie's value by soleCookie's rule (site-routing.ts): none for a name sent more than once,
// which the runtime lists in multiValue. Written out here, as the function's size is tight.
function cookie(request, name) {
  const c = request.cookies && request.cookies[name]
  return c && !(c.multiValue && c.multiValue.length > 1) ? c.value || '' : null
}

function header(request, name) {
  const h = request.headers[name]
  return h ? h.value : null
}

async function handler(event) {
  const request = event.request
  const decision = await routeSiteRequest(
    {
      method: request.method,
      host: header(request, 'host') || '',
      uri: request.uri,
      query: queryString(request.querystring),
      cookie: cookie(request, 'fling_site'),
      pass: cookie(request, 'fling_pass'),
      fetchSite: header(request, 'sec-fetch-site'),
      origin: header(request, 'origin'),
    },
    {
      appOrigin: APP_ORIGIN,
      siteScheme: SITE_SCHEME,
      nowSeconds: Math.floor(Date.now() / 1000),
      getRoute: kvsGet,
      getCookieKey: getCookieKey,
      getRevocation: kvsGet,
      hmac: hmac,
    }
  )
  if (decision.action === 'rewrite') {
    request.uri = decision.uri
    return request
  }
  if (decision.action === 'invoke') {
    request.cookies = {}
    delete request.headers.cookie
    delete request.headers[VIEWER_HEADER]
    if (decision.viewer) request.headers[VIEWER_HEADER] = { value: JSON.stringify(decision.viewer) }
    request.headers[SERVER_SITE_HEADER] = { value: serverSiteHeader(decision) }
    if (decision.target) {
      // The Web Function sees its endpoint's domain as Host: the server builds URLs from this.
      request.headers['x-forwarded-host'] = { value: header(request, 'host') || '' }
      cf.updateRequestOrigin({
        domainName: decision.target,
        originAccessControlConfig: {
          enabled: true,
          signingBehavior: 'always-amz-auth',
          signingProtocol: 'sigv4',
          originType: 'lambda',
        },
        // The distribution's origins wait 30 s; a server may be given longer (the entry enforces
        // the site's own limit, at most this).
        timeouts: { readTimeout: EDGE_SERVER_READ_TIMEOUT_SECONDS },
      })
    }
    return request
  }
  const headers = {}
  Object.keys(decision.headers).forEach(name => {
    headers[name] = { value: decision.headers[name] }
  })
  const response = {
    statusCode: decision.status,
    statusDescription: decision.statusDescription,
    headers: headers,
  }
  if (decision.cookies) response.cookies = decision.cookies
  if (decision.body) response.body = { encoding: 'text', data: decision.body }
  return response
}

// Stripped by build.mjs: CloudFront calls the top-level `handler`.
export { handler }
