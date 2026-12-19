/**
 * DocLog port: an append-only log per doc, which the core folds into what a doc is now. Its first
 * use is a site's suggested edits (suggestions.ts); a doc's edits will be kept the same way. One
 * adapter, written once over the Table (`TableDocLog`, table.ts), serves every platform, and
 * `docLogConformance` in @fling/conformance holds any other to the same behaviour.
 *
 * A doc is named by the caller (`suggest/<siteId>`); its log is its entries in the order they
 * were appended. Each entry gets the next `seq` (1, 2, 3…) as it is appended, so a reader that has
 * seen up to `seq` n asks for what came `after` n. Entries become visible in `seq` order: no entry
 * is readable before every lower one is, so a reader never skips one that lands later.
 *
 * Compaction folds the log so far into a snapshot: `keep` is given every entry and returns those
 * that still matter (the same entries, or new ones standing for several, each at the `seq` of an
 * entry it replaces). Reads from the start see the snapshot and then what came after it, as if the
 * log had only ever held those entries. A reader whose cursor is older than the snapshot is told to
 * start again (`reset`): what it folded may have been compacted away.
 */

import { TRANSACT_MAX } from '../table/types.ts'

/** One entry in a doc's log. */
export interface DocLogEntry<Body = unknown> {
  /** its place in the doc's log, from 1 */
  seq: number
  /** when it was made (ISO 8601), as the caller's clock says */
  at: string
  /** who made it: a user's email, as the caller names them */
  who: string
  /** what it is, in the caller's words: `suggested`, `dropped`, … */
  kind: string
  /** what it says: any JSON value, at most ENTRY_MAX_BYTES as JSON */
  body: Body
}

/** An entry to append: the log gives it its `seq`. */
export type DocLogInput<Body = unknown> = Omit<DocLogEntry<Body>, 'seq'>

export interface DocLogRead {
  /** the entries, in `seq` order */
  entries: DocLogEntry[]
  /** the highest `seq` the log has given so far: what to pass as `after` next time (0: none) */
  last: number
  /**
   * The log was compacted past `after`: `entries` are the whole log (the snapshot, then what came
   * after it), and what the caller folded before must be dropped.
   */
  reset: boolean
}

export interface DocLogCompaction {
  /** the snapshot covers every entry up to this `seq` */
  through: number
  /** how many entries the snapshot keeps */
  kept: number
  /** how many it dropped */
  dropped: number
}

/** What `compact` keeps: given the whole log, the entries that still matter. */
export type DocLogKeep = (
  entries: readonly DocLogEntry[]
) => readonly DocLogEntry[] | Promise<readonly DocLogEntry[]>

export interface DocLog {
  /**
   * Append entries, in order, all or none (at most APPEND_MAX), and return them with their `seq`.
   * Appends racing on the same doc all land, one after another. 400 for an entry or doc name that
   * is too big; 429 `busy` when the doc is so contended that the append keeps losing.
   *
   * With `ifLast` (a read's `last`), the entries land only if nothing was appended since: right
   * after `ifLast`, else `AppendConflict` and nothing is written. A caller that checked the log
   * before appending (a cap on what it holds) reads again and decides again.
   */
  append(
    doc: string,
    entries: readonly DocLogInput[],
    opts?: { ifLast?: number }
  ): Promise<DocLogEntry[]>
  /** The doc's entries after `after` (absent: the whole log). An unknown doc has none. */
  read(doc: string, opts?: { after?: number }): Promise<DocLogRead>
  /**
   * Fold the log so far into a snapshot of what `keep` returns (each a `seq` no higher than the
   * last entry read, in rising `seq` order), then delete what it covers. Appends go on meanwhile and
   * land after it. Null when there is nothing new to compact, or another compaction of the doc won.
   */
  compact(doc: string, keep: DocLogKeep): Promise<DocLogCompaction | null>
  /**
   * Delete the doc: its entries and snapshots, for good (what it belonged to is deleted). It reads
   * as unknown after, and an append meanwhile may survive it, so callers drop a doc only once
   * nothing appends to it any more.
   */
  drop(doc: string): Promise<void>
}

/** An append with `ifLast` lost: something was appended after the entry it was read at. */
export class AppendConflict extends Error {
  constructor(doc: string) {
    super(`${doc} was appended to since it was read`)
    this.name = 'AppendConflict'
  }
}

/** The largest entry body, in bytes of UTF-8 of its JSON. */
export const ENTRY_MAX_BYTES = 64 * 1024
/** The most entries one append takes (one `transact`). */
export const APPEND_MAX = TRANSACT_MAX
/** The longest doc name, in bytes of UTF-8 (well within every backend's key limits). */
export const DOC_MAX_BYTES = 512
/** The longest `kind`, in characters. */
export const KIND_MAX_LENGTH = 64
/** The longest `who`, in characters. */
export const WHO_MAX_LENGTH = 320
