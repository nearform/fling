/**
 * A comment's text field (the composer, a reply, an edit) that suggests people as `@` is typed:
 * the site's people who can see it (`GET /api/sites/:name/people`), filtered by what follows the
 * `@`. ↑/↓ move through them, Enter or Tab puts the chosen one's address in, Esc closes the list.
 * Under the field, a mention of someone who can't see the site is marked before it is posted: it
 * stays plain text and they are not told.
 *
 * Mentions are `@<email>` in the text (`mentionsIn`), so the field holds plain text throughout.
 */
import { mentionsIn } from '@fling/shared'
import { ExclamationTriangleIcon } from '@heroicons/react/24/outline'
import {
  forwardRef,
  type KeyboardEvent,
  type TextareaHTMLAttributes,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useMentionCheck, useSitePeople } from '../../hooks/queries'
import { insertMention, mentionAt, suggestPeople } from '../../lib/review'

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & {
  /** the site */
  site: string
  value: string
  onValue: (value: string) => void
  /** the reviewer, never suggested */
  me?: string | null
}

export const MentionField = forwardRef<HTMLTextAreaElement, Props>(function MentionField(
  { site, value, onValue, me, onKeyDown, onFocus, onBlur, onSelect, ...rest },
  ref
) {
  const field = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(ref, () => field.current as HTMLTextAreaElement)
  const listId = useId()
  const [used, setUsed] = useState(false)
  const [focused, setFocused] = useState(false)
  const [caret, setCaret] = useState<number | null>(null)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const pendingCaret = useRef<number | null>(null)
  const people = useSitePeople(site, used || value.includes('@'))

  const typing = focused && caret !== null ? mentionAt(value, caret) : null
  const suggestions = useMemo(
    () => (typing && people.data ? suggestPeople(people.data.people, typing.query, me) : []),
    [typing?.query, typing, people.data, me]
  )
  const open = typing !== null && suggestions.length > 0 && dismissed !== typing.start

  const unlisted = useMemo(() => {
    if (!people.data) return []
    const listed = new Set(people.data.people.map(p => p.email))
    return mentionsIn(value)
      .filter(e => !listed.has(e))
      .sort()
  }, [value, people.data])
  const cannotSee = useMentionCheck(site, unlisted).data ?? []

  useEffect(() => {
    if (active >= suggestions.length) setActive(0)
  }, [suggestions.length, active])

  useEffect(() => {
    const at = pendingCaret.current
    if (at === null || !field.current) return
    pendingCaret.current = null
    field.current.setSelectionRange(at, at)
    setCaret(at)
  })

  const trackCaret = () => setCaret(field.current?.selectionStart ?? null)

  const choose = (email: string) => {
    if (!typing || caret === null) return
    const next = insertMention(value, typing.start, caret, email)
    pendingCaret.current = next.caret
    onValue(next.text)
  }

  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const step = e.key === 'ArrowDown' ? 1 : -1
        setActive(i => (i + step + suggestions.length) % suggestions.length)
        return
      }
      if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) || e.key === 'Tab') {
        const person = suggestions[active]
        if (person) {
          e.preventDefault()
          choose(person.email)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setDismissed(typing.start)
        return
      }
    }
    onKeyDown?.(e)
  }

  return (
    <div className="review-mention-field">
      <textarea
        {...rest}
        ref={field}
        value={value}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        onChange={e => {
          onValue(e.target.value)
          setCaret(e.target.selectionStart)
        }}
        onKeyDown={keyDown}
        onKeyUp={trackCaret}
        onClick={trackCaret}
        onSelect={e => {
          trackCaret()
          onSelect?.(e)
        }}
        onFocus={e => {
          setUsed(true)
          setFocused(true)
          trackCaret()
          onFocus?.(e)
        }}
        onBlur={e => {
          setFocused(false)
          onBlur?.(e)
        }}
      />
      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label="People to mention"
          className="review-mentions popover-surface"
        >
          {suggestions.map((p, i) => (
            <div
              key={p.email}
              id={`${listId}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              className="review-mention-option"
              // Keep focus in the field, so the pick lands where the reviewer is typing.
              onMouseDown={e => e.preventDefault()}
              onClick={() => choose(p.email)}
              onMouseEnter={() => setActive(i)}
            >
              {p.name && <span className="truncate font-medium">{p.name}</span>}
              <span className="truncate text-xs text-secondary">{p.email}</span>
            </div>
          ))}
        </div>
      )}
      {cannotSee.length > 0 && (
        <p className="review-mention-warning text-xs" role="status">
          <ExclamationTriangleIcon className="h-3.5 w-3.5 flex-none" aria-hidden />
          <span>
            {cannotSee.map(e => `@${e}`).join(', ')} can't see this site: they won't be mentioned or
            told.
          </span>
        </p>
      )}
    </div>
  )
})
