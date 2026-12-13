/**
 * The two buttons at the end of a comment field (the composer, a reply, an edit), on the chips'
 * row: Cancel as a quiet ✕, and the submit as a small round primary button with an icon (a paper
 * aeroplane to post, a check to save), muted while there is nothing to send. Each is named by its
 * `aria-label` and tooltip, since it shows no text.
 */
import { CheckIcon, PaperAirplaneIcon, XMarkIcon } from '@heroicons/react/16/solid'

export function FieldButtons({
  submitLabel,
  icon = 'send',
  disabled,
  onCancel,
}: {
  /** the submit button's name, such as "Post comment" */
  submitLabel: string
  icon?: 'send' | 'save'
  disabled: boolean
  onCancel: () => void
}) {
  const Icon = icon === 'save' ? CheckIcon : PaperAirplaneIcon
  return (
    <span className="review-field-actions">
      <button
        type="button"
        className="review-field-cancel"
        aria-label="Cancel"
        title="Cancel"
        onClick={onCancel}
      >
        <XMarkIcon aria-hidden />
      </button>
      <button
        type="submit"
        className="review-field-submit"
        aria-label={submitLabel}
        title={submitLabel}
        disabled={disabled}
      >
        <Icon aria-hidden />
      </button>
    </span>
  )
}
