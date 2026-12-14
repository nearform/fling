// The page's own script: everything goes through the site's server at /api, and photos go
// straight to Fling's storage through the links the server hands out.
const $ = id => document.getElementById(id)
let cursor

async function api(path, init) {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
  })
  const body = await res.json()
  if (!res.ok) throw new Error(body.error ?? `Failed (${res.status})`)
  return body
}

function card(p) {
  const li = document.createElement('li')
  li.id = `post-${p.id}`
  const img = document.createElement('img')
  img.src = p.src ?? ''
  img.alt = p.caption
  const cap = document.createElement('p')
  cap.textContent = p.caption
  const meta = document.createElement('p')
  meta.className = 'muted'
  meta.textContent = `${p.name} · ${new Date(p.updated).toLocaleString()}`
  li.append(img, cap, meta)
  if (p.mine) {
    const del = document.createElement('button')
    del.textContent = 'Delete'
    del.onclick = async () => {
      await api(`/posts/${p.id}`, { method: 'DELETE' })
      li.remove()
    }
    li.append(del)
  }
  return li
}

async function load(more = false) {
  const page = await api(`/posts${more && cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
  if (!more) $('board').replaceChildren()
  for (const p of page.items) $('board').append(card(p))
  cursor = page.cursor
  $('more').hidden = !cursor
}

$('post').onsubmit = async e => {
  e.preventDefault()
  const photo = $('photo').files[0]
  try {
    $('status').textContent = 'Uploading…'
    const { id, upload } = await api('/posts', {
      method: 'POST',
      body: JSON.stringify({ caption: $('caption').value, type: photo.type, size: photo.size }),
    })
    const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: photo })
    if (!put.ok) throw new Error(`Upload failed (${put.status})`)
    await api(`/posts/${id}/done`, { method: 'POST' })
    $('post').reset()
    $('status').textContent = ''
    await load()
  } catch (err) {
    $('status').textContent = err.message
  }
}

$('more').onclick = () => load(true)

// Live: a ping says a post changed; the board is fetched again through the server.
async function watch() {
  const w = await api('/watch')
  if (!w) return
  const ws = new WebSocket(w.url)
  let timer
  ws.onmessage = () => {
    clearTimeout(timer)
    timer = setTimeout(load, 200)
  }
  ws.onclose = () => setTimeout(watch, 3000)
}

const me = await api('/me')
$('who').textContent = me ? `Signed in as ${me.email}` : 'Sign in to post'
await load()
watch()
