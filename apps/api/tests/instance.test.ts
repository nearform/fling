import {
  CAPABILITY_NAMES,
  CORE_CAPABILITIES,
  INSTANCE_METADATA_PATH,
  InstanceMetadataSchema,
  MAX_PATHS_PER_SITE,
  pathsPerSiteOf,
  RELEASE_HEADER,
} from '@fling/shared'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import rootPackage from '../../../package.json'
import { loadBaseConfig } from '../src/config.ts'
import { instanceMetadata } from '../src/instance.ts'
import { releaseHeader } from '../src/middleware.ts'
import type { AppEnv } from '../src/types.ts'
import { setup, testConfig } from './helpers.ts'

const PROD = {
  APP_ENV: 'production',
  APP_ORIGIN: 'https://fling.example.test',
  SITES_DOMAIN: 'fling.example.test',
  ALLOWED_EMAIL_DOMAINS: 'example.test',
  STORE_DRIVER: 'memory',
  STORAGE_DRIVER: 'fs',
  KVS_DRIVER: 'memory',
}

describe('GET /.well-known/fling', () => {
  it('describes the instance from config: public, cacheable, readable cross-origin', async () => {
    const env = setup()
    const res = await env.app.request(INSTANCE_METADATA_PATH)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const body = await res.json()
    expect(InstanceMetadataSchema.parse(body)).toEqual(body)
    expect(body).toEqual({
      version: 1,
      name: 'Fling',
      appOrigin: 'https://fling.test',
      sitesDomain: 'fling.test',
      siteScheme: 'https',
      auth: {
        kind: 'oidc',
        issuer: 'https://idp.example.test',
        displayName: 'Single sign-on',
        providers: [
          { id: 'oidc', displayName: 'Single sign-on', issuer: 'https://idp.example.test' },
        ],
        emailDomains: ['example.test'],
      },
      brand: { colors: {} },
      capabilities: expect.objectContaining({ ...CORE_CAPABILITIES, comments: true }),
      installCommand: expect.stringMatching(/^npm install -g \S+$/),
      defaultAccess: 'only_me',
      limits: { pathsPerSite: MAX_PATHS_PER_SITE },
      // The release this build is: the root package.json's version, which `pnpm release` sets.
      release: rootPackage.version,
    })
  })

  it('advertises exactly the capability names clients know (CAPABILITY_NAMES)', async () => {
    const body = await (await setup().app.request(INSTANCE_METADATA_PATH)).json()
    expect(Object.keys(body.capabilities).sort()).toEqual([...CAPABILITY_NAMES].sort())
  })

  it('publishes the access level new sites get: only you, unless SITE_DEFAULT_ACCESS says members', async () => {
    const access = (env: Record<string, string>) =>
      loadBaseConfig({ ...PROD, ...env }).siteDefaultAccess
    expect(access({})).toBe('only_me')
    expect(access({ SITE_DEFAULT_ACCESS: 'members' })).toBe('members')
    expect(() => access({ SITE_DEFAULT_ACCESS: 'public' })).toThrow()
    const env = setup({ siteDefaultAccess: 'members' })
    const body = await (await env.app.request(INSTANCE_METADATA_PATH)).json()
    expect(body.defaultAccess).toBe('members')
  })

  it('publishes the live Paths a site may have: PATHS_PER_SITE_MAX, at most MAX_PATHS_PER_SITE', async () => {
    const max = (env: Record<string, string>) => loadBaseConfig({ ...PROD, ...env }).pathsPerSite
    expect(max({})).toBe(MAX_PATHS_PER_SITE)
    expect(max({ PATHS_PER_SITE_MAX: '200' })).toBe(200)
    expect(max({ PATHS_PER_SITE_MAX: ' ' })).toBe(MAX_PATHS_PER_SITE)
    for (const bad of ['0', '-1', '2.5', 'lots', String(MAX_PATHS_PER_SITE + 1)]) {
      expect(() => max({ PATHS_PER_SITE_MAX: bad }), bad).toThrow()
    }
    const body = await (
      await setup({ pathsPerSite: 200 }).app.request(INSTANCE_METADATA_PATH)
    ).json()
    expect(body.limits).toEqual({ pathsPerSite: 200 })
    expect(pathsPerSiteOf(InstanceMetadataSchema.parse(body))).toBe(200)
    // An older server publishes no limits: clients fall back to the code's.
    const { limits: _, ...older } = body
    expect(pathsPerSiteOf(InstanceMetadataSchema.parse(older))).toBe(MAX_PATHS_PER_SITE)
  })

  it('has live rooms only with LIVE_URL and LIVE not off, and review rooms only with comments', async () => {
    const live = (env: Record<string, string>) => loadBaseConfig({ ...PROD, ...env }).live
    expect(live({})).toBe(false)
    expect(live({ LIVE_URL: 'wss://live.example.test/live' })).toBe(true)
    expect(live({ LIVE_URL: 'wss://live.example.test/live', LIVE: 'off' })).toBe(false)
    expect(live({ LIVE_URL: 'wss://live.example.test/live', COMMENTS: 'false' })).toBe(true)
    expect(() => live({ LIVE_URL: 'ws://live.example.test/live' })).toThrow(/wss/)
    expect(() => live({ LIVE_URL: 'https://live.example.test/live' })).toThrow()
    const env = setup({ live: true, liveUrl: 'wss://live.example.test/live' })
    const body = await (await env.app.request(INSTANCE_METADATA_PATH)).json()
    expect(body.capabilities.live).toBe(true)
    expect(JSON.stringify(body)).not.toContain('live.example.test')
  })

  it('advertises notifications and email only with a mail driver, never the addresses', async () => {
    const off = await (await setup().app.request(INSTANCE_METADATA_PATH)).json()
    expect(off.capabilities.notifications).toBe(false)
    expect(off.capabilities.email).toBe(false)
    const mail = loadBaseConfig({
      ...PROD,
      MAIL_DRIVER: 'ses',
      MAIL_FROM: 'fling@mail.fling.example.test',
      MAIL_REPLY_TO: 'help@example.test',
    }).mail
    const body = await (await setup({ mail }).app.request(INSTANCE_METADATA_PATH)).json()
    expect(body.capabilities.notifications).toBe(true)
    expect(body.capabilities.email).toBe(true)
    expect(JSON.stringify(body)).not.toMatch(/mail\.fling|help@/)
  })

  it('says there are invited addresses, never which', async () => {
    const base = loadBaseConfig({
      ALLOWED_EMAIL_DOMAINS: 'example.test',
      ALLOWED_EMAILS: 'Me@Gmail.test, other@elsewhere.test',
    })
    const env = setup({ allowedEmails: base.allowedEmails })
    const text = await (await env.app.request(INSTANCE_METADATA_PATH)).text()
    expect(text).not.toMatch(/gmail|elsewhere/i)
    expect(JSON.parse(text).auth).toEqual({
      kind: 'oidc',
      issuer: 'https://idp.example.test',
      displayName: 'Single sign-on',
      providers: [
        { id: 'oidc', displayName: 'Single sign-on', issuer: 'https://idp.example.test' },
      ],
      emailDomains: ['example.test'],
      invitedEmails: true,
    })
    expect(InstanceMetadataSchema.parse(JSON.parse(text)).auth.invitedEmails).toBe(true)
  })

  it('dev login publishes the domains its email policy admits, as OIDC does', () => {
    const dev = (env: Record<string, string>) =>
      instanceMetadata({ ...testConfig(), ...loadBaseConfig({ DEV_LOGIN: '1', ...env }) }).auth
    expect(dev({})).toEqual({
      kind: 'dev',
      displayName: 'Dev login',
      emailDomains: ['example.test'],
    })
    expect(dev({ ALLOWED_EMAIL_DOMAINS: 'a.test,b.test' }).emailDomains).toEqual([
      'a.test',
      'b.test',
    ])
    const invited = dev({ ALLOWED_EMAILS: 'me@gmail.test' })
    expect(invited).toMatchObject({ emailDomains: [], invitedEmails: true })
    expect(JSON.stringify(invited)).not.toContain('gmail')
  })

  it('never names the admins', async () => {
    const env = setup({ adminEmails: ['boss@example.test'] })
    const text = await (await env.app.request(INSTANCE_METADATA_PATH)).text()
    expect(text).not.toMatch(/boss|admin/i)
  })

  it('carries the configured name, brand and install command', async () => {
    const base = loadBaseConfig({
      APP_ENV: 'development',
      INSTANCE_NAME: 'Acme Fling',
      INSTALL_COMMAND: 'npx acme-fling',
      BRAND_PRIMARY: '#00e5a4',
      BRAND_INK: '#000E38',
      BRAND_LOGO_URL: 'data:image/svg+xml,%3Csvg%3E%3C/svg%3E',
    })
    const env = setup({
      instanceName: base.instanceName,
      brand: base.brand,
      installCommand: base.installCommand,
    })
    const body = await (await env.app.request(INSTANCE_METADATA_PATH)).json()
    expect(body).toMatchObject({
      name: 'Acme Fling',
      installCommand: 'npx acme-fling',
      brand: {
        logoUrl: 'data:image/svg+xml,%3Csvg%3E%3C/svg%3E',
        colors: { primary: '#00e5a4', ink: '#000E38' },
      },
    })
    expect(body.brand.colors).not.toHaveProperty('accent')
  })
})

describe('instance config', () => {
  const prod = {
    APP_ENV: 'production',
    APP_ORIGIN: 'https://fling.example.test',
    SITES_DOMAIN: 'sites.example.test',
    STORE_DRIVER: 'memory',
    STORAGE_DRIVER: 'fs',
    KVS_DRIVER: 'memory',
  }

  it('requires the email allowlist in production (never a built-in default)', () => {
    expect(() => loadBaseConfig(prod)).toThrow(
      /ALLOWED_EMAIL_DOMAINS or ALLOWED_EMAILS is required/
    )
    expect(() => loadBaseConfig({ ...prod, ALLOWED_EMAILS: ' , ' })).toThrow()
    expect(loadBaseConfig({ ...prod, ALLOWED_EMAIL_DOMAINS: 'A.test, b.test' })).toMatchObject({
      allowedEmailDomains: ['a.test', 'b.test'],
      allowedEmails: [],
    })
    expect(loadBaseConfig({}).allowedEmailDomains).toEqual(['example.test'])
    expect(loadBaseConfig({}).allowedEmails).toEqual([])
  })

  it('takes individual addresses instead of, or as well as, domains', () => {
    expect(
      loadBaseConfig({ ...prod, ALLOWED_EMAILS: ' Me@Gmail.test ,you@gmail.test' })
    ).toMatchObject({ allowedEmailDomains: [], allowedEmails: ['me@gmail.test', 'you@gmail.test'] })
    expect(
      loadBaseConfig({
        ...prod,
        ALLOWED_EMAIL_DOMAINS: 'example.test',
        ALLOWED_EMAILS: 'me@gmail.test',
      })
    ).toMatchObject({ allowedEmailDomains: ['example.test'], allowedEmails: ['me@gmail.test'] })
    // In dev too: listing addresses doesn't also let in the dev default domain.
    expect(loadBaseConfig({ ALLOWED_EMAILS: 'me@gmail.test' }).allowedEmailDomains).toEqual([])
    for (const bad of ['gmail.test', 'me@', '@gmail.test', 'a b@gmail.test', 'me@gmail.test,x']) {
      expect(() => loadBaseConfig({ ...prod, ALLOWED_EMAILS: bad }), bad).toThrow()
    }
  })

  it('takes admins who may sign in, lowercased; none by default in production', () => {
    const ok = { ...prod, ALLOWED_EMAIL_DOMAINS: 'example.test', ALLOWED_EMAILS: 'me@gmail.test' }
    expect(loadBaseConfig(ok).adminEmails).toEqual([])
    expect(
      loadBaseConfig({ ...ok, ADMIN_EMAILS: ' Boss@Example.test, ME@gmail.test ' }).adminEmails
    ).toEqual(['boss@example.test', 'me@gmail.test'])
    expect(loadBaseConfig({ ...ok, ADMIN_EMAILS: ' ' }).adminEmails).toEqual([])
    // An admin still has to get in: an address the allowlists don't admit is a config error.
    expect(() => loadBaseConfig({ ...ok, ADMIN_EMAILS: 'you@gmail.test' })).toThrow(
      /ADMIN_EMAILS: you@gmail.test may not sign in/
    )
    for (const bad of ['example.test', 'boss@', 'a b@example.test', 'boss@example.test,x']) {
      expect(() => loadBaseConfig({ ...ok, ADMIN_EMAILS: bad }), bad).toThrow()
    }
  })

  it('has a dev admin only with dev login on, and only one the dev allowlist admits', () => {
    expect(loadBaseConfig({ DEV_LOGIN: '1' }).adminEmails).toEqual(['admin@example.test'])
    expect(loadBaseConfig({}).adminEmails).toEqual([])
    expect(
      loadBaseConfig({ DEV_LOGIN: '1', ADMIN_EMAILS: 'boss@example.test' }).adminEmails
    ).toEqual(['boss@example.test'])
    expect(loadBaseConfig({ DEV_LOGIN: '1', ALLOWED_EMAILS: 'me@gmail.test' }).adminEmails).toEqual(
      []
    )
    // Dev login never runs in production, so neither does its admin.
    const p = { ...prod, ALLOWED_EMAIL_DOMAINS: 'example.test', DEV_LOGIN: '1' }
    expect(loadBaseConfig(p).adminEmails).toEqual([])
  })

  it('accepts only hex brand colours and http(s)/data:image asset URLs', () => {
    const ok = { ...prod, ALLOWED_EMAIL_DOMAINS: 'example.test' }
    expect(() => loadBaseConfig({ ...ok, BRAND_ACCENT: 'red; background: url(x)' })).toThrow()
    expect(() => loadBaseConfig({ ...ok, BRAND_LOGO_URL: 'javascript:alert(1)' })).toThrow()
    expect(loadBaseConfig({ ...ok, BRAND_ACCENT: '#166BFF' }).brand).toEqual({
      colors: { accent: '#166BFF' },
    })
  })
})

describe('mail configuration', () => {
  const MAIL = { ...PROD, MAIL_DRIVER: 'ses', MAIL_FROM: 'fling@mail.fling.example.test' }
  const mail = (env: Record<string, string>) => loadBaseConfig(env).mail

  it('is off without a driver, and a driver needs MAIL_FROM', () => {
    expect(mail(PROD)).toBeUndefined()
    expect(mail({ ...PROD, MAIL_FROM: 'fling@mail.fling.example.test' })).toBeUndefined()
    expect(() => mail({ ...PROD, MAIL_DRIVER: 'ses' })).toThrow(/MAIL_FROM/)
    expect(() => mail({ MAIL_DRIVER: 'file' })).toThrow(/MAIL_FROM/)
  })

  it('defaults the sender name to the instance name and keeps the rest', () => {
    expect(mail({ ...MAIL, INSTANCE_NAME: 'Acme Fling' })).toEqual({
      driver: 'ses',
      from: 'fling@mail.fling.example.test',
      fromName: 'Acme Fling',
    })
    expect(
      mail({
        ...MAIL,
        MAIL_FROM: ' Fling@Mail.Example.test ',
        MAIL_FROM_NAME: 'Acme',
        MAIL_REPLY_TO: 'help@example.test',
        SES_CONFIGURATION_SET: 'transactional',
      })
    ).toEqual({
      driver: 'ses',
      from: 'fling@mail.example.test',
      fromName: 'Acme',
      replyTo: 'help@example.test',
      sesConfigurationSet: 'transactional',
    })
  })

  it('takes only the providers in production; file and memory in development', () => {
    expect(mail({ ...MAIL, MAIL_DRIVER: 'cloudflare' })?.driver).toBe('cloudflare')
    expect(mail({ ...MAIL, MAIL_DRIVER: 'smtp', SMTP_HOST: 'smtp.example.test' })?.driver).toBe(
      'smtp'
    )
    for (const driver of ['file', 'memory']) {
      expect(() => mail({ ...MAIL, MAIL_DRIVER: driver })).toThrow(/ses, cloudflare, smtp or acs/)
      expect(mail({ MAIL_DRIVER: driver, MAIL_FROM: 'fling@example.test' })?.driver).toBe(driver)
    }
    expect(() => mail({ ...MAIL, MAIL_DRIVER: 'pigeon' })).toThrow()
  })

  it('names an SMTP server, over TLS in production', () => {
    const SMTP = { ...MAIL, MAIL_DRIVER: 'smtp', SMTP_HOST: 'smtp.example.test' }
    expect(() => mail({ ...SMTP, SMTP_HOST: '' })).toThrow(/SMTP_HOST/)
    expect(mail(SMTP)?.smtp).toEqual({ host: 'smtp.example.test', port: 587, security: 'starttls' })
    expect(mail({ ...SMTP, SMTP_PORT: '465', SMTP_USER: 'apikey' })?.smtp).toEqual({
      host: 'smtp.example.test',
      port: 465,
      security: 'tls',
      user: 'apikey',
    })
    expect(mail({ ...SMTP, SMTP_SECURITY: 'tls', SMTP_PORT: '2465' })?.smtp?.port).toBe(2465)
    expect(() => mail({ ...SMTP, SMTP_SECURITY: 'none' })).toThrow(/refused in production/)
    expect(
      mail({
        MAIL_DRIVER: 'smtp',
        MAIL_FROM: 'f@example.test',
        SMTP_HOST: 'localhost',
        SMTP_SECURITY: 'none',
      })?.smtp?.security
    ).toBe('none')
    expect(() => mail({ ...SMTP, SMTP_SECURITY: 'ssl' })).toThrow()
    expect(mail(MAIL)?.smtp).toBeUndefined()
  })

  it('refuses invalid addresses and a multi-line sender name', () => {
    expect(() => mail({ ...MAIL, MAIL_FROM: 'not an address' })).toThrow()
    expect(() => mail({ ...MAIL, MAIL_REPLY_TO: 'nobody' })).toThrow()
    expect(() => mail({ ...MAIL, MAIL_FROM_NAME: 'Acme\r\nBcc: x@example.test' })).toThrow()
  })

  it('refuses a sender on the sites domain, or on a name a site could hold, in production', () => {
    expect(() => mail({ ...MAIL, MAIL_FROM: 'fling@fling.example.test' })).toThrow(/sites domain/)
    expect(() => mail({ ...MAIL, MAIL_FROM: 'fling@q3-report.fling.example.test' })).toThrow(
      /shadow/
    )
    expect(() => mail({ ...MAIL, MAIL_FROM: 'fling@a.q3-report.fling.example.test' })).toThrow(
      /shadow/
    )
    expect(mail({ ...MAIL, MAIL_FROM: 'fling@x.mail.fling.example.test' })?.from).toBe(
      'fling@x.mail.fling.example.test'
    )
    expect(mail({ ...MAIL, MAIL_FROM: 'fling@example.test' })?.from).toBe('fling@example.test')
    expect(
      mail({ MAIL_DRIVER: 'file', SITES_DOMAIN: 'localhost:47102', MAIL_FROM: 'f@localhost' })
    ).toBeDefined()
  })
})

describe('Fling-Release', () => {
  it('is on every response, the release the metadata says, errors included', async () => {
    const env = setup()
    const meta = await (await env.app.request(INSTANCE_METADATA_PATH)).json()
    expect(meta.release).toBe(rootPackage.version)
    for (const path of [INSTANCE_METADATA_PATH, '/api/me', '/auth/login', '/mcp', '/api/nowhere']) {
      const res = await env.app.request(path)
      expect(res.headers.get(RELEASE_HEADER), path).toBe(meta.release)
    }
  })

  it('is absent when the build has no release', async () => {
    const app = new Hono<AppEnv>()
    app.use('*', releaseHeader(undefined))
    app.get('/x', c => c.text('ok'))
    const res = await app.request('/x')
    expect(res.status).toBe(200)
    expect(res.headers.has(RELEASE_HEADER)).toBe(false)
  })
})
