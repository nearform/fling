/**
 * The container image's entry point (Dockerfile; bundled to dist/main.mjs). One image, three
 * uses, all configured from the environment Terraform gives the Container App and its jobs
 * (infra/api.tf), with the platform's drivers (cosmos, azure-blob, table):
 *
 * - `node main.mjs`: the Container App. Serves HTTP on PORT (default 8080) through Front Door:
 *   the API, the UI and the sites hosts (host.ts).
 * - `node main.mjs tick notify` (a job every minute, with mail) and `node main.mjs tick maintain`
 *   (a job every 15 minutes): one tick of the core's platform runtime (@fling/api/runtime
 *   `runTick`), then exit. Safe to repeat or overlap, since the outbox and the leases are
 *   conditional writes in the Table. The container's TTL deletes expired items, so maintenance
 *   has no purge beside it.
 * - `node main.mjs migrate` (a job the deploy starts): the pending data migrations
 *   (`runMigrationJob`), run until the runner reports done, then exit; a non-zero exit fails the
 *   job's execution.
 *
 * Secrets (SESSION_SECRET, SITE_HMAC_KEY, ORIGIN_VERIFY_SECRET, LIVE_EVENTS_SECRET, the sign-in
 * client secrets) are environment variables Container Apps fills from Key Vault references with
 * the host's identity, so nothing reads Key Vault at start and a rotated secret arrives with the
 * next revision. Every Azure service is reached with that identity (DefaultAzureCredential, which
 * takes AZURE_CLIENT_ID from the environment).
 *
 * Instance values (INSTANCE_NAME, ALLOWED_EMAIL_DOMAINS, BRAND_*, OIDC_*, …) ship in the image as
 * `instance.json` beside the bundle (scripts/build.mjs, from FLING_INSTANCE_CONFIG); the
 * environment wins over the file. The web build sits beside it in `web/`.
 */
import { fileURLToPath } from 'node:url'
import { EmailClient } from '@azure/communication-email'
import { CosmosClient } from '@azure/cosmos'
import { DefaultAzureCredential } from '@azure/identity'
import { BlobServiceClient } from '@azure/storage-blob'
import { WebPubSubServiceClient } from '@azure/web-pubsub'
import { type Config, loadBaseConfig, secretsFromEnv } from '@fling/api/config'
import { runMigrationJob, runTick } from '@fling/api/runtime'
import { instanceFileEnv } from '@fling/api/runtime/node'
import { serve } from '@hono/node-server'
import { AZURE_DRIVERS, buildAzureDeps } from './deps.ts'
import { createAzureHost } from './host.ts'
import { webPubSubConnections } from './live.ts'
import { azureSettings } from './settings.ts'

type Env = Record<string, string | undefined>

const log = (level: 'info' | 'error', msg: string, fields: object = {}) =>
  console.log(JSON.stringify({ level, msg, ...fields }))

const env: Env = {
  ...instanceFileEnv(new URL('./instance.json', import.meta.url)),
  ...process.env,
  ...AZURE_DRIVERS,
}
const config: Config = { ...loadBaseConfig(env), secrets: secretsFromEnv(env) }
const settings = azureSettings(env, { live: config.live, mail: config.mail?.driver === 'acs' })
const credential = new DefaultAzureCredential()

const cosmos = new CosmosClient({ endpoint: settings.cosmos.endpoint, aadCredentials: credential })
const azure = buildAzureDeps(config, {
  container: cosmos.database(settings.cosmos.database).container(settings.cosmos.container),
  blobService: new BlobServiceClient(settings.blobs.endpoint, credential),
  sitesContainer: settings.blobs.container,
  ...(settings.webPubSub
    ? {
        pubsub: webPubSubConnections(
          new WebPubSubServiceClient(
            settings.webPubSub.endpoint,
            credential,
            settings.webPubSub.hub
          )
        ),
      }
    : {}),
  ...(settings.acsEndpoint ? { email: new EmailClient(settings.acsEndpoint, credential) } : {}),
})
const { deps, table } = azure

/** Each migration run's budget: well inside the job's replica timeout (infra/api.tf). */
const JOB_BUDGET_MS = 5 * 60_000

/** How many runs `migrate` makes before it gives up, waiting a little when another run is busy. */
const MIGRATE_RUNS = 40

async function migrate() {
  const report = await runMigrationJob(table, {
    budgetMs: JOB_BUDGET_MS,
    untilDone: { runs: MIGRATE_RUNS, busyWaitMs: 20_000 },
  })
  if (!report.done) throw new Error(`Data migrations still not done after ${MIGRATE_RUNS} runs`)
}

async function main(args: string[]) {
  const [mode, what] = args
  if (mode === 'migrate') return migrate()
  if (mode === 'tick' && (what === 'notify' || what === 'maintain')) {
    await runTick(deps, what)
    return
  }
  if (mode !== undefined) throw new Error(`Unknown command: ${args.join(' ')}`)

  const web = (...p: string[]) => fileURLToPath(new URL(`./web/${p.join('/')}`, import.meta.url))
  const host = createAzureHost({
    azure,
    settings,
    uiDir: web('dist'),
    pages: {
      notFound: web('dist-404', '404.html'),
      reviewShell: web('dist-review', 'review-shell.html'),
      robots: web('sites-robots.txt'),
    },
    ...(env.MAX_REQUEST_BYTES ? { maxBodyBytes: Number(env.MAX_REQUEST_BYTES) } : {}),
  })
  const port = Number(env.PORT ?? 8080)
  const server = serve({ fetch: host.fetch, port }, info =>
    log('info', 'fling azure host', {
      port: info.port,
      app: config.appOrigin,
      sites: `*.${config.sitesDomain}`,
    })
  )
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => server.close(() => void host.close().finally(() => process.exit(0))))
  }
}

main(process.argv.slice(2)).then(
  () => {
    if (process.argv[2] !== undefined) process.exit(0)
  },
  err => {
    log('error', 'fling azure failed', { err: String(err) })
    process.exit(1)
  }
)
