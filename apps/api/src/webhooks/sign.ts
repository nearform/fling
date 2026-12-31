/**
 * A webhook's signing secret and its signatures, to the Standard Webhooks spec
 * (https://www.standardwebhooks.com), so a receiver verifies them with any of its libraries:
 *
 * - The secret is `whsec_` and the base64 of 32 random bytes; the HMAC key is those bytes.
 * - Each message carries `webhook-id` (the event's id, the same on every retry),
 *   `webhook-timestamp` (seconds since the epoch, when this attempt was signed) and
 *   `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`.
 *
 * Signing is WebCrypto's, so it runs on every runtime. The secret is kept sealed under
 * SITE_SECRETS_KEY (servers/secrets.ts `sealSecret`), bound to its site and webhook, and opened
 * only to sign a message or for an owner's reveal.
 */
import type { Config } from '../config.ts'
import { openSecret, sealSecret } from '../servers/secrets.ts'
import type { Deps } from '../types.ts'

const PREFIX = 'whsec_'
const SECRET_BYTES = 32

/** Whether the instance has webhooks: `WEBHOOKS` on, with SITE_SECRETS_KEY to seal their secrets. */
export const webhooksOn = (config: Pick<Config, 'webhooks' | 'secrets'>) =>
  config.webhooks && Boolean(config.secrets.siteSecretsKey)

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text)
  return Uint8Array.from(raw, ch => ch.charCodeAt(0))
}

/** A new signing secret: `whsec_` and 32 random bytes, base64. */
export function newWebhookSecret(): string {
  return `${PREFIX}${toBase64(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))}`
}

/** The `webhook-signature` header for one message: `v1,<base64 HMAC-SHA256>`. */
export async function signWebhook(
  secret: string,
  id: string,
  timestamp: number,
  body: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    fromBase64(secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`)
  )
  return `v1,${toBase64(new Uint8Array(mac))}`
}

/** The name a webhook's secret is sealed under, so it opens for that webhook only. */
const sealedName = (webhookId: string) => `webhook:${webhookId}`

export const sealWebhookSecret = (
  deps: Pick<Deps, 'config'>,
  siteId: string,
  webhookId: string,
  secret: string
) => sealSecret(deps, siteId, sealedName(webhookId), secret)

/** The secret, or null when it doesn't open (SITE_SECRETS_KEY changed, or a record moved). */
export const openWebhookSecret = (
  deps: Pick<Deps, 'config'>,
  siteId: string,
  webhookId: string,
  sealed: string
) => openSecret(deps, siteId, sealedName(webhookId), sealed)
