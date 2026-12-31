/**
 * The Node platforms' webhook sender (src/webhook-fetch.ts): it refuses private, loopback,
 * link-local and metadata addresses, whether the URL names one or a name resolves to one, and
 * sends to anything else; with WEBHOOKS_ALLOW_PRIVATE on it is plain fetch.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WEBHOOK_ADDRESS_REFUSED } from '@fling/api/webhooks/url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { guardedFetch, guardedLookup, type Resolve, webhookFetchFor } from '../src/webhook-fetch.ts'

const REFUSED = ['127.0.0.1', '10.0.0.7', '169.254.169.254', '::1', 'fc00::1', 'fd00:ec2::254']

/** Resolves every name to `address`. */
const resolvingTo =
  (...addresses: string[]): Resolve =>
  async () =>
    addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))

/** The error a refused fetch threw, or its cause (fetch wraps connection errors). */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'sent'
  } catch (err) {
    const e = err as Error & { cause?: Error }
    return e.name === WEBHOOK_ADDRESS_REFUSED ? e.name : (e.cause?.name ?? e.name)
  }
}

let server: Server
let port: number
beforeAll(async () => {
  server = createServer((_req, res) => res.end('ok'))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})
afterAll(() => new Promise<void>(r => server.close(() => r())))

describe('the guarded webhook fetch', () => {
  it.each(REFUSED)('refuses the address %s in the URL', async address => {
    const host = address.includes(':') ? `[${address}]` : address
    expect(await refusal(guardedFetch()(`http://${host}:${port}/hook`, { method: 'POST' }))).toBe(
      WEBHOOK_ADDRESS_REFUSED
    )
  })

  it.each(REFUSED)('refuses a name that resolves to %s', async address => {
    const fetch = guardedFetch(resolvingTo(address))
    expect(await refusal(fetch(`http://hooks.example.test:${port}/hook`))).toBe(
      WEBHOOK_ADDRESS_REFUSED
    )
  })

  it('refuses a name with a private address among public ones', async () => {
    const lookup = guardedLookup(resolvingTo('93.184.216.34', '10.0.0.7'))
    const err = await new Promise(r => lookup('hooks.example.test', { all: true }, e => r(e)))
    expect((err as Error).name).toBe(WEBHOOK_ADDRESS_REFUSED)
  })

  it('resolves a public name as node:dns would', async () => {
    const lookup = guardedLookup(resolvingTo('93.184.216.34', '2606:2800::1'))
    const all = await new Promise(r => lookup('hooks.example.test', { all: true }, (_e, a) => r(a)))
    expect(all).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800::1', family: 6 },
    ])
    const one = await new Promise(r =>
      lookup('hooks.example.test', {}, (_e, a, family) => r([a, family]))
    )
    expect(one).toEqual(['93.184.216.34', 4])
  })

  it('with WEBHOOKS_ALLOW_PRIVATE, sends to a receiver on this machine', async () => {
    const fetch = webhookFetchFor({ webhooksAllowPrivate: true })
    const res = await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', body: '{}' })
    expect(await res.text()).toBe('ok')
    const guarded = webhookFetchFor({ webhooksAllowPrivate: false })
    expect(await refusal(guarded(`http://127.0.0.1:${port}/hook`))).toBe(WEBHOOK_ADDRESS_REFUSED)
  })
})
