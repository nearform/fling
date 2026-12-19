import { describe, expect, it } from 'vitest'
import {
  MAX_AFTER_BYTES,
  MAX_CHAIN_DEPTH,
  SuggestionInputSchema,
  summarise,
  tableSummary,
  textOf,
} from '../src/html/suggestion.ts'

const valid = {
  file: 'notes/page.html',
  chain: [
    ['main', 1],
    ['p', 2],
  ],
  kind: 'inner',
  table: false,
  beforeHash: 'a'.repeat(64),
  after: 'New <b>text</b>',
}

const accepts = (patch: Record<string, unknown>) =>
  SuggestionInputSchema.safeParse({ ...valid, ...patch }).success

describe('SuggestionInputSchema', () => {
  it('accepts a suggestion as the editor sends it', () => {
    expect(SuggestionInputSchema.parse(valid)).toEqual(valid)
    expect(accepts({ file: 'index.html', chain: [['div', 3]], kind: 'outer' })).toBe(true)
    expect(accepts({ file: 'a/b/c.htm', table: true, chain: [['table', 1]] })).toBe(true)
  })

  it('refuses a chain that is empty, too deep or malformed', () => {
    expect(accepts({ chain: [] })).toBe(false)
    expect(accepts({ chain: Array.from({ length: MAX_CHAIN_DEPTH }, () => ['div', 1]) })).toBe(true)
    expect(accepts({ chain: Array.from({ length: MAX_CHAIN_DEPTH + 1 }, () => ['div', 1]) })).toBe(
      false
    )
    expect(accepts({ chain: [['P', 1]] })).toBe(false)
    expect(accepts({ chain: [['1p', 1]] })).toBe(false)
    expect(accepts({ chain: [['p', 0]] })).toBe(false)
    expect(accepts({ chain: [['p', 1.5]] })).toBe(false)
    expect(accepts({ chain: [['p']] })).toBe(false)
  })

  it('refuses a chain to an element the editor never offers, or into one', () => {
    for (const tag of [
      'script',
      'style',
      'textarea',
      'title',
      'xmp',
      'iframe',
      'noembed',
      'noframes',
      'noscript',
      'plaintext',
      'template',
      'svg',
      'math',
      'pre',
      'my-widget',
    ]) {
      expect(
        accepts({
          chain: [
            ['main', 1],
            [tag, 1],
          ],
        }),
        tag
      ).toBe(false)
      expect(
        accepts({
          chain: [
            [tag, 1],
            ['p', 1],
          ],
        }),
        `in ${tag}`
      ).toBe(false)
    }
    expect(
      accepts({
        chain: [
          ['svg', 1],
          ['style', 1],
        ],
      })
    ).toBe(false)
    expect(
      accepts({
        chain: [
          ['math', 1],
          ['mi', 1],
        ],
      })
    ).toBe(false)
    expect(accepts({ chain: [['br', 1]] })).toBe(false)
  })

  it('refuses a shape the block does not take', () => {
    // only a paragraph or a div outside a cell, or a list, becomes a list
    expect(accepts({ chain: [['ul', 1]], kind: 'outer' })).toBe(true)
    expect(accepts({ chain: [['h1', 1]], kind: 'outer' })).toBe(false)
    expect(
      accepts({
        chain: [
          ['table', 1],
          ['tbody', 1],
          ['tr', 1],
          ['td', 1],
          ['p', 1],
        ],
        kind: 'outer',
      })
    ).toBe(false)
    // a table's suggestion is to a table, and a table's contents only as a table's suggestion
    expect(accepts({ chain: [['p', 1]], table: true })).toBe(false)
    expect(accepts({ chain: [['table', 1]], table: false })).toBe(false)
  })

  it('refuses contents over the limit, counted in UTF-8 bytes', () => {
    expect(accepts({ after: 'a'.repeat(MAX_AFTER_BYTES) })).toBe(true)
    expect(accepts({ after: 'a'.repeat(MAX_AFTER_BYTES + 1) })).toBe(false)
    expect(accepts({ after: 'é'.repeat(MAX_AFTER_BYTES / 2 + 1) })).toBe(false)
  })

  it('refuses a file outside the site or not a page', () => {
    for (const file of [
      '',
      '/index.html',
      '../x.html',
      'a/../b.html',
      'a//b.html',
      './a.html',
      'style.css',
    ]) {
      expect(accepts({ file }), file).toBe(false)
    }
  })

  it('refuses a malformed hash, an unknown kind and a table that replaces itself', () => {
    expect(accepts({ beforeHash: 'A'.repeat(64) })).toBe(false)
    expect(accepts({ beforeHash: 'a'.repeat(63) })).toBe(false)
    expect(accepts({ kind: 'both' })).toBe(false)
    expect(accepts({ table: true, kind: 'outer' })).toBe(false)
  })
})

describe('summaries', () => {
  it('read a block as plain text, whitespace collapsed', () => {
    expect(textOf('Fling <b>hosts</b>\n   the <a href="/x">result</a>&nbsp;&amp; more')).toBe(
      'Fling hosts the result & more'
    )
    expect(textOf('Fl<b>i</b>ng')).toBe('Fling')
    expect(textOf('<li>one</li><li>two</li>')).toBe('one two')
    expect(textOf('line<br>break')).toBe('line break')
  })

  it("give a table's shape and text", () => {
    const html =
      '<thead><tr><th>Q</th><th>Owner</th></tr></thead><tbody><tr><td>Who?</td><td>Design</td></tr><tr><td>When?</td></tr></tbody>'
    expect(tableSummary(html)).toBe('Table: 3 rows × 2 columns · Q · Owner / Who? · Design / When?')
    expect(tableSummary('<tr><td>a <b>b</b>\n c</td><td></td><td>d</td></tr>')).toBe(
      'Table: 1 row × 3 columns · a b c ·  · d'
    )
    expect(tableSummary('<tr><td>one</td></tr>', 'Table now')).toBe(
      'Table now: 1 row × 1 column · one'
    )
    expect(summarise(html, false)).toBe('Q Owner Who? Design When?')
    expect(summarise(html, true)).toBe(tableSummary(html))
  })
})
