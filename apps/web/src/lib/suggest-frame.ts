/**
 * The review shell's suggested edits, the parts with no DOM (review-shell-main.ts does the rest):
 * which laid suggestions to take back off the page and which to lay when the page sends a new
 * set, what a settled block's change becomes on the bridge (with the hash of the block as the file
 * has it, which is how the API tells a stale suggestion), the refusals counted by reason, and who
 * else is suggesting in a block (the advisory lock).
 */
import { blockInFile, type Chain, chainKey, hash, type Kind } from '@fling/doc/html/source'
import type {
  BridgePeerSuggesting,
  BridgeRefusal,
  BridgeSuggestion,
  ShellMessage,
} from '@fling/shared/review-bridge'
import { sha256Hex } from './sha256'

/** @fling/doc's hash where the page has `crypto.subtle` (a secure context), else the same in JS. */
const digest = (text: string) =>
  globalThis.crypto?.subtle ? hash(text) : Promise.resolve(sha256Hex(text))

/** A laid suggestion's key: its block's chain, as @fling/doc names blocks. */
export const layKey = (s: Pick<BridgeSuggestion, 'chain'>) => chainKey(s.chain as Chain)

const same = (a: BridgeSuggestion, b: BridgeSuggestion) =>
  a.kind === b.kind && a.table === b.table && a.after === b.after && a.by === b.by

/**
 * From the suggestions laid now to `next`: the blocks to put back as published first (gone, or
 * changed), then the suggestions to lay. Unchanged ones stay as they are, so a refetch that
 * changes nothing touches nothing on the page.
 */
export function layChanges(
  laid: ReadonlyMap<string, BridgeSuggestion>,
  next: readonly BridgeSuggestion[]
): { restore: string[]; lay: BridgeSuggestion[] } {
  const wanted = new Map(next.map(s => [layKey(s), s]))
  const restore = [...laid].flatMap(([key, s]) => {
    const n = wanted.get(key)
    return n && same(n, s) ? [] : [key]
  })
  const lay = [...wanted].flatMap(([key, s]) => {
    const was = laid.get(key)
    return was && same(was, s) ? [] : [s]
  })
  return { restore, lay }
}

/** Whether two blocks' keys are the same block, or one holds the other (a table and its cell). */
export const relatedKeys = (a: string, b: string) =>
  a === b || a.startsWith(`${b}>`) || b.startsWith(`${a}>`)

/** Someone else suggesting in `file`'s block `key`, or in its table or a cell of it; else null. */
export function peerIn(
  peers: readonly BridgePeerSuggesting[],
  file: string,
  key: string
): BridgePeerSuggesting | null {
  return peers.find(p => p.file === file && relatedKeys(p.block, key)) ?? null
}

/** The refusals counted by reason, the commonest first. */
export function refusalCounts(refused: readonly { reason: string }[]): BridgeRefusal[] {
  const counts = new Map<string, number>()
  for (const r of refused) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1)
  return [...counts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
}

type Commit = Extract<ShellMessage, { type: 'suggestCommit' }>
type CommitBody = Omit<Commit, 'fling' | 'type'>

/**
 * What a settled block's change sends: its place, the hash of what the file has there (its
 * contents, or the whole element when the suggestion replaces it), and the new markup. A table's
 * suggestion replaces its contents. Null when the file doesn't have the block (the page changed
 * under the shell), which the API would refuse anyway.
 */
export async function commitFor(
  source: string,
  file: string,
  block: { chain: Chain; kind: Kind; role: string },
  html: string
): Promise<CommitBody | null> {
  const table = block.role === 'table'
  const kind: Kind = table ? 'inner' : block.kind
  const before = blockInFile(source, block.chain, kind)
  if (before === null) return null
  return {
    file,
    chain: block.chain,
    kind,
    table,
    beforeHash: await digest(before),
    after: html,
  }
}

/**
 * The element at `chain` under `body` (tag and position among same-tag siblings at each level),
 * as the page shows it now; null when the page has none there.
 */
export function elementAtChain(
  body: Element,
  chain: readonly (readonly [string, number])[]
): Element | null {
  let node: Element | null = body
  for (const [tag, n] of chain) {
    if (!node) return null
    node = [...node.children].filter(c => c.localName === tag)[n - 1] ?? null
  }
  return node
}
