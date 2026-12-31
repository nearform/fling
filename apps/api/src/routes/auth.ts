/**
 * `/auth/*`: sign-in with the instance's OpenID Connect providers (auth/oidc.ts).
 * `/auth/login?provider=<id>` starts it with that provider (or, already signed in, refreshes
 * `fling_site` and goes straight back: the edge sends private-site visitors here). Without a
 * provider it starts with the only one, or, when there are two, sends the browser to the login page
 * (`/login?return=`) to choose. Each provider's issuer returns to its own callback:
 * `/auth/google/callback` for the Google client, `/auth/callback` for `OIDC_ISSUER`. Going back to
 * a restricted site takes a site pass, so every way back from signing in goes through
 * `signedInReturn` (sites.ts), which asks policy. The provider, state, nonce, the PKCE verifier and
 * the return URL travel in a short-lived `__Host-fling_oauth` cookie (flowCookieName), and a
 * callback takes only a flow that its own provider started. `/auth/google` starts Google's sign-in. Also logout, the CLI
 * loopback login and the dev-only login. Every way in, by any provider, admits by standing
 * (auth/standing.ts): the email policy, an admin, or a live invitation.
 * Someone invited from outside the policy can also sign in by an emailed link (`/auth/link`,
 * auth/sign-in-link.ts).
 */
import {
  SIGN_IN_LINK_PAGE,
  SignInLinkRequestSchema,
  siteLabel,
  siteUrl,
  userSlugFromEmail,
} from '@fling/shared'
import { type Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { base64url } from 'jose'
import * as oauth from 'oauth4webapi'
import { mintApiKey } from '../auth/api-keys.ts'
import { cliKeyName, validateCliRedirectUri } from '../auth/cli.ts'
import {
  embedReviewUrl,
  embedSignedOut,
  resolveEmbedSession,
  startEmbedSession,
  takeEmbedTicket,
} from '../auth/embed.ts'
import {
  admitIdentity,
  type Identity,
  type IdentityProvider,
  SignInRefused,
  type SignInRequest,
} from '../auth/identity.ts'
import { resolveSession, sessionPrincipal } from '../auth/middleware.ts'
import { CALLBACK_PATH, GOOGLE_CALLBACK_PATH } from '../auth/oidc.ts'
import { safeReturnUrl } from '../auth/return-url.ts'
import { endSession, setSiteCookie, startSession } from '../auth/session.ts'
import {
  peekSignInLink,
  requestSignInLink,
  type SignInLinkError,
  takeSignInLink,
} from '../auth/sign-in-link.ts'
import { standingOf, withStanding } from '../auth/standing.ts'
import type { Config } from '../config.ts'
import { badRequest, forbidden, notFound } from '../lib/errors.ts'
import { jsonBody } from '../lib/validate.ts'
import { isMailAddress } from '../mail/types.ts'
import { canInstance } from '../policy.ts'
import { signedInReturn } from '../sites.ts'
import type { AppEnv } from '../types.ts'

/**
 * The sign-in flow's cookie: `__Host-` on the app's own host (Secure, Path=/, no Domain), so no
 * other host under the same parent (a site's script) can set or replace it. Over plain-http dev,
 * where browsers drop `__Host-` cookies, it is `fling_oauth` without Secure.
 */
const flowCookieName = (config: Pick<Config, 'secureCookies'>) =>
  config.secureCookies ? '__Host-fling_oauth' : 'fling_oauth'

interface SignInFlow extends SignInRequest {
  ret: string
  /** The provider that started it (`IdentityProvider.id`). */
  provider?: string
}

const encodeFlow = (flow: SignInFlow) => base64url.encode(JSON.stringify(flow))

function decodeFlow(value: string | undefined): SignInFlow | null {
  if (!value) return null
  try {
    const f = JSON.parse(new TextDecoder().decode(base64url.decode(value))) as Partial<SignInFlow>
    if (
      typeof f.state !== 'string' ||
      typeof f.nonce !== 'string' ||
      typeof f.codeVerifier !== 'string'
    ) {
      return null
    }
    const ret = typeof f.ret === 'string' ? f.ret : '/'
    const provider = typeof f.provider === 'string' ? f.provider : undefined
    return { state: f.state, nonce: f.nonce, codeVerifier: f.codeVerifier, ret, provider }
  } catch {
    return null
  }
}

const returnOf = (c: Context<AppEnv>) => safeReturnUrl(c.req.query('return'), c.get('deps').config)

const loginError = (c: Context<AppEnv>, code: string) =>
  c.redirect(`/login?error=${encodeURIComponent(code)}`, 302)

const warn = (msg: string, err: unknown) =>
  console.warn(JSON.stringify({ level: 'warn', msg, err: String(err), ...oauthDetails(err) }))

/** What the issuer said (oauth4webapi's ResponseBodyError and friends): never tokens or secrets. */
function oauthDetails(err: unknown) {
  if (!err || typeof err !== 'object') return {}
  const e = err as Record<string, unknown>
  const pick = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? v : undefined)
  return {
    code: pick(e.code),
    status: pick(e.status),
    error: pick(e.error),
    error_description: pick(e.error_description),
  }
}

async function upsertUser(c: Context<AppEnv>, email: string, name: string, picture: string | null) {
  const { store, clock } = c.get('deps')
  return store.upsertUser(
    { email, name, picture, preferredSlug: userSlugFromEmail(email) },
    clock.now().toISOString()
  )
}

/** The provider named `id`, else the only one there is; null when the person has to choose. */
function providerFor(identities: IdentityProvider[], id: string | undefined) {
  return identities.find(p => p.id === id) ?? (identities.length === 1 ? identities[0] : null)
}

/**
 * Send the browser to the provider's issuer: the one named, or the only one. With two and none
 * named, to the login page to choose; in local dev without any, to the dev-login form.
 */
async function beginSignIn(c: Context<AppEnv>, ret: string, providerId?: string) {
  const { config, identities = [] } = c.get('deps')
  if (identities.length === 0) {
    if (config.devLogin) return c.redirect(`/auth/dev-login?return=${encodeURIComponent(ret)}`, 302)
    throw notFound('Sign-in is not configured')
  }
  const identity = providerFor(identities, providerId)
  if (!identity) return c.redirect(`/login?return=${encodeURIComponent(ret)}`, 302)
  const request: SignInRequest = {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    codeVerifier: oauth.generateRandomCodeVerifier(),
  }
  let url: URL
  try {
    url = await identity.authorizationUrl(request)
  } catch (err) {
    warn('oidc discovery failed', err)
    return loginError(c, 'oauth_failed')
  }
  setCookie(c, flowCookieName(config), encodeFlow({ ...request, ret, provider: identity.id }), {
    path: '/',
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'Lax',
    maxAge: 600,
  })
  return c.redirect(url.toString(), 302)
}

export const authRoutes = new Hono<AppEnv>()

/**
 * Signed in → refresh `fling_site` and go back; else sign in first, with `provider` if named.
 * `fling_site` is always for whoever signed in: an admin impersonating someone gets their own, as
 * nothing an impersonation does may outlive it, and the cookie lasts days.
 */
async function login(c: Context<AppEnv>, provider = c.req.query('provider')) {
  const ret = returnOf(c)
  const session = await resolveSession(c)
  if (!session) {
    // In another app's frame: its embed session gives a site pass, and no provider's sign-in page
    // could show there.
    const framed = await resolveEmbedSession(c)
    if (framed) return c.redirect(await signedInReturn(c.get('deps'), framed, ret), 302)
    if (inFrame(c)) return embedSignedOut(c)
    return beginSignIn(c, ret, provider)
  }
  const signer = session.impersonator ? await signerOf(c, session.impersonator) : session.user
  if (signer) setSiteCookie(c, signer)
  return c.redirect(await signedInReturn(c.get('deps'), session.user, ret), 302)
}

/** A navigation of a frame, on an instance that other apps may embed. */
const inFrame = (c: Context<AppEnv>) =>
  c.get('deps').config.embedOrigins.length > 0 && c.req.header('sec-fetch-dest') === 'iframe'

/** The impersonating admin as a user with standing; null if they have none any more. */
async function signerOf(c: Context<AppEnv>, email: string) {
  const { config, store } = c.get('deps')
  const stored = await store.getUser(email)
  return stored ? withStanding({ config, store }, stored) : null
}

/**
 * An issuer's redirect back to `path`: check the flow, verify the identity with the provider that
 * started it, apply the email policy. With two providers, a flow is taken only on its own
 * provider's callback, so one issuer's response never reaches the other's token endpoint.
 */
async function callback(c: Context<AppEnv>, path: string) {
  const { config, identities = [] } = c.get('deps')
  if (identities.length === 0) throw notFound('Sign-in is not configured')
  const flow = decodeFlow(getCookie(c, flowCookieName(config)))
  deleteCookie(c, flowCookieName(config), { path: '/', secure: config.secureCookies })
  const query = new URL(c.req.url).searchParams
  if (query.get('error')) return loginError(c, 'oauth_failed')
  const state = query.get('state')
  if (!flow || !query.get('code') || !state || state !== flow.state) {
    return loginError(c, 'oauth_state_mismatch')
  }
  const identity = providerFor(identities, flow.provider)
  if (!identity || (identities.length > 1 && identity.callbackPath !== path)) {
    return loginError(c, 'oauth_state_mismatch')
  }

  let who: Identity
  try {
    who = await identity.exchange(query, flow)
  } catch (err) {
    warn('oidc exchange failed', err)
    return loginError(c, err instanceof SignInRefused ? 'access_denied' : 'oauth_failed')
  }
  const email = who.email?.trim().toLowerCase()
  const standing = email ? await standingOf(c.get('deps'), email) : 'none'
  const admitted = admitIdentity(
    who,
    {
      allowedDomains: config.allowedEmailDomains,
      allowedEmails: config.allowedEmails,
      assumeEmailVerified: identity.assumeEmailVerified,
    },
    standing
  )
  if (!admitted.ok) return loginError(c, admitted.reason)

  const stored = await upsertUser(c, admitted.email, admitted.name, admitted.picture)
  const user = standing === 'guest' ? { ...stored, guest: true as const } : stored
  await startSession(c, user)
  return c.redirect(await signedInReturn(c.get('deps'), user, safeReturnUrl(flow.ret, config)), 302)
}

authRoutes.get('/login', c => login(c))
authRoutes.get('/callback', c => callback(c, CALLBACK_PATH))
authRoutes.get('/google', c => login(c, 'google'))
authRoutes.get('/google/callback', c => callback(c, GOOGLE_CALLBACK_PATH))

/**
 * `GET /auth/embed?t=<ticket>`: what a connected app puts in a frame (auth/embed.ts). Takes the
 * ticket, signs the frame in with its own cookie and goes on to the site or its review page. A
 * browser that says the page is not for a frame is sent to the app, the ticket left alone.
 */
authRoutes.get('/embed', async c => {
  const deps = c.get('deps')
  const { config, store } = deps
  if (config.embedOrigins.length === 0) throw notFound(`Not found: ${c.req.path}`)
  c.header('Referrer-Policy', 'no-referrer')
  const dest = c.req.header('sec-fetch-dest')
  if (dest && dest !== 'iframe') return c.redirect('/', 302)
  const ticket = await takeEmbedTicket(deps, c.req.query('t'))
  const stored = ticket ? await store.getUser(ticket.email) : null
  const user = stored ? await withStanding({ config, store }, stored) : null
  if (!ticket || !user || user.guest) return embedSignedOut(c)
  await startEmbedSession(c, ticket)
  if (ticket.mode === 'review') return c.redirect(embedReviewUrl(config, ticket), 302)
  const home = siteUrl(siteLabel(ticket.site), config.sitesDomain, `${config.siteScheme}:`)
  const page = new URL(ticket.path, home)
  const { hash } = page
  page.hash = ''
  const to = await signedInReturn(deps, { ...user, embed: true }, page.href)
  // A browser carries the fragment over the redirects that follow.
  return c.redirect(`${to}${hash}`, 302)
})

authRoutes.post('/logout', c => {
  const origin = c.req.header('origin')
  if (origin !== c.get('deps').config.appOrigin) {
    throw forbidden('Cross-origin request refused', 'csrf')
  }
  endSession(c)
  return c.json({ ok: true })
})

/**
 * `GET /auth/cli?redirect_uri=&hostname=`: browser half of `fling login`. Mints an API key named
 * `cli:<hostname>` and 302s to `redirect_uri?key=…`. The key is never logged. Not while
 * impersonating, nor for a guest (`account.key.create`): the CLI gets `error=impersonating` or
 * `error=guest`.
 */
authRoutes.get('/cli', async c => {
  const { store, clock, config } = c.get('deps')
  const redirectUri = validateCliRedirectUri(c.req.query('redirect_uri'))
  if (!redirectUri) {
    throw badRequest(
      'redirect_uri must be http://127.0.0.1:<port>/callback or http://localhost:<port>/callback',
      'invalid_redirect_uri'
    )
  }
  // The CLI's CSRF token for its loopback listener; echoed back untouched.
  const state = c.req.query('state')
  const back = (params: Record<string, string>) => {
    const target = new URL(redirectUri.toString())
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v)
    if (state) target.searchParams.set('state', state)
    return c.redirect(target.toString(), 302)
  }
  if (state !== undefined && !/^[A-Za-z0-9._~-]{1,256}$/.test(state)) {
    return c.redirect(`${redirectUri.toString()}?error=invalid_state`, 302)
  }
  const session = await resolveSession(c)
  if (!session) {
    const self = new URL('/auth/cli', config.appOrigin)
    self.searchParams.set('redirect_uri', redirectUri.toString())
    const hostname = c.req.query('hostname')
    if (hostname) self.searchParams.set('hostname', hostname)
    if (state) self.searchParams.set('state', state)
    return beginSignIn(c, self.toString())
  }
  const { user } = session
  const principal = sessionPrincipal(config, session)
  if (!canInstance(principal, 'account.key.create')) {
    return back({
      error: principal.impersonator === undefined && principal.guest ? 'guest' : 'impersonating',
    })
  }
  try {
    const { plaintext } = await mintApiKey(
      store,
      user.email,
      cliKeyName(c.req.query('hostname')),
      clock.now()
    )
    return back({ key: plaintext })
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'cli key mint failed', err: String(err) }))
    return back({ error: 'key_mint_failed' })
  }
})

/**
 * `POST /auth/link { email, return? }`: the login page's "Email me a sign-in link" (the `invites`
 * capability). Always 202, whatever the address and whatever happened, so the answer never says
 * who is invited; auth/sign-in-link.ts decides whether to send.
 */
authRoutes.post('/link', async c => {
  const deps = c.get('deps')
  if (!deps.config.invites) throw notFound(`Not found: ${c.req.path}`)
  if (c.req.header('origin') !== deps.config.appOrigin) {
    throw forbidden('Cross-origin request refused', 'csrf')
  }
  const { email, return: ret } = await jsonBody(c, SignInLinkRequestSchema)
  if (!isMailAddress(email)) throw badRequest('That is not an email address', 'invalid_email')
  try {
    await requestSignInLink(deps, email, ret)
  } catch (err) {
    // Logged, never answered: an error only an invited address could cause would say who is.
    console.error(JSON.stringify({ level: 'error', msg: 'sign-in link failed', err: String(err) }))
  }
  return c.body(null, 202)
})

/** A sign-in link's error, on the login page (where the form to ask for another is). */
const linkError = (c: Context<AppEnv>, code: SignInLinkError, status: 302 | 303 = 302) => {
  c.header('Referrer-Policy', 'no-referrer')
  return c.redirect(`/login?error=${code}`, status)
}

/**
 * `GET /auth/link?t=<token>`: the link in the email. It takes nothing, since mail scanners open
 * every link: it only sends the browser on to the confirm page, with the token and the address in
 * the URL's fragment (never sent to a server, never in a Referer), or to the login page with what
 * is wrong. `Referrer-Policy: no-referrer` keeps the token out of the next request's Referer.
 */
authRoutes.get('/link', async c => {
  const peeked = await peekSignInLink(c.get('deps'), c.req.query('t'))
  if (!peeked.ok) return linkError(c, peeked.error)
  const hash = new URLSearchParams({ t: c.req.query('t') ?? '', email: peeked.email })
  c.header('Referrer-Policy', 'no-referrer')
  return c.redirect(`${SIGN_IN_LINK_PAGE}#${hash.toString()}`, 302)
})

/**
 * `POST /auth/link/verify` (a form: `t=<token>`): the confirm page's button. Same-origin only.
 * Takes the link, checks the address's standing now, signs them in (a guest's site cookie says
 * so) and 303s to where the link was going, through the site pass when that is a restricted site.
 */
authRoutes.post('/link/verify', async c => {
  const deps = c.get('deps')
  if (c.req.header('origin') !== deps.config.appOrigin) {
    throw forbidden('Cross-origin request refused', 'csrf')
  }
  const form = await c.req.parseBody()
  const token = typeof form.t === 'string' ? form.t : undefined
  const taken = await takeSignInLink(deps, token)
  if (!taken.ok) return linkError(c, taken.error, 303)
  const stored = await upsertUser(c, taken.email, taken.email.split('@')[0] ?? taken.email, null)
  const user = taken.standing === 'guest' ? { ...stored, guest: true as const } : stored
  await startSession(c, user)
  c.header('Referrer-Policy', 'no-referrer')
  return c.redirect(await signedInReturn(deps, user, taken.return), 303)
})

/**
 * Dev only: `GET /auth/dev-login?email=&return=` signs in as anyone with standing, unverified;
 * no email → a tiny form.
 */
authRoutes.get('/dev-login', async c => {
  const { config } = c.get('deps')
  if (!config.devLogin) throw notFound(`Not found: ${c.req.path}`)
  const email = c.req.query('email')?.trim().toLowerCase()
  const ret = returnOf(c)
  if (!email) {
    // A placeholder an instance would admit: an allowed domain, else the first listed address.
    const domain = config.allowedEmailDomains[0]
    const example = domain ? `you@${domain}` : (config.allowedEmails[0] ?? 'you@example.test')
    const attr = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
    return c.html(
      `<!doctype html><title>Fling dev login</title><form method="get" action="/auth/dev-login">` +
        `<input type="hidden" name="return" value="${attr(ret)}">` +
        `<input name="email" type="email" placeholder="${attr(example)}" autofocus required>` +
        '<button>Sign in</button></form>'
    )
  }
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw badRequest('Invalid email', 'invalid_email')
  const standing = await standingOf(c.get('deps'), email)
  if (standing === 'none') return loginError(c, 'domain_not_allowed')
  const stored = await upsertUser(c, email, email.split('@')[0] ?? email, null)
  const user = standing === 'guest' ? { ...stored, guest: true as const } : stored
  await startSession(c, user)
  return c.redirect(await signedInReturn(c.get('deps'), user, ret), 302)
})
