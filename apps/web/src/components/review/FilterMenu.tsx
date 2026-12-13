/**
 * The comments panel's one Filter menu: which threads show (open, resolved or all), only the
 * reviewer's own (threads they started or replied in), only those that mention them, and the
 * order they are listed in. The
 * button says when the filter differs from the default.
 */
import { AdjustmentsHorizontalIcon } from '@heroicons/react/24/outline'
import { useId } from 'react'
import type { ThreadSort, ThreadStatus } from '../../lib/review'
import { Menu } from './Menu'

const STATUSES: { value: ThreadStatus; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'All' },
]

const SORTS: { value: ThreadSort; label: string }[] = [
  { value: 'page', label: 'Page order' },
  { value: 'newest', label: 'Newest' },
  { value: 'unread', label: 'Unread first' },
]

export function FilterMenu({
  status,
  mine,
  mentionsMe,
  sort,
  canMine,
  onStatus,
  onMine,
  onMentionsMe,
  onSort,
}: {
  status: ThreadStatus
  mine: boolean
  mentionsMe: boolean
  sort: ThreadSort
  /** whether "Only mine" and "Mentions me" are offered: the reviewer is known */
  canMine: boolean
  onStatus: (s: ThreadStatus) => void
  onMine: (on: boolean) => void
  onMentionsMe: (on: boolean) => void
  onSort: (s: ThreadSort) => void
}) {
  const id = useId()
  const changed = status !== 'open' || mine || mentionsMe
  return (
    <Menu
      label="Filter and sort the comments"
      align="start"
      buttonClassName={`btn btn-xs gap-1 ${changed ? 'btn-active' : 'btn-ghost'}`}
      button={
        <>
          <AdjustmentsHorizontalIcon className="h-3.5 w-3.5" aria-hidden />
          Filter
          {changed && <span className="review-filter-dot" aria-hidden />}
        </>
      }
    >
      {() => (
        <div className="review-filter">
          <fieldset>
            <legend>Show</legend>
            {STATUSES.map(s => (
              <label key={s.value}>
                <input
                  type="radio"
                  className="radio radio-xs"
                  name={`${id}-status`}
                  checked={status === s.value}
                  onChange={() => onStatus(s.value)}
                />
                {s.label}
              </label>
            ))}
            {canMine && (
              <label>
                <input
                  type="checkbox"
                  className="checkbox checkbox-xs"
                  checked={mine}
                  onChange={e => onMine(e.target.checked)}
                />
                Only mine
              </label>
            )}
            {canMine && (
              <label>
                <input
                  type="checkbox"
                  className="checkbox checkbox-xs"
                  checked={mentionsMe}
                  onChange={e => onMentionsMe(e.target.checked)}
                />
                Mentions me
              </label>
            )}
          </fieldset>
          <fieldset>
            <legend>Sort</legend>
            {SORTS.map(s => (
              <label key={s.value}>
                <input
                  type="radio"
                  className="radio radio-xs"
                  name={`${id}-sort`}
                  checked={sort === s.value}
                  onChange={() => onSort(s.value)}
                />
                {s.label}
              </label>
            ))}
          </fieldset>
        </div>
      )}
    </Menu>
  )
}
