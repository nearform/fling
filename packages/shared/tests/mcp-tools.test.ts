import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ADDRESS_COMMENTS, type Comment, type CommentList } from '../src/comments.ts'
import {
  ACCESS_NOTE,
  describeComments,
  mcpRemoteInstructions,
  mcpTools,
  mcpToolsFor,
  mcpWording,
} from '../src/mcp-tools.ts'

describe('mcp tool catalogue', () => {
  const tools = Object.values(mcpTools)

  it('has unique fling_ names and non-empty descriptions', () => {
    const names = tools.map(t => t.name)
    expect(new Set(names).size).toBe(names.length)
    for (const t of tools) {
      expect(t.name).toMatch(/^fling_[a-z_]+$/)
      expect(t.description.length).toBeGreaterThan(20)
    }
  })

  it('sends files Claude wrote up from its sandbox, never inline, and confirms names', () => {
    for (const text of [mcpTools.publish.description, mcpRemoteInstructions(mcpWording())]) {
      expect(text).toMatch(/fling_upload_begin/)
      expect(text).toMatch(/never re-send their contents/i)
      expect(text).toMatch(/never pass sandbox (file )?paths/)
      expect(text).toMatch(/turn(s|ing) code execution on/)
    }
    expect(mcpTools.uploadBegin.description).toMatch(/FLING_UPLOAD_BLOCKED/)
    expect(mcpTools.uploadBegin.description).toMatch(/allowAdvice/)
    expect(mcpTools.publish.description).toMatch(/confirm it with them/)
  })

  it('renders descriptions from the instance, and stays generic without one', () => {
    const instance = {
      name: 'Acme Fling',
      sitesDomain: 'sites.example.test',
      siteScheme: 'https' as const,
      auth: {
        kind: 'oidc',
        issuer: 'https://sso.example.test',
        displayName: 'Example SSO',
        emailDomains: ['example.test'],
      },
    }
    const w = mcpWording(instance)
    const tools = mcpToolsFor(w)
    expect(tools.checkName.description).toContain('https://<name>.sites.example.test')
    expect(tools.setVisibility.description).toContain(
      'anyone signed in to Acme Fling (@example.test accounts)'
    )
    expect(tools.whoami.description).toBe('Show the signed-in user that Acme Fling acts as.')
    expect(mcpRemoteInstructions(w)).toMatch(
      /^Acme Fling publishes static sites .* at https:\/\/<name>\.sites\.example\.test\./
    )
    expect(mcpTools.checkName.description).toContain('https://<name>.<sites domain>')
    // The review page needs the app origin; without it the wording stays generic.
    expect(tools.commentsList.description).toContain('/review/<name>')
    const withOrigin = mcpToolsFor(
      mcpWording({ ...instance, appOrigin: 'https://fling.example.test' })
    )
    expect(withOrigin.commentAdd.description).toContain('https://fling.example.test/review/<name>')
    expect(mcpRemoteInstructions(w)).not.toContain('fling_comments_list')
    expect(mcpRemoteInstructions(w, { comments: true })).toContain('fling_comments_list')
    // Same names and schemas whatever the wording.
    expect(Object.keys(tools.publish.inputSchema)).toEqual(
      Object.keys(mcpTools.publish.inputSchema)
    )
  })

  it("tells the agent to ask who should see a new site, and the instance's default", () => {
    const base = {
      name: 'Fling',
      sitesDomain: 'sites.example.test',
      siteScheme: 'https' as const,
      auth: { kind: 'dev', displayName: 'Dev', emailDomains: ['example.test'] },
    }
    const mine = ACCESS_NOTE(mcpWording({ ...base, defaultAccess: 'only_me' }))
    expect(mine).toMatch(/ask the user who should be able to open it/)
    expect(mine).toContain('Without `access` a new site is visible only to the user.')
    expect(ACCESS_NOTE(mcpWording({ ...base, defaultAccess: 'members' }))).toContain(
      'Without `access` a new site is open to anyone signed in to Fling (@example.test accounts).'
    )
    expect(ACCESS_NOTE(mcpWording())).toContain("the Fling's default")
    expect(mcpRemoteInstructions(mcpWording({ ...base, defaultAccess: 'only_me' }))).toContain(mine)
  })

  it('words a personal instance (invited addresses only) naturally', () => {
    const w = mcpWording({
      name: 'My Fling',
      sitesDomain: 'sites.example.test',
      siteScheme: 'https',
      auth: { kind: 'oidc', displayName: 'Google', emailDomains: [], invitedEmails: true },
    })
    expect(mcpToolsFor(w).setAccess.description).toContain(
      '`members` (anyone signed in to My Fling (invited accounts))'
    )
    expect(mcpToolsFor(w).setVisibility.description).toContain(
      'only the user, anyone signed in to My Fling (invited accounts), or its audience'
    )
  })

  it('says only owners keep a site over MCP: an admin keeps one from the web app', () => {
    expect(mcpTools.keep.description).not.toMatch(/and admins/)
    expect(mcpTools.keep.description).toMatch(/Only the site's owners can here/)
    expect(mcpTools.keep.description).toMatch(/web app/)
  })

  it('validates publish input', () => {
    const schema = z.object(mcpTools.publish.inputSchema)
    expect(
      schema.safeParse({ name: 'a', files: [{ path: 'index.html', content: 'x' }] }).success
    ).toBe(true)
    // No files is a publish on a base that only removes; the servers refuse it otherwise.
    expect(
      schema.safeParse({ name: 'a', files: [], base: 'v1', remove: ['old.html'] }).success
    ).toBe(true)
    expect(schema.safeParse({ name: 'a' }).success).toBe(false)
    expect(
      schema.safeParse({
        name: 'a',
        files: [{ path: 'a', content: 'x', encoding: 'hex' }],
      }).success
    ).toBe(false)
    const del = z.object(mcpTools.delete.inputSchema)
    expect(del.safeParse({ name: 'a', confirm: false }).success).toBe(false)
  })
})

describe('describeComments', () => {
  const comment = (id: string, over: Partial<Comment> = {}): Comment => ({
    id,
    parentId: null,
    path: '/',
    versionId: 'v2',
    anchor: null,
    body: `body ${id}`,
    author: { kind: 'user', email: 'a@example.test' },
    createdAt: '2026-01-01T00:00:00.000Z',
    resolvedAt: null,
    resolvedBy: null,
    canDelete: true,
    ...over,
  })
  const list: CommentList = {
    site: { name: 'deck', url: 'https://deck.example.test/', currentVersionId: 'v2' },
    comments: [
      comment('t1', { path: '/docs/', versionId: 'v1', body: 'two\nlines' }),
      comment('t2', { resolvedAt: '2026-01-02T00:00:00.000Z' }),
      comment('r1', { parentId: 't1', author: { kind: 'guest', name: 'Pat' } }),
    ],
    can: { create: true, resolve: true, deleteAny: true },
  }

  it('lists open threads with their replies; resolved ones on request', () => {
    expect(describeComments(list)).toBe(
      [
        '1 open thread on deck (1 resolved not shown)',
        '- [t1] /docs/, version v1 — a@example.test, 2026-01-01T00:00:00.000Z:',
        '  two',
        '  lines',
        '  - [r1] Pat (guest), 2026-01-01T00:00:00.000Z: body r1',
        ADDRESS_COMMENTS,
      ].join('\n')
    )
    expect(
      describeComments(list, { includeResolved: true, reviewUrl: 'https://x/review/deck' })
    ).toMatch(
      /^2 threads on deck\. Review page: https:\/\/x\/review\/deck\n[\s\S]*- \[t2\] RESOLVED \/, current version/
    )
  })
})
