/**
 * The review header's mode controls (`suggestEdits` capability): the Comment | Suggest switch, a
 * radio group, and Show suggestions. The switch is shown to everyone; Suggest is locked for whoever
 * can't suggest, and its tooltip says why. Show suggestions, for people who can see suggestions, is
 * one setting for both modes: off, the page shows its published blocks in either. On narrow
 * headers the labels give way to icons (the stylesheet's container queries), and nothing moves
 * between modes.
 */
import {
  ChatBubbleLeftEllipsisIcon,
  EyeIcon,
  LockClosedIcon,
  PencilIcon,
} from '@heroicons/react/24/outline'
import { type KeyboardEvent, useId, useRef } from 'react'
import type { ReviewMode } from '../../lib/suggestions'

export function ModeSwitch({
  mode,
  onMode,
  locked,
}: {
  mode: ReviewMode
  onMode: (mode: ReviewMode) => void
  /** why the reader can't suggest (Suggest is locked), or null when they can */
  locked: { title: string; detail: string } | null
}) {
  const tipId = useId()
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const modes: { value: ReviewMode; label: string; title: string; disabled: boolean }[] = [
    {
      value: 'comment',
      label: 'Comment',
      title: 'Comment (C): pins and threads on the published page',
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

export function ShowSuggestions({
  on,
  onChange,
}: {
  on: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <label className="review-show" title="Show suggestions on the page">
      <input
        type="checkbox"
        className="toggle toggle-xs"
        checked={on}
        onChange={e => onChange(e.target.checked)}
      />
      <span className="review-show-label">Show suggestions</span>
      <EyeIcon className="review-show-icon" aria-hidden />
    </label>
  )
}
