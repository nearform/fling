/**
 * The review page in another app's frame (`/embed/review/<name>`, `EMBED_ORIGINS`): the same page
 * without Fling's own navigation, whose links to the rest of Fling open a new tab. A frame keeps to
 * that page for as long as it lives, so this is read once from the address.
 */
import { EMBED_MESSAGE, EMBED_REVIEW_PATH, type EmbedState } from '@fling/shared'

export const isEmbedded = (path: string): boolean => path.startsWith(EMBED_REVIEW_PATH)

export const embedded = typeof window !== 'undefined' && isEmbedded(window.location.pathname)

/** For a link to another page of Fling: a new tab from a frame, else nothing. */
export const outOfFrame = embedded ? { target: '_blank', rel: 'noreferrer' } : {}

/** Tell the app around the frame, which can offer to open Fling itself. */
export function tellEmbedder(state: EmbedState) {
  for (const w of new Set([window.parent, window.top])) {
    if (w && w !== window) w.postMessage({ type: EMBED_MESSAGE, state }, '*')
  }
}
