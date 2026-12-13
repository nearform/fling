import { MeSchema } from '@fling/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, isUnauthorized, request } from '../src/lib/api'
import { daysAgo, shortTimeAgo, timeAgo } from '../src/lib/format'

function respond(status: number, body?: unknown) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const fetchMock = vi.fn(async () => new Response(text || null, { status }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const me = { email: 'a@example.test', name: 'A B', picture: null, userSlug: 'a' }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('request', () => {
  it('parses a successful response with the schema', async () => {
    respond(200, me)
    // A server that doesn't say whether the user is an admin or a guest: neither.
    await expect(request('/api/me', MeSchema)).resolves.toEqual({
      ...me,
      admin: false,
      guest: false,
    })
  })

  it('turns the error envelope into an ApiError with code and message', async () => {
    respond(409, { error: { code: 'name_taken', message: 'That name is taken' } })
    const error = await request('/api/sites/x', MeSchema).catch(e => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 409, code: 'name_taken', message: 'That name is taken' })
  })

  it("carries a taken name's suggestions, and none for other errors", async () => {
    respond(409, { error: { code: 'name_taken', message: 'Taken', suggestions: ['a-cc', 3] } })
    await expect(request('/api/x', MeSchema)).rejects.toMatchObject({ suggestions: ['a-cc'] })
    respond(409, { error: { code: 'conflict', message: 'No' } })
    await expect(request('/api/x', MeSchema)).rejects.toMatchObject({ suggestions: [] })
  })

  it("carries a response's field errors, and none for other errors", async () => {
    const errors = [{ field: 'verdict', message: 'is required' }]
    respond(400, { error: { code: 'invalid_response', message: 'No', errors } })
    await expect(request('/api/x', MeSchema)).rejects.toMatchObject({ fieldErrors: errors })
    respond(400, { error: { code: 'bad_request', message: 'No' } })
    await expect(request('/api/x', MeSchema)).rejects.toMatchObject({ fieldErrors: [] })
  })

  it('downloads an export as a blob, and fails with the envelope', async () => {
    const fetchMock = respond(200, 'a,b\r\n')
    const blob = await api.downloadResponses('deck', 'csv')
    expect(await blob.text()).toBe('a,b\r\n')
    expect(fetchMock).toHaveBeenCalledWith('/api/sites/deck/responses?format=csv', {
      credentials: 'same-origin',
    })
    respond(404, { error: { code: 'not_found', message: 'No such site' } })
    await expect(api.downloadResponses('deck', 'jsonl')).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    })
  })

  it('falls back to a synthetic code when the body is not an envelope', async () => {
    respond(502, '<html>Bad gateway</html>')
    await expect(request('/api/me', MeSchema)).rejects.toMatchObject({
      status: 502,
      code: 'http_502',
    })
  })

  it('reports a body that does not match the contract', async () => {
    respond(200, { email: 1 })
    await expect(request('/api/me', MeSchema)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('reports a network failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
    )
    await expect(request('/api/me', MeSchema)).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
    })
  })

  it('sends JSON bodies with a content type', async () => {
    const fetchMock = respond(204)
    await api.setCurrentVersion('my app', 'v1')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sites/my%20app/current',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ versionId: 'v1' }),
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      })
    )
  })
})

describe('api.me', () => {
  it('returns null on 401 so the UI can show Login', async () => {
    respond(401, { error: { code: 'unauthorized', message: 'Sign in' } })
    await expect(api.me()).resolves.toBeNull()
  })

  it('rethrows other failures', async () => {
    respond(500, { error: { code: 'internal', message: 'Boom' } })
    const error = await api.me().catch(e => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(isUnauthorized(error)).toBe(false)
  })
})

describe('timeAgo', () => {
  it('formats relative times', () => {
    const now = Date.parse('2026-01-02T12:00:00Z')
    expect(timeAgo('2026-01-02T11:59:30Z', now)).toBe('just now')
    expect(timeAgo('2026-01-02T09:00:00Z', now)).toBe('3 hours ago')
    expect(timeAgo('2026-01-01T12:00:00Z', now)).toBe('yesterday')
  })
})

describe('shortTimeAgo', () => {
  it('names the largest whole unit in a letter or two', () => {
    const now = Date.parse('2026-01-02T12:00:00Z')
    expect(shortTimeAgo('2026-01-02T11:59:30Z', now)).toBe('now')
    expect(shortTimeAgo('2026-01-02T11:07:00Z', now)).toBe('53m')
    expect(shortTimeAgo('2026-01-02T09:30:00Z', now)).toBe('2h')
    expect(shortTimeAgo('2025-12-30T12:00:00Z', now)).toBe('3d')
    expect(shortTimeAgo('2025-12-12T12:00:00Z', now)).toBe('3w')
    expect(shortTimeAgo('2025-09-01T12:00:00Z', now)).toBe('4mo')
    expect(shortTimeAgo('2023-12-01T12:00:00Z', now)).toBe('2y')
  })

  it('counts a time ahead of this clock as now, and an unreadable one as a dash', () => {
    const now = Date.parse('2026-01-02T12:00:00Z')
    expect(shortTimeAgo('2026-01-02T12:05:00Z', now)).toBe('now')
    expect(shortTimeAgo('nonsense', now)).toBe('—')
  })
})

describe('daysAgo', () => {
  it('counts UTC days, not hours', () => {
    const now = Date.parse('2026-01-02T00:30:00Z')
    expect(daysAgo('2026-01-02T00:00:00Z', now)).toBe('today')
    expect(daysAgo('2026-01-01T23:59:00Z', now)).toBe('yesterday')
    expect(daysAgo('2025-12-30T08:00:00Z', now)).toBe('3 days ago')
    expect(daysAgo('2025-10-01T08:00:00Z', now)).toBe('3 months ago')
  })
})

describe('oauth consent + connections', () => {
  it('approves a request and returns the redirect URL', async () => {
    const fetchMock = respond(200, {
      redirectUrl: 'https://claude.ai/api/mcp/auth_callback?code=x',
    })
    await expect(api.decideOAuthRequest('req1', true)).resolves.toBe(
      'https://claude.ai/api/mcp/auth_callback?code=x'
    )
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/oauth/requests/req1/approve',
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('lists connections', async () => {
    const c = {
      id: 'g1',
      clientName: 'Claude',
      clientHost: 'claude.ai',
      createdAt: '2026-01-01T00:00:00Z',
      lastUsedAt: null,
    }
    respond(200, { connections: [c] })
    await expect(api.listConnections()).resolves.toEqual([c])
  })
})
