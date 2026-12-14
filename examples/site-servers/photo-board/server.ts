// A team photo board: signed-in visitors post a photo with a caption, everyone sees the latest
// posts, and each author can delete their own. The posts are site data (one collection, indexed
// by `state` in fling.json); the photos are site files, uploaded and downloaded by the browser
// through short-lived links this server hands out. Pages hear about new posts through a watch.
import { db, FlingDataError, files, viewer } from '@nearform/fling/server'
import { Hono } from 'hono'
import { z } from 'zod'

const NewPost = z.object({
  caption: z.string().trim().min(1).max(280),
  type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  size: z.number().int().min(1).max(5_000_000),
})

const posts = db.collection('posts')
const app = new Hono().basePath('/api')

app.onError((err, c) => {
  if (err instanceof FlingDataError) return c.json({ error: err.message, code: err.code }, 400)
  if (err instanceof z.ZodError)
    return c.json({ error: 'A caption, and a PNG, JPEG, WebP or GIF up to 5 MB.' }, 400)
  console.error(err)
  return c.json({ error: 'Something went wrong' }, 500)
})

app.get('/health', c => c.json({ ok: true }))

app.get('/me', c => c.json(viewer(c.req.raw)))

// 1. A new post starts pending, with a link for its one upload.
app.post('/posts', async c => {
  const me = viewer(c.req.raw)
  if (!me) return c.json({ error: 'Sign in to post' }, 401)
  const p = NewPost.parse(await c.req.json())
  const id = await db.id()
  const key = `photos/${id}`
  await posts.create(id, { ...p, key, author: me.id, name: me.email, state: 'pending' })
  return c.json({ id, upload: await files.uploadUrl(key, { size: p.size, type: p.type }) })
})

// 2. The browser has uploaded: the post goes live once the file is there.
app.post('/posts/:id/done', async c => {
  const post = await posts.get(c.req.param('id'))
  if (!post || post.author !== viewer(c.req.raw)?.id) return c.json({ error: 'Not yours' }, 403)
  if (!(await files.head(String(post.key)))) return c.json({ error: 'No upload yet' }, 409)
  await posts.update(post.id, { state: 'live' })
  return c.json({ ok: true })
})

// 3. The board: live posts, newest first, each with a short-lived link to its photo.
app.get('/posts', async c => {
  const page = await posts.list({
    where: { state: 'live' },
    order: 'desc',
    limit: 20,
    cursor: c.req.query('cursor'),
  })
  const me = viewer(c.req.raw)
  const items = await Promise.all(
    page.items.map(async p => ({
      id: p.id,
      caption: p.caption,
      name: p.name,
      updated: p._updated,
      mine: p.author === me?.id,
      src: (await files.downloadUrl(String(p.key)))?.url ?? null,
    }))
  )
  return c.json({ items, cursor: page.cursor })
})

// Where the page hears that a post went live or was deleted (null where the Fling has no live rooms).
app.get('/watch', async c => {
  try {
    return c.json(await posts.watch({ where: { state: 'live' } }))
  } catch (err) {
    if (err instanceof FlingDataError) return c.json(null)
    throw err
  }
})

app.delete('/posts/:id', async c => {
  const post = await posts.get(c.req.param('id'))
  if (!post || post.author !== viewer(c.req.raw)?.id) return c.json({ error: 'Not yours' }, 403)
  await files.delete(String(post.key))
  await posts.delete(post.id)
  return c.json({ ok: true })
})

export default app
