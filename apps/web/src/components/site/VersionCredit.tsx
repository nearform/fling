/**
 * A version's credit for suggested edits (`suggestEdits` capability), in the site's and a Path's
 * version history: the summary line ("took in 4 suggestions by Ana and Ben, 1 rejected") from the
 * counts the version carries, and, opened, the suggestions themselves: who made each, its page, a
 * word diff, and who accepted or rejected it. The credit belongs to the version, so it lasts as
 * long as the version and comes back with it on a rollback.
 */
import { pathForFile, peerName, type SuggestionCredit, type Version } from '@fling/shared'
import { useMe, useVersionSuggestions } from '../../hooks/queries'
import { errorMessage } from '../../lib/api'
import { fullDate, shortTimeAgo } from '../../lib/format'
import { creditLine, suggestionCard, versionCredit } from '../../lib/suggestions'
import { CardDiff, SuggesterAvatar } from '../review/SuggestionsPanel'

/** The version's credit line with a button that opens its suggestions, or nothing. */
export function VersionCreditLine({
  version,
  open,
  onToggle,
}: {
  version: Version
  open: boolean
  onToggle: () => void
}) {
  const counts = versionCredit(version)
  if (!counts) return null
  return (
    <button
      type="button"
      className="link link-hover block text-start text-xs"
      aria-expanded={open}
      onClick={onToggle}
    >
      {creditLine(counts, email => peerName(email))}
    </button>
  )
}

export function VersionCreditCards({
  name,
  versionId,
  folder,
}: {
  name: string
  versionId: string
  /** a Path's version: its folder */
  folder?: string
}) {
  const credit = useVersionSuggestions(name, versionId, true, folder)
  const me = useMe().data?.email
  if (credit.isPending) {
    return <span className="loading loading-spinner loading-xs text-muted" role="status" />
  }
  if (credit.isError) return <p className="text-xs text-error">{errorMessage(credit.error)}</p>
  const items = [
    ...credit.data.took.map(c => ({ c, took: true })),
    ...credit.data.rejected.map(c => ({ c, took: false })),
  ]
  if (items.length === 0) return <p className="text-xs text-muted">No suggestions.</p>
  return (
    <ul className="suggestion-list p-0" aria-label="Suggestions this version took in or rejected">
      {items.map(({ c, took }) => (
        <CreditCard key={c.id} c={c} took={took} me={me} />
      ))}
    </ul>
  )
}

function CreditCard({ c, took, me }: { c: SuggestionCredit; took: boolean; me?: string }) {
  const name = peerName(c.by, c.byName)
  const decider = c.decidedBy === me ? 'you' : peerName(c.decidedBy)
  const card = suggestionCard({
    kind: 'inner',
    table: /^Table: /.test(c.beforeText),
    after: '',
    beforeText: c.beforeText,
    afterText: c.afterText,
  })
  return (
    <li className="suggestion-card" data-stale={!took || undefined}>
      <div className="suggestion-head">
        <SuggesterAvatar email={c.by} name={name} />
        <b>{c.by === me ? 'You' : name}</b>
        <span aria-hidden>·</span>
        <time dateTime={c.at} title={fullDate(c.at)}>
          {shortTimeAgo(c.at)}
        </time>
        <span aria-hidden>·</span>
        <span className="suggestion-page">{pathForFile(c.file)}</span>
        <span aria-hidden>·</span>
        <span className={took ? '' : 'text-error'} title={fullDate(c.decidedAt)}>
          {took ? 'accepted' : 'rejected'} by {decider}
        </span>
      </div>
      <CardDiff card={card} />
    </li>
  )
}
