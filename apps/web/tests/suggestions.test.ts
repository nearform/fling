import type { Suggestion, Version } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import {
  acceptedIds,
  agentInstructions,
  analysisNote,
  blockedReason,
  creditLine,
  laidFor,
  namesList,
  panelSuggestions,
  suggestionCard,
  suggestionCounts,
  versionCredit,
  waitingCount,
} from '../src/lib/suggestions'

const suggestion = (over: Partial<Suggestion> = {}): Suggestion => ({
  id: 's1',
  file: 'index.html',
  path: '/',
  chain: [['p', 1]],
  blockKey: 'p:1',
  kind: 'inner',
  table: false,
  beforeHash: 'a'.repeat(64),
  after: 'We will <b>launch</b> it.',
  beforeText: 'We will ship it.',
  afterText: 'We will launch it.',
  by: 'ana@example.test',
  byName: 'Ana',
  at: '2026-12-19T10:00:00.000Z',
  status: 'open',
  canDrop: false,
  canDecide: true,
  ...over,
})

describe('suggestions in the panel', () => {
  const list = [
    suggestion({ id: 'a', at: '2026-12-19T10:02:00.000Z' }),
    suggestion({
      id: 'b',
      path: '/notes/',
      file: 'notes/index.html',
      at: '2026-12-19T10:01:00.000Z',
    }),
    suggestion({ id: 'c', status: 'stale', by: 'ben@example.test', byName: 'Ben' }),
    suggestion({ id: 'd', status: 'replaced', by: 'me@example.test' }),
    suggestion({ id: 'e', status: 'rejected' }),
  ]

  it('lists every page by default, oldest first, the replaced apart', () => {
    const { cards, replaced } = panelSuggestions(list, { path: null, show: 'waiting', mine: null })
    expect(cards.map(s => s.id)).toEqual(['b', 'a'])
    expect(replaced.map(s => s.id)).toEqual(['d'])
  })

  it('filters by page, by waiting or stale, and to the reader’s own', () => {
    const ids = (f: Parameters<typeof panelSuggestions>[1]) =>
      panelSuggestions(list, f).cards.map(s => s.id)
    expect(ids({ path: '/', show: 'waiting', mine: null })).toEqual(['a'])
    expect(ids({ path: null, show: 'stale', mine: null })).toEqual(['c'])
    expect(ids({ path: null, show: 'all', mine: null }).sort()).toEqual(['a', 'b', 'c'])
    expect(ids({ path: null, show: 'all', mine: 'ben@example.test' })).toEqual(['c'])
    expect(suggestionCounts(list, null)).toEqual({ waiting: 2, stale: 1, all: 3 })
    expect(suggestionCounts(list, '/notes/')).toEqual({ waiting: 1, stale: 0, all: 1 })
    expect(waitingCount(list)).toBe(2)
  })

  it('lays the waiting suggestions of the frame’s file over it, the latest last', () => {
    const laid = laidFor(
      [
        suggestion({ id: 'x', at: '2026-12-19T10:05:00.000Z', after: 'later' }),
        suggestion({ id: 'y', at: '2026-12-19T10:00:00.000Z', after: 'earlier' }),
        suggestion({ id: 'z', file: 'other.html' }),
        suggestion({ id: 's', status: 'stale' }),
      ],
      'index.html'
    )
    expect(laid.map(s => s.after)).toEqual(['earlier', 'later'])
    expect(laid[0]).toEqual({
      chain: [['p', 1]],
      kind: 'inner',
      table: false,
      after: 'earlier',
      by: 'Ana',
    })
    expect(laidFor(list, null)).toEqual([])
  })

  it('takes in the waiting ones the reader decides on, less those unticked', () => {
    const mixed = [...list, suggestion({ id: 'f', canDecide: false })]
    expect(acceptedIds(mixed, new Set())).toEqual(['a', 'b'])
    expect(acceptedIds(mixed, new Set(['a']))).toEqual(['b'])
  })
})

describe('a suggestion’s card', () => {
  it('diffs the text of a paragraph', () => {
    const card = suggestionCard(suggestion())
    expect(card.kind).toBe('text')
    expect(card.kindLine).toBeNull()
    expect(card.diff).toEqual([
      { type: 'same', text: 'We will ' },
      { type: 'del', text: 'ship' },
      { type: 'ins', text: 'launch' },
      { type: 'same', text: ' it.' },
    ])
  })

  it('names a list, and a paragraph made a list', () => {
    expect(suggestionCard(suggestion({ after: '<li>One</li><li>Two</li>' })).kindLine).toBe('List')
    expect(suggestionCard(suggestion({ kind: 'outer', after: '<ol><li>One</li></ol>' })).kind).toBe(
      'list'
    )
  })

  it('says how a table changed shape, then diffs its text', () => {
    const card = suggestionCard(
      suggestion({
        table: true,
        after: '<tr><td>x</td></tr>',
        beforeText: 'Table: 3 rows × 3 columns · Milestone Owner Due',
        afterText: 'Table: 4 rows × 3 columns · Milestone Owner Due Docs Product March',
      })
    )
    expect(card.kind).toBe('table')
    expect(card.shape).toEqual(['1 row added'])
    expect(card.kindLine).toBe('3 rows × 3 columns → 4 rows × 3 columns')
    expect(card.diff.at(-1)).toEqual({ type: 'ins', text: ' Docs Product March' })
    const narrower = suggestionCard(
      suggestion({
        table: true,
        beforeText: 'Table: 2 rows × 3 columns · a b c d e f',
        afterText: 'Table: 1 row × 2 columns · a b',
      })
    )
    expect(narrower.shape).toEqual(['1 row removed', '1 column removed'])
  })
})

describe('around the panel', () => {
  it('copies instructions for an agent that name the site and how many', () => {
    const text = agentInstructions('quarterly-plan', 3)
    expect(text).toContain('fling pull quarterly-plan')
    expect(text).toContain('check the 3 suggestions it lists')
    expect(text).toContain('fling_suggestion_reject')
    expect(agentInstructions('x', 1)).toContain('check the suggestion it lists')
  })

  it('says why the reader can’t suggest', () => {
    expect(blockedReason('off').title).toMatch(/Nobody can suggest/)
    expect(blockedReason('not_chosen').title).toMatch(/aren’t one of the people/)
    expect(blockedReason('sign_in').title).toMatch(/Sign in/)
  })

  it('counts the blocks that take suggestions, and those the page’s script draws', () => {
    expect(
      analysisNote({
        editable: 23,
        refused: [
          { reason: 'not in the file: built by script', count: 1 },
          { reason: 'mixes text and blocks', count: 4 },
        ],
      })
    ).toEqual({
      text: '23 blocks on this page take suggestions; 1 is drawn by the page’s script and can’t.',
      why: true,
      nothing: false,
    })
    expect(analysisNote({ editable: 1, refused: [] }).text).toBe(
      '1 block on this page takes suggestions.'
    )
    const spa = analysisNote({
      editable: 0,
      refused: [{ reason: 'changed by script after loading', count: 3 }],
    })
    expect(spa.nothing).toBe(true)
    expect(spa.text).toMatch(/its script builds what it shows/)
    expect(analysisNote({ editable: 0, refused: [], problem: 'Not an HTML page' })).toEqual({
      text: 'Not an HTML page',
      why: false,
      nothing: true,
    })
  })

  it('credits a version with what it took in and who suggested it', () => {
    expect(namesList(['Ana'])).toBe('Ana')
    expect(namesList(['Ana', 'Ben', 'Ana'])).toBe('Ana and Ben')
    expect(namesList(['A', 'B', 'C'])).toBe('A, B and C')
    expect(namesList(['A', 'B', 'C', 'D', 'E'])).toBe('A, B and 3 others')
    const name = (e: string) => e.split('@')[0] as string
    expect(creditLine({ took: 4, rejected: 1, by: ['ana@x.test', 'ben@x.test'] }, name)).toBe(
      'took in 4 suggestions by ana and ben, 1 rejected'
    )
    expect(creditLine({ took: 1, rejected: 0, by: ['ana@x.test'] }, name)).toBe(
      'took in 1 suggestion by ana'
    )
    expect(creditLine({ took: 0, rejected: 2, by: [] })).toBe('2 suggestions rejected')
    const v: Version = { id: 'v', fileCount: 1, totalBytes: 1, createdAt: '2026-12-19T00:00:00Z' }
    expect(versionCredit(v)).toBeNull()
    expect(
      versionCredit({ ...v, suggestions: { took: 1, rejected: 0, by: ['a@x.test'] } } as Version)
    ).toEqual({
      took: 1,
      rejected: 0,
      by: ['a@x.test'],
    })
  })
})
