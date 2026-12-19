/**
 * The browser's cleaner: DOMPurify with the rules in ../clean.ts, so a suggestion leaves the page
 * as the core will clean it again (`cleanCore`). It cleans strings, so it works on markup from any
 * frame.
 */
import DOMPurify, { type Config } from 'dompurify'
import { ALLOWED_ATTR, PLAIN_ATTR, SAFE_URL, type Shape, tagsFor } from '../clean-rules.ts'

const config = (shape: Shape): Config => ({
  ALLOWED_TAGS: tagsFor(shape),
  ALLOWED_ATTR: [...ALLOWED_ATTR],
  // DOMPurify tests every attribute it doesn't know as safe against the URL rule: only href is a URL
  ADD_URI_SAFE_ATTR: [...PLAIN_ATTR],
  ALLOWED_URI_REGEXP: SAFE_URL,
  KEEP_CONTENT: true,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
})

/** A text block's contents: text and inline formatting. */
export const clean = (html: string) => DOMPurify.sanitize(html, config('text'))

/** A list's items, or a whole list made from a block: items holding inline formatting. */
export const cleanList = (html: string) => DOMPurify.sanitize(html, config('list'))

/** A table's contents: its parts, each cell holding inline formatting. Cleaned inside a <table>. */
export function cleanTable(html: string): string {
  const body = DOMPurify.sanitize(`<table>${html}</table>`, {
    ...config('table'),
    RETURN_DOM: true,
  })
  return body?.querySelector('table')?.innerHTML ?? ''
}

/** Cleans markup of any shape, as `cleanCore` does in the core. */
export const cleanFor = (html: string, shape: Shape) =>
  shape === 'table' ? cleanTable(html) : shape === 'list' ? cleanList(html) : clean(html)
