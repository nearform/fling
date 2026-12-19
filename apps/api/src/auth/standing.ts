/**
 * Standing: whether someone may be signed in at all, and as what. The one admission answer for
 * every sign-in (OIDC, dev login) and every request (session, API key, OAuth and MCP tokens), so
 * removing a domain or revoking an invitation cuts access on the next request.
 *
 * - `member`: the email policy admits the address (`emailAllowed`, identity.ts), it is in
 *   ADMIN_EMAILS, or it holds a live member invitation.
 * - `guest`: it holds a live guest invitation and some audience still names it (a direct grant or
 *   a group membership). A guest no audience names lapses, and the next share brings them back;
 *   the invitation stays as the record.
 * - `none`: anything else, and anyone an admin denied (`accessDeniedAt`, admin.ts `endAccess`),
 *   whatever the policy, ADMIN_EMAILS or an invitation says, until an admin restores them. Signing
 *   in is refused and a credential gets a 401.
 *
 * Invitations count only while the instance has them on (`INVITES`, `config.invites`): with them
 * off, standing is the configuration alone and an invited address is `none`, as if it had never
 * been invited. Turning them on again brings back the invitations that are still live.
 *
 * A request's user (`withStanding`) is already read, so an address the policy admits costs no
 * store read there; a bare address (`standingOf`) costs one, its user record, for the deny. With
 * invitations on, anyone the policy doesn't admit costs one more (the invitation), and a guest one
 * more again (whether an audience names them).
 */
import { type Config, isAdminEmail } from '../config.ts'
import { type InvitationRecord, isLiveInvitation, type Store, type User } from '../store/types.ts'
import { emailAllowed } from './identity.ts'

export type Standing = 'member' | 'guest' | 'none'

/** Whether the instance's configuration alone admits the (lowercase) address: policy or admin. */
export function admittedByConfig(
  config: Pick<Config, 'allowedEmailDomains' | 'allowedEmails' | 'adminEmails'>,
  email: string
): boolean {
  return (
    isAdminEmail(config, email) ||
    emailAllowed(email, {
      allowedDomains: config.allowedEmailDomains,
      allowedEmails: config.allowedEmails,
    })
  )
}

/**
 * The standing an invitation gives, when the configuration doesn't admit the address: pure, so
 * the whole table is testable. `named`: whether any audience names the address (asked only for a
 * live guest invitation).
 */
export function standingFrom(invitation: InvitationRecord | null, named: boolean): Standing {
  if (!isLiveInvitation(invitation)) return 'none'
  if (invitation.role === 'member') return 'member'
  return named ? 'guest' : 'none'
}

/**
 * The standing of a (lowercase) address now. `user`: its user record when the caller has it (null:
 * there is none), so the deny costs no read; otherwise it is read.
 */
export async function standingOf(
  deps: {
    config: Pick<Config, 'allowedEmailDomains' | 'allowedEmails' | 'adminEmails' | 'invites'>
    store: Pick<Store, 'getInvitation' | 'isNamedAnywhere' | 'getUser'>
  },
  email: string,
  user?: Pick<User, 'accessDeniedAt'> | null
): Promise<Standing> {
  const record = user === undefined ? await deps.store.getUser(email) : user
  if (record?.accessDeniedAt) return 'none'
  if (admittedByConfig(deps.config, email)) return 'member'
  if (!deps.config.invites) return 'none'
  const invitation = await deps.store.getInvitation(email)
  const guest = isLiveInvitation(invitation) && invitation.role === 'guest'
  return standingFrom(invitation, guest && (await deps.store.isNamedAnywhere(email)))
}

/**
 * The request's user (their stored record) as policy sees them: a guest carries `guest: true`.
 * null when they have no standing (the caller answers 401).
 */
export async function withStanding<U extends User>(
  deps: Parameters<typeof standingOf>[0],
  user: U
): Promise<(U & { guest?: true }) | null> {
  const standing = await standingOf(deps, user.email, user)
  if (standing === 'none') return null
  if (standing === 'guest') return { ...user, guest: true as const }
  const { guest: _guest, ...rest } = user as U & { guest?: true }
  return rest as U
}

/**
 * Whether an admin ended the user's access (`accessEndedAt`, admin.ts `endAccess`) at or after
 * `issuedAt` (epoch ms): a credential issued then is dead, whatever the user's standing.
 */
export function accessEndedSince(user: Pick<User, 'accessEndedAt'>, issuedAt: number): boolean {
  if (user.accessEndedAt === undefined) return false
  const ended = Date.parse(user.accessEndedAt)
  return !Number.isNaN(issuedAt) && !Number.isNaN(ended) ? issuedAt <= ended : true
}

/**
 * The request's user as policy sees them: an admin carries `admin`, with how they signed in. An
 * impersonated user is never an admin (auth/middleware.ts), so impersonating confers nothing.
 */
export function asRequestUser(
  config: Pick<Config, 'adminEmails'>,
  user: User,
  via: 'session' | 'token'
): User {
  const { admin: _admin, ...rest } = user
  return isAdminEmail(config, user.email) ? { ...rest, admin: via } : rest
}
