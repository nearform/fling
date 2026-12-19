import { hash } from '@fling/doc/html'
import type { BridgeSuggestion } from '@fling/shared/review-bridge'
import { describe, expect, it } from 'vitest'
import {
  commitFor,
  layChanges,
  layKey,
  peerIn,
  refusalCounts,
  relatedKeys,
} from '../src/lib/suggest-frame'

const laid = (
  n: number,
  after: string,
  over: Partial<BridgeSuggestion> = {}
): BridgeSuggestion => ({
  chain: [
    ['main', 1],
    ['p', n],
  ],
  kind: 'inner',
  table: false,
  after,
  by: 'Ana',
  ...over,
})

describe('the shell’s suggested edits', () => {
  it('lays what is new, takes back what went or changed, and leaves the rest', () => {
    const one = laid(1, 'one')
    const two = laid(2, 'two')
    const now = new Map([
      [layKey(one), one],
      [layKey(two), two],
    ])
    const three = laid(3, 'three')
    const twoAgain = laid(2, 'two, changed')
    expect(layChanges(now, [one, twoAgain, three])).toEqual({
      restore: ['main:1>p:2'],
      lay: [twoAgain, three],
    })
    expect(layChanges(now, [one, two])).toEqual({ restore: [], lay: [] })
    expect(layChanges(now, [])).toEqual({ restore: ['main:1>p:1', 'main:1>p:2'], lay: [] })
    expect(layChanges(now, [laid(1, 'one', { by: 'Ben' }), two]).restore).toEqual(['main:1>p:1'])
  })

  it('counts refusals by reason, the commonest first', () => {
    expect(
      refusalCounts([{ reason: 'b' }, { reason: 'a' }, { reason: 'b' }, { reason: 'c' }])
    ).toEqual([
      { reason: 'b', count: 2 },
      { reason: 'a', count: 1 },
      { reason: 'c', count: 1 },
    ])
  })

  it('hashes the block as the file has it: its contents, or the whole element', async () => {
    const source = '<!doctype html><html><body><main><p>Hello <b>there</b></p></main></body></html>'
    const chain: [string, number][] = [
      ['main', 1],
      ['p', 1],
    ]
    const inner = await commitFor(
      source,
      'index.html',
      { chain, kind: 'inner', role: 'text' },
      'Hi'
    )
    expect(inner).toEqual({
      file: 'index.html',
      chain,
      kind: 'inner',
      table: false,
      beforeHash: await hash('Hello <b>there</b>'),
      after: 'Hi',
    })
    const outer = await commitFor(
      source,
      'index.html',
      { chain, kind: 'outer', role: 'text' },
      '<ul><li>Hello</li></ul>'
    )
    expect(outer?.beforeHash).toBe(await hash('<p>Hello <b>there</b></p>'))
    expect(
      await commitFor(
        source,
        'index.html',
        { chain: [['main', 2]], kind: 'inner', role: 'text' },
        'x'
      )
    ).toBeNull()
  })

  it('sends a table’s suggestion as its contents', async () => {
    const source = '<html><body><table><tbody><tr><td>a</td></tr></tbody></table></body></html>'
    const c = await commitFor(
      source,
      't.html',
      { chain: [['table', 1]], kind: 'inner', role: 'table' },
      '<tbody><tr><td>a</td></tr><tr><td></td></tr></tbody>'
    )
    expect(c?.table).toBe(true)
    expect(c?.kind).toBe('inner')
    expect(c?.beforeHash).toBe(await hash('<tbody><tr><td>a</td></tr></tbody>'))
  })
})

describe('who else is suggesting in a block (the advisory lock)', () => {
  const ben = {
    id: 'p1',
    name: 'Ben',
    colour: 'red',
    file: 'index.html',
    block: 'main:1>table:1>tbody:1>tr:2>td:3',
    caret: null,
  }

  it('finds someone in the block, its table, or a cell of it, on the same file only', () => {
    expect(peerIn([ben], 'index.html', ben.block)).toBe(ben)
    expect(peerIn([ben], 'index.html', 'main:1>table:1')).toBe(ben)
    expect(peerIn([{ ...ben, block: 'main:1>table:1' }], 'index.html', ben.block)?.id).toBe('p1')
    expect(peerIn([ben], 'notes/index.html', ben.block)).toBeNull()
    expect(peerIn([ben], 'index.html', 'main:1>table:1>tbody:1>tr:2>td:1')).toBeNull()
    expect(peerIn([], 'index.html', ben.block)).toBeNull()
  })

  it('takes a key as related only at a boundary between its parts', () => {
    expect(relatedKeys('main:1>p:1', 'main:1>p:12')).toBe(false)
    expect(relatedKeys('main:1', 'main:1>p:1')).toBe(true)
  })
})

describe('SHA-256 without crypto.subtle', () => {
  it('hashes as @fling/doc does, across block sizes and UTF-8', async () => {
    const { sha256Hex } = await import('../src/lib/sha256')
    for (const text of [
      '',
      'abc',
      'x'.repeat(55),
      'y'.repeat(56),
      'z'.repeat(64),
      'Café — ünïcode 🎉',
      'w'.repeat(1000),
    ]) {
      expect(sha256Hex(text)).toBe(await hash(text))
    }
  })
})
