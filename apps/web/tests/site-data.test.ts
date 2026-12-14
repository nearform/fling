import { SITE_DATA_IMPORT_MAX, type SiteDataDocument } from '@fling/shared'
import { readSiteDataArchive } from '@fling/shared/site-data-archive'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/lib/api'
import {
  clearAll,
  clearConfirmed,
  collectionOfFile,
  documentView,
  exportAll,
  fieldsPreview,
  fileKeyCandidates,
  importOutcomeText,
  indexedFieldsOf,
  meterPercent,
  planJsonl,
  runImport,
  shortId,
} from '../src/lib/site-data'

const doc = (fields: Record<string, unknown>, id = '01JF3KABCDEFGHQ8'): SiteDataDocument => ({
  id,
  _rev: '3',
  _updated: '2026-12-14T10:42:00.000Z',
  ...fields,
})

const post = doc({
  caption: 'Offsite sunset',
  state: 'live',
  name: 'ada@example.com',
  author: 'v_3f9a2c71',
  type: 'image/jpeg',
  size: 1874211,
  key: 'photos/01JF3KQ8.jpg',
})

function respond(status: number, body?: unknown) {
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status })
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

describe('a document in the documents table', () => {
  it('shows its first three fields as name: value, then how many more', () => {
    const preview = fieldsPreview(post)
    expect(preview.fields).toEqual([
      { name: 'caption', text: 'Offsite sunset' },
      { name: 'state', text: 'live' },
      { name: 'name', text: 'ada@example.com' },
    ])
    expect(preview.more).toBe(4)
  })

  it('never counts its id, revision or times as fields', () => {
    const preview = fieldsPreview(doc({ title: 'one', _expires: '2027-01-01T00:00:00.000Z' }))
    expect(preview.fields.map(f => f.name)).toEqual(['title'])
    expect(preview.more).toBe(0)
  })

  it('says a value that is not a string as compact JSON, never the whole document', () => {
    const preview = fieldsPreview(doc({ done: false, tags: ['a', 'b'], at: null, n: 2 }))
    expect(preview.fields.map(f => f.text)).toEqual(['false', '["a","b"]', 'null'])
    expect(preview.more).toBe(1)
  })

  it('shortens a long id to its start and end', () => {
    expect(shortId('01JF3KABCDEFGHQ8')).toBe('01JF3K…Q8')
    expect(shortId('a')).toBe('a')
  })
})

describe('the open document: Fields or JSON', () => {
  const known = {
    indexed: indexedFieldsOf({
      name: 'posts',
      documents: 41,
      bytes: 1,
      indexes: [
        { fields: ['state'], state: 'ready' },
        { fields: ['gone'], state: 'dropping' },
      ],
    }),
    files: new Set(['photos/01JF3KQ8.jpg']),
  }

  it('lists every field by name, with indexed fields and file keys marked', () => {
    const view = documentView(post, 'fields', known)
    expect(view.mode).toBe('fields')
    if (view.mode !== 'fields') return
    expect(view.rows.map(r => r.name)).toEqual([
      'caption',
      'state',
      'name',
      'author',
      'type',
      'size',
      'key',
    ])
    expect(view.rows.filter(r => r.indexed).map(r => r.name)).toEqual(['state'])
    expect(view.rows.find(r => r.name === 'key')?.fileKey).toBe('photos/01JF3KQ8.jpg')
    expect(view.rows.find(r => r.name === 'caption')?.fileKey).toBeNull()
  })

  it('shows the raw JSON, id and revision included, only when JSON is chosen', () => {
    const view = documentView(post, 'json', known)
    expect(view).toEqual({ mode: 'json', text: JSON.stringify(post, null, 2) })
    expect(JSON.parse((view as { text: string }).text)).toEqual(post)
  })

  it('checks only values that could be a file key against the files', () => {
    expect(fileKeyCandidates(post)).toEqual([
      'live',
      'ada@example.com',
      'v_3f9a2c71',
      'image/jpeg',
      'photos/01JF3KQ8.jpg',
    ])
    expect(fileKeyCandidates(doc({ url: 'https://example.com/a', n: 3 }))).toEqual([])
  })
})

describe('deleting', () => {
  it('deletes a document by collection and id', async () => {
    const fetchMock = respond(200, { deleted: true })
    await api.deleteSiteDataDocument('photo-board', 'posts', 'a/b')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sites/photo-board/data/collections/posts/a%2Fb',
      expect.objectContaining({ method: 'DELETE' })
    )
  })

  it('deletes a file by its key', async () => {
    const fetchMock = respond(204)
    await api.deleteSiteFile('photo-board', 'photos/one.jpg')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sites/photo-board/data/files?key=photos%2Fone.jpg',
      expect.objectContaining({ method: 'DELETE' })
    )
  })
})

describe('clearing everything', () => {
  it('is confirmed only by the site’s name, typed', () => {
    expect(clearConfirmed('photo-board', 'photo-board')).toBe(true)
    expect(clearConfirmed(' photo-board ', 'photo-board')).toBe(true)
    expect(clearConfirmed('photo', 'photo-board')).toBe(false)
    expect(clearConfirmed('', 'photo-board')).toBe(false)
  })

  it('sends the name as the confirmation', async () => {
    const fetchMock = respond(200, { done: true })
    await expect(api.clearSiteData('photo-board', 'photo-board')).resolves.toEqual({ done: true })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sites/photo-board/data?confirm=photo-board',
      expect.objectContaining({ method: 'DELETE' })
    )
  })

  it('asks again until the API says it is done', async () => {
    const answers = [false, false, true]
    const clear = vi.fn(async () => ({ done: answers.shift() as boolean }))
    const rounds: number[] = []
    await expect(clearAll(clear, r => rounds.push(r))).resolves.toBe(3)
    expect(clear).toHaveBeenCalledTimes(3)
    expect(rounds).toEqual([1, 2, 3])
  })
})

describe('import', () => {
  it('reads a collection’s JSON lines, leaving out what has expired', () => {
    const lines = [
      JSON.stringify(doc({ title: 'one' }, 'a')),
      '',
      JSON.stringify({ ...doc({ title: 'old' }, 'b'), _expires: '2020-01-01T00:00:00.000Z' }),
    ].join('\n')
    const plan = planJsonl(lines, 'todos', new Date('2026-12-14T00:00:00.000Z'))
    expect(plan.documents).toEqual([{ collection: 'todos', id: 'a', doc: { title: 'one' } }])
    expect(plan.expired).toBe(1)
  })

  it('says which line is not a document', () => {
    expect(() => planJsonl('{"id":"a"}\nnope', 'todos')).toThrow('Line 2 is not JSON')
    expect(() => planJsonl('{"title":"x"}', 'todos')).toThrow('Line 1 has no id')
  })

  it('names the collection after the file', () => {
    expect(collectionOfFile('posts.jsonl')).toBe('posts')
    expect(collectionOfFile('/tmp/my%20notes.jsonl')).toBe('my notes')
  })

  it(`sends the documents in batches of ${SITE_DATA_IMPORT_MAX}, saying how far it has got`, async () => {
    const documents = Array.from({ length: SITE_DATA_IMPORT_MAX * 2 + 1 }, (_, i) => ({
      collection: 'todos',
      id: String(i),
      doc: {},
    }))
    const batches: number[] = []
    const progress: number[] = []
    const out = await runImport(
      { documents, files: [], expired: 0 },
      {
        importDocuments: async d => batches.push(d.length),
        uploadLink: async () => ({ url: '', headers: {} }),
        put: vi.fn(),
      },
      p => progress.push(p.done)
    )
    expect(batches).toEqual([SITE_DATA_IMPORT_MAX, SITE_DATA_IMPORT_MAX, 1])
    expect(progress.at(-1)).toBe(documents.length)
    expect(out.documents).toBe(documents.length)
  })

  it('stops at a file this page cannot upload, and says so', async () => {
    const bytes = new Uint8Array([1])
    const put = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const out = await runImport(
      {
        documents: [],
        files: [
          { key: 'a.txt', type: 'text/plain', bytes },
          { key: 'b.txt', type: 'text/plain', bytes },
        ],
        expired: 0,
      },
      {
        importDocuments: async () => undefined,
        uploadLink: async () => ({ url: 'https://store.example/a', headers: {} }),
        put,
      }
    )
    expect(put).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ files: 0, filesSkipped: 2 })
    expect(importOutcomeText(out)).toContain('2 files could not be uploaded')
  })
})

describe('export everything', () => {
  it('writes the zip fling data import reads, every page of every collection, and the files', async () => {
    const pages: Record<string, SiteDataDocument[][]> = {
      todos: [[doc({ title: 'one' }, 'a')], [doc({ title: 'two' }, 'b')]],
    }
    const out = await exportAll({
      site: 'photo-board',
      collections: ['todos'],
      documents: async (collection, cursor) => {
        const at = cursor ? Number(cursor) : 0
        const list = pages[collection] ?? []
        return {
          items: list[at] ?? [],
          cursor: at + 1 < list.length ? String(at + 1) : null,
        }
      },
      files: async () => ({
        items: [{ key: 'notes/a.txt', size: 2, updated: '2026-12-14T00:00:00.000Z' }],
        cursor: null,
      }),
      fileLink: async key => ({ url: `https://store.example/${key}` }),
      fetch: (async () =>
        new Response('hi', { headers: { 'content-type': 'text/plain' } })) as typeof fetch,
    })
    const archive = readSiteDataArchive(new Uint8Array(await out.zip.arrayBuffer()))
    expect(archive.collections[0]?.documents.map(d => d.id)).toEqual(['a', 'b'])
    expect(archive.files.map(f => f.key)).toEqual(['notes/a.txt'])
    expect(out).toMatchObject({ files: 1, filesSkipped: 0 })
  })

  it('leaves out files it cannot download from this page, and counts them', async () => {
    const fetchFile = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const out = await exportAll({
      site: 'photo-board',
      collections: [],
      documents: async () => ({ items: [], cursor: null }),
      files: async () => ({
        items: ['a', 'b', 'c'].map(key => ({ key, size: 1, updated: '2026-12-14T00:00:00.000Z' })),
        cursor: null,
      }),
      fileLink: async key => ({ url: `https://store.example/${key}` }),
      fetch: fetchFile as unknown as typeof fetch,
    })
    expect(fetchFile).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ files: 0, filesSkipped: 3 })
    expect(readSiteDataArchive(new Uint8Array(await out.zip.arrayBuffer())).files).toEqual([])
  })
})

describe('the usage meters', () => {
  it('shows a sliver for anything stored, and never more than full', () => {
    expect(meterPercent(0, 100)).toBe(0)
    expect(meterPercent(1, 1_000_000)).toBe(1)
    expect(meterPercent(50, 100)).toBe(50)
    expect(meterPercent(200, 100)).toBe(100)
  })
})
