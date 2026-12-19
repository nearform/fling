/**
 * The panel's Filter menus, each an icon at the end of the panel's tab row that turns the accent
 * colour when the choice differs from the default. The comments' menu: which pages (this page, the
 * default, or all), which threads show (open, resolved or all), only the reviewer's own (threads
 * they started or replied in), only those that mention them, and the order they are listed in.
 * The suggestions' menu: which pages (all, the default, or this page), waiting, stale or both (the
 * default), and only the reviewer's own. The icon's name sums up the choice ("This page · Open · Page order").
 */
import { FunnelIcon } from '@heroicons/react/24/outline'
import { type ReactNode, useId } from 'react'
import type { ThreadSort, ThreadStatus } from '../../lib/review'
import type { SuggestionShow } from '../../lib/suggestions'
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

export type Scope = 'page' | 'all'

const SCOPES: { value: Scope; label: string }[] = [
  { value: 'page', label: 'This page' },
  { value: 'all', label: 'All pages' },
]

function Radios<T extends string>({
  name,
  legend,
  options,
  value,
  onChange,
  children,
}: {
  name: string
  legend: string
  options: { value: T; label: string }[]
  value: T
  onChange: (v: T) => void
  children?: ReactNode
}) {
  return (
    <fieldset>
      <legend>{legend}</legend>
      {options.map(o => (
        <label key={o.value}>
          <input
            type="radio"
            className="radio radio-xs"
            name={name}
            checked={value === o.value}
            onChange={() => onChange(o.value)}
          />
          {o.label}
        </label>
      ))}
      {children}
    </fieldset>
  )
}

function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean
  onChange: (on: boolean) => void
  children: ReactNode
}) {
  return (
    <label>
      <input
        type="checkbox"
        className="checkbox checkbox-xs"
        checked={checked}
        onChange={e => onChange(e.target.checked)}
      />
      {children}
    </label>
  )
}

function FilterIcon({
  summary,
  changed,
  children,
}: {
  summary: string
  changed: boolean
  children: () => ReactNode
}) {
  return (
    <Menu
      label={`Filter and sort: ${summary}`}
      align="end"
      className="review-filter-menu"
      buttonClassName={`review-filter-button ${changed ? 'is-changed' : ''}`}
      button={<FunnelIcon aria-hidden />}
    >
      {() => <div className="review-filter">{children()}</div>}
    </Menu>
  )
}

const summed = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' · ')

export function FilterMenu({
  scope,
  status,
  mine,
  mentionsMe,
  sort,
  canMine,
  onScope,
  onStatus,
  onMine,
  onMentionsMe,
  onSort,
}: {
  scope: Scope
  status: ThreadStatus
  mine: boolean
  mentionsMe: boolean
  sort: ThreadSort
  /** whether "Only mine" and "Mentions me" are offered: the reviewer is known */
  canMine: boolean
  onScope: (s: Scope) => void
  onStatus: (s: ThreadStatus) => void
  onMine: (on: boolean) => void
  onMentionsMe: (on: boolean) => void
  onSort: (s: ThreadSort) => void
}) {
  const id = useId()
  const changed = scope !== 'page' || status !== 'open' || mine || mentionsMe
  const summary = summed([
    SCOPES.find(s => s.value === scope)?.label,
    STATUSES.find(s => s.value === status)?.label,
    mine && canMine && 'Mine',
    mentionsMe && canMine && 'Mentions me',
    SORTS.find(s => s.value === sort)?.label,
  ])
  return (
    <FilterIcon summary={summary} changed={changed}>
      {() => (
        <>
          <Radios
            name={`${id}-scope`}
            legend="Pages"
            options={SCOPES}
            value={scope}
            onChange={onScope}
          />
          <Radios
            name={`${id}-status`}
            legend="Show"
            options={STATUSES}
            value={status}
            onChange={onStatus}
          >
            {canMine && (
              <Check checked={mine} onChange={onMine}>
                Only mine
              </Check>
            )}
            {canMine && (
              <Check checked={mentionsMe} onChange={onMentionsMe}>
                Mentions me
              </Check>
            )}
          </Radios>
          <Radios
            name={`${id}-sort`}
            legend="Sort"
            options={SORTS}
            value={sort}
            onChange={onSort}
          />
        </>
      )}
    </FilterIcon>
  )
}

export function SuggestionFilterMenu({
  scope,
  show,
  mine,
  counts,
  canMine,
  onScope,
  onShow,
  onMine,
}: {
  scope: Scope
  show: SuggestionShow
  mine: boolean
  /** how many each choice of Show lists, on the pages in scope */
  counts: Record<SuggestionShow, number>
  canMine: boolean
  onScope: (s: Scope) => void
  onShow: (s: SuggestionShow) => void
  onMine: (on: boolean) => void
}) {
  const id = useId()
  const shows: { value: SuggestionShow; label: string }[] = [
    { value: 'waiting', label: `Waiting (${counts.waiting})` },
    { value: 'stale', label: `Stale (${counts.stale})` },
    { value: 'all', label: `All (${counts.all})` },
  ]
  const changed = scope !== 'all' || show !== 'all' || mine
  const summary = summed([
    SCOPES.find(s => s.value === scope)?.label,
    shows.find(s => s.value === show)?.label.replace(/ \(\d+\)$/, ''),
    mine && canMine && 'Mine',
  ])
  return (
    <FilterIcon summary={summary} changed={changed}>
      {() => (
        <>
          <Radios
            name={`${id}-scope`}
            legend="Pages"
            options={SCOPES}
            value={scope}
            onChange={onScope}
          />
          <Radios name={`${id}-show`} legend="Show" options={shows} value={show} onChange={onShow}>
            {canMine && (
              <Check checked={mine} onChange={onMine}>
                Only mine
              </Check>
            )}
          </Radios>
        </>
      )}
    </FilterIcon>
  )
}
