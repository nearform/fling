/**
 * The instance the CLI talks to, from its `/.well-known/fling`: fetched (and so checked to be a
 * Fling) by `fling login <url>`, stored in the config, and read from there by every later command
 * and by the local MCP server. A config written before metadata existed (0.2) gets it fetched and
 * stored on first use.
 */
import { type InstanceMetadata, InstanceMetadataSchema, instanceMetadataUrl } from '@fling/shared'
import type { FetchLike } from './api.ts'
import type { ConfigStore, ResolvedConfig } from './config.ts'
import { CliError } from './errors.ts'

/** GET `<server>/.well-known/fling`, validated. Throws a CliError saying what is wrong. */
export async function fetchInstance(
  serverUrl: string,
  fetch: FetchLike
): Promise<InstanceMetadata> {
  const url = instanceMetadataUrl(serverUrl)
  let response: Response
  try {
    response = await fetch(url, { headers: { Accept: 'application/json' } })
  } catch (cause) {
    throw new CliError(`Could not reach ${serverUrl} (${(cause as Error).message ?? cause})`, {
      hint: 'Check the address and your connection.',
      cause,
    })
  }
  const notFling = () =>
    new CliError(`${serverUrl} does not look like a Fling server (no valid ${url})`, {
      hint: 'Use the address of your Fling, e.g. https://fling.example.com.',
    })
  if (!response.ok) throw notFling()
  const parsed = InstanceMetadataSchema.safeParse(await response.json().catch(() => null))
  if (!parsed.success) throw notFling()
  return parsed.data
}

/**
 * The instance for `config`: the stored copy, else fetched — and stored when `serverUrl` is a
 * remembered server (not a one-off `--server` / FLING_URL address). Null when it can't be had;
 * never throws.
 */
export async function loadInstance(
  store: ConfigStore,
  config: Pick<ResolvedConfig, 'serverUrl' | 'remembered' | 'instance'>,
  fetch: FetchLike
): Promise<InstanceMetadata | null> {
  if (config.instance) return config.instance
  if (!config.serverUrl) return null
  try {
    const instance = await fetchInstance(config.serverUrl, fetch)
    if (config.remembered)
      await store.putServer(config.serverUrl, { instance }, { makeCurrent: false })
    return instance
  } catch {
    return null
  }
}

/**
 * The instance for `config`, fetched again (and stored, for a remembered server) when the stored
 * copy lacks `capability`: the server may have gained it since sign-in. The stored copy when the
 * fetch fails.
 */
export async function loadInstanceWith(
  store: ConfigStore,
  config: Pick<ResolvedConfig, 'serverUrl' | 'remembered' | 'instance'>,
  fetch: FetchLike,
  capability: string
): Promise<InstanceMetadata | null> {
  const stored = await loadInstance(store, config, fetch)
  if (stored?.capabilities[capability] === true || !config.serverUrl) return stored
  try {
    const instance = await fetchInstance(config.serverUrl, fetch)
    if (config.remembered)
      await store.putServer(config.serverUrl, { instance }, { makeCurrent: false })
    return instance
  } catch {
    return stored
  }
}

/**
 * A remembered server answered with another release (a response's `Fling-Release` header) than its
 * stored metadata says: fetch and store the metadata again, since a release can bring capabilities
 * (the local MCP server offers a tool only where a Fling has its capability), and the update check,
 * the MCP note and `fling doctor` read the release. When the fetch fails, only `release` is
 * stored. A server without stored metadata is left alone.
 */
export async function recordRelease(
  store: ConfigStore,
  serverUrl: string,
  release: string,
  fetch?: FetchLike
): Promise<void> {
  const entry = (await store.load()).servers[serverUrl]
  if (!entry?.instance || entry.instance.release === release) return
  let instance: InstanceMetadata = { ...entry.instance, release }
  if (fetch) {
    try {
      instance = await fetchInstance(serverUrl, fetch)
    } catch {}
  }
  await store.putServer(serverUrl, { instance }, { makeCurrent: false })
}

/** The `createApiClient` options that keep the stored release in step with the server's. */
export const releaseTracking = (
  store: ConfigStore,
  config: Pick<ResolvedConfig, 'serverUrl' | 'remembered' | 'instance'>,
  fetch?: FetchLike
) =>
  config.remembered && config.serverUrl
    ? {
        release: config.instance?.release,
        onRelease: (release: string) =>
          recordRelease(store, config.serverUrl as string, release, fetch),
      }
    : {}

/**
 * The instance for `config`, fetched now (and stored, for a remembered server); the stored copy
 * when the fetch fails. For what must not be stale, such as whether a delete can be recovered: the
 * operator may have changed `SITE_DELETE` since sign-in.
 */
export async function loadFreshInstance(
  store: ConfigStore,
  config: Pick<ResolvedConfig, 'serverUrl' | 'remembered' | 'instance'>,
  fetch: FetchLike
): Promise<InstanceMetadata | null> {
  if (!config.serverUrl) return config.instance ?? null
  try {
    const instance = await fetchInstance(config.serverUrl, fetch)
    if (config.remembered)
      await store.putServer(config.serverUrl, { instance }, { makeCurrent: false })
    return instance
  } catch {
    return loadInstance(store, config, fetch)
  }
}
