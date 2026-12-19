import { describe, expect, it } from 'vitest'
import { cleanCore } from '../../src/html/clean.ts'
import { cleanFor } from '../../src/html/editor/clean-browser.ts'
import { textOf } from '../../src/html/suggestion.ts'
import { CORPUS } from '../corpus.ts'

/**
 * Where Chromium's parser and parse5 follow different editions of the HTML parsing spec, so the
 * trees differ before any cleaning. Chromium lets a <select> hold any element (customisable select);
 * parse5 drops the tags inside one, keeping their text. Both results are clean; they differ only in
 * formatting a suggestion can't carry anyway, as no block holds a <select>.
 */
const PARSER_EDITIONS = new Set(['<select><b>in select</b><option>o</option></select>'])

// The browser cleans a suggestion with DOMPurify before it is sent; the core cleans it again with
// sanitize-html. Both must give the same markup, character for character, or a suggestion would
// change on its way to the file.
describe('the browser and the core clean alike', () => {
  for (const [html, shape] of CORPUS) {
    it(`${shape}: ${html.slice(0, 70)}`, () => {
      const core = cleanCore(html, shape)
      const browser = cleanFor(html, shape)
      // what the server does: clean again what the browser sent, which must change nothing
      expect(cleanCore(browser, shape)).toBe(browser)
      if (PARSER_EDITIONS.has(html)) expect(textOf(core)).toBe(textOf(browser))
      else expect(core).toBe(browser)
    })
  }
})
