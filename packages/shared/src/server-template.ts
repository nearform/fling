// The site server fling_server_template gives an agent to start from, on either MCP server: one
// dependency-free file in its published form, `_fling/server.mjs`, that a remote client can publish
// as it is (it imports nothing, so it needs no bundling: server_not_bundled can't happen), and the
// `fling.json` that goes with it. A small route table with GET /api/health (the start probe's
// path), GET /api/me (the viewer) and one route that works something out on the server. Where the
// Fling has site data, the data template instead: the same shape, keeping todos in the site's data
// and attachments in its files. examples/site-servers/remote-mcp is the first, kept equal by a test.

import { SERVER_HELPER_MODULE } from './site-server.ts'

/** The template's `_fling/server.mjs`. */
export const SERVER_TEMPLATE = `// A site server with no dependencies, already in its published form: the remote MCP's
// fling_publish takes _fling/server.mjs as it is, because it imports nothing but node:* (and
// may import the Fling helper). Fling runs it for /api/*; add a route to the table to grow it.

/** Who Fling says is calling, or null on a public site or through a share link. */
function viewerOf(request) {
  const header = request.headers.get('x-fling-viewer')
  return header ? JSON.parse(header) : null
}

const json = (body, status = 200) => Response.json(body, { status })

const routes = {
  // The start probe calls this (fling.json "health") before the version goes live.
  'GET /api/health': () => json({ ok: true }),
  'GET /api/me': request => json(viewerOf(request) ?? { email: null }),
  // GET /api/time?zone=Europe/London: the time now in a time zone, worked out on the server.
  'GET /api/time': request => {
    const zone = new URL(request.url).searchParams.get('zone') || 'UTC'
    try {
      const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: zone })
      return json({ zone, time: time.format(new Date()) })
    } catch {
      return json({ error: \`Unknown time zone: \${zone}\` }, 400)
    }
  },
}

export default {
  async fetch(request) {
    const route = routes[\`\${request.method} \${new URL(request.url).pathname}\`]
    return route ? route(request) : json({ error: 'No such endpoint' }, 404)
  },
}
`

/** The template's `fling.json`: the health path the start probe asks, no secrets. */
export const SERVER_TEMPLATE_CONFIG = { health: '/api/health' } as const

/**
 * The template where the Fling has site data (`siteData`): a tiny todo list kept in a collection
 * of the site's data, listed by owner through the index its `fling.json` declares, and an upload
 * link for an attachment through the site's files. It imports only Fling's helpers, which every
 * runtime resolves, so it too publishes as it is.
 */
export const SERVER_DATA_TEMPLATE = `// A site server with no dependencies but Fling's helpers, already in its published form: the
// remote MCP's fling_publish takes _fling/server.mjs as it is. Fling runs it for /api/*; add a
// route to the table to grow it. Its data: a "todos" collection, listed by owner through the
// index fling.json declares, and the site's files for attachments.
import { db, files, viewer } from '${SERVER_HELPER_MODULE}'

const todos = db.collection('todos')

const json = (body, status = 200) => Response.json(body, { status })

const routes = {
  // The start probe calls this (fling.json "health") before the version goes live.
  'GET /api/health': () => json({ ok: true }),
  // The viewer's todos, newest first: a list by "owner", the field fling.json indexes.
  'GET /api/todos': async (request, me) => {
    const page = await todos.list({ where: { owner: me.id }, order: 'desc', limit: 50 })
    return json(page.items)
  },
  // POST { title }: a new todo. db.id() makes ids that sort by time.
  'POST /api/todos': async (request, me) => {
    const { title } = await request.json()
    if (typeof title !== 'string' || !title.trim() || title.length > 200) {
      return json({ error: 'A title is 1 to 200 characters' }, 400)
    }
    return json(await todos.put(await db.id(), { title, done: false, owner: me.id }), 201)
  },
  // POST { id, done }: tick one off (only the viewer's own).
  'POST /api/todos/done': async (request, me) => {
    const { id, done } = await request.json()
    const todo = typeof id === 'string' ? await todos.get(id) : null
    if (!todo || todo.owner !== me.id) return json({ error: 'No such todo' }, 404)
    return json(await todos.update(id, { done: done === true }))
  },
  // POST { size, type }: a link the page PUTs one attachment to, straight to the store.
  'POST /api/attachments': async (request, me) => {
    const { size, type } = await request.json()
    return json(await files.uploadUrl(\`attachments/\${me.id}/\${await db.id()}\`, { size, type }))
  },
}

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname
    const route = routes[\`\${request.method} \${path}\`]
    if (!route) return json({ error: 'No such endpoint' }, 404)
    const me = viewer(request)
    if (!me && path !== '/api/health') return json({ error: 'Sign in first' }, 401)
    try {
      return await route(request, me)
    } catch (error) {
      // The data helpers' errors say what went wrong (quota_exceeded, index_building, …).
      return json({ error: error.message, code: error.code }, error.status ?? 500)
    }
  },
}
`

/** The data template's `fling.json`: the health path, and the index its list by owner uses. */
export const SERVER_DATA_TEMPLATE_CONFIG = {
  health: '/api/health',
  indexes: { todos: ['owner'] },
} as const
