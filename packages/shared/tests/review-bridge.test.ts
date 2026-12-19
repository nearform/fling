import { describe, expect, it } from 'vitest'
import {
  PageMessageSchema,
  pageMessage,
  REVIEW_SHELL_PATH,
  reviewShellUrl,
  ShellMessageSchema,
  shellMessage,
} from '../src/review-bridge.ts'
import { REVIEW_SHELL } from '../src/route-keys.ts'

describe('review bridge', () => {
  it('serves the shell where the routing passes it through', () => {
    expect(REVIEW_SHELL_PATH).toBe(REVIEW_SHELL)
  })

  it("puts the framed path in the shell's URL on the site", () => {
    expect(reviewShellUrl('https://deck.sites.example.test/', '/docs/#/x')).toBe(
      'https://deck.sites.example.test/_fling/review.html?path=%2Fdocs%2F%23%2Fx'
    )
    expect(reviewShellUrl('https://deck.sites.example.test/')).toBe(
      'https://deck.sites.example.test/_fling/review.html?path=%2F'
    )
  })

  it('round-trips tagged messages both ways, old and new anchors alike', () => {
    const shell = [
      shellMessage({ type: 'ready' }),
      shellMessage({ type: 'location', path: '/a/', hash: '#b', title: 'A' }),
      shellMessage({ type: 'pinPlaced', anchor: { x: 1, y: 2, selector: '#a', ex: 3, ey: 4 } }),
      shellMessage({
        type: 'pinAdjusted',
        id: 'new',
        anchor: { x: 1, y: 2, docX: 10, docY: 20, docW: 30, docH: 40 },
      }),
      shellMessage({ type: 'cursor', anchor: null }),
      shellMessage({ type: 'blocked', href: 'https://elsewhere.example/' }),
    ]
    for (const m of shell) expect(ShellMessageSchema.parse(m)).toEqual(m)
    const page = [
      pageMessage({ type: 'navigate', path: '/a/#b' }),
      pageMessage({
        type: 'pins',
        pins: [
          { id: 'c1', n: 1, anchor: { x: 5, y: 5 }, selected: false, resolved: false },
          {
            id: 'c2',
            n: 2,
            anchor: { x: 5, y: 5, docY: 900, hash: '#b' },
            selected: true,
            resolved: true,
            adjustable: true,
          },
        ],
      }),
      pageMessage({
        type: 'cursors',
        cursors: [{ id: 'p', name: 'Ada', colour: 'hsl(1 75% 45%)', anchor: { x: 1, y: 1 } }],
      }),
    ]
    for (const m of page) expect(PageMessageSchema.parse(m)).toEqual(m)
  })

  it('ignores untagged, unknown or malformed messages', () => {
    expect(
      ShellMessageSchema.safeParse({ fling: 'review', type: 'pinAdjusted', anchor: { x: 1, y: 1 } })
        .success
    ).toBe(false)
    expect(ShellMessageSchema.safeParse({ type: 'ready' }).success).toBe(false)
    expect(ShellMessageSchema.safeParse({ fling: 'review', type: 'nope' }).success).toBe(false)
    expect(
      PageMessageSchema.safeParse({ fling: 'review', type: 'placing', on: 'yes' }).success
    ).toBe(false)
    expect(
      PageMessageSchema.safeParse({
        fling: 'review',
        type: 'pins',
        pins: [{ id: 'x', n: 0, anchor: { x: 1, y: 1 }, selected: false, resolved: false }],
      }).success
    ).toBe(false)
  })

  describe('suggested edits', () => {
    const laid = {
      chain: [
        ['main', 1],
        ['p', 2],
      ] as [string, number][],
      kind: 'inner' as const,
      table: false,
      after: 'We will <b>launch</b> it.',
      by: 'Ana',
    }
    const beforeHash = 'a'.repeat(64)

    it('round-trips the page telling the shell what to do, and the shell reporting back', () => {
      const page = [
        pageMessage({
          type: 'suggestMode',
          on: true,
          show: true,
          path: '/notes/',
          file: 'notes/index.html',
          versionId: 'v1',
          suggestions: [laid],
        }),
        pageMessage({
          type: 'suggestMode',
          on: false,
          show: false,
          path: '/app',
          file: null,
          versionId: null,
          suggestions: [],
        }),
        pageMessage({ type: 'suggestionsChanged', suggestions: [{ ...laid, table: true }] }),
      ]
      for (const m of page) expect(PageMessageSchema.parse(m)).toEqual(m)
      const shell = [
        shellMessage({
          type: 'suggestCommit',
          file: 'notes/index.html',
          chain: laid.chain,
          kind: 'outer',
          table: false,
          beforeHash,
          after: '<ul><li>One</li></ul>',
        }),
        shellMessage({ type: 'suggestRevert', file: 'index.html', blockKey: 'main:1>p:2' }),
        shellMessage({
          type: 'suggestAnalysis',
          file: 'index.html',
          editable: 23,
          refused: [{ reason: 'not in the file: built by script', count: 1 }],
        }),
        shellMessage({
          type: 'suggestAnalysis',
          file: 'index.html',
          editable: 0,
          refused: [],
          problem: 'Could not read the page',
        }),
      ]
      for (const m of shell) expect(ShellMessageSchema.parse(m)).toEqual(m)
    })

    it('refuses a commit the API would refuse: a bad hash, a chain from nowhere', () => {
      const commit = {
        fling: 'review',
        type: 'suggestCommit',
        file: 'index.html',
        chain: laid.chain,
        kind: 'inner',
        table: false,
        beforeHash,
        after: 'x',
      }
      expect(ShellMessageSchema.safeParse(commit).success).toBe(true)
      expect(ShellMessageSchema.safeParse({ ...commit, beforeHash: 'nothex' }).success).toBe(false)
      expect(ShellMessageSchema.safeParse({ ...commit, chain: [] }).success).toBe(false)
      expect(ShellMessageSchema.safeParse({ ...commit, kind: 'both' }).success).toBe(false)
      expect(
        PageMessageSchema.safeParse({
          fling: 'review',
          type: 'suggestionsChanged',
          suggestions: [{ ...laid, chain: [['P', 1]] }],
        }).success
      ).toBe(false)
    })
  })

  describe('suggesting with others', () => {
    it('round-trips where the reviewer is suggesting, and the others who are', () => {
      const shell = [
        shellMessage({
          type: 'suggestPresence',
          file: 'index.html',
          block: 'main:1>p:2',
          caret: { block: 'main:1>p:2', at: 4 },
        }),
        shellMessage({ type: 'suggestPresence', file: 'index.html', block: null, caret: null }),
      ]
      for (const m of shell) expect(ShellMessageSchema.parse(m)).toEqual(m)
      const page = pageMessage({
        type: 'peersSuggesting',
        peers: [
          {
            id: 'p1',
            name: 'Ben',
            colour: 'hsl(190 75% 45%)',
            file: 'index.html',
            block: 'main:1>p:2',
            caret: { block: 'main:1>p:2', start: 3, end: 9 },
          },
          {
            id: 'p2',
            name: 'Ana',
            colour: 'red',
            file: 'notes/index.html',
            block: 'h1:1',
            caret: null,
          },
        ],
      })
      expect(PageMessageSchema.parse(page)).toEqual(page)
    })

    it('refuses a caret that is no caret', () => {
      const presence = { fling: 'review', type: 'suggestPresence', file: 'index.html', block: 'b' }
      for (const caret of [{ block: 'b', at: -1 }, { block: 'b', start: 5, end: 2 }, { at: 1 }]) {
        expect(ShellMessageSchema.safeParse({ ...presence, caret }).success).toBe(false)
      }
    })
  })
})
