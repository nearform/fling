/**
 * A thread in the comments panel: the author's avatar in a column of its own, the pin's number as
 * a badge on its corner (a page icon for a page note), and everything else in a column aligned
 * under the author's name. The head row carries the name, a short time ("53m", the full date as
 * the tooltip), "edited", "Outdated" when it was written on another version than the live one, a
 * dot while something in it is unread, and the resolve check and a ⋯ menu (Copy link, and Edit and
 * Delete for whoever may), shown on hover, focus or selection.
 *
 * Not selected, it shows its first comment and "N replies · last by X, time" beside the repliers'
 * avatars; selected, every reply (smaller avatars, in the same column) and the reply box (only the
 * selected thread has one). A resolved thread is one line, "… · resolved by X", until selected.
 * Clicking anywhere on it that isn't a control selects it. Edit turns a comment's text into a
 * field in place, until it is saved or cancelled. Mentions (`@<email>`) show as chips with the
 * person's name (`CommentList.names`, else the address before the @) and the address as the
 * tooltip, the reviewer's own highlighted; a mention the server says would not reach its person
 * (`unreached`) stays plain text. Typing `@` in a reply or an edit suggests people (MentionField).
 * Under each comment's text are its reactions and the button to add one (Reactions).
 */
import {
  authorLabel,
  COMMENT_MAX_CHARS,
  type Comment,
  type CommentAuthor,
  type CommentList,
  type CommentThread,
  type FormDefinition,
  type FormsConfig,
  mentionParts,
  peerColour,
  peerName,
} from '@fling/shared'
import {
  CheckIcon,
  DocumentTextIcon,
  EllipsisHorizontalIcon,
  LinkIcon,
  PencilSquareIcon,
  TrashIcon,
} from '@heroicons/react/24/outline'
import { CheckCircleIcon } from '@heroicons/react/24/solid'
import { type ReactNode, useState } from 'react'
import { useCommentActions } from '../../hooks/queries'
import { copyText } from '../../lib/clipboard'
import { fullDate, shortTimeAgo, shortVersion } from '../../lib/format'
import { initials } from '../../lib/live'
import { editedAt, mentionName } from '../../lib/review'
import { isSendKey } from '../../lib/review-shortcuts'
import { showToast } from '../../lib/toast'
import { ConfirmModal } from '../ConfirmModal'
import { ResponseView } from './Forms'
import { MentionField } from './MentionField'
import { Menu, MenuItem } from './Menu'
import { ReactionPicker, Reactions } from './Reactions'

/** The id of a thread's reply field, for the R shortcut. */
export const replyFieldId = (threadId: string) => `reply-${threadId}`

/** Clicks on these act for themselves, not to select the thread. */
const CONTROLS = 'a, button, input, textarea, select, label, form, [role="dialog"], .review-menu'

export function Thread({
  name,
  thread,
  number,
  list,
  selected,
  hovered,
  unread,
  link,
  onSelect,
  onHover,
  config,
  me,
  unreached,
}: {
  name: string
  thread: CommentThread
  /** the pin's number; null for a page note */
  number: number | null
  list: CommentList
  selected: boolean
  hovered: boolean
  /** the unread comments' ids */
  unread: ReadonlySet<string>
  /** a link to this thread on the review page */
  link: string
  onSelect: () => void
  onHover: (on: boolean) => void
  config: FormsConfig | null
  /** the reviewer's address: mentions of them stand out */
  me?: string | null
  /** mentioned addresses the server says a mention would not reach: shown as plain text */
  unreached?: ReadonlySet<string>
}) {
  const { comment, replies } = thread
  const form = comment.response
    ? (config?.forms.find(f => f.id === comment.response?.formId) ?? null)
    : null
  const actions = useCommentActions(name)
  const [deleting, setDeleting] = useState<Comment | null>(null)
  /** the id of the comment being edited */
  const [editing, setEditing] = useState<string | null>(null)
  const edit = (c: Comment) => {
    if (!selected) onSelect()
    setEditing(c.id)
  }
  const editor = (c: Comment) =>
    editing === c.id ? (
      <EditBox name={name} comment={c} me={me} names={list.names} onDone={() => setEditing(null)} />
    ) : undefined
  const resolved = comment.resolvedAt !== null
  const current = list.site.currentVersionId
  const label = number === null ? 'page note' : `thread ${number}`

  const lead = (
    <span className="review-thread-avatar">
      <AuthorAvatar author={comment.author} names={list.names} />
      <button
        type="button"
        className={number === null ? 'review-number review-note-icon' : 'review-number'}
        aria-pressed={selected}
        title={number === null ? 'A note on this page: select it' : 'Show its pin'}
        onClick={onSelect}
      >
        {number === null ? (
          <>
            <DocumentTextIcon className="h-2.5 w-2.5" aria-hidden />
            <span className="sr-only">Page note</span>
          </>
        ) : (
          <>
            <span className="sr-only">Thread </span>
            {number}
          </>
        )}
      </button>
    </span>
  )
  /** A comment with no reactions offers the picker among its actions. */
  const picker = (c: Comment) =>
    c.reactions?.length === 0 && <ReactionPicker name={name} comment={c} me={me} align="end" />
  const threadActions = (
    <>
      {picker(comment)}
      {list.can.resolve && (
        <button
          type="button"
          className={`btn btn-ghost btn-xs btn-square review-resolve ${resolved ? 'is-resolved' : ''}`}
          aria-label={resolved ? `Reopen ${label}` : `Resolve ${label}`}
          title={resolved ? 'Reopen (E)' : 'Resolve (E)'}
          disabled={actions.resolve.isPending}
          onClick={() => actions.resolve.mutate({ id: comment.id, resolved: !resolved })}
        >
          {resolved ? (
            <CheckCircleIcon className="h-4 w-4" aria-hidden />
          ) : (
            <CheckIcon className="h-4 w-4" aria-hidden />
          )}
        </button>
      )}
      <Menu
        label={`More for ${label}`}
        buttonClassName="btn btn-ghost btn-xs btn-square"
        button={<EllipsisHorizontalIcon className="h-4 w-4" aria-hidden />}
      >
        {close => (
          <>
            <MenuItem
              icon={<LinkIcon className="h-4 w-4" aria-hidden />}
              onClick={() => {
                close()
                copyText(link).then(
                  () => showToast('Link to the thread copied'),
                  () => showToast('Could not copy the link', 'error')
                )
              }}
            >
              Copy link to thread
            </MenuItem>
            {comment.canEdit && (
              <MenuItem
                icon={<PencilSquareIcon className="h-4 w-4" aria-hidden />}
                onClick={() => {
                  close()
                  edit(comment)
                }}
              >
                Edit
              </MenuItem>
            )}
            {comment.canDelete && (
              <MenuItem
                danger
                icon={<TrashIcon className="h-4 w-4" aria-hidden />}
                onClick={() => {
                  close()
                  setDeleting(comment)
                }}
              >
                Delete thread
              </MenuItem>
            )}
          </>
        )}
      </Menu>
    </>
  )

  const lastReply = replies[replies.length - 1]
  const collapsedResolved = resolved && !selected
  // The repliers, latest first, each once: the collapsed thread's stack of avatars.
  const repliers = [
    ...new Map([...replies].reverse().map(r => [authorKey(r.author), r.author])).values(),
  ].slice(0, 3)

  return (
    <li
      id={`thread-${comment.id}`}
      className="review-thread"
      data-selected={selected || undefined}
      data-hovered={hovered || undefined}
      data-resolved={resolved || undefined}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onClick={e => {
        if (!selected && !(e.target as Element).closest(CONTROLS)) onSelect()
      }}
    >
      {lead}
      <div className="review-thread-main">
        {collapsedResolved ? (
          <div className="review-resolved-line">
            <CheckIcon className="review-resolved-icon" aria-hidden />
            <span className="min-w-0 truncate">
              <span className="sr-only">Resolved: </span>
              {comment.anchor?.quote ? `“${comment.anchor.quote}” ` : ''}
              <CommentText body={comment.body} me={me} names={list.names} unreached={unreached} />
            </span>
            {comment.resolvedBy && (
              <span className="shrink-0">
                · resolved by {authorName(comment.resolvedBy, list.names)}
              </span>
            )}
            <span className="review-comment-actions">{threadActions}</span>
          </div>
        ) : (
          <>
            <CommentBody
              comment={comment}
              current={current}
              unread={unread.has(comment.id)}
              form={form}
              actions={threadActions}
              clamp={!selected}
              quote={comment.anchor?.quote}
              editor={editor(comment)}
              me={me}
              names={list.names}
              unreached={unreached}
              footer={<Reactions name={name} comment={comment} me={me} />}
            />
            {!selected && replies.length > 0 && lastReply && (
              <button type="button" className="review-replies-summary" onClick={onSelect}>
                <span className="review-avatar-stack" aria-hidden>
                  {repliers.map(a => (
                    <AuthorAvatar key={authorKey(a)} author={a} names={list.names} size="xs" />
                  ))}
                </span>
                <span className="review-replies-count">
                  {replies.length} {replies.length === 1 ? 'reply' : 'replies'}
                </span>
                <span className="min-w-0 truncate">
                  · last by {authorName(lastReply.author, list.names)},{' '}
                  <time dateTime={lastReply.createdAt} title={fullDate(lastReply.createdAt)}>
                    {shortTimeAgo(lastReply.createdAt)}
                  </time>
                </span>
                {replies.some(r => unread.has(r.id)) && (
                  <span className="review-unread-dot" role="img" aria-label="unread" />
                )}
              </button>
            )}
            {selected && replies.length > 0 && (
              <ol className="review-replies">
                {replies.map(r => (
                  <li key={r.id}>
                    <CommentBody
                      comment={r}
                      current={current}
                      unread={unread.has(r.id)}
                      avatar
                      editor={editor(r)}
                      me={me}
                      names={list.names}
                      unreached={unreached}
                      footer={<Reactions name={name} comment={r} me={me} />}
                      actions={
                        <>
                          {picker(r)}
                          {(r.canEdit || r.canDelete) && (
                            <Menu
                              label="More for this reply"
                              buttonClassName="btn btn-ghost btn-xs btn-square"
                              button={<EllipsisHorizontalIcon className="h-4 w-4" aria-hidden />}
                            >
                              {close => (
                                <>
                                  {r.canEdit && (
                                    <MenuItem
                                      icon={<PencilSquareIcon className="h-4 w-4" aria-hidden />}
                                      onClick={() => {
                                        close()
                                        edit(r)
                                      }}
                                    >
                                      Edit
                                    </MenuItem>
                                  )}
                                  {r.canDelete && (
                                    <MenuItem
                                      danger
                                      icon={<TrashIcon className="h-4 w-4" aria-hidden />}
                                      onClick={() => {
                                        close()
                                        setDeleting(r)
                                      }}
                                    >
                                      Delete reply
                                    </MenuItem>
                                  )}
                                </>
                              )}
                            </Menu>
                          )}
                        </>
                      }
                    />
                  </li>
                ))}
              </ol>
            )}
            {selected && list.can.create && (
              <ReplyBox name={name} thread={comment} label={label} me={me} />
            )}
          </>
        )}
      </div>
      <ConfirmModal
        isOpen={deleting !== null}
        title={deleting?.parentId === null ? 'Delete this thread?' : 'Delete this reply?'}
        message={
          deleting?.parentId === null && replies.length > 0
            ? `Its ${replies.length} ${replies.length === 1 ? 'reply goes' : 'replies go'} too. This cannot be undone.`
            : 'This cannot be undone.'
        }
        confirmText="Delete"
        confirmButtonClass="btn-error"
        isLoading={actions.remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() =>
          deleting && actions.remove.mutate(deleting.id, { onSettled: () => setDeleting(null) })
        }
      />
    </li>
  )
}

/** The selected thread's reply box: one line until it is focused or holds text. */
function ReplyBox({
  name,
  thread,
  label,
  me,
}: {
  name: string
  thread: Comment
  label: string
  me?: string | null
}) {
  const actions = useCommentActions(name)
  const [focused, setFocused] = useState(false)
  const [reply, setReply] = useState('')
  const open = focused || reply.trim() !== ''
  const cancel = (field?: HTMLTextAreaElement | null) => {
    setReply('')
    setFocused(false)
    field?.blur()
  }
  const send = (e: { preventDefault(): void }) => {
    e.preventDefault()
    if (!reply.trim()) return
    actions.add.mutate({ body: reply, parentId: thread.id }, { onSuccess: () => setReply('') })
  }
  return (
    <form
      className="review-field review-reply"
      data-expanded={open || undefined}
      onSubmit={send}
      onFocus={() => setFocused(true)}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false)
      }}
    >
      <div className="review-field-line">
        <MentionField
          site={name}
          me={me}
          id={replyFieldId(thread.id)}
          rows={1}
          className="review-textarea"
          value={reply}
          onValue={setReply}
          onKeyDown={e => {
            if (isSendKey({ ...e, isComposing: e.nativeEvent.isComposing })) {
              e.preventDefault()
              send(e)
            }
            if (e.key === 'Escape' && !reply.trim()) {
              e.stopPropagation()
              cancel(e.currentTarget)
            }
          }}
          aria-label={`Reply to ${label}`}
          placeholder="Reply…"
          maxLength={4000}
        />
        {!open && (
          <span className="review-field-hint" aria-hidden>
            Enter to send
          </span>
        )}
      </div>
      {open && (
        <div className="review-field-row">
          <span className="review-field-hint">Shift+Enter for a new line</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs font-normal"
            onClick={() => cancel()}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary btn-xs px-3"
            disabled={!reply.trim() || actions.add.isPending}
          >
            Reply
          </button>
        </div>
      )}
    </form>
  )
}

/**
 * A comment's text as a field, in place of the text: Enter or Save saves it (Shift+Enter starts a new line), Esc or Cancel
 * leaves it as it was. Saving the same text changes nothing.
 */
function EditBox({
  name,
  comment,
  onDone,
  me,
  names,
}: {
  name: string
  comment: Comment
  onDone: () => void
  me?: string | null
  /** the mentioned people's names, so the field shows them by name */
  names?: Readonly<Record<string, string>>
}) {
  const actions = useCommentActions(name)
  const [text, setText] = useState(comment.body)
  const save = (e: { preventDefault(): void }) => {
    e.preventDefault()
    const body = text.trim()
    if (!body || actions.edit.isPending) return
    if (body === comment.body) return onDone()
    actions.edit.mutate({ id: comment.id, body }, { onSuccess: onDone })
  }
  return (
    <form className="review-field review-edit" data-expanded onSubmit={save}>
      <MentionField
        site={name}
        me={me}
        rows={3}
        className="review-textarea"
        value={text}
        onValue={setText}
        names={names}
        onKeyDown={e => {
          if (isSendKey({ ...e, isComposing: e.nativeEvent.isComposing })) {
            e.preventDefault()
            save(e)
          }
          if (e.key === 'Escape') {
            e.stopPropagation()
            onDone()
          }
        }}
        onFocus={e => {
          const end = e.currentTarget.value.length
          e.currentTarget.setSelectionRange(end, end)
        }}
        // biome-ignore lint/a11y/noAutofocus: the reviewer just chose Edit, so the field takes focus
        autoFocus
        aria-label="Edit the comment"
        maxLength={COMMENT_MAX_CHARS}
      />
      <div className="review-field-row">
        <button type="button" className="btn btn-ghost btn-xs ms-auto font-normal" onClick={onDone}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn-primary btn-xs px-3"
          disabled={!text.trim() || actions.edit.isPending}
        >
          Save
        </button>
      </div>
    </form>
  )
}

/**
 * A comment's text, its mentions as chips showing the person's name (`names`, else the address
 * before the @) with the address as the tooltip; the reviewer's own stands out. A mention the
 * server says would not reach its person (`unreached`) stays plain text, so it doesn't look like
 * one that did.
 */
export function CommentText({
  body,
  me,
  names,
  unreached,
}: {
  body: string
  me?: string | null
  names?: Readonly<Record<string, string>>
  unreached?: ReadonlySet<string>
}) {
  const own = me?.toLowerCase()
  return (
    <>
      {mentionParts(body).map((part, i) => {
        if (!('mention' in part)) return part.text
        const shown = `@${mentionName(part.mention, names?.[part.mention])}`
        return unreached?.has(part.mention) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text, in order
          <span key={i} title={`${part.mention} can't see this site, so wasn't told`}>
            {shown}
          </span>
        ) : (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text, in order
            key={i}
            className="review-mention"
            data-me={part.mention === own || undefined}
            title={part.mention === own ? `${part.mention} (you)` : part.mention}
          >
            {shown}
          </span>
        )
      })}
    </>
  )
}

/** One key per author, for lists of them. */
const authorKey = (author: CommentAuthor) =>
  author.kind === 'user' ? author.email : `guest:${author.name}`

/** How an author is named in the panel: their profile name (`names`) or address's local part, or a guest's name. */
const authorName = (author: CommentAuthor, names?: Readonly<Record<string, string>>) =>
  author.kind === 'user'
    ? peerName(author.email, names?.[author.email.toLowerCase()])
    : `${author.name} (guest)`

/**
 * A comment's author as a circle: their initials in their presence colour. `md` beside a thread,
 * `sm` beside a reply and in the composer, `xs` in a stack of repliers.
 */
export function AuthorAvatar({
  author,
  names,
  size = 'md',
}: {
  author: CommentAuthor
  names?: Readonly<Record<string, string>>
  size?: 'md' | 'sm' | 'xs'
}) {
  const label = authorLabel(author)
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="review-avatar review-author-avatar"
      data-size={size}
      style={{ backgroundColor: peerColour(author.kind === 'user' ? author.email : author.name) }}
    >
      {initials(author.kind === 'user' ? authorName(author, names) : author.name)}
    </span>
  )
}

/**
 * A comment: its head row (the author, the short time, "edited", "Outdated", the unread dot and
 * its actions) over its text, or its answers when it is a response to a known form (`form`).
 * `avatar` puts the author's small avatar beside it (a reply; a thread's own sits in the thread's
 * column). `clamp` cuts long text to a few lines; `editor`, while the comment is being edited,
 * takes the text's place; `footer` (its reactions) goes under the text.
 */
export function CommentBody({
  comment,
  current,
  unread,
  form = null,
  avatar = false,
  actions,
  clamp = false,
  quote,
  editor,
  me,
  names,
  unreached,
  footer,
}: {
  comment: Comment
  /** the site's live version */
  current: string | null
  unread: boolean
  form?: FormDefinition | null
  avatar?: boolean
  actions?: ReactNode
  clamp?: boolean
  quote?: string
  editor?: ReactNode
  /** the reviewer's address: a mention of them is highlighted */
  me?: string | null
  /** the mentioned people's names (`CommentList.names`) */
  names?: Readonly<Record<string, string>>
  /** mentions that reached no one, shown as plain text */
  unreached?: ReadonlySet<string>
  footer?: ReactNode
}) {
  const outdated = comment.versionId !== null && comment.versionId !== current
  const edited = editedAt(comment)
  return (
    <div className="review-comment" data-avatar={avatar || undefined}>
      {avatar && <AuthorAvatar author={comment.author} names={names} size="sm" />}
      <div className="review-comment-head">
        <span className="review-author" title={authorLabel(comment.author)}>
          {authorName(comment.author, names)}
        </span>
        <span className="review-meta">
          <time dateTime={comment.createdAt} title={fullDate(comment.createdAt)}>
            {shortTimeAgo(comment.createdAt)}
          </time>
          {edited && <span title={`Edited ${fullDate(edited)}`}> · edited</span>}
        </span>
        {outdated && (
          <span
            className="review-chip"
            title={`Written on version ${shortVersion(comment.versionId)}; the site has changed since`}
          >
            Outdated
          </span>
        )}
        {unread && <span className="review-unread-dot" role="img" aria-label="unread" />}
        {actions && <span className="review-comment-actions">{actions}</span>}
      </div>
      {quote && <blockquote className="review-quote">{quote}</blockquote>}
      {editor ??
        (form && comment.response ? (
          <ResponseView form={form} data={comment.response.data} showTitle />
        ) : (
          <p className="review-text" data-clamped={clamp || undefined}>
            <CommentText body={comment.body} me={me} names={names} unreached={unreached} />
          </p>
        ))}
      {!editor && footer}
    </div>
  )
}
