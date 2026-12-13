/**
 * A comment's reactions: under its text, a pill per emoji with its count (tinted when the
 * reviewer's is among them; a click adds or takes theirs back; the tooltip says who) and the
 * button that offers the six emoji (ReactionPicker). A comment with none has no row: its button
 * sits among its actions in the head row instead. Nothing shows for a server without reactions.
 */
import { type Comment, REACTION_NAMES, REACTIONS } from '@fling/shared'
import { FaceSmileIcon } from '@heroicons/react/24/outline'
import { useCommentActions } from '../../hooks/queries'
import { reactionTitle } from '../../lib/review'
import { Menu } from './Menu'

type Props = {
  name: string
  comment: Comment
  /** the reviewer's address: their reaction shows before the server answers */
  me?: string | null
}

/** The pills under a comment's text, and the picker after them; nothing while there are none. */
export function Reactions({ name, comment, me }: Props) {
  const actions = useCommentActions(name)
  if (!comment.reactions?.length) return null
  return (
    <div className="review-reactions">
      {comment.reactions.map(r => (
        <button
          key={r.emoji}
          type="button"
          className="review-reaction"
          aria-pressed={r.mine}
          title={reactionTitle(r, me)}
          aria-label={`${reactionTitle(r, me)}. ${r.mine ? 'Take yours back' : 'Add yours'}`}
          onClick={() => actions.react.mutate({ id: comment.id, emoji: r.emoji, on: !r.mine, me })}
        >
          <span className="review-reaction-emoji" aria-hidden>
            {r.emoji}
          </span>
          <span className="review-reaction-count">{r.count}</span>
        </button>
      ))}
      <ReactionPicker name={name} comment={comment} me={me} />
    </div>
  )
}

/**
 * The button that offers the six emoji, the reactions' height: after the pills, or among the
 * actions of a comment with none. Nothing for a server without reactions.
 */
export function ReactionPicker({
  name,
  comment,
  me,
  align = 'start',
}: Props & { align?: 'start' | 'end' }) {
  const actions = useCommentActions(name)
  if (!comment.reactions) return null
  return (
    <Menu
      label="Add a reaction"
      align={align}
      className="review-reaction-add"
      buttonClassName="review-reaction review-reaction-add-button"
      button={<FaceSmileIcon aria-hidden />}
    >
      {close => (
        <div className="review-reaction-picker">
          {REACTIONS.map(emoji => {
            const mine = comment.reactions?.find(r => r.emoji === emoji)?.mine ?? false
            return (
              <button
                key={emoji}
                type="button"
                className="review-reaction-option"
                aria-pressed={mine}
                aria-label={`${mine ? 'Take back' : 'React with'} ${REACTION_NAMES[emoji]}`}
                title={REACTION_NAMES[emoji]}
                onClick={() => {
                  close()
                  actions.react.mutate({ id: comment.id, emoji, on: !mine, me })
                }}
              >
                {emoji}
              </button>
            )
          })}
        </div>
      )}
    </Menu>
  )
}
