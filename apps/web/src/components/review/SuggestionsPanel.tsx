/**
 * The review panel's Suggestions tab (`suggestEdits` capability): the site's suggested edits as
 * inset cards, each with who made it, when, its page and a word diff of its block, then what the
 * reader may do: its author ticks Accept (on by default) or rejects it, the person who made it
 * drops it. A stale suggestion (its block changed since) is marked and left out. The reader's own
 * suggestions someone else's replaced come first, with their text to copy. A quiet footnote says
 * how many of the page's blocks take suggestions. For the site's owners and publishers, a footer
 * publishes the accepted ones now, or copies instructions for an agent that keeps the site's
 * source to take them in with its next publish.
 */
import type { Suggestion } from '@fling/shared'
import { peerName } from '@fling/shared'
import type { ReactNode } from 'react'
import { fullDate, shortTimeAgo } from '../../lib/format'
import { initials } from '../../lib/live'
import {
  type SuggestionCard as Card,
  SCRIPTED_WHY,
  suggesterName,
  suggestionCard,
} from '../../lib/suggestions'
import type { DiffPart } from '../../lib/word-diff'

/** A person's colour for their avatar, the same for them everywhere. */
export function avatarColour(email: string): string {
  let h = 0
  for (const c of email) h = (h * 31 + c.charCodeAt(0)) % 360
  return `hsl(${h} 60% 45%)`
}

export function SuggesterAvatar({ email, name }: { email: string; name: string }) {
  return (
    <span
      className="suggestion-avatar"
      style={{ backgroundColor: avatarColour(email) }}
      aria-hidden
    >
      {initials(name).slice(0, 1)}
    </span>
  )
}

function DiffSpan({ part }: { part: DiffPart }) {
  if (part.type === 'same') return <>{part.text}</>
  const Tag = part.type
  return (
    <Tag>
      <span className="sr-only">{part.type === 'del' ? 'removed: ' : 'added: '}</span>
      {part.text}
    </Tag>
  )
}

export function Diff({ parts, before }: { parts: readonly DiffPart[]; before?: ReactNode }) {
  return (
    <p className="suggestion-diff">
      {before}
      {parts.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a diff's parts are its order, never moved
        <DiffSpan key={i} part={p} />
      ))}
    </p>
  )
}

const EMPTY_CELL = '(empty)'

/** A table's changes, row by row: "Table: 1 row added: …", then each changed cell "Feb → March". */
function TableLines({ table }: { table: NonNullable<Card['table']> }) {
  return (
    <div className="suggestion-diff">
      {table.lines.map((l, i) => {
        const Mark = l.mark
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the lines are the change's order, never moved
          <p key={i}>
            {i === 0 && 'Table: '}
            {l.label !== null ? (
              <>
                <Mark>{l.label}</Mark>
                {l.text && `: ${l.text}`}
              </>
            ) : (
              <>
                <del>
                  <span className="sr-only">changed from: </span>
                  {l.text || EMPTY_CELL}
                </del>
                {' → '}
                <ins>
                  <span className="sr-only">to: </span>
                  {l.after || EMPTY_CELL}
                </ins>
              </>
            )}
          </p>
        )
      })}
      {table.more > 0 && (
        <p className="suggestion-kind">
          and {table.more} more {table.more === 1 ? 'change' : 'changes'}
        </p>
      )}
    </div>
  )
}

/**
 * A card's diff. A table says what changed row by row ("Table: 1 row added · …", changed cells as
 * "February → March"), or, when its text can't be read as rows, its change of shape and a word diff.
 */
export function CardDiff({ card }: { card: Card }) {
  return (
    <>
      {card.table ? (
        <TableLines table={card.table} />
      ) : (
        <Diff
          parts={card.diff}
          before={
            card.kind === 'table' && (
              <>
                Table:{' '}
                {card.shape.length > 0 ? <ins>{card.shape.join(', ')}</ins> : 'cells changed'}
                {' · '}
              </>
            )
          }
        />
      )}
      {card.kindLine && <p className="suggestion-kind">{card.kindLine}</p>}
    </>
  )
}

export function SuggestionsPanel({
  cards,
  replaced,
  me,
  unticked,
  onTick,
  onShow,
  selected,
  onRemove,
  onCopy,
  busy,
  note,
  emptyText,
}: {
  cards: readonly Suggestion[]
  replaced: readonly Suggestion[]
  me: string | undefined
  /** the waiting suggestions the author unticked, which Publish accepted leaves out */
  unticked: ReadonlySet<string>
  onTick: (id: string, accept: boolean) => void
  /** a suggestion picked: go to its page and show its block */
  onShow: (s: Suggestion) => void
  /** the suggestion last picked */
  selected: string | null
  /** drop (the reader's own) or reject (an author's) */
  onRemove: (s: Suggestion, how: 'drop' | 'reject' | 'dismiss') => void
  onCopy: (text: string) => void
  busy: boolean
  /** the footnote on the page's blocks, when the shell has analysed it */
  note: { text: string; why: boolean } | null
  emptyText: string
}) {
  return (
    <ul className="suggestion-list" aria-label="Suggestions">
      {replaced.map(s => (
        <li key={s.id} className="suggestion-card" data-replaced>
          <div className="suggestion-head">
            {s.replacedBy && (
              <SuggesterAvatar email={s.replacedBy.by} name={peerName(s.replacedBy.by)} />
            )}
            <span className="min-w-0">
              <b>{s.replacedBy ? peerName(s.replacedBy.by) : 'Someone'}</b> replaced your suggestion
              {' · '}
              <time dateTime={s.at} title={fullDate(s.at)}>
                {shortTimeAgo(s.at)}
              </time>
            </span>
          </div>
          <p className="suggestion-diff">Yours: “{s.afterText}”</p>
          <div className="suggestion-acts">
            <button type="button" className="btn btn-xs" onClick={() => onCopy(s.afterText)}>
              Copy my text
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              disabled={busy}
              onClick={() => onRemove(s, 'dismiss')}
            >
              Dismiss
            </button>
          </div>
        </li>
      ))}
      {cards.map(s => (
        <SuggestionItem
          key={s.id}
          s={s}
          me={me}
          accepted={!unticked.has(s.id)}
          onTick={on => onTick(s.id, on)}
          onShow={() => onShow(s)}
          selected={selected === s.id}
          onRemove={how => onRemove(s, how)}
          busy={busy}
        />
      ))}
      {cards.length + replaced.length === 0 && <li className="suggestion-empty">{emptyText}</li>}
      {note && (
        <li className="suggestion-note">
          {note.text}{' '}
          {note.why && (
            <details className="inline">
              <summary className="link">Why?</summary>
              <span className="block pbs-1">{SCRIPTED_WHY}</span>
            </details>
          )}
        </li>
      )}
    </ul>
  )
}

function SuggestionItem({
  s,
  me,
  accepted,
  onTick,
  onShow,
  selected,
  onRemove,
  busy,
}: {
  s: Suggestion
  me: string | undefined
  accepted: boolean
  onTick: (on: boolean) => void
  onShow: () => void
  selected: boolean
  onRemove: (how: 'drop' | 'reject') => void
  busy: boolean
}) {
  const name = s.by === me ? 'You' : suggesterName(s)
  const stale = s.status === 'stale'
  const card = suggestionCard(s)
  const decide = s.canDecide && !stale
  return (
    // A click anywhere but its controls shows the block on its page; the page chip is the
    // keyboard's way to the same.
    <li
      className="suggestion-card"
      data-stale={stale || undefined}
      data-selected={selected || undefined}
      onClick={e => {
        if (!(e.target as Element).closest('button, input, label, a, summary')) onShow()
      }}
    >
      <div className="suggestion-head">
        <SuggesterAvatar email={s.by} name={suggesterName(s)} />
        <b>{name}</b>
        <span aria-hidden>·</span>
        <time dateTime={s.at} title={fullDate(s.at)}>
          {shortTimeAgo(s.at)}
        </time>
        <span aria-hidden>·</span>
        <button
          type="button"
          className="suggestion-page"
          title={`Show it on ${s.path}`}
          onClick={onShow}
        >
          {s.path}
        </button>
        {stale && <span className="suggestion-stale">Stale</span>}
      </div>
      <CardDiff card={card} />
      {stale && (
        <p className="suggestion-kind">
          {s.by === me
            ? 'This block changed since, so it won’t be taken in. Redo it, or drop it.'
            : `This block changed since. It won’t be taken in; ${suggesterName(s)} can redo or drop it.`}
        </p>
      )}
      {(decide || s.canDrop || s.canDecide) && (
        <div className="suggestion-acts">
          {decide && (
            <label className="suggestion-accept">
              <input
                type="checkbox"
                className="checkbox checkbox-xs checkbox-primary"
                checked={accepted}
                onChange={e => onTick(e.target.checked)}
              />
              Accept
            </label>
          )}
          {s.canDecide ? (
            <button
              type="button"
              className="btn btn-xs btn-ghost ms-auto"
              disabled={busy}
              onClick={() => onRemove(s.canDrop && s.by === me ? 'drop' : 'reject')}
            >
              Reject
            </button>
          ) : (
            s.canDrop && (
              <button
                type="button"
                className="btn btn-xs btn-ghost ms-auto"
                disabled={busy}
                onClick={() => onRemove('drop')}
              >
                Drop
              </button>
            )
          )}
        </div>
      )}
    </li>
  )
}

/** The footer for owners and publishers: Publish accepted, and Copy for your agent. */
export function SuggestionsFooter({
  accepted,
  publishing,
  onPublish,
  onCopyAgent,
}: {
  accepted: number
  publishing: boolean
  onPublish: () => void
  onCopyAgent: () => void
}) {
  return (
    <div className="suggestion-foot">
      <div className="suggestion-foot-buttons">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={accepted === 0 || publishing}
          onClick={onPublish}
        >
          {publishing && <span className="loading loading-spinner loading-xs" aria-hidden />}
          Publish accepted ({accepted})
        </button>
        <button
          type="button"
          className="btn btn-sm"
          title="Copy instructions for your agent"
          onClick={onCopyAgent}
        >
          Copy for your agent
        </button>
      </div>
      <p>
        Publish accepted makes a new version now, with every other byte as you wrote it. If an agent
        keeps this site’s source, copy its instructions instead so it takes them in with its next
        publish.
      </p>
    </div>
  )
}
