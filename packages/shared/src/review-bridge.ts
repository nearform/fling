// The review bridge: the postMessage protocol between the review page (app origin) and the review
// shell (`/_fling/review.html` on the site's own origin). The shell frames the site same-origin,
// so it sees what the review page can't: the page and hash route the frame is on, its scroll, the
// element under a click, the text the reviewer selects, the shortcut keys pressed in the frame. It
// keeps the frame on the site, places, draws and adjusts pins, draws cursors, and reports to the
// page. The page owns the data (comments, the live room) and tells the shell what to draw, which
// pin the reviewer may adjust, and which pin the pointer is over in the panel. Browser-safe (zod
// only).
//
// Each side accepts a message only from the other's origin (the shell: the app origin its meta
// names; the page: the site URL's origin) and parses it with these schemas; anything else is
// ignored. Messages carry `fling: 'review'` so other postMessage traffic is told apart.
//
// In preview mode (`previewShellUrl`: the site page's live preview, thumbnails.ts) the shell frames
// the home page and does nothing but load it, and, when the page asks (`capture`, naming the
// site's current version), draw it as a thumbnail and send it back with the version it shows
// (`captured`), or say why not (`captureFailed`; `stale` while the sites host still serves another
// version). The page only uses `ready` and those.

import { z } from 'zod'
import { COMMENT_PATH_MAX, CommentAnchorSchema } from './comments.ts'
import { REVIEW_SHELL } from './route-keys.ts'

/** `captureFailed`'s reason when the sites host still serves another version than the one asked. */
export const CAPTURE_STALE = 'stale'

/** Where the shell serves itself on every site host. */
export const REVIEW_SHELL_PATH = REVIEW_SHELL

const tag = { fling: z.literal('review') }
const path = z.string().max(COMMENT_PATH_MAX)
const hash = z.string().max(COMMENT_PATH_MAX)

/**
 * A pin as the shell draws it: the thread's number in the list and where it is. `adjustable`: the
 * reviewer may move it, and resize it when it is a box (the new comment's pin, or a selected
 * thread of their own; never a pin on selected text). The shell draws handles on it and reports
 * where it ends up (`pinAdjusted`).
 */
export const BridgePinSchema = z.object({
  id: z.string(),
  n: z.number().int().min(1),
  anchor: CommentAnchorSchema,
  selected: z.boolean(),
  resolved: z.boolean(),
  adjustable: z.boolean().optional(),
})
export type BridgePin = z.infer<typeof BridgePinSchema>

/** Another reviewer's pointer on the same page. */
export const BridgeCursorSchema = z.object({
  id: z.string(),
  name: z.string().max(100),
  colour: z.string().max(32),
  anchor: CommentAnchorSchema,
})
export type BridgeCursor = z.infer<typeof BridgeCursorSchema>

/** shell → page */
/** The most selected text the shell sends with a selection, for copying it. */
export const SELECTED_TEXT_MAX = 100_000

export const ShellMessageSchema = z.discriminatedUnion('type', [
  z.object({ ...tag, type: z.literal('ready') }),
  /** the frame is on `path` (normalised, see normalizeCommentPath) with fragment `hash` ('' or '#…') */
  z.object({ ...tag, type: z.literal('location'), path, hash, title: z.string().max(300) }),
  /** a pin placed while placing: a click (a spot) or a drag (a box) */
  z.object({ ...tag, type: z.literal('pinPlaced'), anchor: CommentAnchorSchema }),
  /**
   * the reviewer moved or resized an adjustable pin (`id`: its thread's, or the new comment's): its
   * anchor, made as when it was placed. Sent once a drag ends, or once arrow keys pause.
   */
  z.object({ ...tag, type: z.literal('pinAdjusted'), id: z.string(), anchor: CommentAnchorSchema }),
  /**
   * the reviewer selected text in the page: an anchor on it, with its quote, and the text as
   * selected (the quote is trimmed and shortened; this is what copying it copies)
   */
  z.object({
    ...tag,
    type: z.literal('textSelected'),
    anchor: CommentAnchorSchema,
    text: z.string().max(SELECTED_TEXT_MAX).optional(),
  }),
  z.object({ ...tag, type: z.literal('pinCancelled') }),
  z.object({ ...tag, type: z.literal('pinClicked'), id: z.string() }),
  /** this reviewer's pointer on the page; null when it left the frame */
  z.object({ ...tag, type: z.literal('cursor'), anchor: CommentAnchorSchema.nullable() }),
  /** a link or form to another origin, stopped: the frame stays on the site */
  z.object({ ...tag, type: z.literal('blocked'), href: z.string().max(2048) }),
  /**
   * the page sends the frame off the site by itself (a redirect), which the shell does not follow:
   * where it goes when the page says (a meta refresh, cancelled), else null (the frame is blank)
   */
  z.object({ ...tag, type: z.literal('leftSite'), href: z.string().max(2048).nullable() }),
  z.object({ ...tag, type: z.literal('escape') }),
  /** the pointer is over a pin (its thread's id), or left it (null): the panel marks the thread */
  z.object({ ...tag, type: z.literal('pinHovered'), id: z.string().nullable() }),
  /**
   * a review shortcut's key pressed while the frame had focus and the reviewer wasn't typing; the
   * site still gets the key (the shell doesn't prevent its default)
   */
  z.object({ ...tag, type: z.literal('shortcut'), key: z.string().max(16) }),
  /** preview mode: the thumbnail the page asked for, a PNG of the frame's viewport of `versionId` */
  z.object({
    ...tag,
    type: z.literal('captured'),
    png: z.instanceof(Blob),
    versionId: z.string().max(100),
  }),
  /** preview mode: no thumbnail could be drawn (CAPTURE_STALE: the host serves another version) */
  z.object({ ...tag, type: z.literal('captureFailed'), reason: z.string().max(300) }),
])
export type ShellMessage = z.infer<typeof ShellMessageSchema>

/** page → shell */
export const PageMessageSchema = z.discriminatedUnion('type', [
  /** load `path` (site-relative, may carry `?query` and `#hash`) in the frame */
  z.object({ ...tag, type: z.literal('navigate'), path: z.string().max(COMMENT_PATH_MAX * 2) }),
  z.object({ ...tag, type: z.literal('reload') }),
  /** the new comment no longer holds the text selected in the page: unselect it */
  z.object({ ...tag, type: z.literal('clearSelection') }),
  z.object({ ...tag, type: z.literal('placing'), on: z.boolean() }),
  /** the pins on the frame's current page */
  z.object({ ...tag, type: z.literal('pins'), pins: z.array(BridgePinSchema) }),
  /** scroll the pin into view and draw attention to it */
  z.object({ ...tag, type: z.literal('focusPin'), id: z.string() }),
  /** the pointer is over this pin's thread in the panel (null: over none): the shell marks the pin */
  z.object({ ...tag, type: z.literal('hoverPin'), id: z.string().nullable() }),
  z.object({ ...tag, type: z.literal('cursors'), cursors: z.array(BridgeCursorSchema) }),
  /**
   * preview mode: once the page has loaded and settled, draw it as a thumbnail (`captured`), only
   * if the sites host serves `versionId` (the site's current version, as the API says)
   */
  z.object({ ...tag, type: z.literal('capture'), versionId: z.string().max(100) }),
])
export type PageMessage = z.infer<typeof PageMessageSchema>

type Untagged<T> = T extends unknown ? Omit<T, 'fling'> : never

export function shellMessage(m: Untagged<ShellMessage>): ShellMessage {
  return { fling: 'review', ...m } as ShellMessage
}

export function pageMessage(m: Untagged<PageMessage>): PageMessage {
  return { fling: 'review', ...m } as PageMessage
}

/** The shell's URL on a site, framing `path` (site-relative, may carry query and hash). */
export function reviewShellUrl(siteUrl: string, path = '/'): string {
  const url = new URL(REVIEW_SHELL_PATH, siteUrl)
  url.searchParams.set('path', path.startsWith('/') ? path : `/${path}`)
  return url.toString()
}

/**
 * The shell in preview mode on a site: it frames the home page for the site page's live preview,
 * and draws thumbnails of it (thumbnails.ts).
 */
export function previewShellUrl(siteUrl: string): string {
  const url = new URL(reviewShellUrl(siteUrl, '/'))
  url.searchParams.set('mode', 'preview')
  return url.toString()
}

/** Whether the shell's address asks for preview mode. */
export const isPreviewMode = (search: string) =>
  new URLSearchParams(search).get('mode') === 'preview'
