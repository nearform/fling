/**
 * How the Node platforms send webhooks (`Deps.webhookFetch`): fetch through an undici Agent whose
 * connections refuse private, loopback, link-local and metadata addresses (the ranges of
 * @fling/api/webhooks/url `isPrivateAddress`). The core checks a webhook's URL when it is saved,
 * but a name can resolve anywhere, and change after the check; this checks every address it
 * resolves to, when it connects, so a webhook can't reach the instance's own network or the
 * cloud's metadata service (169.254.169.254, fd00:ec2::254) on Cloud Run, Container Apps, App
 * Platform or a host of one's own. An IP literal never goes through DNS, so the URL's host is
 * checked before the fetch too.
 *
 * With WEBHOOKS_ALLOW_PRIVATE on (local runtimes and the e2e) it is plain fetch.
 *
 * A refusal throws an error named WEBHOOK_ADDRESS_REFUSED (as the `cause` of fetch's TypeError
 * when it comes from the connection), which the drain records as `address_refused`.
 */
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from 'node:dns'
import type { LookupFunction } from 'node:net'
import type { Config } from '@fling/api/config'
import { isPrivateAddress, WEBHOOK_ADDRESS_REFUSED } from '@fling/api/webhooks/url'
import { Agent, fetch as undiciFetch } from 'undici'

/** Resolves a name to every address it has (node:dns `lookup` with `all`, by default). */
export type Resolve = (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>

const systemResolve: Resolve = (hostname, options) =>
  new Promise((resolve, reject) =>
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) =>
      err ? reject(err) : resolve(addresses)
    )
  )

function refused(what: string): Error {
  const err = new Error(`Webhooks may not reach ${what}`)
  err.name = WEBHOOK_ADDRESS_REFUSED
  return err
}

/**
 * A `lookup` for net/tls connections that resolves as node:dns does and fails when any address
 * is private: one bad answer among good ones is refused too, since the connection may pick it.
 */
export function guardedLookup(resolve: Resolve = systemResolve): LookupFunction {
  return (hostname, options, callback) => {
    const family = typeof options.family === 'number' ? options.family : 0
    resolve(hostname, { ...(family ? { family } : {}), all: true }).then(
      addresses => {
        const bad = addresses.find(a => isPrivateAddress(a.address))
        if (bad || addresses.length === 0) {
          callback(refused(bad ? 'a private address' : 'a name with no address'), [])
          return
        }
        if (options.all) callback(null, addresses)
        else
          callback(
            null,
            (addresses[0] as LookupAddress).address,
            (addresses[0] as LookupAddress).family
          )
      },
      err => callback(err, [])
    )
  }
}

/** A fetch that refuses private and metadata addresses (see the header). */
export function guardedFetch(resolve?: Resolve): typeof fetch {
  const agent = new Agent({ connect: { lookup: guardedLookup(resolve) } })
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (isPrivateAddress(url.hostname)) throw refused('a private address')
    // undici's fetch, so the Agent is the one its own version expects.
    return undiciFetch(url, { ...(init as object), dispatcher: agent } as Parameters<
      typeof undiciFetch
    >[1])
  }) as unknown as typeof fetch
}

/** The platform's `webhookFetch`: guarded, or plain fetch with WEBHOOKS_ALLOW_PRIVATE on. */
export function webhookFetchFor(
  config: Pick<Config, 'webhooksAllowPrivate'>,
  resolve?: Resolve
): typeof fetch {
  return config.webhooksAllowPrivate ? fetch : guardedFetch(resolve)
}
