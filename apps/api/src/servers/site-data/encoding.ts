/**
 * Site data's index values as sort keys: an encoding whose UTF-8 byte order (the order a Table's
 * `query` returns, `compareSk`) is the order of the values, so an index answers equality, prefix
 * and range on every backend with nothing but a prefix query and a cursor.
 *
 * Each value is one type tag, then:
 * - null, false, true: nothing (the tags `0`, `1`, `2` order them);
 * - a number (`3`): the 16 hex digits of its IEEE 754 bits, big-endian, with the sign bit flipped
 *   for a positive number and every bit flipped for a negative one, so sign, then exponent, then
 *   mantissa order it; -0 is 0;
 * - a string (`4`): its characters, with U+0000, U+0001 and U+0002 escaped as U+0002 followed by
 *   U+0001, U+0002 and U+0003, then U+0001 to end it. The end sorts before every character, so
 *   a string sorts before every longer string it begins, and no key holds a NUL (`storableKey`).
 *
 * Every encoding ends where it says it does (nothing is a prefix of another value's encoding), so
 * a compound index's key is its fields' encodings one after another, and a value's encoding is a
 * prefix of exactly the keys that hold it.
 */
import { isStorableText } from '@fling/shared'

/** A value an index holds. Objects, arrays and missing fields are not indexed. */
export type IndexValue = string | number | boolean | null

const TAG = { null: '0', false: '1', true: '2', number: '3', string: '4' } as const

/** Ends a string's encoding; sorts before every character a string's encoding holds. */
const END = '\u0001'

/** Sorts after every encoding's characters and the `#` before an id: past all keys of a value. */
export const HIGH = String.fromCharCode(0xffff)

/** Whether `v` is a value an index holds (a string may hold NUL, but no lone surrogate). */
export function isIndexValue(v: unknown): v is IndexValue {
  if (v === null || typeof v === 'boolean') return true
  if (typeof v === 'number') return Number.isFinite(v)
  return typeof v === 'string' && isStorableText(v.replaceAll('\u0000', ''))
}

/** The tag a value's type has: values of one type share it, so a range stays within it. */
export function tagOf(v: IndexValue): string {
  if (v === null) return TAG.null
  if (typeof v === 'boolean') return v ? TAG.true : TAG.false
  return typeof v === 'number' ? TAG.number : TAG.string
}

function encodeNumber(n: number): string {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, n === 0 ? 0 : n)
  const hi = view.getUint32(0)
  const lo = view.getUint32(4)
  const negative = hi >>> 31 === 1
  const h = negative ? ~hi >>> 0 : (hi | 0x80000000) >>> 0
  const l = negative ? ~lo >>> 0 : lo
  return h.toString(16).padStart(8, '0') + l.toString(16).padStart(8, '0')
}

/** A string's characters escaped, without the end: what a prefix query on it uses. */
export function escapeString(s: string): string {
  let out = ''
  for (const c of s) {
    const code = c.charCodeAt(0)
    out += code <= 2 ? `\u0002${String.fromCharCode(code + 1)}` : c
  }
  return out
}

/** One value's encoding. */
export function encodeValue(v: IndexValue): string {
  const tag = tagOf(v)
  if (typeof v === 'number') return tag + encodeNumber(v)
  if (typeof v === 'string') return tag + escapeString(v) + END
  return tag
}
