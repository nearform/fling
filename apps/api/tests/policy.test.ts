/**
 * policy.ts: the whole actor × action × access table, written out, so changing who may do what
 * means changing this file. Then the two places that enforce it: the edge (site.view, run through
 * the real site router, with the site pass for restricted sites) and every site route and MCP tool
 * (a member gets exactly what a stranger to the name gets).
 */

import { createSiteRouter, isResponse, toCloudFrontEvent } from '@fling/edge'
import { SITE_HMAC_KVS_KEY, siteKvsKey } from '@fling/shared'
import { signSiteCookie, signSitePass } from '@fling/shared/site-cookie'
import { describe, expect, it } from 'vitest'
import type { Config } from '../src/config.ts'
import {
  ACCESSES,
  ACTIONS,
  type Access,
  type Action,
  type Actor,
  byAdminOnly,
  can,
  canDeleteComment,
  canEditComment,
  canGroup,
  canInstance,
  EMBED_ACTIONS,
  GROUP_ACTIONS,
  type GroupAction,
  INSTANCE_ACTIONS,
  type InstanceAction,
  impersonationRefusal,
  type PolicySite,
  PRINCIPAL_ROLES,
  type Principal,
  type PrincipalRole,
  pathPolicySite,
  principalRole,
  ROLES,
  type Role,
  roleOf,
  rolesOf,
  SITE_CHANGES,
} from '../src/policy.ts'
import { APP_ORIGIN, api, cookiesOf, createUser, file, json, setup, upload } from './helpers.ts'
import { callTool, connect } from './oauth-helpers.ts'

const OWNER = 'owner@example.test'
const PUBLISHER = 'publisher@example.test'
const VIEWER = 'viewer@example.test'
const GUEST = 'guest@outside.test'
const ADMIN = 'boss@example.test'
const TOKEN = 'abcdefghij0123456789'

/**
 * A site with each access. The audience names the viewer on the public and restricted ones (kept,
 * and ignored, while public); a private site without one has no viewers, so they are a member.
 */
const siteWith = (access: Access): PolicySite => ({
  owners: { emails: [OWNER], groups: [] },
  publishers: { emails: [PUBLISHER], groups: [] },
  visibility: access === 'public' ? 'public' : 'private',
  shareToken: TOKEN,
  audience: { emails: access === 'private' ? [] : [VIEWER], groups: [] },
})

type UserActor = Extract<Actor, { kind: 'user' }>
const adminSession: UserActor = { kind: 'user', email: ADMIN, admin: 'session' }
const adminToken: UserActor = { kind: 'user', email: ADMIN, admin: 'token' }

const actorFor: Record<Role, Actor> = {
  owner: { kind: 'user', email: OWNER },
  publisher: { kind: 'user', email: PUBLISHER },
  admin: adminSession,
  'admin-token': adminToken,
  viewer: { kind: 'user', email: VIEWER },
  member: { kind: 'user', email: 'member@example.test' },
  guest: { kind: 'user', email: GUEST, guest: true },
  share: { kind: 'share', token: TOKEN },
  anonymous: { kind: 'anonymous' },
}

/**
 * Each role's letter: o(wner) p(ublisher) d (an admin's browser session) t (an admin's key or
 * token) v(iewer) m(ember) g(uest) s(hare) a(nonymous).
 */
const LETTER: Record<Role, string> = {
  owner: 'o',
  publisher: 'p',
  admin: 'd',
  'admin-token': 't',
  viewer: 'v',
  member: 'm',
  guest: 'g',
  share: 's',
  anonymous: 'a',
}

const publishes = { public: 'op', private: 'op', restricted: 'op' }
const reads = { public: 'opdt', private: 'opdt', restricted: 'opdt' }
const ownerReads = { public: 'odt', private: 'odt', restricted: 'odt' }
const rollsBack = { public: 'opd', private: 'opd', restricted: 'opd' }
const changes = { public: 'od', private: 'od', restricted: 'od' }
const takesPart = { public: 'opdtvmg', private: 'opdtvm', restricted: 'opdtv' }

/** Allowed roles (LETTER) per action and access. */
const EXPECTED: Record<Action, Record<Access, string>> = {
  'site.view': { public: 'opdtvmgsa', private: 'opdtvms', restricted: 'opdtvs' },
  'site.read': reads,
  'version.list': reads,
  'version.read': reads,
  // Everyone who can see the site signed in; pulling an older version also needs version.read.
  'site.pull': takesPart,
  'site.deploy': publishes,
  'site.rollback': rollsBack,
  'site.settings': changes,
  'site.visibility': changes,
  'site.audience': changes,
  'site.owners': changes,
  'site.publishers': changes,
  'site.archive': changes,
  'site.delete': changes,
  // Exempting a site from the archive policy: its owners, and admins from their browser session.
  'site.keep': changes,
  'site.thumbnail': rollsBack,
  'site.metrics.read': reads,
  'share.read': ownerReads,
  'share.create': changes,
  'share.revoke': changes,
  'comment.read': takesPart,
  'comment.create': takesPart,
  'comment.resolve': takesPart,
  'comment.edit.own': takesPart,
  'comment.react': takesPart,
  'comment.delete': changes,
  'comment.delete.own': takesPart,
  // Everyone's responses to an `own` form; the rest see only their own (canSeeResponse).
  'response.read.all': ownerReads,
  // Not a Path's publishers: those hold their role on the Path, not the site.
  'site.secrets': publishes,
  'site.logs': { public: 'opd', private: 'opd', restricted: 'opd' },
  'site.server': { public: 'd', private: 'd', restricted: 'd' },
  // Decision G: owners and admins read a site's data; publishers who aren't owners don't.
  'data.read': ownerReads,
  'data.write': changes,
  // Who can suggest edits: its owners, and admins from their browser session.
  'site.suggestions': changes,
  // A site's webhooks: its owners, and admins from their browser session.
  'site.webhooks': changes,
  // Off (the default, as here) lets nobody suggest; the levels are in `site.suggest` below.
  'site.suggest': { public: '', private: '', restricted: '' },
  // Taking suggestions in publishes: its owners and publishers, whatever the setting.
  'suggestion.take': publishes,
}

/** A site as stored at each access level; `restricted` absent: a record from before them. */
const stored = (
  visibility: 'public' | 'private',
  restricted: boolean | undefined,
  audience: { emails?: string[]; groups?: string[] } = {}
): PolicySite => ({
  owners: { emails: [OWNER], groups: [] },
  publishers: { emails: [PUBLISHER], groups: [] },
  visibility,
  shareToken: TOKEN,
  ...(restricted === undefined ? {} : { restricted }),
  audience: { emails: audience.emails ?? [], groups: audience.groups ?? [] },
})

describe('every access level', () => {
  // Who may open the site (site.view); those signed in among them take part in its comments.
  const cases: [string, PolicySite, string][] = [
    ['only you', stored('private', true), 'opdts'],
    ['members', stored('private', false), 'opdtvms'],
    ['people', stored('private', true, { emails: [VIEWER] }), 'opdtvs'],
    ['groups', stored('private', true, { groups: ['g1'] }), 'opdtvs'],
    ['public', stored('public', true), 'opdtvmgsa'],
    ['public, its audience kept', stored('public', true, { emails: [VIEWER] }), 'opdtvmgsa'],
    ['a record from before access levels, no audience', stored('private', undefined), 'opdtvms'],
    [
      'a record from before access levels, with an audience',
      stored('private', undefined, { emails: [VIEWER] }),
      'opdtvs',
    ],
  ]
  const actors: Record<Role, Actor> = {
    ...actorFor,
    viewer: { kind: 'user', email: VIEWER, groups: ['g1'] },
  }
  for (const [name, site, view] of cases) {
    it(`${name}: ${view}`, () => {
      for (const role of ROLES) {
        const letter = LETTER[role]
        expect({ role, view: can(actors[role], 'site.view', site) }).toEqual({
          role,
          view: view.includes(letter),
        })
        expect({ role, read: can(actors[role], 'comment.read', site) }).toEqual({
          role,
          read: view.replace(/[sa]/g, '').includes(letter),
        })
      }
    })
  }
})

describe('can', () => {
  it('covers every action', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ACTIONS].sort())
  })

  for (const action of ACTIONS) {
    for (const access of ACCESSES) {
      for (const role of ROLES) {
        const allowed = EXPECTED[action][access].includes(LETTER[role])
        it(`${role} ${allowed ? 'may' : 'may not'} ${action} a ${access} site`, () => {
          expect(can(actorFor[role], action, siteWith(access))).toBe(allowed)
        })
      }
    }
  }

  it("a group in the audience makes its members viewers, once requireSite loads the user's groups", () => {
    const site: PolicySite = { ...siteWith('restricted'), audience: { emails: [], groups: ['g1'] } }
    const user = 'member@example.test'
    expect(roleOf({ kind: 'user', email: user }, site)).toBe('member')
    expect(roleOf({ kind: 'user', email: user, groups: ['g2'] }, site)).toBe('member')
    expect(roleOf({ kind: 'user', email: user, groups: ['g1'] }, site)).toBe('viewer')
    expect(can({ kind: 'user', email: user, groups: ['g1'] }, 'site.view', site)).toBe(true)
  })

  it('a guest the audience names is a viewer like anyone, by address or through a group', () => {
    const byAddress: PolicySite = {
      ...siteWith('restricted'),
      audience: { emails: [GUEST], groups: [] },
    }
    const byGroup: PolicySite = {
      ...siteWith('restricted'),
      audience: { emails: [], groups: ['g1'] },
    }
    const guest: Actor = { kind: 'user', email: GUEST, guest: true }
    expect(roleOf(guest, byAddress)).toBe('viewer')
    expect(roleOf({ ...guest, groups: ['g1'] }, byGroup)).toBe('viewer')
    expect(roleOf(guest, byGroup)).toBe('guest')
    for (const action of [
      'site.view',
      'comment.read',
      'comment.create',
      'comment.resolve',
    ] as const) {
      expect(can(guest, action, byAddress)).toBe(true)
    }
    expect(can(guest, 'site.read', byAddress)).toBe(false)
    // Named in the audience of a private site that is open to every member, a guest is a viewer.
    expect(
      can(guest, 'site.view', {
        ...siteWith('private'),
        audience: { emails: [GUEST], groups: [] },
        restricted: false,
      })
    ).toBe(true)
  })
})

/**
 * Allowed principal roles per instance action: a(dmin) t(oken: an admin's key) i(mpersonating)
 * g(uest) u(ser).
 */
const INSTANCE_EXPECTED: Record<InstanceAction, string> = {
  'admin.users.list': 'at',
  'admin.sites.list': 'at',
  'admin.audit.read': 'at',
  'admin.mail.read': 'at',
  'admin.mail.test': 'a',
  'admin.settings.read': 'at',
  'admin.impersonate': 'a',
  'admin.impersonate.stop': 'i',
  'admin.invitations.read': 'at',
  'admin.routes.read': 'at',
  'admin.usage.read': 'at',
  'admin.routes.write': 'a',
  'admin.usage.write': 'a',
  'admin.invitations.manage': 'a',
  // Ending someone's access locks them out: a browser session's admin only.
  'admin.access.end': 'a',
  'account.site.create': 'atiu',
  'account.group.create': 'atiu',
  'account.groups.read': 'atiu',
  'admin.groups.reserved': 'at',
  'account.invite': 'atu',
  'account.key.create': 'atu',
  'account.oauth.approve': 'atu',
  'account.revoke': 'atgu',
  'account.notifications.change': 'atgu',
  'account.notifications.sent': 'atgu',
  'server.publish': 'atiu',
  'admin.viewers.resolve': 'at',
  'admin.deleted.read': 'at',
  'admin.deleted.restore': 'a',
  'admin.deleted.purge': 'a',
  'admin.archive.read': 'at',
  // Going live archives and deletes sites: a browser session's admin only.
  'admin.archive.write': 'a',
}

const ROLE_LETTER: Record<PrincipalRole, string> = {
  admin: 'a',
  'admin-token': 't',
  impersonating: 'i',
  guest: 'g',
  user: 'u',
}

const principalFor: Record<PrincipalRole, Principal> = {
  admin: { email: 'boss@example.test', admin: true, via: 'session', guest: false },
  'admin-token': { email: 'boss@example.test', admin: true, via: 'api_key', guest: false },
  impersonating: {
    email: 'member@example.test',
    admin: false,
    via: 'session',
    impersonator: 'boss@example.test',
    guest: false,
  },
  guest: { email: GUEST, admin: false, via: 'session', guest: true },
  user: { email: 'member@example.test', admin: false, via: 'session', guest: false },
}

describe('canInstance', () => {
  it('covers every action', () => {
    expect(Object.keys(INSTANCE_EXPECTED).sort()).toEqual([...INSTANCE_ACTIONS].sort())
  })

  for (const action of INSTANCE_ACTIONS) {
    for (const role of PRINCIPAL_ROLES) {
      const allowed = INSTANCE_EXPECTED[action].includes(ROLE_LETTER[role])
      it(`${role} ${allowed ? 'may' : 'may not'} ${action}`, () => {
        expect(canInstance(principalFor[role], action)).toBe(allowed)
      })
    }
  }

  it('resolves roles: impersonating wins, an admin is a token-admin off a browser session', () => {
    expect(principalRole({ email: 'u@x.test', admin: false, via: 'api_key', guest: false })).toBe(
      'user'
    )
    expect(principalRole({ email: 'u@x.test', admin: true, via: 'oauth', guest: false })).toBe(
      'admin-token'
    )
    expect(principalRole({ email: GUEST, admin: false, via: 'oauth', guest: true })).toBe('guest')
    for (const role of PRINCIPAL_ROLES) expect(principalRole(principalFor[role])).toBe(role)
  })

  it('an admin acting as a guest may do only what both an impersonating admin and a guest may', () => {
    const asGuest: Principal = { ...principalFor.guest, impersonator: 'boss@example.test' }
    for (const action of INSTANCE_ACTIONS) {
      const both =
        INSTANCE_EXPECTED[action].includes('i') && INSTANCE_EXPECTED[action].includes('g')
      expect({ action, allowed: canInstance(asGuest, action) }).toEqual({ action, allowed: both })
    }
  })

  it('refuses to impersonate nobody, yourself or an admin', () => {
    const boss = principalFor.admin
    expect(impersonationRefusal(boss, null)).toBe('no_such_user')
    expect(impersonationRefusal(boss, { email: boss.email, admin: true })).toBe('self')
    expect(impersonationRefusal(boss, { email: 'other@example.test', admin: true })).toBe('admin')
    expect(impersonationRefusal(boss, { email: 'm@example.test', admin: false })).toBeNull()
  })

  it('an admin without the flag is a member: what notifications and impersonation see', () => {
    const admin: Actor = { kind: 'user', email: principalFor.admin.email }
    for (const action of ACTIONS) {
      for (const access of ACCESSES) {
        expect(can(admin, action, siteWith(access))).toBe(
          can(actorFor.member, action, siteWith(access))
        )
      }
    }
  })
})

describe("in another app's frame", () => {
  it('an owner views and reviews, and does nothing else; an account does nothing', () => {
    const mine = { ...siteWith('private'), owners: { emails: ['a@example.test'], groups: [] } }
    const actor: Actor = { kind: 'user', email: 'a@example.test' }
    for (const action of ACTIONS) {
      const may = can({ ...actor, embed: true }, action, mine)
      expect([action, may]).toEqual([action, EMBED_ACTIONS.has(action) && can(actor, action, mine)])
      if (SITE_CHANGES.has(action)) expect([action, may]).toEqual([action, false])
    }
    const principal = { email: 'a@example.test', admin: true, via: 'embed', guest: false } as const
    for (const action of INSTANCE_ACTIONS) expect(canInstance(principal, action)).toBe(false)
  })
})

describe('admins on sites', () => {
  it('SITE_CHANGES are what an admin may do only from their browser session', () => {
    const sessionOnly = ACTIONS.filter(
      a => EXPECTED[a].restricted.includes('o') && !EXPECTED[a].restricted.includes('t')
    )
    expect([...SITE_CHANGES].sort()).toEqual([...sessionOnly].sort())
  })

  it('byAdminOnly: what the admin role alone allows, never what they could do anyway', () => {
    const restricted = siteWith('restricted')
    expect(byAdminOnly(actorFor.admin, 'site.view', restricted)).toBe(true)
    expect(byAdminOnly(actorFor.admin, 'site.archive', restricted)).toBe(true)
    // Refused outright: not by admin.
    expect(byAdminOnly(actorFor['admin-token'], 'site.archive', restricted)).toBe(false)
    expect(byAdminOnly(actorFor.admin, 'site.deploy', restricted)).toBe(false)
    // Any member opens a members-level site, admin or not.
    expect(byAdminOnly(actorFor.admin, 'site.view', siteWith('private'))).toBe(false)
    // An admin who owns the site, or whom its audience names, is no exception.
    expect(byAdminOnly({ ...adminSession, email: OWNER }, 'site.archive', restricted)).toBe(false)
    expect(byAdminOnly({ ...adminSession, email: VIEWER }, 'site.view', restricted)).toBe(false)
    expect(byAdminOnly(actorFor.member, 'site.view', restricted)).toBe(false)
  })
})

describe('canDeleteComment', () => {
  const site = siteWith('private')
  const by = (email: string) => ({ author: { kind: 'user' as const, email } })
  const guest = { author: { kind: 'guest' as const, name: 'Pat' } }

  it("the owner deletes anyone's; a member only their own; share and anonymous nothing", () => {
    const memberEmail = 'member@example.test'
    const expected: Record<Role, [boolean, boolean, boolean]> = {
      // [the owner's comment, the member's comment, a guest's comment]
      owner: [true, true, true],
      publisher: [false, false, false],
      admin: [true, true, true],
      'admin-token': [false, false, false],
      viewer: [false, false, false],
      member: [false, true, false],
      guest: [false, false, false],
      share: [false, false, false],
      anonymous: [false, false, false],
    }
    for (const role of ROLES) {
      const got = [by(OWNER), by(memberEmail), guest].map(c =>
        canDeleteComment(actorFor[role], site, c)
      )
      expect({ role, got }).toEqual({ role, got: expected[role] })
    }
  })
})

describe('canEditComment', () => {
  const site = siteWith('private')
  const by = (email: string) => ({ author: { kind: 'user' as const, email } })
  const guest = { author: { kind: 'guest' as const, name: 'Pat' } }

  it('only the author edits, the owner and admins included; share and anonymous nothing', () => {
    const memberEmail = 'member@example.test'
    const expected: Record<Role, [boolean, boolean, boolean]> = {
      // [the owner's comment, the member's comment, a guest's comment]
      owner: [true, false, false],
      publisher: [false, false, false],
      admin: [false, false, false],
      'admin-token': [false, false, false],
      viewer: [false, false, false],
      member: [false, true, false],
      guest: [false, false, false],
      share: [false, false, false],
      anonymous: [false, false, false],
    }
    for (const role of ROLES) {
      const got = [by(OWNER), by(memberEmail), guest].map(c =>
        canEditComment(actorFor[role], site, c)
      )
      expect({ role, got }).toEqual({ role, got: expected[role] })
    }
  })
})

describe('roleOf', () => {
  const site = siteWith('private')

  it('owner is the user holding the site; one in its audience a viewer; any other a member or guest', () => {
    expect(roleOf(actorFor.owner, site)).toBe('owner')
    expect(roleOf(actorFor.member, site)).toBe('member')
    expect(roleOf(actorFor.guest, site)).toBe('guest')
    expect(roleOf(actorFor.viewer, siteWith('restricted'))).toBe('viewer')
    expect(roleOf(actorFor.viewer, site)).toBe('member')
  })

  it('an admin is an admin before a viewer, and the owner before either', () => {
    const restricted = siteWith('restricted')
    expect(roleOf({ ...adminSession, email: VIEWER }, restricted)).toBe('admin')
    expect(roleOf({ ...adminToken, email: VIEWER }, restricted)).toBe('admin-token')
    expect(roleOf({ ...adminSession, email: OWNER }, restricted)).toBe('owner')
  })

  it("only the site's current share token makes a share actor", () => {
    expect(roleOf({ kind: 'share', token: TOKEN }, site)).toBe('share')
    expect(roleOf({ kind: 'share', token: 'zyxwvutsrq9876543210' }, site)).toBe('anonymous')
    expect(roleOf({ kind: 'share', token: TOKEN }, { ...site, shareToken: null })).toBe('anonymous')
  })
})

describe('owners and publishers', () => {
  const site = (owners: string[], publishers: string[]): PolicySite => ({
    ...siteWith('restricted'),
    audience: { emails: [], groups: [] },
    owners: { emails: [OWNER], groups: owners },
    publishers: { emails: [], groups: publishers },
  })
  const member = { kind: 'user', email: 'member@example.test' } as const

  it('a group makes its members owners or publishers, once their groups are loaded', () => {
    expect(rolesOf(member, site(['g1'], []))).toEqual(['member'])
    expect(roleOf({ ...member, groups: ['g1'] }, site(['g1'], []))).toBe('owner')
    expect(roleOf({ ...member, groups: ['g2'] }, site(['g1'], ['g2']))).toBe('publisher')
    expect(can({ ...member, groups: ['g2'] }, 'site.deploy', site(['g1'], ['g2']))).toBe(true)
    expect(can({ ...member, groups: ['g2'] }, 'site.audience', site(['g1'], ['g2']))).toBe(false)
    // In both: an owner.
    expect(rolesOf({ ...member, groups: ['g1'] }, site(['g1'], ['g1']))).toEqual(['owner'])
  })

  it('a guest holds no role, by address or through a group', () => {
    const guest = { kind: 'user', email: GUEST, guest: true, groups: ['g1'] } as const
    const named: PolicySite = {
      ...site(['g1'], ['g1']),
      owners: { emails: [OWNER, GUEST], groups: ['g1'] },
    }
    expect(rolesOf(guest, named)).toEqual(['guest'])
    for (const action of ACTIONS) expect(can(guest, action, named)).toBe(false)
  })

  it('an admin who publishes deploys and changes settings; one who does not, only the latter', () => {
    const published: PolicySite = {
      ...siteWith('restricted'),
      publishers: { emails: [ADMIN], groups: [] },
    }
    expect(rolesOf(adminSession, published)).toEqual(['publisher', 'admin'])
    for (const action of ['site.deploy', 'site.settings', 'site.visibility'] as const) {
      expect(can(adminSession, action, published)).toBe(true)
    }
    expect(byAdminOnly(adminSession, 'site.deploy', published)).toBe(false)
    expect(byAdminOnly(adminSession, 'site.settings', published)).toBe(true)
    expect(can(adminSession, 'site.deploy', siteWith('restricted'))).toBe(false)
    // An admin's key or token reads, and publishes only as a publisher.
    expect(can(adminToken, 'site.deploy', published)).toBe(true)
    expect(can(adminToken, 'site.settings', published)).toBe(false)
  })
})

describe('site.suggest', () => {
  type Level = NonNullable<PolicySite['suggest']>['level']
  const NAMED = 'named@example.test'
  const withSuggest = (
    access: Access,
    level: Level,
    named: { emails?: string[]; groups?: string[] } = {}
  ): PolicySite => ({
    ...siteWith(access),
    suggest: { level, emails: named.emails ?? [], groups: named.groups ?? [] },
  })
  const suggests = (actor: Actor, site: PolicySite) => can(actor, 'site.suggest', site)
  const named: Actor = { kind: 'user', email: NAMED }
  const inGroup: Actor = { kind: 'user', email: 'member@example.test', groups: ['g1'] }

  /** Who may suggest at each level and access (LETTER), naming NAMED and the group g1 for `people`. */
  const LEVELS: Record<Level, Record<Access, string>> = {
    // Nobody, its owners and publishers included.
    off: { public: '', private: '', restricted: '' },
    // Its owners and publishers, and those named (below); an admin only if named.
    people: { public: 'op', private: 'op', restricted: 'op' },
    // Everyone signed in who can open it, except guests and share-link holders.
    everyone: { public: 'opdtvm', private: 'opdtvm', restricted: 'opdtv' },
  }

  for (const level of ['off', 'people', 'everyone'] as const) {
    for (const access of ACCESSES) {
      it(`${level} on a ${access} site: ${LEVELS[level][access] || 'nobody'}`, () => {
        const site = withSuggest(access, level, { emails: [NAMED], groups: ['g1'] })
        for (const role of ROLES) {
          expect({ role, may: suggests(actorFor[role], site) }).toEqual({
            role,
            may: LEVELS[level][access].includes(LETTER[role]),
          })
        }
      })
    }
  }

  it('people: those named by address or through a group, while they can open the site', () => {
    const site = (access: Access) =>
      withSuggest(access, 'people', { emails: [NAMED], groups: ['g1'] })
    expect(suggests(named, site('private'))).toBe(true)
    expect(suggests(inGroup, site('private'))).toBe(true)
    expect(
      suggests({ kind: 'user', email: 'member@example.test', groups: ['g2'] }, site('private'))
    ).toBe(false)
    expect(suggests(named, site('public'))).toBe(true)
    // Named, but not in a restricted site's audience: they can't open it, so they can't suggest.
    expect(suggests(named, site('restricted'))).toBe(false)
    expect(
      suggests(named, {
        ...site('restricted'),
        audience: { emails: [VIEWER, NAMED], groups: [] },
      })
    ).toBe(true)
    // Naming nobody leaves the owners and publishers alone.
    const nobodyNamed = withSuggest('private', 'people')
    expect(suggests(actorFor.owner, nobodyNamed)).toBe(true)
    expect(suggests(actorFor.publisher, nobodyNamed)).toBe(true)
    expect(suggests(actorFor.member, nobodyNamed)).toBe(false)
  })

  it('a guest never suggests: named, in the audience, or on a public site open to everyone', () => {
    const guest: Actor = { kind: 'user', email: GUEST, guest: true, groups: ['g1'] }
    expect(suggests(guest, withSuggest('public', 'everyone'))).toBe(false)
    expect(
      suggests(guest, {
        ...withSuggest('restricted', 'people', { emails: [GUEST], groups: ['g1'] }),
        audience: { emails: [GUEST], groups: [] },
      })
    ).toBe(false)
    expect(can(guest, 'site.view', withSuggest('public', 'everyone'))).toBe(true)
  })

  it('an admin suggests where the setting lets them as anyone, and only a named one at people', () => {
    expect(suggests(adminSession, withSuggest('private', 'people'))).toBe(false)
    expect(suggests(adminSession, withSuggest('private', 'people', { emails: [ADMIN] }))).toBe(true)
    // On a restricted site an admin opens it only as an admin: audited, like opening it.
    expect(byAdminOnly(adminSession, 'site.suggest', withSuggest('restricted', 'everyone'))).toBe(
      true
    )
    expect(byAdminOnly(adminSession, 'site.suggest', withSuggest('private', 'everyone'))).toBe(
      false
    )
  })

  it('a Path takes the site’s setting; its publishers suggest on it, the site’s may not', () => {
    const PATH_PUBLISHER = 'path-publisher@example.test'
    const path = {
      owners: { emails: [], groups: [] },
      publishers: { emails: [PATH_PUBLISHER], groups: [] },
    }
    const user = (email: string) => ({ kind: 'user', email }) as const
    const people = pathPolicySite(withSuggest('private', 'people'), path)
    expect(suggests(user(PATH_PUBLISHER), people)).toBe(true)
    expect(suggests(user(OWNER), people)).toBe(true)
    expect(suggests(user(PUBLISHER), people)).toBe(false)
    expect(can(user(PATH_PUBLISHER), 'suggestion.take', people)).toBe(true)
    expect(can(user(PUBLISHER), 'suggestion.take', people)).toBe(false)
    const off = pathPolicySite(withSuggest('private', 'off'), path)
    expect(suggests(user(PATH_PUBLISHER), off)).toBe(false)
    expect(suggests(user(OWNER), off)).toBe(false)
  })

  it('owners and publishers take suggestions in whatever the setting; nobody else does', () => {
    for (const level of ['off', 'people', 'everyone'] as const) {
      const site = withSuggest('public', level, { emails: [NAMED] })
      expect(can(actorFor.owner, 'suggestion.take', site)).toBe(true)
      expect(can(actorFor.publisher, 'suggestion.take', site)).toBe(true)
      expect(can(named, 'suggestion.take', site)).toBe(false)
      expect(can(adminSession, 'suggestion.take', site)).toBe(false)
    }
  })
})

describe('pathPolicySite', () => {
  const PATH_OWNER = 'path-owner@example.test'
  const PATH_PUBLISHER = 'path-publisher@example.test'
  const site = siteWith('restricted')
  const path = {
    owners: { emails: [PATH_OWNER], groups: [] },
    publishers: { emails: [PATH_PUBLISHER], groups: ['g1'] },
  }
  const on = pathPolicySite(site, path)
  const user = (email: string, groups: string[] = []) => ({ kind: 'user', email, groups }) as const

  it('the Path’s owners and the site’s change it; its publishers publish; the site’s publishers do neither', () => {
    for (const action of [
      'site.deploy',
      'site.rollback',
      'site.owners',
      'site.archive',
      'site.delete',
    ] as const) {
      expect(can(user(OWNER), action, on)).toBe(true)
      expect(can(user(PATH_OWNER), action, on)).toBe(true)
      expect(can(user(PUBLISHER), action, on)).toBe(false)
    }
    expect(can(user(PATH_PUBLISHER), 'site.deploy', on)).toBe(true)
    expect(can(user('m@example.test', ['g1']), 'site.deploy', on)).toBe(true)
    expect(can(user(PATH_PUBLISHER), 'site.owners', on)).toBe(false)
  })

  it('who sees it is the site’s: access is not the Path’s', () => {
    expect(can(user(VIEWER), 'site.view', on)).toBe(true)
    expect(can(user('m@example.test'), 'site.view', on)).toBe(false)
    expect(can({ kind: 'share', token: TOKEN }, 'site.view', on)).toBe(true)
  })
})

describe('roleOf through a group', () => {
  it("a user in one of the audience's groups is a viewer; the groups are the actor's", () => {
    const site: PolicySite = { ...siteWith('private'), audience: { emails: [], groups: ['g1'] } }
    const member = actorFor.member as Extract<Actor, { kind: 'user' }>
    expect(roleOf({ ...member, groups: ['g1'] }, site)).toBe('viewer')
    expect(roleOf({ ...member, groups: ['g2'] }, site)).toBe('member')
    expect(roleOf(member, site)).toBe('member')
    expect(can({ ...member, groups: ['g1'] }, 'site.view', site)).toBe(true)
    expect(can({ ...member, groups: ['g2'] }, 'site.view', site)).toBe(false)
  })
})

/** Who may do each group action: o = its owner, m = any other signed-in user. */
const GROUP_EXPECTED: Record<GroupAction, string> = {
  'group.read': 'om',
  'group.manage': 'o',
  'group.delete': 'o',
}

describe('canGroup', () => {
  const group = { owner: OWNER }
  const actors: Record<string, Actor> = {
    o: { kind: 'user', email: OWNER },
    m: { kind: 'user', email: 'member@example.test' },
  }

  it.each(GROUP_ACTIONS)('%s', action => {
    const got = Object.entries(actors)
      .filter(([, actor]) => canGroup(actor, action, group))
      .map(([letter]) => letter)
      .join('')
    expect(got).toBe(GROUP_EXPECTED[action])
  })

  it('a group SERVERS names is deleted by an admin only, owner or not; the rest is as for any group', () => {
    const reserved = { owner: OWNER, reserved: true }
    const admin: Actor = { kind: 'user', email: 'boss@example.test', admin: 'session' }
    const adminToken: Actor = { kind: 'user', email: 'boss@example.test', admin: 'token' }
    expect(canGroup(actors.o as Actor, 'group.delete', reserved)).toBe(false)
    expect(canGroup(actors.m as Actor, 'group.delete', reserved)).toBe(false)
    expect(canGroup(admin, 'group.delete', reserved)).toBe(true)
    expect(canGroup(adminToken, 'group.delete', reserved)).toBe(true)
    expect(canGroup(admin, 'group.delete', group)).toBe(false)
    expect(canGroup(admin, 'group.manage', reserved)).toBe(false)
    expect(canGroup(actors.o as Actor, 'group.manage', reserved)).toBe(true)
    expect(canGroup(actorFor.guest, 'group.delete', reserved)).toBe(false)
  })

  it('guests, share-link holders and anonymous visitors get nothing, even a group a guest owns', () => {
    for (const action of GROUP_ACTIONS) {
      expect(canGroup(actorFor.guest, action, group)).toBe(false)
      expect(canGroup(actorFor.guest, action, { owner: GUEST })).toBe(false)
      expect(canGroup(actorFor.share, action, group)).toBe(false)
      expect(canGroup(actorFor.anonymous, action, group)).toBe(false)
    }
  })
})

const page = [file('index.html', '<h1>hi</h1>')]

/** Deploy `name` live as the env's user with the given key. */
async function deploy(env: ReturnType<typeof setup>, key: string, name: string, extra = {}) {
  const res = await api(env, key, 'POST', `/api/sites/${name}/deploys`, {
    manifest: { files: page.map(f => f.meta) },
    ...extra,
  })
  const body = await json(res)
  if (body.status !== 'upload') return body
  await upload(env, body.uploads, page)
  return json(await api(env, key, 'POST', `/api/sites/${name}/deploys/${body.versionId}/finalize`))
}

describe('the edge agrees with site.view', () => {
  async function sites(overrides: Partial<Config> = {}) {
    const env = setup(overrides)
    const owner = await createUser(env, 'alice@example.test')
    const viewer = await createUser(env, 'bob@example.test')
    const member = await createUser(env, 'carol@example.test')
    await createUser(env, 'dave@example.test')
    await deploy(env, owner.key, 'pub', { access: 'public' })
    await deploy(env, owner.key, 'priv', { access: 'members' })
    // the instance's default: only the owner
    await deploy(env, owner.key, 'mine')
    // dave publishes every site
    for (const name of ['pub', 'priv', 'mine', 'team', 'other']) {
      if (name === 'team' || name === 'other')
        await deploy(env, owner.key, name, { access: 'members' })
      const res = await api(env, owner.key, 'PATCH', `/api/sites/${name}`, {
        publishers: { emails: ['dave@example.test'] },
      })
      expect(res.status).toBe(200)
    }
    for (const name of ['team', 'other']) {
      const res = await api(env, owner.key, 'PATCH', `/api/sites/${name}`, {
        audience: { emails: ['bob@example.test'] },
      })
      expect(res.status).toBe(200)
    }
    // The platform entry (lambda.ts, dev.ts) puts the cookie key where the edge reads it.
    await env.routeTable.put(SITE_HMAC_KVS_KEY, env.config.secrets.siteHmacKey)
    const now = env.deps.clock.now().getTime()
    const router = createSiteRouter({
      kvs: env.routeTable,
      appOrigin: env.config.appOrigin,
      now: () => now,
    })
    const key = env.config.secrets.siteHmacKey
    const x = Math.floor(now / 1000) + 60
    const siteCookie = (email: string, guest = false) =>
      `fling_site=${signSiteCookie({ e: email, x, ...(guest ? { g: 1 as const } : {}) }, key)}`
    const pass = async (email: string, name: string, exp = x) => {
      const site = (await env.store.findSite(name)) as PolicySite & { id: string }
      return `fling_pass=${signSitePass({ s: site.id, e: email, x: exp }, key)}`
    }
    const served = async (host: string, cookieHeader?: string) => {
      const result = await router(toCloudFrontEvent({ path: '/', host, cookieHeader }))
      return !isResponse(result) && result.uri.startsWith('/sites/')
    }
    return { env, owner, viewer, member, router, siteCookie, pass, served }
  }

  it('for every role and access', async () => {
    const { env, owner, siteCookie, pass, served } = await sites()
    for (const name of ['pub', 'priv', 'team', 'mine']) {
      const share = await json(await api(env, owner.key, 'POST', `/api/sites/${name}/share`))
      const shareHost = new URL(share.shareUrl).host
      const site = (await env.store.findSite(name)) as PolicySite
      // What each role's browser holds: a site pass only where the API would hand one out.
      const actors: Record<Role, Actor> = {
        owner: { kind: 'user', email: 'alice@example.test' },
        publisher: { kind: 'user', email: 'dave@example.test' },
        admin: { kind: 'user', email: ADMIN, admin: 'session' },
        'admin-token': { kind: 'user', email: ADMIN, admin: 'token' },
        viewer: { kind: 'user', email: 'bob@example.test' },
        member: { kind: 'user', email: 'carol@example.test' },
        guest: { kind: 'user', email: GUEST, guest: true },
        share: { kind: 'share', token: shareHost.split('.')[0]?.slice(3) ?? '' },
        anonymous: { kind: 'anonymous' },
      }
      const cookieOf = async (actor: Actor) => {
        if (actor.kind !== 'user') return undefined
        return can(actor, 'site.view', site) && (name === 'team' || name === 'mine')
          ? pass(actor.email, name)
          : siteCookie(actor.email, actor.guest === true)
      }
      const host = `${name}.fling.test`
      const requests = Object.fromEntries(
        await Promise.all(
          ROLES.map(async role => {
            const request: [string, string?] =
              role === 'share' ? [shareHost] : [host, await cookieOf(actors[role])]
            return [role, request] as const
          })
        )
      ) as Record<Role, [string, string?]>
      expect(env.routeTable.data.has(siteKvsKey(name))).toBe(true)
      for (const role of ROLES) {
        expect({ name, role, served: await served(...requests[role]) }).toEqual({
          name,
          role,
          served: can(actors[role], 'site.view', site),
        })
      }
    }
  })

  it("a restricted site wants its own pass: not a member cookie, another site's pass or an expired one", async () => {
    const { env, siteCookie, pass, served } = await sites()
    expect(await served('team.fling.test', await pass('bob@example.test', 'team'))).toBe(true)
    expect(await served('team.fling.test', siteCookie('bob@example.test'))).toBe(false)
    expect(await served('team.fling.test', await pass('bob@example.test', 'other'))).toBe(false)
    const now = Math.floor(env.deps.clock.now().getTime() / 1000)
    expect(await served('team.fling.test', await pass('bob@example.test', 'team', now))).toBe(false)
  })

  it("a guest's site cookie opens public sites; members-level sites send it through the site pass", async () => {
    const { router, siteCookie, pass, served } = await sites()
    const guest = siteCookie(GUEST, true)
    expect(await served('pub.fling.test', guest)).toBe(true)
    const priv = await router(
      toCloudFrontEvent({ path: '/docs/', host: 'priv.fling.test', cookieHeader: guest })
    )
    expect(isResponse(priv) && priv.headers?.location?.value).toBe(
      `${APP_ORIGIN}/auth/login?return=${encodeURIComponent('https://priv.fling.test/docs/')}`
    )
    // Restricted sites go by the pass alone, which the API hands only to an audience's guests.
    expect(await served('team.fling.test', guest)).toBe(false)
    expect(await served('team.fling.test', await pass(GUEST, 'team'))).toBe(true)
  })

  it("the sign-in hop refuses a real guest a members-level site, and lets a stale guest's cookie back in", async () => {
    const { env, owner, member, router } = await sites({ invites: true })
    // GUEST is invited by being named in an audience.
    const named = await api(env, owner.key, 'PATCH', '/api/sites/other', {
      audience: { emails: ['bob@example.test', GUEST] },
    })
    expect(named.status).toBe(200)
    const guest = await createUser(env, GUEST)
    const login = (session: string, ret: string) =>
      env.app.request(`/auth/login?return=${encodeURIComponent(ret)}`, {
        headers: { cookie: `__Host-fling_session=${session}` },
      })
    // The guest: a fresh guest's cookie and a deny handoff, then the site answers as missing.
    const refused = await login(guest.session, 'https://priv.fling.test/docs/')
    expect(cookiesOf(refused).fling_site).toBeDefined()
    const to = new URL(refused.headers.get('location') ?? '')
    expect(`${to.origin}${to.pathname}`).toBe('https://priv.fling.test/_fling-pass')
    const guestCookie = `fling_site=${cookiesOf(refused).fling_site?.value}`
    const denial = await router(
      toCloudFrontEvent({
        host: to.host,
        path: to.pathname,
        query: to.search.slice(1),
        cookieHeader: guestCookie,
      })
    )
    if (!isResponse(denial)) throw new Error('expected a redirect')
    const denied = denial.cookies?.fling_pass?.value
    expect(denied).toBeTruthy()
    const page = await router(
      toCloudFrontEvent({
        host: to.host,
        path: '/docs/',
        cookieHeader: `${guestCookie}; fling_pass=${denied}`,
      })
    )
    expect(!isResponse(page) && page.uri).toBe('/_fling/missing')
    // A member holding a guest's cookie from before goes straight back with a member's cookie.
    const back = await login(member.session, 'https://priv.fling.test/docs/')
    expect(back.headers.get('location')).toBe('https://priv.fling.test/docs/')
    const fresh = `fling_site=${cookiesOf(back).fling_site?.value}`
    const served = await router(
      toCloudFrontEvent({ host: 'priv.fling.test', path: '/', cookieHeader: fresh })
    )
    expect(!isResponse(served) && served.uri.startsWith('/sites/')).toBe(true)
  })

  it('/auth/login hands a viewer a pass the edge accepts, and anyone else a refusal', async () => {
    const { env, owner, viewer, member, router } = await sites()
    const login = (session: string, ret: string) =>
      env.app.request(`/auth/login?return=${encodeURIComponent(ret)}`, {
        headers: { cookie: `__Host-fling_session=${session}` },
      })
    const ret = 'https://team.fling.test/docs/?q=1'
    for (const who of [owner, viewer]) {
      const res = await login(who.session, ret)
      const location = new URL(res.headers.get('location') ?? '')
      expect(`${location.origin}${location.pathname}`).toBe('https://team.fling.test/_fling-pass')
      expect(location.searchParams.get('r')).toBe('/docs/?q=1')
      // The edge turns the handoff into a pass, then serves the site with it.
      const handoff = await router(
        toCloudFrontEvent({
          host: location.host,
          path: location.pathname,
          query: location.search.slice(1),
        })
      )
      if (!isResponse(handoff)) throw new Error('expected a redirect')
      expect(handoff.headers?.location?.value).toBe('/docs/?q=1')
      const cookie = handoff.cookies?.fling_pass?.value
      expect(cookie).toBeTruthy()
      const page = await router(
        toCloudFrontEvent({ host: location.host, path: '/', cookieHeader: `fling_pass=${cookie}` })
      )
      expect(!isResponse(page) && page.uri.startsWith('/sites/')).toBe(true)
    }
    // Anyone else goes the same way with a deny handoff, and is then answered as a missing site.
    const refused = new URL((await login(member.session, ret)).headers.get('location') ?? '')
    expect(`${refused.origin}${refused.pathname}`).toBe('https://team.fling.test/_fling-pass')
    expect(refused.searchParams.get('r')).toBe('/docs/?q=1')
    const denial = await router(
      toCloudFrontEvent({
        host: refused.host,
        path: refused.pathname,
        query: refused.search.slice(1),
      })
    )
    if (!isResponse(denial)) throw new Error('expected a redirect')
    expect(denial.headers?.location?.value).toBe('/docs/?q=1')
    const denied = denial.cookies?.fling_pass?.value
    expect(denied).toBeTruthy()
    const page = await router(
      toCloudFrontEvent({
        host: refused.host,
        path: '/docs/',
        query: 'q=1',
        cookieHeader: `fling_pass=${denied}`,
      })
    )
    expect(!isResponse(page) && page.uri).toBe('/_fling/missing')
    // A site only its owner sees refuses everyone else the same way.
    const mine = new URL(
      (await login(viewer.session, 'https://mine.fling.test/')).headers.get('location') ?? ''
    )
    expect(`${mine.origin}${mine.pathname}`).toBe('https://mine.fling.test/_fling-pass')
    const mineDenial = await router(
      toCloudFrontEvent({ host: mine.host, path: mine.pathname, query: mine.search.slice(1) })
    )
    if (!isResponse(mineDenial)) throw new Error('expected a redirect')
    const mineDenied = mineDenial.cookies?.fling_pass?.value
    const minePage = await router(
      toCloudFrontEvent({ host: mine.host, path: '/', cookieHeader: `fling_pass=${mineDenied}` })
    )
    expect(!isResponse(minePage) && minePage.uri).toBe('/_fling/missing')
    // Other sites go straight back, as ever.
    const priv = await login(member.session, 'https://priv.fling.test/')
    expect(priv.headers.get('location')).toBe('https://priv.fling.test/')
    expect(cookiesOf(priv).fling_site).toBeDefined()
  })

  it('a handoff expires after 60 seconds', async () => {
    const { env, viewer } = await sites()
    const res = await env.app.request(
      `/auth/login?return=${encodeURIComponent('https://team.fling.test/')}`,
      { headers: { cookie: `__Host-fling_session=${viewer.session}` } }
    )
    const location = new URL(res.headers.get('location') ?? '')
    await env.routeTable.put(SITE_HMAC_KVS_KEY, env.config.secrets.siteHmacKey)
    const later = env.deps.clock.now().getTime() + 61_000
    const router = createSiteRouter({
      kvs: env.routeTable,
      appOrigin: env.config.appOrigin,
      now: () => later,
    })
    const result = await router(
      toCloudFrontEvent({
        host: location.host,
        path: location.pathname,
        query: location.search.slice(1),
      })
    )
    expect(isResponse(result) && result.cookies).toBeFalsy()
  })
})

describe("a member can't act on another user's site", () => {
  async function twoUsers() {
    const env = setup()
    const alice = await createUser(env, 'alice@example.test')
    const bob = await createUser(env, 'bob@example.test')
    const live = await deploy(env, alice.key, 'hello', { visibility: 'public' })
    await api(env, alice.key, 'POST', '/api/sites/hello/share')
    const before = {
      detail: await json(await api(env, alice.key, 'GET', '/api/sites/hello')),
      routes: [...env.routeTable.data.entries()],
    }
    return { env, alice, bob, versionId: live.versionId as string, before }
  }

  it('through the API: 404 like an unknown site, 409 name_taken to deploy; nothing changes', async () => {
    const { env, alice, bob, versionId, before } = await twoUsers()
    const routes: [string, string, object?][] = [
      ['GET', '/api/sites/hello'],
      ['GET', `/api/sites/hello/versions/${versionId}/files`],
      ['PATCH', '/api/sites/hello', { access: 'members' }],
      ['PATCH', '/api/sites/hello', { spa: true }],
      ['PATCH', '/api/sites/hello', { audience: { emails: ['bob@example.test'] } }],
      ['POST', `/api/sites/hello/deploys/${versionId}/finalize`],
      ['POST', '/api/sites/hello/current', { versionId }],
      ['POST', '/api/sites/hello/share'],
      ['DELETE', '/api/sites/hello/share'],
      ['POST', '/api/sites/hello/archive'],
      ['POST', '/api/sites/hello/unarchive'],
      ['DELETE', '/api/sites/hello'],
    ]
    for (const [method, path, body] of routes) {
      const res = await api(env, bob.key, method, path, body)
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 })
      expect((await json(res)).error.message).toBe('No site named "hello"')
    }
    const deploy = await api(env, bob.key, 'POST', '/api/sites/hello/deploys', {
      manifest: { files: page.map(f => f.meta) },
    })
    expect(deploy.status).toBe(409)
    expect((await json(deploy)).error.code).toBe('name_taken')
    expect((await json(await api(env, bob.key, 'GET', '/api/names/hello'))).status).toBe('taken')
    expect((await json(await api(env, bob.key, 'GET', '/api/sites'))).sites).toEqual([])

    expect(await json(await api(env, alice.key, 'GET', '/api/sites/hello'))).toEqual(before.detail)
    expect([...env.routeTable.data.entries()]).toEqual(before.routes)
  })

  it('through MCP: the same refusals', async () => {
    const { env, alice, versionId, before } = await twoUsers()
    const { accessToken } = await connect(env, 'bob@example.test')
    const calls: [string, object][] = [
      ['fling_info', { name: 'hello' }],
      ['fling_files', { name: 'hello' }],
      ['fling_share', { name: 'hello' }],
      ['fling_share', { name: 'hello', refresh: true }],
      ['fling_share', { name: 'hello', revoke: true }],
      ['fling_set_visibility', { name: 'hello', visibility: 'private' }],
      ['fling_set_audience', { name: 'hello', add: ['bob@example.test'] }],
      ['fling_archive', { name: 'hello' }],
      ['fling_archive', { name: 'hello', unarchive: true }],
      ['fling_rollback', { name: 'hello', versionId }],
      ['fling_delete', { name: 'hello', confirm: true }],
    ]
    for (const [tool, args] of calls) {
      const r = await callTool(env, accessToken, tool, args)
      expect({ tool, args, isError: r.isError, text: r.content[0]?.text }).toEqual({
        tool,
        args,
        isError: true,
        text: 'No site named "hello"',
      })
    }
    const pub = await callTool(env, accessToken, 'fling_publish', {
      name: 'hello',
      files: [{ path: 'index.html', content: '<h1>mine</h1>' }],
    })
    expect(pub.isError).toBe(true)
    expect(pub.content[0]?.text).toMatch(/already taken by someone else/)
    const check = await callTool(env, accessToken, 'fling_check_name', { name: 'hello' })
    expect(check.structuredContent.status).toBe('taken')

    expect(await json(await api(env, alice.key, 'GET', '/api/sites/hello'))).toEqual(before.detail)
    expect([...env.routeTable.data.entries()]).toEqual(before.routes)
  })

  it("a stale record of the name can't delete the current owner's route", async () => {
    const env = setup()
    const alice = await createUser(env, 'alice@example.test')
    const bob = await createUser(env, 'bob@example.test')
    await deploy(env, bob.key, 'hello')
    // Alice's old site record for the name, left behind while Bob holds the claim.
    await env.table.put({
      pk: 'USER#alice@example.test',
      sk: 'SITE#hello',
      type: 'site',
      id: 'stale',
      email: 'alice@example.test',
      name: 'hello',
      visibility: 'public',
      spa: false,
      archived: false,
      currentVersionId: 'old',
      shareToken: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
    })
    const route = env.routeTable.data.get(siteKvsKey('hello'))
    expect(route).toBeDefined()
    expect((await api(env, alice.key, 'DELETE', '/api/sites/hello')).status).toBe(404)
    expect((await api(env, alice.key, 'GET', '/api/sites/hello')).status).toBe(404)
    expect(env.routeTable.data.get(siteKvsKey('hello'))).toBe(route)
    expect((await json(await api(env, bob.key, 'GET', '/api/sites/hello'))).name).toBe('hello')
  })
})
