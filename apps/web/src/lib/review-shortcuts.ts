/**
 * Review mode's keyboard shortcuts, defined once: the review page's key handler, the review
 * shell's forwarding (keys pressed while the frame has focus) and the help modal all read this
 * list, so what the help says and what the keys do can't drift apart.
 *
 * A shortcut with `key` is handled by the review page, matched on `KeyboardEvent.key` (so Shift is
 * part of the key: `C`, `?`) with no Ctrl, ⌘ or Alt held, and never while the reviewer types. One
 * with only `keys` works elsewhere (the comment field, the shell) and is listed for the help.
 */

/** What a shortcut does on the review page. */
export type ShortcutAction =
  | 'next'
  | 'previous'
  | 'close'
  | 'help'
  | 'comment'
  | 'suggest'
  | 'togglePins'
  | 'toggleSuggestions'
  | 'reply'
  | 'resolve'

export type ShortcutGroup = 'Navigate' | 'Comment' | 'Suggest' | 'Threads'

export interface Shortcut {
  /** the page's action, matched on `key`; absent for one only listed in the help */
  action?: ShortcutAction
  key?: string
  /** how the help shows the keys; the modifiers' labels follow the platform (keyLabels) */
  keys: readonly string[]
  label: string
  group: ShortcutGroup
  /** listed only where the instance has suggested edits (`suggestEdits` capability) */
  suggest?: true
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  'Navigate',
  'Comment',
  'Suggest',
  'Threads',
]

export const SHORTCUTS: readonly Shortcut[] = [
  { action: 'next', key: 'j', keys: ['J'], label: 'Next thread', group: 'Navigate' },
  { action: 'previous', key: 'k', keys: ['K'], label: 'Previous thread', group: 'Navigate' },
  {
    action: 'close',
    key: 'Escape',
    keys: ['Esc'],
    label: 'Leave comment mode, or deselect the thread',
    group: 'Navigate',
  },
  { action: 'help', key: '?', keys: ['?'], label: 'Show this help', group: 'Navigate' },
  {
    action: 'comment',
    key: 'c',
    keys: ['C'],
    label: 'Add a comment: click, drag or select text in the page (from Suggest, back to Comment)',
    group: 'Comment',
  },
  { keys: ['Alt', 'Click'], label: 'Pin a comment without comment mode', group: 'Comment' },
  {
    action: 'togglePins',
    key: 'C',
    keys: ['Shift', 'C'],
    label: 'Show or hide the comment pins',
    group: 'Comment',
  },
  { keys: ['Enter'], label: 'Post the comment or reply, or save an edit', group: 'Comment' },
  { keys: ['Shift', 'Enter'], label: 'Start a new line', group: 'Comment' },
  {
    action: 'suggest',
    key: 's',
    keys: ['S'],
    label: 'Suggest: change text, lists and tables in place',
    group: 'Suggest',
    suggest: true,
  },
  {
    action: 'toggleSuggestions',
    key: 'S',
    keys: ['Shift', 'S'],
    label: 'Show or hide the suggestions on the page',
    group: 'Suggest',
    suggest: true,
  },
  {
    keys: ['Enter'],
    label: 'Finish the block (in a list, a new item)',
    group: 'Suggest',
    suggest: true,
  },
  { keys: ['Tab'], label: 'Next cell (in the last, a new row)', group: 'Suggest', suggest: true },
  { keys: ['Mod', 'K'], label: 'Add a link', group: 'Suggest', suggest: true },
  { keys: ['Esc'], label: 'Finish the block', group: 'Suggest', suggest: true },
  {
    action: 'reply',
    key: 'r',
    keys: ['R'],
    label: 'Reply to the selected thread',
    group: 'Threads',
  },
  {
    action: 'resolve',
    key: 'e',
    keys: ['E'],
    label: 'Resolve or reopen the selected thread',
    group: 'Threads',
  },
]

/** The keys the review page handles, which the shell forwards from the frame. */
export const SHORTCUT_KEYS: readonly string[] = SHORTCUTS.flatMap(s =>
  s.action && s.key ? [s.key] : []
)

/** The action a key press asks for; null when it is none, or a modifier other than Shift is held. */
export function shortcutFor(e: {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}): ShortcutAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null
  return SHORTCUTS.find(s => s.action && s.key === e.key)?.action ?? null
}

/**
 * Whether a key press in a comment field sends it: Enter, as in a chat, while Shift+Enter starts
 * a new line. Enter that confirms an input method's composition (Japanese, Chinese…) never sends.
 */
export function isSendKey(e: { key: string; shiftKey?: boolean; isComposing?: boolean }): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing
}

/** Whether the platform is Apple's, whose keyboards say ⌥ and ⌘. */
export function isApple(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform)
}

/** A shortcut's keys as the reader's keyboard labels them. */
export function keyLabels(s: Shortcut, apple: boolean): string[] {
  return s.keys.map(k => {
    if (k === 'Alt') return apple ? '⌥' : 'Alt'
    if (k === 'Mod') return apple ? '⌘' : 'Ctrl'
    if (k === 'Shift') return apple ? '⇧' : 'Shift'
    return k
  })
}

/**
 * Whether a key press belongs to what the reviewer is typing in: a text field, a select or
 * anything editable. Shortcuts leave those alone.
 */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as (Element & { isContentEditable?: boolean }) | null
  if (!el || typeof el.closest !== 'function') return false
  if (el.isContentEditable) return true
  const field = el.closest('input, textarea, select, [contenteditable]')
  if (!field) return false
  if (field.tagName === 'INPUT') {
    const type = (field.getAttribute('type') ?? 'text').toLowerCase()
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file'].includes(
      type
    )
  }
  return field.getAttribute('contenteditable') !== 'false'
}

/** Whether a key press is the platform's copy: Ctrl+C, or ⌘C on Apple's keyboards. */
export function isCopyKey(e: {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}): boolean {
  return (
    (e.key === 'c' || e.key === 'C') &&
    (e.ctrlKey || e.metaKey) === true &&
    !e.altKey &&
    !e.shiftKey
  )
}
