import type { Comment, CommentAnchor, CommentList, CommentThread } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import {
  agentPrompt,
  clampPanelWidth,
  composerFormId,
  editedAt,
  frameUrl,
  groupByPage,
  insertMention,
  insertPerson,
  involves,
  linkHost,
  listedIds,
  mentionAt,
  mentionName,
  mentions,
  mentionsToCheck,
  mentionsToEmails,
  mentionsToNames,
  nearestSnap,
  openCountsByPath,
  openThreadCount,
  panelChoice,
  panelOpen,
  panelWidthBounds,
  pinNumbers,
  pinsFor,
  reactionTitle,
  reviewHref,
  reviewPath,
  reviewTarget,
  sortThreads,
  stepSnap,
  stepThread,
  suggestPeople,
  type ThreadStatus,
  targetString,
  threadLink,
  threadMatches,
  threadSort,
  unreadIds,
  unreadThreadCount,
  visibleThreads,
  withPinAt,
  withReaction,
} from '../src/lib/review'

describe('review helpers', () => {
  it('links to a review page, with the page path when it is not the home page', () => {
    expect(reviewHref('deck')).toBe('/review/deck')
    expect(reviewHref('deck', '/')).toBe('/review/deck')
    expect(reviewHref('deck', '/docs/')).toBe('/review/deck?path=%2Fdocs%2F')
  })

  it('reads the page path from the URL, normalized; junk is the home page', () => {
    expect(reviewPath(null)).toBe('/')
    expect(reviewPath('docs/index.html')).toBe('/docs/')
    expect(reviewPath('/a b')).toBe('/')
  })

  it('loads a page of the site in the frame', () => {
    const site = 'https://deck.sites.example.test/'
    expect(frameUrl(site, '/')).toBe(site)
    expect(frameUrl(site, '/docs/a.html')).toBe(`${site}docs/a.html`)
    expect(frameUrl('http://deck.fling.lvh.me:47102/', '/x/')).toBe(
      'http://deck.fling.lvh.me:47102/x/'
    )
  })

  it('reads the page and its hash route from ?path=', () => {
    expect(reviewTarget(null)).toEqual({ path: '/', hash: '' })
    expect(reviewTarget('/app/index.html#/settings?tab=2')).toEqual({
      path: '/app/',
      hash: '#/settings?tab=2',
    })
    expect(reviewTarget('/docs/#')).toEqual({ path: '/docs/', hash: '' })
    expect(targetString(reviewTarget('/a/#x'))).toBe('/a/#x')
  })

  const thread = (
    id: string,
    path: string,
    resolved = false,
    anchor: Comment['anchor'] = null
  ): CommentThread => ({
    comment: {
      id,
      parentId: null,
      path,
      versionId: null,
      anchor,
      body: id,
      author: { kind: 'user', email: 'a@example.test' },
      createdAt: '2026-01-01T00:00:00.000Z',
      resolvedAt: resolved ? '2026-01-02T00:00:00.000Z' : null,
      resolvedBy: null,
      canDelete: false,
    } satisfies Comment,
    replies: [],
  })

  it("shows one page's threads or every page's, resolved ones on request", () => {
    const threads = [thread('a', '/'), thread('b', '/docs/'), thread('c', '/', true)]
    const ids = (ts: CommentThread[]) => ts.map(t => t.comment.id)
    const shown = (path: string | null, status: ThreadStatus) =>
      ids(visibleThreads(threads, { path, filter: { status, mine: null } }))
    expect(shown('/', 'open')).toEqual(['a'])
    expect(shown('/', 'all')).toEqual(['a', 'c'])
    expect(shown('/', 'resolved')).toEqual(['c'])
    expect(shown(null, 'open')).toEqual(['a', 'b'])
    expect([...openCountsByPath(threads)]).toEqual([
      ['/', 1],
      ['/docs/', 1],
    ])
  })

  it("pins the threads on the frame's page and hash route, numbered among the pinned threads", () => {
    const threads = [
      thread('a', '/', false, { x: 1, y: 2 }),
      thread('b', '/', false, { x: 3, y: 4, hash: '#/x' }),
      thread('c', '/', true, { x: 5, y: 6 }),
      thread('d', '/docs/', false, { x: 7, y: 8 }),
      thread('e', '/'),
    ]
    const at = (path: string, hash: string, showResolved = false) =>
      pinsFor(
        threads,
        { path, hash },
        { filter: { status: showResolved ? 'all' : 'open', mine: null }, selectedId: 'c' }
      ).map(p => [p.id, p.n, p.selected, p.resolved])
    expect(at('/', '')).toEqual([['a', 1, false, false]])
    expect(at('/', '', true)).toEqual([
      ['a', 1, false, false],
      ['c', 3, true, true],
    ])
    expect(at('/', '#/x')).toEqual([['b', 2, false, false]])
    expect(at('/docs/', '')).toEqual([['d', 4, false, false]])
  })

  it('lets the reviewer adjust only the selected pin of their own thread, never quoted text', () => {
    const mine = (t: CommentThread): CommentThread => ({
      ...t,
      comment: { ...t.comment, canEdit: true },
    })
    const threads = [
      mine(thread('a', '/', false, { x: 1, y: 2, docW: 10, docH: 10 })),
      thread('b', '/', false, { x: 3, y: 4 }),
      mine(thread('c', '/', false, { x: 5, y: 6, quote: 'Hello' })),
    ]
    const adjustable = (selectedId: string, adjust?: boolean) =>
      pinsFor(
        threads,
        { path: '/', hash: '' },
        {
          filter: { status: 'open', mine: null },
          selectedId,
          adjust,
        }
      )
        .filter(p => p.adjustable)
        .map(p => p.id)
    expect(adjustable('a')).toEqual(['a'])
    expect(adjustable('a', false)).toEqual([])
    expect(adjustable('b')).toEqual([])
    expect(adjustable('c')).toEqual([])
  })

  it('moves a pin in the list before the server answers', () => {
    const list = {
      site: { name: 's', url: 'https://s.example.test/', currentVersionId: null },
      comments: [thread('a', '/', false, { x: 1, y: 2 }).comment],
      can: { create: true, resolve: true, deleteAny: false },
    }
    expect(withPinAt(list, 'a', { x: 9, y: 9 }).comments[0]?.anchor).toEqual({ x: 9, y: 9 })
    expect(list.comments[0]?.anchor).toEqual({ x: 1, y: 2 })
  })

  it('names where a stopped link goes by its host', () => {
    expect(linkHost('https://example.com/a?b')).toBe('example.com')
    expect(linkHost('http://fling.lvh.me:47100/')).toBe('fling.lvh.me:47100')
    expect(linkHost('not a url')).toBe('not a url')
  })

  it('counts the open threads on every page', () => {
    expect(openThreadCount([])).toBe(0)
    expect(openThreadCount([thread('a', '/'), thread('b', '/docs/'), thread('c', '/', true)])).toBe(
      2
    )
  })

  it('reads a stored panel choice; anything else is auto', () => {
    expect(panelChoice('open')).toBe('open')
    expect(panelChoice('closed')).toBe('closed')
    expect(panelChoice(null)).toBe('auto')
    expect(panelChoice('true')).toBe('auto')
  })

  it('shows the panel beside a wide frame and hides the sheet until asked', () => {
    const open = (choice: 'open' | 'closed' | 'auto', sheet: boolean, revealed = false) =>
      panelOpen({ choice, sheet, revealed })
    expect(open('auto', false)).toBe(true)
    expect(open('auto', true)).toBe(false)
    expect(open('closed', false)).toBe(false)
    expect(open('open', true)).toBe(true)
    // A thread link or a pin opens it, whatever was chosen.
    expect(open('closed', false, true)).toBe(true)
    expect(open('auto', true, true)).toBe(true)
  })
})

describe('composerFormId', () => {
  const formIds = ['issue', 'praise']
  it('uses the type picked in this composer', () => {
    expect(composerFormId({ picked: 'praise', remembered: 'issue', inUse: false, formIds })).toBe(
      'praise'
    )
    expect(composerFormId({ picked: '', remembered: 'issue', inUse: true, formIds })).toBe('')
  })
  it('falls back to the type last picked on the site once the composer is in use', () => {
    expect(composerFormId({ picked: null, remembered: 'issue', inUse: true, formIds })).toBe(
      'issue'
    )
    expect(composerFormId({ picked: null, remembered: 'issue', inUse: false, formIds })).toBe('')
  })
  it('writes a plain comment when the remembered form does not apply to this page', () => {
    expect(composerFormId({ picked: null, remembered: 'gone', inUse: true, formIds })).toBe('')
  })
})

describe('the comments panel', () => {
  const comment = (id: string, over: Partial<Comment> = {}): Comment => ({
    id,
    parentId: null,
    path: '/',
    versionId: null,
    anchor: null,
    body: id,
    author: { kind: 'user', email: 'ana@example.test' },
    createdAt: '2026-01-01T00:00:00.000Z',
    resolvedAt: null,
    resolvedBy: null,
    canDelete: false,
    ...over,
  })
  const thread = (c: Comment, replies: Comment[] = []): CommentThread => ({ comment: c, replies })
  const pinAt = (docY: number): CommentAnchor => ({ x: 10, y: 10, docY })
  const ids = (ts: CommentThread[]) => ts.map(t => t.comment.id)

  it('a reaction shows at once: added in REACTIONS order, counted, taken back to nothing', () => {
    const me = 'me@example.test'
    const list = (c: Comment): CommentList => ({
      site: { name: 's', url: 'https://s.test/', currentVersionId: null },
      comments: [c, comment('other')],
      can: { create: true, resolve: true, deleteAny: false },
    })
    const start = list(
      comment('a', { reactions: [{ emoji: '👀', count: 1, mine: false, by: ['bo@example.test'] }] })
    )
    const liked = withReaction(start, 'a', '👍', me, true)
    expect(liked.comments[0]?.reactions).toEqual([
      { emoji: '👍', count: 1, mine: true, by: [me] },
      { emoji: '👀', count: 1, mine: false, by: ['bo@example.test'] },
    ])
    expect(liked.comments[1]).toEqual(start.comments[1])
    const both = withReaction(liked, 'a', '👀', me, true)
    expect(both.comments[0]?.reactions?.[1]).toEqual({
      emoji: '👀',
      count: 2,
      mine: true,
      by: ['bo@example.test', me],
    })
    // Adding again changes nothing; taking back the last one leaves no pill.
    expect(withReaction(both, 'a', '👀', me, true)).toEqual(both)
    const back = withReaction(both, 'a', '👍', me, false)
    expect(back.comments[0]?.reactions?.map(r => r.emoji)).toEqual(['👀'])
    expect(withReaction(list(comment('b')), 'b', '🎉', me, false).comments[0]?.reactions).toEqual(
      []
    )
  })

  it('a reaction says who: you first, then the others', () => {
    const r = (mine: boolean, by: string[]) => ({ emoji: '👍', count: by.length, mine, by })
    expect(reactionTitle(r(true, ['me@x.test']), 'me@x.test')).toBe('You reacted with 👍')
    expect(reactionTitle(r(false, ['a@x.test']), 'me@x.test')).toBe('a@x.test reacted with 👍')
    expect(reactionTitle(r(true, ['a@x.test', 'me@x.test', 'b@x.test']), 'ME@x.test')).toBe(
      'You, a@x.test and b@x.test reacted with 👍'
    )
  })

  it('a comment is edited when its text changed; a response answered again is not', () => {
    const at = '2026-01-02T00:00:00.000Z'
    expect(editedAt(comment('a'))).toBeNull()
    expect(editedAt(comment('a', { updatedAt: at }))).toBe(at)
    const response = { formId: 'decision', data: { verdict: 'pass' }, versionId: null }
    expect(editedAt(comment('r', { updatedAt: at, response }))).toBeNull()
  })

  it('numbers only pinned threads, oldest first; page notes have no number', () => {
    const numbers = pinNumbers([
      thread(comment('a', { anchor: pinAt(5) })),
      thread(comment('note')),
      thread(comment('b', { path: '/docs/', anchor: pinAt(1) })),
    ])
    expect(numbers.get('a')).toBe(1)
    expect(numbers.get('b')).toBe(2)
    expect(numbers.has('note')).toBe(false)
  })

  it('keeps "Only mine" to threads the reviewer started or replied in', () => {
    const mine = thread(comment('a', { author: { kind: 'user', email: 'me@example.test' } }))
    const repliedIn = thread(comment('b'), [
      comment('r', { parentId: 'b', author: { kind: 'user', email: 'me@example.test' } }),
    ])
    const others = thread(comment('c'))
    expect(involves(repliedIn, 'me@example.test')).toBe(true)
    const filter = { status: 'all' as const, mine: 'me@example.test' }
    expect(
      [mine, repliedIn, others].filter(t => threadMatches(t, filter)).map(t => t.comment.id)
    ).toEqual(['a', 'b'])
  })

  it('keeps "Mentions me" to threads whose comment or a reply mentions the reviewer', () => {
    const named = thread(comment('a', { body: 'Ask @Me@Example.test' }))
    const inReply = thread(comment('b'), [
      comment('r', { parentId: 'b', body: '@me@example.test thoughts?' }),
    ])
    const bare = thread(comment('c', { body: 'me@example.test wrote this' }))
    expect(mentions(inReply, 'me@example.test')).toBe(true)
    const filter = { status: 'all' as const, mine: null, mentions: 'me@example.test' }
    expect(
      [named, inReply, bare].filter(t => threadMatches(t, filter)).map(t => t.comment.id)
    ).toEqual(['a', 'b'])
  })

  it('finds the mention being typed at the caret', () => {
    expect(mentionAt('Hi @an', 6)).toEqual({ start: 3, query: 'an' })
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' })
    expect(mentionAt('(@ana@exa', 9)).toEqual({ start: 1, query: 'ana@exa' })
    expect(mentionAt('mail ana@x', 10)).toBeNull()
    expect(mentionAt('@ana now', 8)).toBeNull()
  })

  it('puts the chosen address in place of what was typed, with a space after', () => {
    expect(insertMention('Hi @an', 3, 6, 'ana@example.test')).toEqual({
      text: 'Hi @ana@example.test ',
      caret: 21,
    })
    // The rest of the word goes; the text after it stays.
    expect(insertMention('Hi @anx please', 3, 6, 'ana@example.test')).toEqual({
      text: 'Hi @ana@example.test please',
      caret: 21,
    })
  })

  it('shows a mention by profile name, else the address before the @', () => {
    expect(mentionName('ana@example.test', 'Ana Silva')).toBe('Ana Silva')
    expect(mentionName('ana@example.test', null)).toBe('ana')
    expect(mentionName('ana@example.test', '  Ana\n Silva ')).toBe('Ana Silva')
    expect(mentionName('ana@example.test', 'ana@elsewhere.test')).toBe('ana')
  })

  it('asks about the reach of mentions only for people neither named nor the reader', () => {
    const comments = [
      comment('a', { body: 'Hi @ben@example.test and @eve@example.test' }),
      comment('b', { body: '@me@example.test @ana@example.test @eve@example.test' }),
      comment('c', {
        body: '@zed@example.test',
        response: { formId: 'f', data: {}, versionId: null },
      }),
    ]
    expect(
      mentionsToCheck(comments, { 'ana@example.test': 'Ana Silva' }, 'Me@example.test')
    ).toEqual(['ben@example.test', 'eve@example.test'])
    expect(mentionsToCheck([], undefined, null)).toEqual([])
  })

  describe('mentions shown as names in a field', () => {
    const ANA = 'ana@example.test'
    const ANA2 = 'ana@elsewhere.test'
    const BEN = 'ben@example.test'

    it('puts a picked person in by name and sends their address', () => {
      const picked = insertPerson('Hi @an', 3, 6, { email: ANA, name: 'Ana Silva' }, new Map())
      expect(picked).toEqual({
        text: 'Hi @Ana Silva ',
        caret: 14,
        names: new Map([['Ana Silva', ANA]]),
      })
      expect(mentionsToEmails(`${picked.text}look.`, picked.names)).toBe(`Hi @${ANA} look.`)
    })

    it('round-trips a stored text through the field', () => {
      const body = `@${ANA} and @${BEN}: see this, @${ANA}.`
      const shown = mentionsToNames(body, { [ANA]: 'Ana Silva' })
      expect(shown.text).toBe('@Ana Silva and @ben: see this, @Ana Silva.')
      expect(mentionsToEmails(shown.text, shown.names)).toBe(body)
    })

    it('leaves a text with no mentions as it is', () => {
      const shown = mentionsToNames('Looks good, mail me at ana@example.test')
      expect(shown).toEqual({ text: 'Looks good, mail me at ana@example.test', names: new Map() })
      expect(mentionsToEmails(shown.text, new Map([['Ana', ANA]]))).toBe(shown.text)
    })

    it('keeps the address for a second person with the same name', () => {
      const shown = mentionsToNames(`@${ANA} @${ANA2}`)
      expect(shown.text).toBe(`@ana @${ANA2}`)
      expect(mentionsToEmails(shown.text, shown.names)).toBe(`@${ANA} @${ANA2}`)
      const again = insertPerson('@ana @', 5, 6, { email: ANA2, name: null }, shown.names)
      expect(again.text).toBe(`@ana @${ANA2} `)
      // Once the first is edited away, the name is free again.
      const freed = insertPerson('@', 0, 1, { email: ANA2, name: null }, shown.names)
      expect(freed.text).toBe('@ana ')
      expect(mentionsToEmails(freed.text, freed.names)).toBe(`@${ANA2} `)
    })

    it('tells a name from a longer one that starts with it', () => {
      const names = new Map([
        ['Ana', ANA],
        ['Ana Silva', ANA2],
      ])
      expect(mentionsToEmails('@Ana Silva, @Ana and @Anabel', names)).toBe(
        `@${ANA2}, @${ANA} and @Anabel`
      )
      expect(mentionsToEmails('@Ana.smith@x.test or ana@Ana', names)).toBe(
        '@Ana.smith@x.test or ana@Ana'
      )
    })

    it('sends an edited-away name as typed, and a typed address as it is', () => {
      const names = new Map([['Ana Silva', ANA]])
      expect(mentionsToEmails('@Ana Silv, thoughts?', names)).toBe('@Ana Silv, thoughts?')
      expect(mentionsToEmails(`@${BEN} too`, names)).toBe(`@${BEN} too`)
    })

    it('keeps the address when the text already reads that name', () => {
      const shown = mentionsToNames(`@ana is not @${ANA}`)
      expect(shown.text).toBe(`@ana is not @${ANA}`)
      expect(mentionsToEmails(shown.text, shown.names)).toBe(`@ana is not @${ANA}`)
    })
  })

  it('suggests people by the start of their address or name, then anywhere, never me', () => {
    const people = [
      { email: 'bob@example.test', name: 'Bob Anders' },
      { email: 'ana@example.test', name: null },
      { email: 'me@example.test', name: 'Me' },
      { email: 'zoe@example.test', name: 'Zoe' },
      { email: 'jo.ana@example.test', name: null },
    ]
    const emails = (q: string) => suggestPeople(people, q, 'me@example.test').map(p => p.email)
    expect(emails('an')).toEqual(['bob@example.test', 'ana@example.test', 'jo.ana@example.test'])
    expect(emails('')).toHaveLength(4)
    expect(emails('nobody')).toEqual([])
  })

  it('sorts by page order (notes first, then down the page), newest, or unread first', () => {
    const low = thread(comment('low', { anchor: pinAt(900), createdAt: '2026-01-03T00:00:00Z' }))
    const high = thread(comment('high', { anchor: pinAt(10), createdAt: '2026-01-01T00:00:00Z' }))
    const note = thread(comment('note', { createdAt: '2026-01-02T00:00:00Z' }), [
      comment('r', { parentId: 'note', createdAt: '2026-01-05T00:00:00Z' }),
    ])
    const threads = [low, high, note]
    expect(ids(sortThreads(threads, 'page'))).toEqual(['note', 'high', 'low'])
    expect(ids(sortThreads(threads, 'newest'))).toEqual(['note', 'low', 'high'])
    expect(ids(sortThreads(threads, 'unread', new Set(['high'])))).toEqual(['high', 'note', 'low'])
  })

  it('reads a stored order; anything else is page order', () => {
    expect(threadSort('newest')).toBe('newest')
    expect(threadSort('unread')).toBe('unread')
    expect(threadSort(null)).toBe('page')
    expect(threadSort('oldest')).toBe('page')
  })

  it('groups threads by page, notes before pins, with each page open count', () => {
    const threads = [
      thread(comment('p1', { path: '/docs/', anchor: pinAt(1) })),
      thread(comment('n1', { path: '/docs/' })),
      thread(comment('p2', { anchor: pinAt(1) })),
      thread(comment('done', { path: '/docs/', resolvedAt: '2026-01-02T00:00:00Z' })),
    ]
    const shown = threads.slice(0, 3)
    const groups = groupByPage(shown, threads)
    expect(groups.map(g => [g.path, ids(g.notes), ids(g.pinned), g.open])).toEqual([
      ['/', [], ['p2'], 1],
      ['/docs/', ['n1'], ['p1'], 2],
    ])
    expect(listedIds(groups)).toEqual(['p2', 'n1', 'p1'])
  })

  it('steps through the listed threads with J and K, staying put at the ends', () => {
    const list = ['a', 'b', 'c']
    expect(stepThread(list, null, 1)).toBe('a')
    expect(stepThread(list, null, -1)).toBe('c')
    expect(stepThread(list, 'a', 1)).toBe('b')
    expect(stepThread(list, 'c', 1)).toBe('c')
    expect(stepThread(list, 'a', -1)).toBe('a')
    expect(stepThread(list, 'gone', 1)).toBe('a')
    expect(stepThread([], null, 1)).toBeNull()
  })

  it('marks what others wrote since the last visit, less the threads read since', () => {
    const me = 'me@example.test'
    const threads = [
      thread(comment('old', { createdAt: '2026-01-01T00:00:00Z' }), [
        comment('new-reply', { parentId: 'old', createdAt: '2026-01-03T00:00:00Z' }),
        comment('my-reply', {
          parentId: 'old',
          createdAt: '2026-01-03T00:00:00Z',
          author: { kind: 'user', email: me },
        }),
      ]),
      thread(comment('new', { createdAt: '2026-01-04T00:00:00Z' })),
      thread(comment('read', { createdAt: '2026-01-04T00:00:00Z' })),
    ]
    const seenAt = '2026-01-02T00:00:00Z'
    const unread = unreadIds(threads, { seenAt, me, read: new Set(['read']) })
    expect([...unread].sort()).toEqual(['new', 'new-reply'])
    expect(unreadThreadCount(threads, unread)).toBe(2)
    // A first visit marks nothing.
    expect(unreadIds(threads, { seenAt: null, me }).size).toBe(0)
  })

  it('keeps the side panel between 18rem and what leaves the frame 55% of the body', () => {
    expect(panelWidthBounds(2000)).toEqual({ min: 288, max: 900 })
    expect(clampPanelWidth(100, 2000)).toBe(288)
    expect(clampPanelWidth(2000, 2000)).toBe(900)
    expect(clampPanelWidth(400, 2000)).toBe(400)
    expect(clampPanelWidth(Number.NaN, 2000)).toBe(352)
    // Too narrow a body for the range: the minimum wins.
    expect(clampPanelWidth(400, 500)).toBe(288)
  })

  it('snaps the sheet to the nearest height and steps between them', () => {
    expect(nearestSnap(0.1)).toBe('peek')
    expect(nearestSnap(0.5)).toBe('half')
    expect(nearestSnap(1)).toBe('full')
    expect(stepSnap('peek', 1)).toBe('half')
    expect(stepSnap('full', 1)).toBe('full')
    expect(stepSnap('peek', -1)).toBe('peek')
  })

  it("hands the open comments to an agent through Fling's tools", () => {
    const prompt = agentPrompt({
      open: 3,
      name: 'deck',
      reviewUrl: 'https://fling.example.test/review/deck',
    })
    expect(prompt).toContain('3 open review comments')
    expect(prompt).toContain('`deck` (https://fling.example.test/review/deck)')
    expect(prompt).toContain('`fling_comments_list`')
    expect(prompt).toContain('`fling comments deck`')
    expect(agentPrompt({ open: 1, name: 'deck', reviewUrl: 'x' })).toContain(
      'is 1 open review comment '
    )
  })

  it('links to a thread on its review page', () => {
    expect(threadLink('https://fling.example.test/review/deck?path=%2Fdocs%2F', 'c1')).toBe(
      'https://fling.example.test/review/deck?path=%2Fdocs%2F&thread=c1'
    )
  })
})
