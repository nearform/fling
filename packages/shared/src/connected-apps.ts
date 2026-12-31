/**
 * What another app connected by OAuth (the `connectedApps` capability) may ask of the API with its
 * user's access token, besides `/mcp`: the user's lists of sites (`GET /api/sites`,
 * `GET /api/shared`), a site's thumbnail, cards for the addresses people post, and, on an instance
 * with `EMBED_ORIGINS` (the `embed` capability), an address to show a site in a frame. Every other
 * API route refuses such a token.
 */
import { z } from 'zod'
import { AccessLevelSchema } from './access.ts'
import { ThumbnailStampSchema } from './thumbnails.ts'

/** The most addresses one request may ask cards for. */
export const SITE_CARDS_MAX = 20

/** Where the review page is served for a frame (`EMBED_ORIGINS`): `/embed/review/<name>`. */
export const EMBED_REVIEW_PATH = '/embed/review/'
/** Where a frame's one-use address goes: `/auth/embed?t=<ticket>`. */
export const EMBED_START_PATH = '/auth/embed'
/** What a frame tells the app around it, as a `message` event: `{ type, state }`. */
export const EMBED_MESSAGE = 'fling:embed'
/** Why a frame shows nothing: the browser kept no sign-in for it, or it has ended. */
export type EmbedState = 'signed_out'

/** POST /api/cards */
export const SiteCardsRequestSchema = z.object({
  urls: z.array(z.string().min(1).max(2048)).min(1).max(SITE_CARDS_MAX),
})
export type SiteCardsRequest = z.infer<typeof SiteCardsRequestSchema>

/** A site as a card shows it, to someone who can open it. */
export const SiteCardSchema = z.object({
  name: z.string(),
  /** the home page's title; absent without one */
  title: z.string().optional(),
  /** the site's own address */
  url: z.string(),
  /** its review page (`comments` capability) */
  reviewUrl: z.string().optional(),
  /** the page of the site the address names (`/` for its home, or its review or site page) */
  path: z.string(),
  /** the address was of its review page */
  review: z.boolean(),
  access: AccessLevelSchema,
  /** when its current version was published, and by whom (a name, else an address) */
  publishedAt: z.string(),
  publishedBy: z.string().optional(),
  /** when its thumbnail was taken, when it has one */
  thumbnail: ThumbnailStampSchema.optional(),
})
export type SiteCardData = z.infer<typeof SiteCardSchema>

/**
 * One answer for each address asked about, in order. null: it names no live site the user can
 * open, whichever of those it is.
 */
export const SiteCardsResponseSchema = z.object({ cards: z.array(SiteCardSchema.nullable()) })
export type SiteCardsResponse = z.infer<typeof SiteCardsResponseSchema>

/** POST /api/embed: `path` is a page of the site, with its query and fragment if it has them. */
export const EmbedRequestSchema = z.object({
  site: z.string().min(1).max(200),
  path: z
    .string()
    .max(2048)
    .regex(/^\/(?![/\\])[^\\]*$/, 'must be a path on the site')
    .default('/'),
  mode: z.enum(['site', 'review']),
})
export type EmbedRequest = z.input<typeof EmbedRequestSchema>

/** `url` works once, in a frame, until `expiresAt`. */
export const EmbedResponseSchema = z.object({ url: z.string(), expiresAt: z.string() })
export type EmbedResponse = z.infer<typeof EmbedResponseSchema>
