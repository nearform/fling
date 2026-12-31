/**
 * The deploy config check (scripts/config.mjs) that deploy.mjs runs before touching anything, and
 * the Worker config rendered from it.
 */
import { MAX_PATHS_PER_SITE } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import {
  MAX_PATHS_PER_SITE as CONFIG_MAX_PATHS,
  checkDeployConfig,
  readJsonc,
  renderWranglerConfig,
  TEMPLATE,
} from '../scripts/config.mjs'

const config = (instance: Record<string, string>) => ({
  CLOUDFLARE_ACCOUNT_ID: 'acct',
  WORKER_NAME: 'fling',
  ZONE_NAME: 'example.test',
  APP_ORIGIN: 'https://fling.example.test',
  SITES_DOMAIN: 'fling.example.test',
  D1_DATABASE_NAME: 'fling',
  D1_DATABASE_ID: 'db',
  R2_BUCKET: 'fling-sites',
  KV_NAMESPACE_ID: 'kv',
  INSTANCE: instance,
})

describe('checkDeployConfig', () => {
  it('needs who may sign in: domains, addresses or both', () => {
    const ok: Record<string, string>[] = [
      { ALLOWED_EMAIL_DOMAINS: 'example.test' },
      { ALLOWED_EMAILS: 'me@gmail.test' },
      { ALLOWED_EMAIL_DOMAINS: 'example.test', ALLOWED_EMAILS: 'me@gmail.test' },
      { ALLOWED_EMAIL_DOMAINS: '', ALLOWED_EMAILS: 'me@gmail.test' },
    ]
    for (const instance of ok) {
      expect(() => checkDeployConfig(config(instance))).not.toThrow()
    }
    const refused: Record<string, string>[] = [
      {},
      { ALLOWED_EMAIL_DOMAINS: ' ', ALLOWED_EMAILS: '' },
    ]
    for (const instance of refused) {
      expect(() => checkDeployConfig(config(instance))).toThrow(
        /ALLOWED_EMAIL_DOMAINS or ALLOWED_EMAILS/
      )
    }
  })
})

describe('INSTANCE.SUGGESTIONS', () => {
  it('is a switch: on, off and their spellings pass, anything else is refused', () => {
    const instance = { ALLOWED_EMAIL_DOMAINS: 'example.test' }
    for (const value of ['on', 'off', 'false', '0']) {
      expect(() => checkDeployConfig(config({ ...instance, SUGGESTIONS: value }))).not.toThrow()
    }
    expect(() => checkDeployConfig(config({ ...instance, SUGGESTIONS: 'maybe' }))).toThrow(
      /SUGGESTIONS must be on or off/
    )
  })
})

describe('INSTANCE.INVITES', () => {
  it('turns on only with MAIL', () => {
    const instance = { ALLOWED_EMAIL_DOMAINS: 'example.test', INVITES: 'on' }
    expect(() => checkDeployConfig(config(instance))).toThrow(/INVITES needs MAIL/)
    const mail = { MAIL: { FROM: 'fling@mail.example.test' } }
    expect(() => checkDeployConfig({ ...config(instance), ...mail })).not.toThrow()
    expect(() => checkDeployConfig(config({ ...instance, INVITES: 'off' }))).not.toThrow()
  })
})

describe('INSTANCE.PATHS_PER_SITE_MAX', () => {
  it('takes a whole number up to the code’s ceiling, or nothing (the core’s default)', () => {
    expect(CONFIG_MAX_PATHS).toBe(MAX_PATHS_PER_SITE)
    const instance = (max?: string) => ({
      ALLOWED_EMAIL_DOMAINS: 'example.test',
      ...(max === undefined ? {} : { PATHS_PER_SITE_MAX: max }),
    })
    for (const ok of [undefined, '1', '200', String(MAX_PATHS_PER_SITE)]) {
      expect(() => checkDeployConfig(config(instance(ok))), ok).not.toThrow()
    }
    for (const bad of ['0', '2.5', 'lots', String(MAX_PATHS_PER_SITE + 1)]) {
      expect(() => checkDeployConfig(config(instance(bad))), bad).toThrow(/PATHS_PER_SITE_MAX/)
    }
  })
})

describe('the site cookie domain', () => {
  const layout = (app: string, sites: string, extra: Record<string, unknown> = {}) => ({
    ...config({ ALLOWED_EMAIL_DOMAINS: 'example.test' }),
    APP_ORIGIN: `https://${app}`,
    SITES_DOMAIN: sites,
    ...extra,
  })
  const cookieDomain = (c: ReturnType<typeof layout>) =>
    (
      renderWranglerConfig(readJsonc(TEMPLATE), c, '/tmp/dist') as unknown as {
        vars: Record<string, string>
      }
    ).vars.SITE_COOKIE_DOMAIN

  it('is the app host when the sites are under it', () => {
    expect(cookieDomain(layout('fling.example.test', 'fling.example.test'))).toBe(
      'fling.example.test'
    )
  })

  it('refuses the zone apex (a sibling layout, or Fling on the apex) without the opt-in', () => {
    for (const [app, sites] of [
      ['fling.example.test', 'sites.example.test'],
      ['example.test', 'example.test'],
    ] as const) {
      expect(() => checkDeployConfig(layout(app, sites))).toThrow(/SITE_COOKIE_ZONE_ONLY_FLING/)
      for (const no of [false, 'true', 1]) {
        expect(() =>
          checkDeployConfig(layout(app, sites, { SITE_COOKIE_ZONE_ONLY_FLING: no }))
        ).toThrow(/SITE_COOKIE_ZONE_ONLY_FLING/)
      }
      expect(cookieDomain(layout(app, sites, { SITE_COOKIE_ZONE_ONLY_FLING: true }))).toBe(
        'example.test'
      )
    }
  })
})

describe('renderWranglerConfig', () => {
  it('keeps the live rooms (their Durable Object and its migration) and points LIVE_URL at the Worker', () => {
    const out = renderWranglerConfig(
      readJsonc(TEMPLATE),
      config({ ALLOWED_EMAIL_DOMAINS: 'example.test', LIVE: 'false' }),
      '/tmp/dist'
    ) as unknown as Record<string, unknown> & { vars: Record<string, string> }
    expect(out.durable_objects).toEqual({
      bindings: [{ name: 'LIVE_ROOMS', class_name: 'LiveRoom' }],
    })
    expect(out.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['LiveRoom'] }])
    expect(out.vars.LIVE_URL).toBe('wss://fling.example.test/api/live')
    expect(out.vars.LIVE).toBe('false')
  })
})

describe('WORKERS_LOGS', () => {
  const base = config({ ALLOWED_EMAIL_DOMAINS: 'example.test' })
  const observability = (extra: object) =>
    renderWranglerConfig(readJsonc(TEMPLATE), { ...base, ...extra }, '/tmp/out').observability

  it('is on unless false, and refuses anything but a boolean', () => {
    expect(observability({})).toEqual({ enabled: true })
    expect(observability({ WORKERS_LOGS: true })).toEqual({ enabled: true })
    expect(observability({ WORKERS_LOGS: false })).toEqual({ enabled: false })
    expect(() => checkDeployConfig({ ...base, WORKERS_LOGS: 'false' })).toThrow(
      /WORKERS_LOGS must be true or false/
    )
  })
})

describe('MAIL', () => {
  type Rendered = Record<string, unknown> & {
    vars: Record<string, string>
    triggers: { crons: string[] }
    send_email?: unknown
  }
  const render = (extra: Record<string, unknown>) =>
    renderWranglerConfig(
      readJsonc(TEMPLATE),
      { ...config({ ALLOWED_EMAIL_DOMAINS: 'example.test' }), ...extra },
      '/tmp/dist'
    ) as unknown as Rendered

  it('renders the send_email binding, the every-minute cron and the mail vars', () => {
    const out = render({
      MAIL: {
        FROM: 'Fling@Mail.Example.test',
        FROM_NAME: 'Acme Fling',
        REPLY_TO: 'help@example.test',
      },
    })
    expect(out.send_email).toEqual([
      { name: 'EMAIL', allowed_sender_addresses: ['fling@mail.example.test'] },
    ])
    expect(out.triggers.crons).toEqual(['*/15 * * * *', '* * * * *'])
    expect(out.vars).toMatchObject({
      MAIL_DRIVER: 'cloudflare',
      MAIL_FROM: 'fling@mail.example.test',
      MAIL_FROM_NAME: 'Acme Fling',
      MAIL_REPLY_TO: 'help@example.test',
    })
  })

  it('leaves the optional values out when they are not set', () => {
    const out = render({ MAIL: { FROM: 'fling@mail.example.test' } })
    expect(out.vars).not.toHaveProperty('MAIL_FROM_NAME')
    expect(out.vars).not.toHaveProperty('MAIL_REPLY_TO')
  })

  it('without MAIL: no binding, no every-minute cron, no mail vars', () => {
    const out = render({})
    expect(out).not.toHaveProperty('send_email')
    expect(out.triggers.crons).toEqual(['*/15 * * * *'])
    expect(Object.keys(out.vars).filter(k => k.startsWith('MAIL_'))).toEqual([])
  })

  it('refuses a malformed MAIL, and mail settings in INSTANCE', () => {
    const refused: unknown[] = [
      'fling@mail.example.test',
      {},
      { FROM: 'not an address' },
      { FROM: 'fling@mail.example.test', FROM_NAME: 'Acme\nBcc: x@example.test' },
      { FROM: 'fling@mail.example.test', REPLY_TO: 'nobody' },
      { FROM: 'fling@mail.example.test', DRIVER: 'ses' },
    ]
    for (const MAIL of refused) {
      expect(() =>
        checkDeployConfig({ ...config({ ALLOWED_EMAILS: 'a@example.test' }), MAIL })
      ).toThrow(/MAIL/)
    }
    expect(() =>
      checkDeployConfig(config({ ALLOWED_EMAILS: 'a@example.test', MAIL_DRIVER: 'cloudflare' }))
    ).toThrow(/INSTANCE.MAIL_DRIVER is not allowed/)
  })
})

describe('WEBHOOKS', () => {
  type Rendered = Record<string, unknown> & {
    vars: Record<string, string>
    triggers: { crons: string[] }
    secrets: { required: string[] }
  }
  const base = config({ ALLOWED_EMAIL_DOMAINS: 'example.test' })
  const render = (extra: Record<string, unknown>) =>
    renderWranglerConfig(
      readJsonc(TEMPLATE),
      { ...base, ...extra },
      '/tmp/dist'
    ) as unknown as Rendered

  it('turns webhooks on with the every-minute cron and SITE_SECRETS_KEY required, without mail', () => {
    const out = render({ WEBHOOKS: true })
    expect(out.vars.WEBHOOKS).toBe('on')
    expect(out.triggers.crons).toEqual(['*/15 * * * *', '* * * * *'])
    expect(out.secrets.required).toContain('SITE_SECRETS_KEY')
    expect(out).not.toHaveProperty('send_email')
  })

  it('renders the every-minute cron once with mail too, and the key once with servers too', () => {
    const out = render({
      WEBHOOKS: true,
      MAIL: { FROM: 'fling@mail.example.test' },
      INSTANCE: { ALLOWED_EMAIL_DOMAINS: 'example.test', SERVERS: 'members' },
    })
    expect(out.triggers.crons.filter(c => c === '* * * * *')).toHaveLength(1)
    expect(out.secrets.required.filter(s => s === 'SITE_SECRETS_KEY')).toHaveLength(1)
  })

  it('is off unless true: no WEBHOOKS var, no cron of its own, no key required', () => {
    for (const extra of [{}, { WEBHOOKS: false }]) {
      const out = render(extra)
      expect(out.vars).not.toHaveProperty('WEBHOOKS')
      expect(out.triggers.crons).toEqual(['*/15 * * * *'])
      expect(out.secrets.required).not.toContain('SITE_SECRETS_KEY')
    }
  })

  it('refuses anything but a boolean, and webhook settings in INSTANCE', () => {
    expect(() => checkDeployConfig({ ...base, WEBHOOKS: 'on' })).toThrow(
      /WEBHOOKS must be true or false/
    )
    for (const key of ['WEBHOOKS', 'WEBHOOKS_ALLOW_PRIVATE']) {
      expect(() =>
        checkDeployConfig(config({ ALLOWED_EMAILS: 'a@example.test', [key]: 'on' }))
      ).toThrow(new RegExp(`INSTANCE.${key} is not allowed`))
    }
  })
})

describe('INSTANCE.SERVERS', () => {
  const render = (instance: Record<string, string>) =>
    renderWranglerConfig(
      readJsonc(TEMPLATE),
      config({ ALLOWED_EMAIL_DOMAINS: 'example.test', ...instance }),
      '/tmp/dist'
    ) as unknown as Record<string, unknown> & {
      ratelimits?: { name: string; simple: { limit: number; period: number } }[]
    }

  it('renders no Worker Loader or rate limit unless servers are on', () => {
    for (const instance of [{}, { SERVERS: 'off' }, { SERVERS: '' }] as Record<string, string>[]) {
      const out = render(instance)
      expect(out.worker_loaders).toBeUndefined()
      expect(out.ratelimits).toBeUndefined()
    }
  })

  it('renders both with servers on, the rate limit from SERVER_RPS over 10 s', () => {
    const out = render({ SERVERS: 'members' })
    expect(out.worker_loaders).toEqual([{ binding: 'LOADER' }])
    expect((out.secrets as { required: string[] }).required).toContain('SITE_SECRETS_KEY')
    expect((render({}).secrets as { required: string[] }).required).not.toContain(
      'SITE_SECRETS_KEY'
    )
    expect(out.ratelimits?.[0]).toMatchObject({
      name: 'SERVER_RATE_LIMIT',
      simple: { limit: 1000, period: 10 },
    })
    expect(render({ SERVERS: 'admins', SERVER_RPS: '25' }).ratelimits?.[0]?.simple.limit).toBe(250)
    expect(() => render({ SERVERS: 'admins', SERVER_RPS: 'lots' })).toThrow(/SERVER_RPS/)
  })
})
