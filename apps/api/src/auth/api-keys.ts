/**
 * API keys: `fling_<43 base64url chars>`, stored only as a SHA-256 hex hash (rocketpod pattern).
 *
 * A key lasts while it is used: one unused for `API_KEY_IDLE_DAYS` (default 90) stops working,
 * counted from its last use (`lastUsedAt`, stamped at most every TOUCH_INTERVAL_MS, so a request
 * costs no write) or, for a key never used, from when it was made. A key made at or before an
 * admin ended its owner's access (`accessEndedAt`) is dead too.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Config } from '../config.ts'
import { newId } from '../lib/ids.ts'
import type { ApiKeyRecord, Store, User } from '../store/types.ts'
import { accessEndedSince } from './standing.ts'

export const API_KEY_PREFIX = 'fling_'
/** `lastUsedAt` is stamped at most this often */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export const hashApiKey = (plaintext: string) =>
  createHash('sha256').update(plaintext).digest('hex')

export function generateApiKey(): { plaintext: string; hash: string } {
  const plaintext = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
  return { plaintext, hash: hashApiKey(plaintext) }
}

/** The ONE way a key comes into existence. */
export async function mintApiKey(store: Store, email: string, name: string, now: Date) {
  const { plaintext, hash } = generateApiKey()
  const record: ApiKeyRecord = {
    id: newId(),
    email,
    name,
    hash,
    createdAt: now.toISOString(),
    lastUsedAt: null,
  }
  await store.createApiKey(record)
  return { record, plaintext }
}

/** Whether the key has gone unused longer than `idleDays` by `now`. */
export function apiKeyIdle(key: ApiKeyRecord, idleDays: number, now: Date): boolean {
  const last = Date.parse(key.lastUsedAt ?? key.createdAt)
  return Number.isNaN(last) || now.getTime() - last > idleDays * DAY_MS
}

export async function validateApiKey(
  deps: { store: Store; config: Pick<Config, 'apiKeyIdleDays'> },
  plaintext: string,
  now: Date
): Promise<{ key: ApiKeyRecord; user: User } | null> {
  const { store, config } = deps
  if (!plaintext.startsWith(API_KEY_PREFIX) || plaintext.length > 256) return null
  const key = await store.findApiKeyByHash(hashApiKey(plaintext))
  if (!key || apiKeyIdle(key, config.apiKeyIdleDays, now)) return null
  const user = await store.getUser(key.email)
  if (!user || accessEndedSince(user, Date.parse(key.createdAt))) return null
  if (!key.lastUsedAt || now.getTime() - Date.parse(key.lastUsedAt) > TOUCH_INTERVAL_MS) {
    await store.touchApiKey(key.email, key.id, now.toISOString())
  }
  return { key, user }
}
