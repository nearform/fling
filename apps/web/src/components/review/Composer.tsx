/**
 * The new comment: one line ("Add a comment…") until it is used, then the full composer. It stays
 * open while it holds text or a pin, or while one is being placed, and closes after posting or
 * cancelling. `focusRequest` changing brings it into view and focuses it.
 *
 * It offers two kinds of comment: **Pin** (comment mode: click a spot, drag a box or select text
 * in the page) and **Note on this page**, a page note with no pin. A placed pin or selected text
 * makes it a Pin.
 *
 * When comment-kind forms apply to the page, a type picker offers them beside "Comment": choosing
 * one puts the form where the text was, and the response is posted with the pin like a comment.
 *
 * Typing `@` suggests people to mention (MentionField).
 */
import type { CommentAnchor, FieldError, FormDefinition } from '@fling/shared'
import { DocumentTextIcon, MapPinIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useEffect, useRef, useState } from 'react'
import { useCommentActions } from '../../hooks/queries'
import { useLocalStoragePreference } from '../../hooks/useLocalStoragePreference'
import { ApiError } from '../../lib/api'
import { commentTypeKey, composerFormId } from '../../lib/review'
import { isSendKey } from '../../lib/review-shortcuts'
import { LazyResponseForm } from './Forms'
import { MentionField } from './MentionField'

export function Composer({
  name,
  path,
  canCreate,
  pin,
  placing,
  focusRequest,
  onPlacing,
  onClearPin,
  forms,
  me,
}: {
  name: string
  path: string
  canCreate: boolean
  pin: CommentAnchor | null
  placing: boolean
  focusRequest: number
  onPlacing: (on: boolean) => void
  onClearPin: () => void
  /** the comment-kind forms that apply to this page */
  forms: FormDefinition[]
  /** the reviewer's address */
  me?: string | null
}) {
  const actions = useCommentActions(name)
  const [body, setBody] = useState('')
  const [active, setActive] = useState(false)
  // `null` until a type is picked in this composer; the pick is also remembered for the site.
  const [picked, setPicked] = useState<string | null>(null)
  const [remembered, setRemembered] = useLocalStoragePreference(commentTypeKey(name), '')
  const [errors, setErrors] = useState<FieldError[]>([])
  // Bumped after a response is posted, so the next one starts empty.
  const [round, setRound] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const inUse = active || body.trim() !== '' || pin !== null || placing
  const formId = composerFormId({ picked, remembered, inUse, formIds: forms.map(f => f.id) })
  const form = forms.find(f => f.id === formId) ?? null
  const expanded = inUse || form !== null
  const pinned = pin !== null || placing

  useEffect(() => {
    if (focusRequest === 0) return
    box.current?.scrollIntoView({ block: 'nearest' })
    field.current?.focus({ preventScroll: true })
  }, [focusRequest])

  if (!canCreate) return null
  const close = () => {
    setActive(false)
    field.current?.blur()
  }
  const done = () => {
    setBody('')
    setPicked(null)
    setErrors([])
    setRound(n => n + 1)
    onClearPin()
    close()
  }
  const submit = (e: { preventDefault(): void }) => {
    e.preventDefault()
    if (!body.trim()) return
    actions.add.mutate({ body, path, ...(pin ? { anchor: pin } : {}) }, { onSuccess: done })
  }
  const respond = (data: Record<string, unknown>) => {
    if (!form) return
    actions.respond.mutate(
      { path, ...(pin ? { anchor: pin } : {}), response: { formId: form.id, data } },
      {
        onSuccess: done,
        onError: e => setErrors(e instanceof ApiError ? e.fieldErrors : []),
      }
    )
  }
  const cancel = () => {
    setBody('')
    setPicked(null)
    setErrors([])
    onClearPin()
    if (placing) onPlacing(false)
    close()
  }
  const kind = (
    <div className="flex flex-wrap items-center gap-2">
      <div className="join" role="group" aria-label="Kind of comment">
        <button
          type="button"
          className={`btn btn-xs join-item ${pinned ? 'btn-active' : ''}`}
          aria-pressed={pinned}
          onClick={() => {
            if (pin) return
            onPlacing(!placing)
          }}
          title="Click a spot or drag a box in the page, or select text in it: the pin stays on that element as the page scrolls. Shortcut: C, or hold Alt (⌥) and click or drag in the page"
        >
          <MapPinIcon className="h-3.5 w-3.5" aria-hidden /> Pin
        </button>
        <button
          type="button"
          className={`btn btn-xs join-item ${pinned ? '' : 'btn-active'}`}
          aria-pressed={!pinned}
          onClick={() => {
            onClearPin()
            if (placing) onPlacing(false)
          }}
          title="A note about the page as a whole, with no pin"
        >
          <DocumentTextIcon className="h-3.5 w-3.5" aria-hidden /> Note on this page
        </button>
      </div>
      {pin && (
        <span className="badge badge-sm tone-primary h-auto min-w-0 max-w-full gap-1">
          {pin.quote ? (
            <span className="truncate" title={pin.quote}>
              “{pin.quote}”
            </span>
          ) : (
            <span>{pin.ew !== undefined || pin.docW !== undefined ? 'Pinned box' : 'Pinned'}</span>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-xs btn-square h-4 min-h-4 w-4"
            aria-label="Remove the pin"
            onClick={onClearPin}
          >
            <XMarkIcon className="h-3 w-3" aria-hidden />
          </button>
        </span>
      )}
      {placing && !pin && (
        <span className="text-xs text-secondary">Click, drag or select text in the page</span>
      )}
    </div>
  )
  const footer = (submitLabel: string, disabled: boolean) => (
    <div className="flex items-center justify-end gap-1">
      <button type="button" className="btn btn-ghost btn-sm" onClick={cancel}>
        Cancel
      </button>
      <button type="submit" className="btn btn-primary btn-sm" disabled={disabled}>
        {submitLabel}
      </button>
    </div>
  )
  return (
    <div
      ref={box}
      role="group"
      aria-label="New comment"
      className="review-composer surface-panel !p-2"
      data-expanded={expanded || undefined}
      onFocus={() => setActive(true)}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setActive(false)
      }}
    >
      <label
        htmlFor={form ? undefined : 'review-new'}
        className={expanded ? 'min-w-0 truncate text-sm text-secondary' : 'sr-only'}
      >
        {form ? form.title : pinned ? 'Comment' : 'Page note'} on{' '}
        <span className="font-mono">{path}</span>
      </label>
      {expanded && kind}
      {expanded && forms.length > 0 && (
        // The comment types side by side, so the forms are seen before anyone types; a long
        // list wraps onto more rows instead of widening the panel.
        <div className="join flex-wrap" role="group" aria-label="Type">
          {[null, ...forms].map(f => {
            const on = (form?.id ?? null) === (f?.id ?? null)
            return (
              <button
                key={f?.id ?? ''}
                type="button"
                className={`btn btn-xs join-item h-auto min-h-6 max-w-full ${on ? 'btn-active' : ''}`}
                aria-pressed={on}
                onClick={() => {
                  setPicked(f?.id ?? '')
                  setRemembered(f?.id ?? '')
                  setErrors([])
                }}
              >
                <span className="truncate">{f?.title ?? 'Comment'}</span>
              </button>
            )
          })}
        </div>
      )}
      {form ? (
        <LazyResponseForm
          key={`${form.id}\u0000${round}`}
          form={form}
          idPrefix={`new-${form.id}`}
          errors={errors}
          disabled={actions.respond.isPending}
          onChange={() => setErrors(e => (e.length ? [] : e))}
          onSubmit={respond}
        >
          {footer('Post', actions.respond.isPending)}
        </LazyResponseForm>
      ) : (
        <form className="grid grid-cols-[minmax(0,1fr)] gap-2" onSubmit={submit}>
          <MentionField
            ref={field}
            site={name}
            me={me}
            id="review-new"
            rows={1}
            className="textarea review-textarea w-full"
            value={body}
            onValue={setBody}
            onKeyDown={e => {
              if (isSendKey({ ...e, isComposing: e.nativeEvent.isComposing })) {
                e.preventDefault()
                submit(e)
              }
              if (e.key === 'Escape' && !body.trim()) {
                e.stopPropagation()
                cancel()
              }
            }}
            placeholder={expanded ? 'What should change?' : 'Add a comment…'}
            maxLength={4000}
          />
          {expanded && footer('Comment', !body.trim() || actions.add.isPending)}
        </form>
      )}
    </div>
  )
}
