/**
 * The small toolbar over the block being suggested on: bold, italic, link and unlink, bulleted and
 * numbered lists, rows and columns, undo, revert and done. There is no "clear formatting": it would
 * strip the page's own markup along with the suggester's.
 *
 * It lives in a shadow root on <html>, outside <body>: the page's styles can't reach it and it
 * shifts no block's chain. A mousedown on it is cancelled, so the selection in the block stays put.
 */
import type { TableOp } from './tables.ts'

export type Command =
  | 'bold'
  | 'italic'
  | 'link'
  | 'unlink'
  | 'bullets'
  | 'numbers'
  | TableOp
  | 'undo'
  | 'revert'
  | 'done'

/** What the toolbar shows for the block and selection at hand. */
export interface ToolbarState {
  /** bullets and numbers apply */
  lists: boolean
  /** the block is a cell of a table that takes row and column changes */
  table: boolean
  /** column changes apply (no merged cells) */
  columns: boolean
  bullets: boolean
  numbers: boolean
  bold: boolean
  italic: boolean
  link: boolean
}

export interface Toolbar {
  host: HTMLElement
  /** shows the toolbar next to `rect` (the block's box in the viewport) */
  show(rect: DOMRect, state: ToolbarState): void
  hide(): void
  button(cmd: Command): HTMLButtonElement
  remove(): void
}

export const TOOLBAR_TAG = 'fling-toolbar'

const icon = (d: string) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`

const ICONS: Record<Command, string> = {
  bold: icon('<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z"/>'),
  italic: icon('<path d="M19 4h-9M14 20H5M15 4 9 20"/>'),
  link: icon(
    '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>'
  ),
  unlink: icon(
    '<path d="M18.8 13.2 20.5 11.5a5 5 0 0 0-7-7L11.8 6.2M5.2 10.8 3.5 12.5a5 5 0 0 0 7 7l1.7-1.7"/><path d="M8 2v3M2 8h3M16 22v-3M22 16h-3"/>'
  ),
  bullets: icon(
    '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>'
  ),
  numbers: icon(
    '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M4 4h1v4M4 8h2" stroke-width="1.6"/><path d="M4 14.2a1.1 1.1 0 0 1 2.2 0c0 .9-2.2 1.6-2.2 2.8h2.2" stroke-width="1.6"/>'
  ),
  rowAbove: icon('<rect x="3" y="12" width="18" height="8" rx="1.5"/><path d="M12 3v6M9 6h6"/>'),
  rowBelow: icon('<rect x="3" y="4" width="18" height="8" rx="1.5"/><path d="M12 15v6M9 18h6"/>'),
  colLeft: icon('<rect x="12" y="3" width="8" height="18" rx="1.5"/><path d="M3 12h6M6 9v6"/>'),
  colRight: icon('<rect x="4" y="3" width="8" height="18" rx="1.5"/><path d="M15 12h6M18 9v6"/>'),
  delRow: icon(
    '<rect x="3" y="8" width="18" height="8" rx="1.5"/><path d="m9.5 10.5 5 3M14.5 10.5l-5 3"/>'
  ),
  delCol: icon(
    '<rect x="8" y="3" width="8" height="18" rx="1.5"/><path d="m10.5 9.5 3 5M13.5 9.5l-3 5"/>'
  ),
  undo: icon('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  revert: icon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>'),
  done: icon('<path d="M20 6 9 17l-5-5"/>'),
}

const CSS = `
:host { all: initial; position: fixed; z-index: 2147483647; display: none; }
.bar { display: flex; align-items: center; gap: 2px; padding: 4px; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; box-shadow: 0 6px 20px #0002; font: 13px system-ui, sans-serif; color: #111827; }
button { all: unset; display: grid; place-items: center; inline-size: 30px; block-size: 30px; border-radius: 6px; cursor: pointer; color: #374151; }
button:hover { background: #f3f4f6; }
button[aria-pressed="true"] { background: #dbeafe; color: #1d4ed8; }
button:disabled { opacity: 0.35; cursor: default; background: none; }
button.danger:hover { background: #fee2e2; color: #b91c1c; }
.group { display: flex; gap: 2px; }
.group[hidden] { display: none; }
.sep { inline-size: 1px; block-size: 20px; background: #e5e7eb; margin: 0 3px; }
.done { inline-size: auto; display: flex; gap: 4px; padding: 0 10px 0 7px; background: #2563eb; color: #fff; font-weight: 600; }
.done:hover { background: #1d4ed8; }
`

const btn = (cmd: Command, title: string, cls = '') =>
  `<button type="button" data-cmd="${cmd}" title="${title}" aria-label="${title}" class="${cls}">${ICONS[cmd]}</button>`

const MARKUP = `<style>${CSS}</style><div class="bar" role="toolbar" aria-label="Suggest">
  <div class="group">${btn('bold', 'Bold (⌘B)')}${btn('italic', 'Italic (⌘I)')}${btn('link', 'Link (⌘K)')}${btn('unlink', 'Remove link')}</div>
  <div class="group" data-group="lists"><span class="sep"></span>${btn('bullets', 'Bulleted list')}${btn('numbers', 'Numbered list')}</div>
  <div class="group" data-group="table"><span class="sep"></span>${btn('rowAbove', 'Insert row above')}${btn('rowBelow', 'Insert row below (Tab in the last cell)')}${btn('colLeft', 'Insert column left')}${btn('colRight', 'Insert column right')}${btn('delRow', 'Delete row', 'danger')}${btn('delCol', 'Delete column', 'danger')}</div>
  <span class="sep"></span>
  <div class="group">${btn('undo', 'Undo (⌘Z)')}${btn('revert', 'Revert: put this back as published and drop the suggestion', 'danger')}</div>
  <span class="sep"></span>
  <button type="button" data-cmd="done" class="done" title="Done (Enter, or Esc)">${ICONS.done}Done</button></div>`

/** Adds the toolbar to the page, hidden. `onCommand` hears each button pressed. */
export function createToolbar(doc: Document, onCommand: (cmd: Command) => void): Toolbar {
  const win = doc.defaultView as Window
  const host = doc.createElement(TOOLBAR_TAG)
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = MARKUP
  doc.documentElement.append(host)

  const button = (cmd: Command) => shadow.querySelector(`[data-cmd="${cmd}"]`) as HTMLButtonElement
  const group = (name: string) => shadow.querySelector(`[data-group="${name}"]`) as HTMLElement

  shadow.addEventListener('mousedown', e => e.preventDefault())
  shadow.addEventListener('click', e => {
    const b = (e.target as Element).closest('button')
    const cmd = b?.dataset.cmd as Command | undefined
    if (cmd && !b?.disabled) onCommand(cmd)
  })

  return {
    host,
    button,
    show(rect, state) {
      host.style.display = 'block'
      group('lists').hidden = !state.lists
      group('table').hidden = !state.table
      for (const cmd of ['colLeft', 'colRight', 'delCol'] as const)
        button(cmd).disabled = !state.columns
      button('bullets').setAttribute('aria-pressed', String(state.bullets))
      button('numbers').setAttribute('aria-pressed', String(state.numbers))
      button('bold').setAttribute('aria-pressed', String(state.bold))
      button('italic').setAttribute('aria-pressed', String(state.italic))
      button('link').setAttribute('aria-pressed', String(state.link))
      const width = host.getBoundingClientRect().width || 420
      host.style.top = `${rect.top > 56 ? rect.top - 50 : Math.min(rect.bottom + 8, win.innerHeight - 50)}px`
      host.style.left = `${Math.max(6, Math.min(rect.left, win.innerWidth - width - 6))}px`
    },
    hide() {
      host.style.display = 'none'
    },
    remove() {
      host.remove()
    },
  }
}
