/**
 * Who an app's OAuth access token speaks for: a token from /oauth/token (aud = the MCP resource,
 * its grant still active), or one from the outside authorization server when
 * `MCP_AUTHORIZATION_SERVER` is set (oauth/external.ts). Asked by `/mcp` and by the few `/api`
 * routes a connected app may read (`isConnectedAppRoute`). Either way the user must have standing
 * now (standing.ts).
 */
import { userSlugFromEmail } from '@fling/shared'
import { verifyExternalToken } from '../oauth/external.ts'
import { verifyAccessToken } from '../oauth/tokens.ts'
import type { User } from '../store/types.ts'
import type { Deps } from '../types.ts'
import { accessEndedSince, withStanding } from './standing.ts'

const TOUCH_INTERVAL_MS = 5 * 60 * 1000

export type ConnectedApp =
  /** `grantId` is null for an outside server's token: that server holds the connection */
  { ok: true; user: User; grantId: string | null } | { ok: false; reason: 'invalid' | 'revoked' }

const INVALID = { ok: false, reason: 'invalid' } as const

export async function connectedApp(deps: Deps, token: string): Promise<ConnectedApp> {
  const { store, config, clock } = deps
  const now = clock.now()
  const claims = await verifyAccessToken(config, token, now)
  if (!claims) return outsideToken(deps, token)
  // Revocation is immediate: the grant must still exist.
  const grant = await store.getGrant(claims.email, claims.grantId)
  if (!grant || Date.parse(grant.expiresAt) <= now.getTime()) {
    return { ok: false, reason: 'revoked' }
  }
  const stored = await store.getUser(claims.email)
  const live = stored && !accessEndedSince(stored, Date.parse(grant.createdAt)) ? stored : null
  const user = live ? await withStanding({ config, store }, live) : null
  if (!user) return INVALID
  if (!grant.lastUsedAt || now.getTime() - Date.parse(grant.lastUsedAt) > TOUCH_INTERVAL_MS) {
    await store.touchGrant(grant.email, grant.id, now.toISOString())
  }
  return { ok: true, user, grantId: grant.id }
}

async function outsideToken(deps: Deps, token: string): Promise<ConnectedApp> {
  const { store, config, clock } = deps
  const external = await verifyExternalToken(deps, token, clock.now())
  if (!external) return INVALID
  // The outside server vouches for who it is and standing admitted them (oauth/external.ts);
  // someone who never signed in here becomes a user, as a sign-in would make them.
  const stored =
    (await store.getUser(external.email)) ??
    (await store.upsertUser(
      {
        email: external.email,
        name: external.email.split('@')[0] ?? external.email,
        picture: null,
        preferredSlug: userSlugFromEmail(external.email),
      },
      clock.now().toISOString()
    ))
  if (external.issuedAt !== undefined && accessEndedSince(stored, external.issuedAt)) return INVALID
  const user = await withStanding({ config, store }, stored)
  return user ? { ok: true, user, grantId: null } : INVALID
}

/**
 * The `/api` routes a connected app's token opens (connected-apps.ts in @fling/shared): its user's
 * lists, thumbnails, cards, and an address for a frame. Any other refuses it.
 */
const CONNECTED_APP_ROUTES: readonly [method: string, path: RegExp][] = [
  ['GET', /^\/api\/(sites|shared)$/],
  ['GET', /^\/api\/sites\/[^/]+\/thumbnail$/],
  ['POST', /^\/api\/(cards|embed)$/],
]

export const isConnectedAppRoute = (method: string, path: string): boolean =>
  CONNECTED_APP_ROUTES.some(([m, re]) => m === method && re.test(path))
