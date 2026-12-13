/**
 * A comment's reactions, under its text: a pill per emoji with its count (pressed when the
 * reviewer's is among them; a click adds or takes theirs back; the tooltip says who), and a button
 * that offers the six emoji. Nothing shows for a server without reactions.
 */
import { type Comment, REACTION_NAMES, REACTIONS } from '@fling/shared'
import { FaceSmileIcon } from '@heroicons/react/24/outline'
import { useCommentActions } from '../../hooks/queries'
import { reactionTitle } from '../../lib/review'
import { Menu } from './Menu'

export function Reactions({
  name,
  comment,
  me,
}: {
  name: string
  comment: Comment
  /** the reviewer's address: their reaction shows before the server answers */
  me?: string | null
}) {
  const actions = useCommentActions(name)
  if (!comment.reactions) return null
  const react = (emoji: string, on: boolean) =>
    actions.react.mutate({ id: comment.id, emoji, on, me })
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
          onClick={() => react(r.emoji, !r.mine)}
        >
          <span aria-hidden>{r.emoji}</span>
          <span className="tabular-nums">{r.count}</span>
        </button>
      ))}
      <Menu
        label="Add a reaction"
        align="start"
        className="review-reaction-add"
        buttonClassName="btn btn-ghost btn-xs btn-square"
        button={<FaceSmileIcon className="h-4 w-4" aria-hidden />}
      >
        {close => (
          <div className="review-reaction-picker">
            {REACTIONS.map(emoji => {
              const mine = comment.reactions?.find(r => r.emoji === emoji)?.mine ?? false
              return (
                <button
                  key={emoji}
                  type="button"
                  className="btn btn-ghost btn-sm btn-square"
                  aria-pressed={mine}
                  aria-label={`${mine ? 'Take back' : 'React with'} ${REACTION_NAMES[emoji]}`}
                  title={REACTION_NAMES[emoji]}
                  onClick={() => {
                    close()
                    react(emoji, !mine)
                  }}
                >
                  {emoji}
                </button>
              )
            })}
          </div>
        )}
      </Menu>
    </div>
  )
}
