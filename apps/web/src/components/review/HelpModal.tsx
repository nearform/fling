/**
 * Review mode's help: every keyboard shortcut, grouped, as lib/review-shortcuts.ts defines them
 * (so the list is what the keys do), and how review mode works. Opened with `?` or the header's
 * help button; a `<dialog>` (Modal), so focus stays in it and Esc closes it.
 */
import { REACTIONS } from '@fling/shared'
import { Link } from 'react-router-dom'
import {
  isApple,
  keyLabels,
  SHORTCUT_GROUPS,
  SHORTCUTS,
  type Shortcut,
} from '../../lib/review-shortcuts'
import { Modal } from '../Modal'

/** The Guide's page on review mode. */
export const REVIEW_GUIDE = '/guide/feedback/comments#in-the-web-app'

export function HelpModal({
  open,
  onClose,
  suggest = false,
}: {
  open: boolean
  onClose: () => void
  /** the instance has suggested edits: list Suggest mode and its keys */
  suggest?: boolean
}) {
  const apple = isApple(typeof navigator === 'undefined' ? '' : navigator.platform)
  const keys = (s: Shortcut) => keyLabels(s, apple)
  const shortcuts = SHORTCUTS.filter(s => suggest || !s.suggest)
  const groups = SHORTCUT_GROUPS.filter(g => shortcuts.some(s => s.group === g))
  return (
    <Modal open={open} onClose={onClose} title="Review mode" className="max-w-xl">
      <div className="review-help">
        <section aria-labelledby="review-help-how">
          <h4 id="review-help-how">How review mode works</h4>
          <ul>
            <li>
              Press <strong>Comment</strong> (or <kbd>C</kbd>), then click a spot, drag a box or
              select text in the page. Without comment mode, hold <kbd>{apple ? '⌥' : 'Alt'}</kbd>{' '}
              and click or drag, or just select text. Drag your box or pin to move it, or a corner
              to resize it.
            </li>
            {suggest && (
              <li>
                Where the site's owners let you, switch to <strong>Suggest</strong> (or <kbd>S</kbd>
                ) and click a highlighted block to change its text, a list or a table in place.
                Nothing reaches the site until its owners take your suggestions in.{' '}
                <strong>Show</strong> (or <kbd>Shift</kbd> <kbd>S</kbd>) turns everyone's on the
                page on and off, in either mode.
              </li>
            )}
            <li>
              Each comment pinned to the page gets a numbered pin, and its thread the same number.
              Click a pin to open its thread, or a thread to find its pin.
            </li>
            <li>
              A <strong>page note</strong> is about the page as a whole: choose{' '}
              <strong>Note</strong> in the new comment. Page notes are listed at the top of their
              page, with a page icon instead of a number.
            </li>
            <li>
              To change what you wrote, choose <strong>Edit</strong> in the comment's{' '}
              <strong>⋯</strong> menu. An edited comment says so.
            </li>
            <li>
              Type <kbd>@</kbd> in a comment to mention someone: pick from the people who can see
              the site, and they get an email. Mentions of you are highlighted, and{' '}
              <strong>Filter</strong> can show only the threads that mention you.
            </li>
            <li>
              React to a comment with the smiley beside its check, or after its reactions:{' '}
              {REACTIONS.join(' ')}. Click a reaction to add yours or take it back; point at it to
              see who reacted. Nobody is emailed.
            </li>
            <li>
              When a thread has been dealt with, resolve it with its check (<kbd>E</kbd>). Resolved
              threads are hidden until you show them in <strong>Filter</strong>.
            </li>
            <li>
              <strong>Hand to your agent</strong> copies a prompt for your AI assistant: it reads
              the open comments with Fling's tools, fixes the site, replies and resolves them.
            </li>
          </ul>
        </section>
        {groups.map(group => (
          <section key={group} aria-labelledby={`review-help-${group}`}>
            <h4 id={`review-help-${group}`}>{group}</h4>
            <dl>
              {shortcuts
                .filter(s => s.group === group)
                .map(s => (
                  <div key={s.label}>
                    <dt>
                      {keys(s).map((k, i) => (
                        <span key={k}>
                          {i > 0 && ' + '}
                          <kbd>{k}</kbd>
                        </span>
                      ))}
                    </dt>
                    <dd>{s.label}</dd>
                  </div>
                ))}
            </dl>
          </section>
        ))}
        <p>
          Shortcuts work while you aren't typing.{' '}
          <Link to={REVIEW_GUIDE} className="link" target="_blank" rel="noreferrer">
            More in the Guide
          </Link>
        </p>
      </div>
    </Modal>
  )
}
