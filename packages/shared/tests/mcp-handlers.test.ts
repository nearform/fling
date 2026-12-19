import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Comment } from '../src/comments.ts'
import { CORE_CAPABILITIES, type InstanceMetadata } from '../src/instance.ts'
import {
  describeError,
  GATES,
  gateRefusal,
  type McpContext,
  type McpOperations,
  mcpHandlers,
  needsListing,
  OperationError,
  runTool,
  ToolError,
  toolOffered,
  withOperationErrors,
} from '../src/mcp/index.ts'
import { PATHS_LIMIT_NOTE } from '../src/mcp-tools.ts'

const instance = (capabilities: Record<string, boolean> = {}): InstanceMetadata => ({
  version: 1,
  name: 'Acme Fling',
  appOrigin: 'https://fling.example.test',
  sitesDomain: 'sites.example.test',
  siteScheme: 'https',
  auth: { kind: 'dev', displayName: 'Dev login', emailDomains: ['example.test'] },
  brand: { colors: {} },
  capabilities: { ...CORE_CAPABILITIES, comments: true, forms: true, ...capabilities },
  installCommand: 'npm install -g fling',
})

/** Operations that fail unless a test gives them. */
function fakeOps(given: Partial<McpOperations> = {}): McpOperations {
  return new Proxy(given as McpOperations, {
    get: (target, key: string) =>
      key in target
        ? target[key as keyof McpOperations]
        : () => Promise.reject(new Error(`unexpected operation ${key}`)),
  })
}

const ctx = (over: Partial<McpContext> = {}): McpContext => {
  const meta = over.instance === undefined ? instance() : over.instance
  return {
    instance: meta,
    server: 'https://fling.example.test',
    where: '',
    local: false,
    instanceWith: async () => meta,
    ...over,
  }
}

const site = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  url: `https://${name}.sites.example.test/`,
  visibility: 'private' as const,
  spa: false,
  archived: false,
  currentVersionId: 'v1',
  shareUrl: null,
  restricted: false,
  audienceSize: 0,
  audienceGroups: 0,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
  ...over,
})

const comment = (id: string, over: Partial<Comment> = {}): Comment =>
  ({
    id,
    parentId: null,
    path: '/',
    body: 'hi',
    author: 'bob@example.test',
    createdAt: '2026-11-01T00:00:00Z',
    resolvedAt: null,
    ...over,
  }) as Comment

describe('shared MCP handlers', () => {
  it('fling_list says each site on a line, and pages with a cursor', async () => {
    const ops = fakeOps({
      listSites: async () => ({ sites: [site('alpha'), site('beta')], cursor: 'next' }),
    })
    const out = await runTool('list', { limit: 2 }, ops, ctx())
    expect(out.summary).toMatch(/^2 site\(s\) on this page:\n- alpha: https:\/\/alpha/)
    expect(out.summary).toContain('cursor: next')
    expect(out.data).toMatchObject({ cursor: 'next' })
  })

  it('fling_list lists only what is shared for a guest, and refuses `shared` without audiences', async () => {
    const listShared = vi.fn(async () => ({ sites: [], cursor: null }))
    const out = await runTool('list', {}, fakeOps({ listShared }), ctx({ sharedOnly: true }))
    expect(out.summary).toBe('No sites have been shared with you.')
    await expect(
      runTool(
        'list',
        { shared: true },
        fakeOps({ listShared }),
        ctx({ instance: instance({ audiences: false }), where: ' (fling.example.test)' })
      )
    ).rejects.toThrow(
      "Acme Fling (fling.example.test) can't limit a site to listed people, so nothing is shared"
    )
  })

  it('fling_info with `path` checks the folder and the Paths capability first', async () => {
    const ops = fakeOps()
    await expect(runTool('info', { name: 's', path: '../x' }, ops, ctx())).rejects.toThrow(
      '"../x" is not a Path'
    )
    await expect(
      runTool(
        'info',
        { name: 's', path: 'PAY-1' },
        ops,
        ctx({ instance: instance({ paths: false }) })
      )
    ).rejects.toThrow('Acme Fling has no Paths')
  })

  it('fling_share waits for the edge only for a new link, and says when it is not there yet', async () => {
    const shareUrl = 'https://s--abc.sites.example.test/'
    const edgeReady = vi.fn(async () => false)
    const created = await runTool(
      'share',
      { name: 's' },
      fakeOps({
        share: async () => ({ action: 'created', shareUrl, served: ['index.html'] }),
        edgeReady,
      }),
      ctx()
    )
    expect(created.summary).toContain('Share link (created) for s')
    expect(created.summary).toContain(`Not reachable yet at ${shareUrl}`)
    expect(created.data).toEqual({ action: 'created', shareUrl, ready: false })
    expect(edgeReady).toHaveBeenCalledWith(shareUrl, ['index.html'])
    const existing = await runTool(
      'share',
      { name: 's' },
      fakeOps({ share: async () => ({ action: 'existing', shareUrl, served: null }) }),
      ctx()
    )
    expect(existing.data).toEqual({ action: 'existing', shareUrl })
    await expect(
      runTool('share', { name: 's', refresh: true, revoke: true }, fakeOps(), ctx())
    ).rejects.toThrow('Use either refresh or revoke, not both')
  })

  it('fling_set_audience edits the audience it read, and asks for a change', async () => {
    await expect(runTool('setAudience', { name: 's' }, fakeOps(), ctx())).rejects.toThrow(
      'Pass `add`, `remove`'
    )
    const updateSite = vi.fn(async () => site('s', { access: 'people' }))
    await runTool(
      'setAudience',
      { name: 's', add: ['carol@example.test'] },
      fakeOps({
        siteDetail: async () =>
          ({
            ...site('s'),
            versions: [],
            audience: { emails: [{ email: 'bob@example.test' }], groups: [] },
          }) as never,
        updateSite,
      }),
      ctx()
    )
    const [, patch] = updateSite.mock.calls[0] as unknown as [string, { audience: unknown }]
    expect(JSON.stringify(patch.audience)).toContain('carol@example.test')
    expect(JSON.stringify(patch.audience)).toContain('bob@example.test')
  })

  it('fling_set_owners and fling_set_access are refused by a Fling without them', async () => {
    const old = ctx({ instance: instance({ siteRoles: false, accessLevels: false }) })
    await expect(
      runTool('setOwners', { name: 's', add: ['a@example.test'] }, fakeOps(), old)
    ).rejects.toThrow('Acme Fling has no site owners and publishers yet')
    await expect(
      runTool('setAccess', { name: 's', access: 'public' }, fakeOps(), old)
    ).rejects.toThrow('has no access levels yet')
  })

  it('fling_delete says whether an admin can recover the site', async () => {
    const out = await runTool(
      'delete',
      { name: 's', confirm: true },
      fakeOps({ deleteSite: async () => ({ recoverable: true }) }),
      ctx()
    )
    expect(out.summary).toBe('Deleted s. An admin can recover it. The name is free again.')
    expect(out.data).toEqual({ name: 's', deleted: true, recoverable: true })
  })

  it('fling_rollback says a site server refusal as what to do next', async () => {
    const ops = fakeOps({
      rollback: async () => {
        throw new OperationError(409, 'public_server', 'The site is public.')
      },
    })
    await expect(
      runTool('rollback', { name: 's', versionId: 'v1' }, ops, ctx())
    ).rejects.toBeInstanceOf(ToolError)
  })

  it('fling_rollback says the site serves the version, or that an archived one is not served', async () => {
    const rolledBack = (archived: boolean) =>
      runTool(
        'rollback',
        { name: 's', versionId: 'v1' },
        fakeOps({ rollback: async () => site('s', { archived }) }),
        ctx()
      )
    expect((await rolledBack(false)).summary).toBe(
      's now serves version v1: https://s.sites.example.test/'
    )
    expect((await rolledBack(true)).summary).toBe(
      "s's current version is now v1, but s is archived: it is not served until one of its owners unarchives it"
    )
  })

  it('fling_rollback with a path says whether the Path is served', async () => {
    const rolledBack = (pathArchived: boolean, siteArchived: boolean) =>
      runTool(
        'rollback',
        { name: 's', versionId: 'v1', path: 'PAY-1' },
        fakeOps({
          rollbackPath: async () => ({
            folder: 'PAY-1',
            title: '',
            url: 'https://s.sites.example.test/PAY-1/',
            currentVersionId: 'v1',
            archived: pathArchived,
            canPublish: true,
            createdAt: '2026-11-01T00:00:00Z',
            updatedAt: '2026-11-01T00:00:00Z',
          }),
          siteDetail: async () => ({ ...site('s', { archived: siteArchived }), versions: [] }),
        }),
        ctx({ instance: instance({ paths: true }) })
      )
    expect((await rolledBack(false, false)).summary).toBe(
      '/PAY-1/ of s now serves version v1: https://s.sites.example.test/PAY-1/ (the rest of the site untouched)'
    )
    expect((await rolledBack(true, false)).summary).toBe(
      "/PAY-1/ of s's current version is now v1, but the Path is archived: it is not served until one of its owners unarchives it"
    )
    expect((await rolledBack(false, true)).summary).toBe(
      "/PAY-1/ of s's current version is now v1, but s is archived: the Path is not served until one of the site's owners unarchives it"
    )
  })

  it('fling_comments_list leaves resolved threads out of the data, with the review page', async () => {
    const comments = [
      comment('c1'),
      comment('c2', { resolvedAt: '2026-11-02T00:00:00Z' }),
      comment('c3', { parentId: 'c2' }),
    ]
    const ops = fakeOps({
      listComments: async () => ({ site: { name: 's' }, comments }) as never,
    })
    const out = await runTool('commentsList', { name: 's' }, ops, ctx())
    expect(((out.data ?? {}).comments as Comment[]).map(c => c.id)).toEqual(['c1'])
    expect(out.data?.reviewUrl).toBe('https://fling.example.test/review/s')
    const all = await runTool('commentsList', { name: 's', includeResolved: true }, ops, ctx())
    expect(all.data?.comments).toHaveLength(3)
  })

  it('fling_comment_add returns the review page in its data', async () => {
    const out = await runTool(
      'commentAdd',
      { name: 's', body: 'Nice' },
      fakeOps({ addComment: async () => comment('c9') }),
      ctx()
    )
    expect(out.summary).toContain('Comment added on s (/, id c9)')
    expect(out.data).toMatchObject({ id: 'c9', reviewUrl: 'https://fling.example.test/review/s' })
  })

  it('the comment tools are refused, and not offered, where comments are off', async () => {
    const off = instance({ comments: false })
    expect(toolOffered('commentAdd', off)).toBe(false)
    expect(toolOffered('commentAdd', instance())).toBe(true)
    expect(toolOffered('setAccess', off)).toBe(true)
    await expect(
      runTool(
        'commentAdd',
        { name: 's', body: 'x' },
        fakeOps(),
        ctx({ instance: off, where: ' (fling.example.test)' })
      )
    ).rejects.toThrow('Acme Fling (fling.example.test) has comments turned off')
  })

  it('the suggestion tools need suggested edits, set the level and list in words', async () => {
    const on = instance({ suggestEdits: true })
    expect(toolOffered('suggestionsList', instance({ suggestEdits: false }))).toBe(false)
    expect(toolOffered('setSuggestions', on)).toBe(true)
    const updateSite = vi.fn(async (_name: string, _patch: object) => ({
      ...site('s'),
      suggest: {
        level: 'people' as const,
        emails: [{ email: 'b@example.test', known: true }],
        groups: [],
      },
    }))
    const set = await runTool(
      'setSuggestions',
      { name: 's', level: 'people', emails: ['b@example.test'] },
      fakeOps({ updateSite }),
      ctx({ instance: on })
    )
    expect(updateSite).toHaveBeenCalledWith('s', {
      suggest: { level: 'people', emails: ['b@example.test'], groups: [] },
    })
    expect(set.summary).toBe('s: The owners, the publishers, 1 person can suggest edits.')
    const suggestion = {
      id: 'g1',
      file: 'index.html',
      path: '/',
      chain: [['p', 1]] as [string, number][],
      blockKey: 'p:1',
      kind: 'inner' as const,
      table: false,
      beforeHash: 'h',
      after: 'Hi',
      beforeText: 'Hello',
      afterText: 'Hi',
      by: 'ana@example.test',
      byName: 'Ana',
      at: '2026-12-19T00:00:00Z',
      canDrop: false,
      canDecide: true,
    }
    const listSuggestions = async () => ({
      site: { name: 's', url: 'https://s.sites.example.test/' },
      versionId: 'v1',
      targets: [{ versionId: 'v1' }],
      can: { suggest: true, take: true },
      suggestions: [
        { ...suggestion, status: 'open' as const },
        { ...suggestion, id: 'g2', status: 'stale' as const },
      ],
    })
    const listed = await runTool(
      'suggestionsList',
      { name: 's' },
      fakeOps({ listSuggestions }),
      ctx({ instance: on })
    )
    expect(listed.summary).toContain('2 suggestions waiting on s (1 stale')
    expect(listed.summary).toContain('- g1 [open] / by Ana <ana@example.test>: "Hello" → "Hi"')
    expect(listed.data).toMatchObject({ reviewUrl: 'https://fling.example.test/review/s' })
    const deleteSuggestion = vi.fn(async () => {})
    const rejected = await runTool(
      'suggestionReject',
      { name: 's', id: 'g1' },
      fakeOps({ listSuggestions, deleteSuggestion }),
      ctx({ instance: on })
    )
    expect(deleteSuggestion).toHaveBeenCalledWith('s', 'g1')
    expect(rejected.data).toMatchObject({ status: 'rejected' })
  })

  it('a Fling whose metadata can not be had is asked anyway, unless the gate refuses that', async () => {
    expect(gateRefusal(GATES.comments, null)).toBeUndefined()
    expect(gateRefusal(GATES.pull, null, ' (x.test)')).toBe(
      "This Fling (x.test) can't pull sites or publish on a pulled version yet"
    )
    await expect(
      runTool('readFiles', { name: 's' }, fakeOps(), ctx({ instance: null }))
    ).rejects.toThrow("can't pull sites")
  })

  it('templates and checks need no Fling, and say where a local folder takes them', async () => {
    const remote = await runTool('formsTemplate', { template: 'labels' }, fakeOps(), ctx())
    const local = await runTool(
      'formsTemplate',
      { template: 'labels' },
      fakeOps(),
      ctx({ local: true, instance: null })
    )
    expect(remote.summary).not.toContain('save it as')
    expect(local.summary).toContain('save it as fling.forms.json')
    expect(mcpHandlers.formsTemplate.offline).toBe(true)
    expect(mcpHandlers.formsTemplate.dataInText).toBe('included')
  })

  it('fling_forms without a config hints at adding one', async () => {
    const out = await runTool(
      'forms',
      { name: 's' },
      fakeOps({ siteForms: async () => ({ config: null, forms: [] }) as never }),
      ctx()
    )
    expect(out.summary).toMatch(/^s has no forms on its live version\./)
  })

  it('fling_notifications_set and fling_group_members ask for a change', async () => {
    await expect(runTool('notificationsSet', {}, fakeOps(), ctx())).rejects.toThrow(
      'Pass `muted` or `cells`'
    )
    await expect(runTool('groupMembers', { slug: 'g' }, fakeOps(), ctx())).rejects.toThrow(
      'Pass `add` or `remove`'
    )
  })

  it('a publish without a home page asks the same question on every publishing tool', () => {
    const pages = Array.from({ length: 22 }, (_, i) => `p${i}.html`)
    const out = needsListing({ name: 's', htmlPages: pages, retryWith: 'fling_deploy' })
    expect(out.summary).toContain("no index.html at the root, so s's URL would 404")
    expect(out.summary).toContain('(+2 more)')
    expect(out.summary).toContain('call fling_deploy again')
    expect(out.data).toMatchObject({ status: 'needs_decision', reason: 'no_index_html' })
    expect(
      needsListing({ name: 's', htmlPages: ['a.html'], retryWith: 'x', folder: 'F' }).summary
    ).toContain('in /F/')
  })
})

describe('MCP tool errors', () => {
  const unexpected = () => 'unexpected'

  it('says refusals as they are, the Fling’s with their code', () => {
    expect(describeError(new ToolError('Pass `add`'), { unexpected })).toBe('Pass `add`')
    expect(describeError(new OperationError(404, 'not_found', 'No site x'), { unexpected })).toBe(
      'No site x'
    )
    expect(describeError(new OperationError(403, 'forbidden', 'Owners only'), { unexpected })).toBe(
      'Owners only (forbidden)'
    )
  })

  it('names free alternatives for a taken name, and the Paths limit’s way out', () => {
    expect(
      describeError(
        new OperationError(409, 'name_taken', 'Taken. Try x-2', { suggestions: ['x-2', 'x-3'] }),
        { unexpected }
      )
    ).toBe(
      'Not published: Taken. Free alternatives: x-2, x-3. Ask the user which name to use (one of these or their own), then call again with that `name`.'
    )
    const limit = describeError(
      new OperationError(413, 'too_large', 'Too many Paths', { pathsPerSite: 20 }),
      { unexpected }
    )
    expect(limit).toContain(PATHS_LIMIT_NOTE)
  })

  it('says a bad input with its issues, and leaves anything else to the server', () => {
    const bad = z.object({ name: z.string() }).safeParse({})
    expect(describeError(bad.error, { unexpected })).toMatch(/^name: .* \(validation_failed\)$/)
    expect(describeError(new Error('boom'), { unexpected })).toBe('unexpected')
  })

  it('withOperationErrors turns an adapter’s refusals into OperationErrors', async () => {
    class Refusal extends Error {
      code = 'forbidden'
    }
    const ops = withOperationErrors(
      {
        go: async () => {
          throw new Refusal('no')
        },
      },
      err => (err instanceof Refusal ? new OperationError(403, err.code, err.message) : undefined)
    )
    await expect(ops.go()).rejects.toBeInstanceOf(OperationError)
  })
})
