import { describe, expect, it } from 'vitest'
import { htmlTitle } from '../src/rendering.ts'

/** About 1 MB of `s`, the most of a home page rendering reads. */
const megabyte = (s: string) => s.repeat(Math.floor((1024 * 1024) / s.length))

describe('htmlTitle', () => {
  it('reads the first <title>, whatever its attributes or case, entities decoded', () => {
    expect(htmlTitle('<html><head><title>Plans</title></head></html>')).toBe('Plans')
    expect(htmlTitle('<TITLE lang="en">\n  Q3 &amp; Q4 &lt;draft&gt;\n</Title>')).toBe(
      'Q3 & Q4 <draft>'
    )
    expect(htmlTitle('<title>&quot;A&quot; &#39;b&#039; &apos;c&apos;</title>')).toBe(`"A" 'b' 'c'`)
    expect(htmlTitle('<title>One</title><title>Two</title>')).toBe('One')
    expect(htmlTitle('<titlebar>x</title>')).toBe('x')
    expect(htmlTitle('<title></title>')).toBe('')
    expect(htmlTitle('<h1>No title</h1>')).toBe('')
    expect(htmlTitle('<title>Never closed')).toBe('')
  })

  it('reads a crafted 1 MB page in linear time', () => {
    const opened = megabyte('<title>')
    for (const [page, title] of [
      [megabyte('<title'), ''],
      [opened, ''],
      [`${opened}x</title>`, `${opened.slice('<title>'.length)}x`],
    ] as const) {
      const started = performance.now()
      expect(htmlTitle(page)).toBe(title)
      expect(performance.now() - started).toBeLessThan(500)
    }
  })
})
