/**
 * A word diff of two plain texts, for a suggestion's card: what stayed, what went (struck through
 * in red) and what came (green). Words and the spaces between them are the units, so a change
 * reads "We will ~~ship~~ launch suggested edits", never letter by letter. Each run of changes
 * reads as everything removed, then everything added. Long unchanged stretches are shortened to a
 * few words either side of a change (`compactDiff`), so a card stays a card on a long paragraph.
 */

export type DiffPart = { type: 'same' | 'del' | 'ins'; text: string }

/** Past this many token pairs, the texts are compared whole: removed, then added. */
const MAX_CELLS = 250_000

const tokens = (text: string) => text.match(/\s+|\S+/g) ?? []

const isSpace = (t: string) => /^\s+$/.test(t)

/** The changes from `before` to `after`, word by word. */
export function wordDiff(before: string, after: string): DiffPart[] {
  const a = tokens(before)
  const b = tokens(after)
  if (before === after) return before ? [{ type: 'same', text: before }] : []
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...(before ? [{ type: 'del' as const, text: before }] : []),
      ...(after ? [{ type: 'ins' as const, text: after }] : []),
    ]
  }
  // The longest common subsequence of tokens, filled from the end.
  const w = b.length + 1
  const lcs = new Uint32Array((a.length + 1) * w)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * w + j + 1] + 1
          : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }
  const ops: { type: DiffPart['type']; text: string }[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i++] })
      j++
    } else if (j < b.length && (i === a.length || lcs[i * w + j + 1] >= lcs[(i + 1) * w + j])) {
      ops.push({ type: 'ins', text: b[j++] })
    } else {
      ops.push({ type: 'del', text: a[i++] })
    }
  }
  // A space kept between two changes belongs to the change: "ship it" → "launch now" is one run.
  for (let k = 1; k < ops.length - 1; k++) {
    const op = ops[k]
    if (op.type === 'same' && isSpace(op.text) && ops[k - 1].type !== 'same') {
      const next = ops.slice(k + 1).find(o => !(o.type === 'same' && isSpace(o.text)))
      if (next && next.type !== 'same') {
        ops.splice(k, 1, { type: 'del', text: op.text }, { type: 'ins', text: op.text })
        k++
      }
    }
  }
  // Each run of changes: everything removed, then everything added.
  const parts: DiffPart[] = []
  const push = (type: DiffPart['type'], text: string) => {
    if (!text) return
    const last = parts.at(-1)
    if (last?.type === type) last.text += text
    else parts.push({ type, text })
  }
  for (let k = 0; k < ops.length; ) {
    if (ops[k].type === 'same') {
      push('same', ops[k++].text)
      continue
    }
    let del = ''
    let ins = ''
    for (; k < ops.length && ops[k].type !== 'same'; k++) {
      if (ops[k].type === 'del') del += ops[k].text
      else ins += ops[k].text
    }
    push('del', del)
    push('ins', ins)
  }
  return parts
}

/** Whether the diff changes anything. */
export const changes = (parts: readonly DiffPart[]) => parts.some(p => p.type !== 'same')

/**
 * The diff with each unchanged stretch cut to `context` words beside its changes, the rest an
 * ellipsis: the start of the text before the first change, the end after the last, and the middle
 * of a long stretch between two.
 */
export function compactDiff(parts: readonly DiffPart[], context = 8): DiffPart[] {
  if (!changes(parts)) return [...parts]
  return parts.map((p, i) => {
    if (p.type !== 'same') return p
    const words = tokens(p.text)
    const wordCount = words.filter(t => !isSpace(t)).length
    const first = i === 0
    const last = i === parts.length - 1
    const keep = first || last ? context : context * 2
    if (wordCount <= keep) return p
    const take = (from: 'start' | 'end', n: number) => {
      const out: string[] = []
      let count = 0
      const list = from === 'start' ? words : [...words].reverse()
      for (const t of list) {
        if (!isSpace(t) && count === n) break
        if (!isSpace(t)) count++
        out.push(t)
      }
      return (from === 'start' ? out : out.reverse()).join('')
    }
    if (first) return { type: 'same', text: `…${take('end', context).replace(/^\s+/, ' ')}` }
    if (last) return { type: 'same', text: `${take('start', context).replace(/\s+$/, '')}…` }
    return {
      type: 'same',
      text: `${take('start', context).replace(/\s+$/, '')} … ${take('end', context).replace(/^\s+/, '')}`,
    }
  })
}
