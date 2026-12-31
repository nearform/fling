/**
 * Where a webhook may point: the checks on its URL when it is saved (and again before each send),
 * and the address ranges a send must never reach, which the Node platforms' guarded fetch also
 * applies to every address a name resolves to (platforms/node `webhookFetchFor`).
 *
 * A URL is refused (400 `invalid_webhook_url`) unless it is:
 * - `https:` (`http:` too only while `WEBHOOKS_ALLOW_PRIVATE` is on: local runtimes and the e2e);
 * - without credentials (`user:pass@`), which would be sent to the receiver and shown to owners;
 * - not an IP literal in a private, loopback, link-local, unique-local, carrier-grade NAT,
 *   multicast or reserved range, IPv4 or IPv6 (IPv4-mapped and NAT64 forms read as their IPv4),
 *   nor `localhost` (both allowed with `WEBHOOKS_ALLOW_PRIVATE`);
 * - not on the instance's own app or sites domain, so a webhook never calls Fling itself.
 *
 * A name that resolves to a private address passes here: the check is syntactic, and DNS can
 * change after it. On Node the guarded fetch refuses such an address when it connects; on Workers
 * and Lambda a fetch cannot reach the instance's private network or a metadata service anyway.
 *
 * Pure code, no Node APIs: it runs on every runtime. WHATWG URL parsing normalises the odd IPv4
 * spellings (`0x7f.1`, `2130706433`) to dotted quads before these checks see them.
 */
import { WEBHOOK_URL_MAX } from '@fling/shared'
import type { Config } from '../config.ts'
import { badRequest } from '../lib/errors.ts'

/** The `name` of the error a guarded fetch throws for an address it refuses (platforms/node). */
export const WEBHOOK_ADDRESS_REFUSED = 'WebhookAddressRefused'

/** An IPv4 address's four bytes, or null when `text` is not a dotted quad. */
function ipv4Bytes(text: string): number[] | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const bytes = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN))
  return bytes.every(b => b >= 0 && b <= 255) ? bytes : null
}

/** An IPv6 address's eight 16-bit groups (an embedded dotted IPv4 tail read too), or null. */
function ipv6Groups(text: string): number[] | null {
  let s = text.toLowerCase()
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  if (!/^[0-9a-f:.]+$/.test(s) || !s.includes(':')) return null
  let tail: number[] = []
  const lastColon = s.lastIndexOf(':')
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Bytes(s.slice(lastColon + 1))
    if (!v4) return null
    tail = [
      ((v4[0] as number) << 8) | (v4[1] as number),
      ((v4[2] as number) << 8) | (v4[3] as number),
    ]
    s = `${s.slice(0, lastColon + 1)}0:0`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const read = (part: string) => (part === '' ? [] : part.split(':'))
  const head = read(halves[0] as string)
  const rest = halves.length === 2 ? read(halves[1] as string) : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  if (groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null
  const out = groups.map(g => Number.parseInt(g, 16))
  if (tail.length) out.splice(6, 2, ...tail)
  return out
}

function privateV4([a, b, c]: number[]): boolean {
  const x = a as number
  const y = b as number
  return (
    x === 0 || // "this network"
    x === 10 ||
    (x === 100 && y >= 64 && y <= 127) || // carrier-grade NAT
    x === 127 ||
    (x === 169 && y === 254) || // link-local, the clouds' metadata services
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
    (x === 192 && y === 168) ||
    (x === 198 && (y === 18 || y === 19)) || // benchmarking
    (x === 198 && y === 51 && c === 100) || // TEST-NET-2
    (x === 203 && y === 0 && c === 113) || // TEST-NET-3
    x >= 224 // multicast, reserved, broadcast
  )
}

function privateV6(g: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  const v4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]
  const zeroTo = (n: number) => g.slice(0, n).every(x => x === 0)
  if (zeroTo(5) && g5 === 0xffff) return privateV4(v4) // IPv4-mapped
  if (zeroTo(6)) return g6 === 0 && g7 <= 1 ? true : privateV4(v4) // ::, ::1, IPv4-compatible
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return privateV4(v4) // NAT64
  }
  return (
    (g0 & 0xfe00) === 0xfc00 || // unique local (fc00::/7, fd00:ec2::254 among them)
    (g0 & 0xffc0) === 0xfe80 || // link-local
    (g0 & 0xffc0) === 0xfec0 || // site-local (deprecated)
    (g0 & 0xff00) === 0xff00 || // multicast
    (g0 === 0x2001 && g1 === 0x0db8) || // documentation
    (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) // discard-only
  )
}

/** Whether `text` is an IP address (`[…]` around an IPv6 one allowed). */
export function isIpLiteral(text: string): boolean {
  const bare = text.replace(/^\[|\]$/g, '')
  return ipv4Bytes(bare) !== null || ipv6Groups(bare) !== null
}

/**
 * Whether `address`, an IPv4 or IPv6 address (`[…]` allowed), is one a webhook must never reach:
 * private, loopback, link-local, unique-local, carrier-grade NAT, multicast or reserved. Not an
 * address at all: false.
 */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '')
  const v4 = ipv4Bytes(bare)
  if (v4) return privateV4(v4)
  const v6 = ipv6Groups(bare)
  return v6 ? privateV6(v6) : false
}

/** A host name without a trailing dot or a port, lowercased. */
const hostOnly = (host: string) => host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')

/** Why `raw` can't be a webhook's URL, or null when it can (see the header). */
export function webhookUrlProblem(
  config: Pick<Config, 'appOrigin' | 'sitesDomain' | 'webhooksAllowPrivate'>,
  raw: string
): string | null {
  if (raw.length > WEBHOOK_URL_MAX)
    return `A webhook's URL is at most ${WEBHOOK_URL_MAX} characters`
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'That is not a URL'
  }
  const open = config.webhooksAllowPrivate
  if (url.protocol !== 'https:' && !(open && url.protocol === 'http:')) {
    return 'A webhook’s URL must start with https://'
  }
  if (url.username || url.password) return 'A webhook’s URL can’t carry a user name or password'
  const host = hostOnly(url.hostname)
  if (!open) {
    if (isPrivateAddress(host)) return 'A webhook can’t call a private or local address'
    if (host === 'localhost' || host.endsWith('.localhost')) {
      return 'A webhook can’t call a private or local address'
    }
  }
  const app = hostOnly(new URL(config.appOrigin).hostname)
  const sites = hostOnly(config.sitesDomain)
  if (host === app || host === sites || host.endsWith(`.${sites}`)) {
    return 'A webhook can’t call this Fling itself'
  }
  return null
}

/** The URL, trimmed, or 400 `invalid_webhook_url` saying why it can't be a webhook's. */
export function checkWebhookUrl(
  config: Pick<Config, 'appOrigin' | 'sitesDomain' | 'webhooksAllowPrivate'>,
  raw: string
): string {
  const url = raw.trim()
  const problem = webhookUrlProblem(config, url)
  if (problem) throw badRequest(problem, 'invalid_webhook_url')
  return url
}
