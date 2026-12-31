/**
 * Embedding (`EMBED_ORIGINS`, the `embed` capability): a connected app shows a site, or its review
 * page, in a frame of its own page, signed in as its user.
 *
 * - The app asks `POST /api/embed` with the user's access token (`embedAddress`) and gets a
 *   **ticket**: an address good for 60 seconds that works once. Only its hash is stored.
 * - The frame opens it (`GET /auth/embed?t=`, routes/auth.ts), which takes the ticket and starts an
 *   **embed session**: a signed cookie of its own, `SameSite=None; Partitioned`, so a browser
 *   sends it only to frames inside that app's pages, never to Fling opened by itself. It is signed
 *   with a key derived from SESSION_SECRET, so it can never pass for a session, nor a session for it.
 * - It is good for viewing and reviewing only: the `/api` routes the review page uses
 *   (`isEmbedRoute`), as a user policy holds to `EMBED_ACTIONS` (policy.ts), with no admin rights;
 *   and site passes (`signedInReturn` in sites.ts).
 * - Every request asks again: it ends after EMBED_SESSION_TTL_SECONDS, when the user disconnects
 *   the app (its grant is gone), and when their access ends. A guest has none: guests connect no
 *   apps. An outside authorization server's connection has no grant here, so for those only the
 *   lifetime and the user's access end it.
 */
import { hkdfSync } from 'node:crypto'
import { EMBED_REVIEW_PATH, EMBED_START_PATH, type EmbedRequestSchema } from '@fling/shared'
import type { Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { jwtVerify, SignJWT } from 'jose'
import type { z } from 'zod'
import { frameAncestors } from '../app-host.ts'
import type { Config } from '../config.ts'
import { badRequest, forbidden, notFound } from '../lib/errors.ts'
import { hashToken, randomToken } from '../oauth/tokens.ts'
import { requireSite } from '../sites.ts'
import type { EmbedTicketRecord, User } from '../store/types.ts'
import type { AppEnv, Deps } from '../types.ts'
import { accessEndedSince, withStanding } from './standing.ts'

/** How long a ticket waits to be opened. */
export const EMBED_TICKET_TTL_SECONDS = 60
/** How long a frame stays signed in. */
export const EMBED_SESSION_TTL_SECONDS = 12 * 60 * 60

/**
 * `POST /api/embed`: an address to open in a frame. The site must be one the user can open as
 * themselves; one they can't is 404, as is one that doesn't exist.
 */
export async function embedAddress(
  deps: Deps,
  user: User,
  grantId: string | null,
  req: z.output<typeof EmbedRequestSchema>
): Promise<{ url: string; expiresAt: string }> {
  const { config, clock, store } = deps
  if (config.embedOrigins.length === 0) throw notFound('This Fling does not allow embedding')
  if (user.guest) throw forbidden('Guests cannot open sites inside another app', 'guest')
  if (req.mode === 'review' && !config.comments) {
    throw badRequest('This Fling has no review pages', 'comments_off')
  }
  const site = await requireSite(deps, user, req.site, 'site.view')
  if (site.archived || !site.currentVersionId) throw notFound(`No site named "${req.site}"`)
  const token = randomToken()
  const expiresAt = new Date(clock.now().getTime() + EMBED_TICKET_TTL_SECONDS * 1000).toISOString()
  await store.putEmbedTicket({
    hash: hashToken(token),
    email: user.email,
    grantId,
    site: site.name,
    path: req.path,
    mode: req.mode,
    expiresAt,
  })
  return { url: `${config.appOrigin}${EMBED_START_PATH}?t=${token}`, expiresAt }
}

/** Take a ticket: once, and only before it expires. */
export async function takeEmbedTicket(
  deps: Pick<Deps, 'store' | 'clock'>,
  token: string | undefined
): Promise<EmbedTicketRecord | null> {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
  const ticket = await deps.store.takeEmbedTicket(hashToken(token))
  return ticket && Date.parse(ticket.expiresAt) > deps.clock.now().getTime() ? ticket : null
}

/** The review page a ticket opens, on the app. */
export const embedReviewUrl = (config: Pick<Config, 'appOrigin'>, t: EmbedTicketRecord) =>
  `${config.appOrigin}${EMBED_REVIEW_PATH}${encodeURIComponent(t.site)}${
    t.path === '/' ? '' : `?path=${encodeURIComponent(t.path)}`
  }`

const embedCookieName = (config: Pick<Config, 'secureCookies'>) =>
  config.secureCookies ? '__Host-fling_embed' : 'fling_embed'

const keys = new Map<string, Uint8Array>()

function embedKey(sessionSecret: string): Uint8Array {
  let key = keys.get(sessionSecret)
  if (!key) {
    key = new Uint8Array(hkdfSync('sha256', sessionSecret, 'fling', 'fling/embed-session/v1', 32))
    keys.set(sessionSecret, key)
  }
  return key
}

/**
 * Sign the frame in. `Secure` always: browsers take `SameSite=None` only with it, and take it over
 * http from this machine.
 */
export async function startEmbedSession(
  c: Context<AppEnv>,
  who: Pick<EmbedTicketRecord, 'email' | 'grantId'>
) {
  const { config, clock } = c.get('deps')
  const iat = Math.floor(clock.now().getTime() / 1000)
  const token = await new SignJWT(who.grantId ? { gid: who.grantId } : {})
    .setProtectedHeader({ alg: 'HS256', typ: 'fling-embed' })
    .setSubject(who.email)
    .setIssuedAt(iat)
    .setExpirationTime(iat + EMBED_SESSION_TTL_SECONDS)
    .sign(embedKey(config.secrets.sessionSecret))
  setCookie(c, embedCookieName(config), token, {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'None',
    partitioned: true,
    maxAge: EMBED_SESSION_TTL_SECONDS,
  })
}

/** The user a frame is signed in as (`embed: true`, never an admin), or null. */
export async function resolveEmbedSession(c: Context<AppEnv>): Promise<User | null> {
  const { config, clock, store } = c.get('deps')
  if (config.embedOrigins.length === 0) return null
  const token = getCookie(c, embedCookieName(config))
  if (!token) return null
  const now = clock.now()
  let who: { email: string; iat: number; grantId: string | null }
  try {
    const { payload } = await jwtVerify(token, embedKey(config.secrets.sessionSecret), {
      algorithms: ['HS256'],
      typ: 'fling-embed',
      currentDate: now,
    })
    if (typeof payload.sub !== 'string' || typeof payload.iat !== 'number') return null
    who = {
      email: payload.sub,
      iat: payload.iat,
      grantId: typeof payload.gid === 'string' ? payload.gid : null,
    }
  } catch {
    return null
  }
  if (who.grantId) {
    const grant = await store.getGrant(who.email, who.grantId)
    if (!grant || Date.parse(grant.expiresAt) <= now.getTime()) return null
  }
  const stored = await store.getUser(who.email)
  if (!stored || accessEndedSince(stored, who.iat * 1000)) return null
  const user = await withStanding({ config, store }, stored)
  if (!user || user.guest) return null
  const { admin: _admin, ...rest } = user
  return { ...rest, embed: true }
}

/** The `/api` routes the review page uses, and so all an embed session opens. */
const SITE = '^/api/sites/[^/]+'
const EMBED_ROUTES: readonly [methods: string, path: RegExp][] = [
  ['GET', /^\/api\/me$/],
  ['GET POST', new RegExp(`${SITE}/(comments|suggestions)$`)],
  ['PATCH DELETE', new RegExp(`${SITE}/comments/[^/]+$`)],
  ['PUT DELETE', new RegExp(`${SITE}/comments/[^/]+/reactions/[^/]+$`)],
  ['DELETE', new RegExp(`${SITE}/suggestions/[^/]+$`)],
  ['GET', new RegExp(`${SITE}/(people|forms|responses)$`)],
  ['POST', new RegExp(`${SITE}/live$`)],
]

export const isEmbedRoute = (method: string, path: string): boolean =>
  EMBED_ROUTES.some(([methods, re]) => methods.split(' ').includes(method) && re.test(path))

/**
 * What a frame shows when it is not signed in: the browser refused the cookie, or the session has
 * ended. It tells the app around it (EMBED_MESSAGE), which can offer to open Fling itself. Framed
 * by the instance's own pages too, as a site is on the review page.
 */
export function embedSignedOut(c: Context<AppEnv>): Response {
  const { config } = c.get('deps')
  const script = `for (const w of new Set([parent, top])) if (w !== window) w.postMessage({ type: 'fling:embed', state: 'signed_out' }, '*')`
  const nonce = randomToken(16)
  c.set('framed', true)
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ${frameAncestors(config.embedOrigins)}`
  )
  return c.html(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Signed out</title>` +
      `<body style="margin:0;min-height:100vh;display:grid;place-items:center;font:15px system-ui;color-scheme:light dark">` +
      `<p style="padding:1rem;max-width:26rem;text-align:center">This view is signed out. Reload it, or open the site in ` +
      `<a href="${config.appOrigin}" target="_blank" rel="noreferrer">Fling</a> itself.</p>` +
      `<script nonce="${nonce}">${script}</script></body></html>`,
    401
  )
}
