/**
 * The comments panel's one Filter menu: which threads show (open, resolved or all), only the
 * reviewer's own (threads they started or replied in), only those that mention them, and the
 * order they are listed in. The button sums up the choice ("Open · Page order"), in the accent
 * colour when the filter differs from the default.
 */
import { FunnelIcon } from '@heroicons/react/24/outline'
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
  const summary = [
    STATUSES.find(s => s.value === status)?.label,
    mine && canMine && 'Mine',
    mentionsMe && canMine && 'Mentions me',
    SORTS.find(s => s.value === sort)?.label,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <Menu
      label={`Filter and sort: ${summary}`}
      align="end"
      className="review-filter-menu"
      buttonClassName={`review-filter-button ${changed ? 'is-changed' : ''}`}
      button={
        <>
          <FunnelIcon aria-hidden />
          <span className="truncate">{summary}</span>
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
