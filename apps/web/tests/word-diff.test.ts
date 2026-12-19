import { describe, expect, it } from 'vitest'
import { changes, compactDiff, wordDiff } from '../src/lib/word-diff'

const show = (parts: ReturnType<typeof wordDiff>) =>
  parts.map(p => (p.type === 'same' ? p.text : `[${p.type}:${p.text}]`)).join('')

describe('word diff', () => {
  it('marks the word that changed, removed before added', () => {
    expect(show(wordDiff('We will ship it today', 'We will launch it today'))).toBe(
      'We will [del:ship][ins:launch] it today'
    )
  })

  it('takes a run of changed words, with the spaces between them, as one change', () => {
    expect(show(wordDiff('the time it takes reviewers to learn', 'reviewers to learn'))).toBe(
      '[del:the time it takes ]reviewers to learn'
    )
    expect(show(wordDiff('Owners review it every Friday.', 'Owners sign off every Friday.'))).toBe(
      'Owners [del:review it][ins:sign off] every Friday.'
    )
  })

  it('handles text added at the end, nothing before, and no change', () => {
    expect(show(wordDiff('Docs follow', 'Docs follow in the spring'))).toBe(
      'Docs follow[ins: in the spring]'
    )
    expect(wordDiff('', 'New')).toEqual([{ type: 'ins', text: 'New' }])
    expect(wordDiff('Same', 'Same')).toEqual([{ type: 'same', text: 'Same' }])
    expect(changes(wordDiff('Same', 'Same'))).toBe(false)
  })

  it('keeps every character of both texts', () => {
    const before = 'One two  three, four.\nFive'
    const after = 'One 2  three, four!\nFive six'
    const parts = wordDiff(before, after)
    expect(
      parts
        .filter(p => p.type !== 'ins')
        .map(p => p.text)
        .join('')
    ).toBe(before)
    expect(
      parts
        .filter(p => p.type !== 'del')
        .map(p => p.text)
        .join('')
    ).toBe(after)
  })

  it('compares very long texts whole rather than word by word', () => {
    const long = (w: string) => Array.from({ length: 600 }, () => w).join(' ')
    const parts = wordDiff(long('a'), long('b'))
    expect(parts.map(p => p.type)).toEqual(['del', 'ins'])
  })

  it('cuts long unchanged stretches to the words beside a change', () => {
    const words = (n: number, w: string) =>
      Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ')
    const before = `${words(30, 'a')} old ${words(30, 'b')} old ${words(30, 'c')}`
    const after = `${words(30, 'a')} new ${words(30, 'b')} new ${words(30, 'c')}`
    const text = show(compactDiff(wordDiff(before, after), 3))
    expect(text).toBe(
      '… a27 a28 a29 [del:old][ins:new] b0 b1 b2 … b27 b28 b29 [del:old][ins:new] c0 c1 c2…'
    )
    const short = wordDiff('a b', 'a c')
    expect(compactDiff(short, 3)).toEqual(short)
  })
})
