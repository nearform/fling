/**
 * The outbox walk both drainers share (notifications/drain.ts, and the webhook drain): what is due
 * is kept in per-minute partitions, and a drain walks them a minute at a time from a cursor (the
 * last minute fully drained) towards now.
 *
 * - The walk stops a little behind the clock (`LAG_MS`, `walkEnd`), so a minute is complete before
 *   it is read: whatever was queued in it is there.
 * - The cursor moves past a minute only once everything in it is done, by compare-and-set from the
 *   value read, so overlapping drains never skip one. A minute not done yet (an item another drain
 *   holds) keeps the cursor before it while the walk goes on to later minutes.
 * - A drain stops starting work at its deadline and walks at most so many minutes; the next tick
 *   goes on from the cursor.
 * - An item is leased for `LEASE_MS`, far longer than any drain runs, so a lease outlives the
 *   drain that took it only when that drain died; then another can take it over.
 */
import { addMinutes, type Minute, minuteOf } from './store/types.ts'

/** How far behind the clock the walk stays, so a minute is complete before it is read. */
export const LAG_MS = 15_000
/** How long a lease holds an item: far longer than any drain runs. */
export const LEASE_MS = 5 * 60_000

/** The last minute a walk as of `now` may move the cursor to. */
export const walkEnd = (now: Date): Minute => minuteOf(new Date(now.getTime() - LAG_MS - 60_000))

/** A lease taken at `at`: the times a Store's lease method takes. */
export const leaseFrom = (at: Date) => ({
  now: at.toISOString(),
  until: new Date(at.getTime() + LEASE_MS).toISOString(),
})

/** Minutes to wait after `attempts` failures: `schedule`'s, its last repeating. */
export const backoffMinutes = (schedule: readonly number[], attempts: number) =>
  schedule[Math.min(attempts - 1, schedule.length - 1)] as number

/** `done`: nothing left in it; `busy`: some of it waits (the walk goes on); `stop`: stop the walk. */
export type Outcome = 'done' | 'busy' | 'stop'

export interface Walk {
  /** the cursor as read */
  cursor: Minute | null
  /** where the walk starts when there is no cursor yet */
  first: Minute
  /** the last minute to drain */
  last: Minute
  /** the cursor never passes this (`walkEnd`): minutes after it are drained, never marked done */
  end: Minute
  /** minutes walked at most */
  most: number
  /** start no minute after this (epoch ms) */
  deadline: number
  drainMinute(minute: Minute): Promise<Outcome>
  /** compare-and-set the cursor; false when another drain moved it */
  setCursor(minute: Minute, previous: Minute | null): Promise<boolean>
}

export interface Walked {
  /** the last minute fully drained */
  cursor: Minute | null
  /** minutes read */
  minutes: number
  /** false when it stopped early (time, a `stop`, a minute held, another drain moved the cursor) */
  complete: boolean
}

/** Walk the minutes after the cursor up to `last`, moving the cursor past each one done. */
export async function walkMinutes(walk: Walk): Promise<Walked> {
  let cursor = walk.cursor
  const out: Walked = { cursor, minutes: 0, complete: true }
  let minute = cursor ? addMinutes(cursor, 1) : walk.first
  // A minute not done yet holds the cursor before it; later minutes are still drained.
  let held = false
  while (minute <= walk.last && out.minutes < walk.most) {
    if (Date.now() > walk.deadline) {
      out.complete = false
      break
    }
    out.minutes++
    const outcome = await walk.drainMinute(minute)
    if (outcome === 'stop') {
      out.complete = false
      break
    }
    if (outcome === 'busy') {
      out.complete = false
      held = true
    }
    if (!held && minute <= walk.end) {
      if (!(await walk.setCursor(minute, cursor))) {
        // Another drain moved it: it carries on from there.
        out.complete = false
        break
      }
      cursor = minute
      out.cursor = cursor
    }
    minute = addMinutes(minute, 1)
  }
  if (minute <= walk.last) out.complete = false
  return out
}
