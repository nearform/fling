/**
 * Test helpers shared by the Node and browser projects: the published files, and the check that a
 * splice changed nothing outside the ranges it replaced.
 */
import type { Range } from '../src/html/source.ts'

/**
 * Whether `after` keeps every character of `before` outside `ranges`, in order and unchanged: the
 * text before the first range starts `after`, the text after the last ends it, and each stretch
 * between ranges appears in between, in order. It knows nothing of what went into the ranges.
 */
export function onlyInside(before: string, after: string, ranges: Range[]): boolean {
  const sorted = [...ranges].sort((a, b) => a.start - b.start)
  const kept: string[] = []
  let from = 0
  for (const r of sorted) {
    kept.push(before.slice(from, r.start))
    from = r.end
  }
  kept.push(before.slice(from))
  const first = kept[0]
  const last = kept[kept.length - 1]
  if (!after.startsWith(first) || !after.endsWith(last)) return false
  if (kept.length === 1) return after === before
  let at = first.length
  for (const stretch of kept.slice(1, -1)) {
    const i = after.indexOf(stretch, at)
    if (i < 0) return false
    at = i + stretch.length
  }
  return at <= after.length - last.length
}
