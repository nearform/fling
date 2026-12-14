/**
 * The Worker's instance: config read from the env and the deps built from it, once per isolate.
 * The Worker's `fetch` and `scheduled` (worker.ts) and its `SiteData` entrypoint
 * (servers/entrypoints.ts) share it.
 */
import { exports } from 'cloudflare:workers'
import { createApp } from '@fling/api/app'
import { type Config, loadBaseConfig, secretsFromEnv } from '@fling/api/config'
import type { Deps } from '@fling/api/types'
import { buildCloudflareDeps, CLOUDFLARE_DRIVERS } from './deps.ts'
import { type Env, stringVars } from './env.ts'
import { serverBindings } from './servers/entrypoints.ts'

export interface Instance {
  config: Config
  deps: Deps
  app: ReturnType<typeof createApp>
  appHost: string
}

let instance: Instance | undefined

function init(env: Env): Instance {
  const vars = { ...CLOUDFLARE_DRIVERS, ...stringVars(env) }
  const config: Config = { ...loadBaseConfig(vars), secrets: secretsFromEnv(vars) }
  const deps = buildCloudflareDeps(config, env, { serverBindings: serverBindings(exports) })
  return { config, deps, app: createApp(deps), appHost: new URL(config.appOrigin).host }
}

/** The isolate's instance, built the first time it is asked for. */
export function instanceOf(env: Env): Instance {
  instance ??= init(env)
  return instance
}
