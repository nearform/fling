import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import type { ManifestFile } from '@fling/shared'
import { createApp } from '../src/app.ts'
import { mintApiKey } from '../src/auth/api-keys.ts'
import { identityProvidersFor } from '../src/auth/oidc.ts'
import { signSession } from '../src/auth/session.ts'
import { FsBlobs } from '../src/blobs/fs.ts'
import { type Config, loadBaseConfig } from '../src/config.ts'
import { TableDocLog } from '../src/doc-log/table.ts'
import { MemoryMailer } from '../src/mail/memory.ts'
import { MemoryRouteTable } from '../src/route-table/memory.ts'
import { Records } from '../src/store/records.ts'
import { MemoryTable } from '../src/table/memory.ts'
import type { Deps } from '../src/types.ts'
import { IDP_CLIENT_ID, IDP_CLIENT_SECRET, IDP_ISSUER, type TestIdp, testIdp } from './idp.ts'

export const APP_ORIGIN = 'https://fling.test'

export function testConfig(overrides: Partial<Config> = {}): Config {
  const base = loadBaseConfig({
    APP_ENV: 'production',
    APP_ORIGIN,
    SITES_DOMAIN: 'fling.test',
    SITE_SCHEME: 'https',
    SITE_COOKIE_DOMAIN: '.fling.test',
    ALLOWED_EMAIL_DOMAINS: 'example.test',
    STORE_DRIVER: 'memory',
    STORAGE_DRIVER: 'fs',
    KVS_DRIVER: 'memory',
    OIDC_ISSUER: IDP_ISSUER,
    OIDC_CLIENT_ID: IDP_CLIENT_ID,
  })
  return {
    ...base,
    secrets: {
      oidcClientSecret: IDP_CLIENT_SECRET,
      sessionSecret: 's'.repeat(40),
      siteHmacKey: 'h'.repeat(40),
      siteSecretsKey: 'a1'.repeat(32),
    },
    ...overrides,
  }
}

/**
 * An app on memory adapters, signing in through an in-process OIDC provider (`idp`; pass one to
 * act as another issuer, e.g. Google for its client).
 */
export function setup(overrides: Partial<Config> = {}, idp: TestIdp = testIdp()) {
  const config = testConfig(overrides)
  let now = new Date('2026-01-01T00:00:00Z')
  const clock = { now: () => now }
  // Expiry in the table follows the test clock, as it follows real time in production.
  const table = new MemoryTable(() => clock.now().getTime())
  const store = new Records(table)
  const routeTable = new MemoryRouteTable()
  const root = mkdtempSync(join(tmpdir(), 'fling-api-'))
  const blobs = new FsBlobs(root, APP_ORIGIN, config.secrets.sessionSecret)
  // With a mail driver configured, what the email channel sends lands here.
  const mailer = new MemoryMailer(() => clock.now())
  const deps: Deps = {
    ...(config.mail ? { mailer } : {}),
    config,
    store,
    blobs,
    routeTable,
    docLog: new TableDocLog(table),
    clock,
    identities: identityProvidersFor(config, { fetch: idp.fetch, jwksCooldownMs: 0 }),
  }
  const app = createApp(deps)
  return {
    app,
    deps,
    config,
    store,
    table,
    routeTable,
    blobs,
    mailer,
    root,
    idp,
    advance(ms: number) {
      now = new Date(now.getTime() + ms)
    },
  }
}

export type Env = ReturnType<typeof setup>

export async function createUser(env: Env, email = 'alice@example.test') {
  const user = await env.store.upsertUser(
    { email, name: 'Alice', picture: null, preferredSlug: email.split('@')[0] ?? 'u' },
    env.deps.clock.now().toISOString()
  )
  const { plaintext } = await mintApiKey(env.store, email, 'cli:test', env.deps.clock.now())
  const session = await signSession(email, env.config.secrets.sessionSecret, env.deps.clock.now())
  return { user, key: plaintext, session }
}

/** Bearer-authenticated JSON request. */
/**
 * A request as today's CLI sends it (with HINTS_HEADER: it reads any publish hint); `headers`
 * adds to or replaces them (`{ [HINTS_HEADER]: '' }` is a client from before the header).
 */
export function api(
  env: Env,
  key: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  return env.app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      'x-fling-hints': 'any',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

export function file(
  path: string,
  content: string,
  contentType = 'text/html'
): {
  meta: ManifestFile
  content: string
} {
  return {
    meta: {
      path,
      sha256: createHash('sha256').update(content).digest('hex'),
      size: Buffer.byteLength(content),
      contentType,
    },
    content,
  }
}

/** Do the client's half of an upload: PUT each presigned URL against the app. */
export async function upload(
  env: Env,
  uploads: { path: string; url: string; headers: Record<string, string> }[],
  files: { meta: ManifestFile; content: string }[]
) {
  for (const u of uploads) {
    const f = files.find(x => x.meta.path === u.path)
    if (!f) throw new Error(`no file ${u.path}`)
    const res = await env.app.request(u.url, { method: 'PUT', headers: u.headers, body: f.content })
    if (res.status !== 200) throw new Error(`upload ${u.path} → ${res.status}`)
  }
}

export async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T
}

/** Set-Cookie headers by name: the value and the whole header. */
export function cookiesOf(res: Response): Record<string, { value: string; raw: string }> {
  const out: Record<string, { value: string; raw: string }> = {}
  for (const raw of res.headers.getSetCookie()) {
    const [pair = ''] = raw.split(';')
    const i = pair.indexOf('=')
    out[pair.slice(0, i)] = { value: pair.slice(i + 1), raw }
  }
  return out
}

function chunk(type: string, data: Uint8Array) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  Buffer.from(data).copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/** A grey 480×300 PNG: a thumbnail's size. */
export const PNG = (() => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(480, 0)
  ihdr.writeUInt32BE(300, 4)
  ihdr.set([8, 0, 0, 0, 0], 8)
  const rows = Buffer.alloc(481 * 300, 0x80)
  for (let y = 0; y < 300; y++) rows[y * 481] = 0
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', new Uint8Array()),
    ])
  )
})()
