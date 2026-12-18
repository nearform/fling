/**
 * The new comment: one soft line ("Add a comment…") until it is used, then a field with a focus
 * ring holding what it is pinned to (a line above the text: the selected text as a one-line quote,
 * or "Pinned box" / "Pinned spot", with × to remove the pin), the text, and one row with the kind
 * of comment on the left and the ✕ and post buttons on the right (FieldButtons), the Shift+Enter
 * hint under it. The row never wraps: when the field is narrow the kinds show their icons only. It stays open while it holds text or a pin, or while one is being placed, and closes
 * after posting or cancelling. `focusRequest` changing brings it into view and focuses it.
 *
 * It offers two kinds of comment, as chips: **Pin** (comment mode: click a spot, drag a box or
 * select text in the page) and **Note**, a page note with no pin. A placed pin or
 * selected text makes it a Pin.
 *
 * When comment-kind forms apply to the page, a type picker offers them beside "Comment": choosing
 * one puts the form where the text was, and the response is posted with the pin like a comment.
 *
 * Typing `@` suggests people to mention (MentionField).
 *
 * Selecting text in the page focuses the field, so copying (Ctrl+C, ⌘C) with nothing selected in it
 * copies the text selected in the page (`selectedText`), as it would have before the focus moved.
 */
import type { CommentAnchor, FieldError, FormDefinition } from '@fling/shared'
import { DocumentTextIcon, MapPinIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { useEffect, useRef, useState } from 'react'
import { useCommentActions } from '../../hooks/queries'
import { useLocalStoragePreference } from '../../hooks/useLocalStoragePreference'
import { ApiError } from '../../lib/api'
import { copyText } from '../../lib/clipboard'
import { commentTypeKey, composerFormId } from '../../lib/review'
import { isCopyKey, isSendKey } from '../../lib/review-shortcuts'
import { FieldButtons } from './FieldButtons'
import { LazyResponseForm } from './Forms'
import { MentionField } from './MentionField'

export function Composer({
  name,
  path,
  canCreate,
  pin,
  selectedText,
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
  /** the text selected in the page that the pin holds, as selected */
  selectedText?: string | undefined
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
    <>
      <span className="review-kinds" role="group" aria-label="Kind of comment">
        <button
          type="button"
          className="review-kind"
          aria-pressed={pinned}
          onClick={() => {
            if (pin) return
            onPlacing(!placing)
          }}
          title="Click a spot or drag a box in the page, or select text in it: the pin stays on that element as the page scrolls. Shortcut: C, or hold Alt (⌥) and click or drag in the page"
        >
          <MapPinIcon aria-hidden />
          <span className="review-kind-label">Pin</span>
        </button>
        <button
          type="button"
          className="review-kind"
          aria-pressed={!pinned}
          onClick={() => {
            onClearPin()
            if (placing) onPlacing(false)
          }}
          title="A note on this page, with no pin"
        >
          <DocumentTextIcon aria-hidden />
          <span className="review-kind-label">Note</span>
        </button>
      </span>
    </>
  )
  // What the comment is pinned to, on its own line above the text: the selected text as a quote,
  // else a box or a spot; while a pin is being placed, how to place it.
  const context = pin ? (
    <div className="review-pin-context">
      {pin.quote ? (
        <q className="review-quote review-pin-quote" title={pin.quote}>
          {pin.quote}
        </q>
      ) : (
        <span className="review-field-hint">
          {pin.ew !== undefined || pin.docW !== undefined ? 'Pinned box' : 'Pinned spot'}
        </span>
      )}
      <button
        type="button"
        className="review-field-cancel review-pin-remove"
        aria-label="Remove the pin"
        title="Remove the pin"
        onClick={onClearPin}
      >
        <XMarkIcon aria-hidden />
      </button>
    </div>
  ) : placing ? (
    <p className="review-field-hint">Click, drag or select text in the page</p>
  ) : null
  const hint = <p className="review-field-hint review-field-note">Shift+Enter for a new line</p>
  return (
    <div
      ref={box}
      role="group"
      aria-label="New comment"
      className="review-composer"
      data-expanded={expanded || undefined}
      onFocus={() => setActive(true)}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setActive(false)
      }}
    >
      <label htmlFor={form ? undefined : 'review-new'} className="sr-only">
        {form ? form.title : pinned ? 'Comment' : 'Page note'} on {path}
      </label>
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
        <>
          {context}
          <div className="review-field-row">{kind}</div>
          <LazyResponseForm
            key={`${form.id}\u0000${round}`}
            form={form}
            idPrefix={`new-${form.id}`}
            errors={errors}
            disabled={actions.respond.isPending}
            onChange={() => setErrors(e => (e.length ? [] : e))}
            onSubmit={respond}
          >
            <div className="review-field-row">
              <FieldButtons
                submitLabel="Post"
                disabled={actions.respond.isPending}
                onCancel={cancel}
              />
            </div>
          </LazyResponseForm>
        </>
      ) : (
        <form className="review-field" data-expanded={expanded || undefined} onSubmit={submit}>
          {expanded && context}
          <div className="review-field-line">
            <MentionField
              ref={field}
              site={name}
              me={me}
              id="review-new"
              rows={1}
              className="review-textarea"
              value={body}
              onValue={setBody}
              onKeyDown={e => {
                if (isSendKey({ ...e, isComposing: e.nativeEvent.isComposing })) {
                  e.preventDefault()
                  submit(e)
                }
                const f = e.currentTarget
                if (selectedText && isCopyKey(e) && f.selectionStart === f.selectionEnd) {
                  e.preventDefault()
                  copyText(selectedText).catch(() => {})
                }
                if (e.key === 'Escape' && !body.trim()) {
                  e.stopPropagation()
                  cancel()
                }
              }}
              placeholder={expanded ? 'What should change?' : 'Add a comment…'}
              maxLength={4000}
            />
          </div>
          {expanded && (
            <>
              <div className="review-field-row">
                {kind}
                <FieldButtons
                  submitLabel="Post comment"
                  disabled={!body.trim() || actions.add.isPending}
                  onCancel={cancel}
                />
              </div>
              {hint}
            </>
          )}
        </form>
      )}
    </div>
  )
}
