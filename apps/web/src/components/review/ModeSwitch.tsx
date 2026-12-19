/**
 * The review header's mode controls (`suggestEdits` capability): the Comment | Suggest switch, a
 * radio group, and the Show menu. The switch is shown to everyone; Suggest is locked for whoever
 * can't suggest, and its tooltip says why. Show holds the comment pins and, for people who can see
 * suggestions, the suggestions: each one setting for both modes (suggestions off, the page shows its
 * published blocks in either). On narrow
 * headers the labels give way to icons (the stylesheet's container queries), and nothing moves
 * between modes.
 */
import {
  ChatBubbleLeftEllipsisIcon,
  EyeIcon,
  EyeSlashIcon,
  LockClosedIcon,
  PencilIcon,
} from '@heroicons/react/24/outline'
import { type KeyboardEvent, useId, useRef } from 'react'
import type { ReviewMode } from '../../lib/suggestions'
import { Menu } from './Menu'

export function ModeSwitch({
  mode,
  onMode,
  locked,
  placing = false,
}: {
  mode: ReviewMode
  onMode: (mode: ReviewMode) => void
  /** a comment is being placed: Comment shows it, as Add comment did */
  placing?: boolean
  /** why the reader can't suggest (Suggest is locked), or null when they can */
  locked: { title: string; detail: string } | null
}) {
  const tipId = useId()
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const modes: { value: ReviewMode; label: string; title: string; disabled: boolean }[] = [
    {
      value: 'comment',
      label: 'Comment',
      title:
        'Comment (C): pins and threads on the published page. Click again, or press C, to add one',
      disabled: false,
    },
    {
      value: 'suggest',
      label: 'Suggest',
      title: locked
        ? `${locked.title} ${locked.detail}`.trim()
        : 'Suggest (S): change text in place; the site’s owners decide what to take in',
      disabled: locked !== null,
    },
  ]
  // A radio group: the arrow keys move between the modes it can take.
  const onKey = (e: KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const next: ReviewMode = mode === 'comment' && !locked ? 'suggest' : 'comment'
    onMode(next)
    buttons.current[next === 'comment' ? 0 : 1]?.focus()
  }
  return (
    <div className="review-mode-wrap">
      <div
        className="review-mode"
        role="radiogroup"
        aria-label="Mode"
        aria-describedby={locked ? tipId : undefined}
        onKeyDown={onKey}
      >
        {modes.map((m, i) => (
          <button
            key={m.value}
            ref={el => {
              buttons.current[i] = el
            }}
            type="button"
            role="radio"
            aria-checked={mode === m.value}
            aria-disabled={m.disabled || undefined}
            tabIndex={mode === m.value ? 0 : -1}
            title={m.title}
            data-placing={(m.value === 'comment' && placing) || undefined}
            onClick={() => !m.disabled && onMode(m.value)}
          >
            {m.value === 'comment' ? (
              <ChatBubbleLeftEllipsisIcon aria-hidden />
            ) : m.disabled ? (
              <LockClosedIcon aria-hidden />
            ) : (
              <PencilIcon aria-hidden />
            )}
            <span className="review-mode-label">{m.label}</span>
          </button>
        ))}
      </div>
      {locked && (
        <div id={tipId} role="tooltip" className="review-mode-tip">
          <strong>{locked.title}</strong> {locked.detail}
        </div>
      )}
    </div>
  )
}

/**
 * What the page shows over the site, in either mode: the comment pins (Shift+C) and, for people who
 * can see suggestions, the suggestions. One eye with a menu of the two: struck through when both
 * are hidden, with a dot when one is.
 */
export function ShowMenu({
  pins,
  onPins,
  suggestions,
  onSuggestions,
}: {
  pins: boolean
  onPins: (on: boolean) => void
  /** null: this reader doesn't see suggestions */
  suggestions: boolean | null
  onSuggestions: (on: boolean) => void
}) {
  const shown = [pins, ...(suggestions === null ? [] : [suggestions])]
  const none = shown.every(on => !on)
  const some = !none && shown.some(on => !on)
  const summary = none
    ? 'Nothing shown on the page'
    : some
      ? `Showing ${pins ? 'comment pins' : 'suggestions'} only`
      : suggestions === null
        ? 'Showing comment pins'
        : 'Showing comment pins and suggestions'
  return (
    <Menu
      label={`Show on the page: ${summary}`}
      className="review-show-menu"
      buttonClassName="review-show-button btn btn-ghost btn-sm"
      button={
        <>
          {none ? <EyeSlashIcon aria-hidden /> : <EyeIcon aria-hidden />}
          <span className="review-show-label">Show</span>
          {some && <span className="review-show-dot" aria-hidden />}
        </>
      }
    >
      {() => (
        <div className="review-show-items">
          <label className="review-show-item">
            <input
              type="checkbox"
              className="toggle toggle-xs"
              checked={pins}
              onChange={e => onPins(e.target.checked)}
            />
            <span>Comment pins</span>
            <span className="review-show-keys" title="Shift C">
              <kbd>⇧</kbd>
              <kbd>C</kbd>
            </span>
          </label>
          {suggestions !== null && (
            <label className="review-show-item">
              <input
                type="checkbox"
                className="toggle toggle-xs"
                checked={suggestions}
                onChange={e => onSuggestions(e.target.checked)}
              />
              <span>Suggestions</span>
              <span className="review-show-keys" title="Shift S">
                <kbd>⇧</kbd>
                <kbd>S</kbd>
              </span>
            </label>
          )}
        </div>
      )}
    </Menu>
  )
}
