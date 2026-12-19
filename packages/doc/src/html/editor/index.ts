/**
 * Suggested edits on HTML sites, the page side: which blocks of the live page take suggestions, the
 * page with suggestions laid over it, and suggesting in place with contenteditable and a small
 * toolbar. Runs in a browser, on a page (usually the site's frame) loaded from the published file.
 */
export {
  type Analysis,
  analyse,
  type Block,
  liveChain,
  REASONS,
  type Reason,
  type Refusal,
  type Role,
  suggestionFor,
} from './analyse.ts'
export { clean, cleanFor, cleanList, cleanTable } from './clean-browser.ts'
export { isList, type ListTag, listFrom, takesLists } from './lists.ts'
export { EDITABLE, REFUSED, SUGGESTED, serialise } from './markers.ts'
export {
  ensureFrameStyle,
  FRAME_CSS,
  type Laid,
  markSuggested,
  type OverlayOptions,
  overlay,
  unmarkSuggested,
} from './overlay.ts'
export {
  type Caret,
  caretIn,
  createPresence,
  type PeerAt,
  PRESENCE_TAG,
  type Presence,
  rangeIn,
  safeColour,
} from './presence.ts'
export { SUGGESTING, type SuggestOptions, startSuggesting } from './session.ts'
export {
  blankCell,
  cellsOf,
  changeTable,
  escalate,
  settle,
  TABLE_OPS,
  type TableOp,
} from './tables.ts'
export {
  type Command,
  createToolbar,
  TOOLBAR_TAG,
  type Toolbar,
  type ToolbarState,
} from './toolbar.ts'
