// The server helpers' `db` and `files` (`<cli>/server`): a thin client of the core's site-data
// handler (../data-route.ts), the same on every platform. Plain JavaScript with no imports, because it
// runs as it is wherever a server runs: imported by helper.mjs (the Node runtimes, AWS's Web
// Functions, `fling dev`) and written into the Workers helper module (Cloudflare: platforms/cloudflare isolate.ts reads
// this file as text).
//
// A platform gives it a transport, `() => send | null`, asked at each call: `send(op, init)`
// POSTs one operation and answers with the handler's Response; null means this server has no way
// in (site data is off on the instance, or the platform didn't give one), and every call throws.
// Each call is `{ result }` or the core's `{ error: { code, message } }`, thrown as a
// FlingDataError with the core's code (conflict, quota_exceeded, declare_index, busy, …).

/** A site data or site files call the core refused, with its code and HTTP status. */
export class FlingDataError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'FlingDataError'
    this.status = status
    this.code = code
    if (details && Object.keys(details).length > 0) this.details = details
  }
}

const NO_WAY_IN =
  "This server has no site data: the Fling it runs on doesn't offer it (the siteData capability), or it runs where Fling can't reach it"

async function errorOf(res) {
  let body = null
  try {
    body = await res.json()
  } catch {}
  const e = body && typeof body === 'object' ? body.error : null
  if (e && typeof e.code === 'string') {
    const { code, message, ...details } = e
    return new FlingDataError(res.status, code, String(message ?? code), details)
  }
  return new FlingDataError(res.status, 'unavailable', `Site data answered ${res.status}`)
}

/** `{ db, files }` over a transport (see the header). */
export function dataClient(transport) {
  async function send(op, init) {
    const to = transport()
    if (!to) throw new FlingDataError(503, 'site_data_unavailable', NO_WAY_IN)
    return to(op, init)
  }

  async function call(op, args) {
    const res = await send(op, {
      body: JSON.stringify(args ?? {}),
      contentType: 'application/json',
    })
    if (!res.ok) throw await errorOf(res)
    return (await res.json()).result
  }

  function collection(name) {
    if (typeof name !== 'string') throw new TypeError("A collection's name is a string")
    return {
      name,
      get: id => call('get', { collection: name, id }),
      put: (id, doc, options) => call('put', { collection: name, id, doc, options }),
      create: (id, doc, options) => call('create', { collection: name, id, doc, options }),
      update: (id, patch, options) => call('update', { collection: name, id, patch, options }),
      delete: (id, options) => call('delete', { collection: name, id, options }),
      list(options) {
        if (options && typeof options.filter === 'function') {
          throw new TypeError(
            "list's filter runs in the core, not in a server: use where (with an index for large collections)"
          )
        }
        return call('list', { collection: name, options })
      },
      // A socket URL for a page to hear this collection's changes (or one value of an indexed
      // field's, `where: { field: value }`): { url, expires }.
      watch: options => call('watch', { collection: name, options }),
    }
  }

  const db = {
    collection,
    get: (name, id) => call('get', { collection: name, id }),
    batch: ops => call('batch', { ops }),
    id: () => call('id', {}),
    usage: () => call('usage', {}),
  }

  const files = {
    uploadUrl: (key, options) => call('files.uploadUrl', { key, options }),
    downloadUrl: (key, options) => call('files.downloadUrl', { key, options }),
    head: key => call('files.head', { key }),
    list: options => call('files.list', { options }),
    delete: async key => {
      await call('files.delete', { key })
    },
    usage: () => call('files.usage', {}),
    async put(key, body, options) {
      const query = new URLSearchParams({ key: String(key) })
      if (options?.type) query.set('type', options.type)
      const res = await send('files.put', {
        query: `?${query}`,
        body: typeof body === 'string' ? new TextEncoder().encode(body) : body,
        contentType: 'application/octet-stream',
      })
      if (!res.ok) throw await errorOf(res)
      return (await res.json()).result
    },
    async get(key) {
      const res = await send('files.get', {
        body: JSON.stringify({ key }),
        contentType: 'application/json',
      })
      if (!res.ok) throw await errorOf(res)
      if (res.headers.get('x-fling-file') !== '1') return (await res.json()).result
      const updated = res.headers.get('x-fling-file-updated')
      const bytes = new Uint8Array(await res.arrayBuffer())
      return {
        size: bytes.byteLength,
        type: res.headers.get('content-type') ?? 'application/octet-stream',
        ...(updated ? { updated } : {}),
        body: bytes,
      }
    },
  }

  return { db, files }
}
