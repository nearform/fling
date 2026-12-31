/**
 * `requireAuth`: Bearer API key, or on the few routes a connected app may use its OAuth access
 * token (connected-app.ts); else the session cookie, else an embed session's (embed.ts), on the
 * routes the review page uses. Cookie-authenticated mutating requests must carry
 * `Origin: <APP_ORIGIN>` (CSRF); Bearer requests skip that check.
 *
 * `resolveSession` is the one place a session cookie becomes a user, impersonation included:
 * the routes outside /api that read the session (/auth/login, /auth/cli, /oauth/authorize) use
 * it too.
 *
 * Every credential is rechecked against the user's standing (standing.ts) on every request: with
 * none (a domain removed from the policy, an invitation revoked, a guest no audience names any
 * more) the request is unauthenticated (401). A guest's user carries `guest: true`, and an
 * admin's `admin` (`asRequestUser`).
 */
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { type Config, isAdminEmail } from '../config.ts'
import { forbidden, unauthorized } from '../lib/errors.ts'
import { canInstance, type InstanceAction, type Principal } from '../policy.ts'
import type { User } from '../store/types.ts'
import type { AppEnv } from '../types.ts'
import { API_KEY_PREFIX, validateApiKey } from './api-keys.ts'
import { connectedApp, isConnectedAppRoute } from './connected-app.ts'
import { isEmbedRoute, resolveEmbedSession } from './embed.ts'
import { readSession, readSessionToken, type SessionClaims } from './session.ts'
import { accessEndedSince, asRequestUser, withStanding } from './standing.ts'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export interface ResolvedSession {
  /** the effective user: whom an impersonating admin acts as, else who signed in */
  user: User
  /** the admin, while impersonating */
  impersonator?: string
  claims: SessionClaims
}

/**
 * The session's user, if they still have standing. An impersonation is honoured only while it
 * hasn't lapsed, whoever signed in is still an admin, and the target is a user who isn't one and
 * has standing; otherwise the session is the signer's own (and stopping clears the leftover
 * claim).
 */
export async function resolveSession(c: Context<AppEnv>): Promise<ResolvedSession | null> {
  const { config, clock, store } = c.get('deps')
  const now = clock.now()
  const claims = await readSession(readSessionToken(c), config.secrets.sessionSecret, now)
  if (!claims) return null
  // A session signed in at or before an admin ended the signer's access is dead.
  const ended = (u: User | null) => u !== null && accessEndedSince(u, claims.iat * 1000)
  const imp = claims.impersonating
  if (
    imp &&
    imp.until * 1000 > now.getTime() &&
    isAdminEmail(config, claims.email) &&
    !isAdminEmail(config, imp.email)
  ) {
    const [admin, target] = await Promise.all([
      store.getUser(claims.email),
      store.getUser(imp.email),
    ])
    const standing = target ? await withStanding({ config, store }, target) : null
    if (ended(admin)) return null
    if (admin && standing) return { user: standing, impersonator: claims.email, claims }
  }
  const stored = await store.getUser(claims.email)
  if (ended(stored)) return null
  const user = stored ? await withStanding({ config, store }, stored) : null
  return user ? { user, claims } : null
}

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const { store, config, clock } = c.get('deps')
  const header = c.req.header('authorization')
  if (header) {
    const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1]
    if (
      token &&
      !token.startsWith(API_KEY_PREFIX) &&
      isConnectedAppRoute(c.req.method, c.req.path)
    ) {
      const app = await connectedApp(c.get('deps'), token)
      if (!app.ok) throw unauthorized('The access token is invalid or expired')
      // As the user alone: an app never gets what they may do only as an admin.
      c.set('user', app.user)
      c.set('via', 'oauth')
      c.set('grantId', app.grantId)
      return next()
    }
    const result = token ? await validateApiKey({ store, config }, token, clock.now()) : null
    const user = result ? await withStanding({ config, store }, result.user) : null
    if (!user) throw unauthorized('Invalid API key')
    c.set('user', asRequestUser(config, user, 'token'))
    c.set('via', 'api_key')
    return next()
  }

  const session = await resolveSession(c)
  const framed = session ? null : await resolveEmbedSession(c)
  if (!session && !framed) throw unauthorized()
  if (!SAFE_METHODS.has(c.req.method) && c.req.header('origin') !== config.appOrigin) {
    throw forbidden('Cross-origin request refused', 'csrf')
  }
  if (framed) {
    if (!isEmbedRoute(c.req.method, c.req.path)) {
      throw forbidden('Open Fling itself to do this', 'embedded')
    }
    c.set('user', framed)
    c.set('via', 'embed')
    return next()
  }
  if (!session) throw unauthorized()
  c.set('user', asRequestUser(config, session.user, 'session'))
  c.set('via', 'session')
  c.set('session', session.claims)
  if (session.impersonator) c.set('impersonator', session.impersonator)
  return next()
})

/** A browser session as a caller, for the instance and account actions in policy.ts. */
export function sessionPrincipal(
  config: Pick<Config, 'adminEmails'>,
  session: ResolvedSession
): Principal {
  return {
    email: session.user.email,
    admin: isAdminEmail(config, session.user.email),
    via: 'session',
    guest: session.user.guest === true,
    ...(session.impersonator ? { impersonator: session.impersonator } : {}),
  }
}

/** The authenticated caller, for the instance and account actions in policy.ts. */
export function principalOf(c: Context<AppEnv>): Principal {
  const { config } = c.get('deps')
  const user = c.get('user')
  const impersonator = c.get('impersonator')
  return {
    email: user.email,
    admin: !user.embed && isAdminEmail(config, user.email),
    via: c.get('via'),
    guest: user.guest === true,
    ...(impersonator ? { impersonator } : {}),
  }
}

/** Refuse an account action a guest or an impersonating admin may not do (403, saying which). */
export function requireAccountAction(c: Context<AppEnv>, action: InstanceAction, what: string) {
  const p = principalOf(c)
  if (canInstance(p, action)) return
  if (p.impersonator === undefined && p.guest) throw guestRefusal()
  throw forbidden(`Not while impersonating ${p.email}: ${what}`, 'impersonating')
}

/** What a guest is told when they try what only members do. */
export const guestRefusal = () =>
  forbidden('Guests review the sites shared with them; they cannot do this', 'guest')
