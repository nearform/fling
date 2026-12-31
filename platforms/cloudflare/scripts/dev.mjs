// Run the Worker locally under `wrangler dev`, with local D1, R2 and KV, ready to use:
//   1. dist/assets (the web UI and the sites' 404 page; build apps/web first),
//   2. the D1 schema (`wrangler d1 migrations apply --local`) and Fling's data migrations
//      (scripts/migrate.ts --local), as a deploy runs them,
//   3. `wrangler dev`: the app at http://flingcf.lvh.me:<port>, sites at
//      http://<name>.flingcf.lvh.me:<port> (lvh.me resolves to 127.0.0.1), dev login on.
//
//   node scripts/dev.mjs [--port 47103] [--persist-to .wrangler/state] [--test-scheduled] [--mail]
//     [--invites] [--servers members|admins|groups:a,b] [--webhooks]
//
// `--mail` turns email on (MAIL_DRIVER=cloudflare, MAIL_FROM=fling@mail.flingcf.lvh.me): the real
// CloudflareMailer over wrangler's simulated `send_email` binding, which logs each message and
// saves it to a local file instead of sending it; `/dev/mail` lists a copy of each. `--invites`
// (with `--mail`) turns outside invitations on (INVITES=on). The e2e runs with both. `--servers`
// turns site servers on for whom it names (SERVERS): each version's server in an isolate
// of the local Worker Loader, as deployed, except that local workerd doesn't enforce SERVER_CPU_MS.
// `--webhooks` turns site webhooks on (WEBHOOKS=on) and lets them call receivers on this machine
// (WEBHOOKS_ALLOW_PRIVATE=on, over http:// and loopback): the e2e runs with it. The every-minute
// cron doesn't fire under wrangler dev; `POST /dev/notify/drain` delivers instead.
//
// The archive policy (ARCHIVE_INACTIVE_DAYS, ARCHIVE_WARN_DAYS, DELETE_ARCHIVED_DAYS,
// PURGE_DELETED_DAYS) goes as vars from the environment when set, as the e2e sets them. So do a
// Slack app's SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN, and a short site data index grace
// (SITE_DATA_INDEX_GRACE_SECONDS).
//
// Secrets: SESSION_SECRET and SITE_HMAC_KEY from the environment when both are set (the e2e),
// else from .dev.vars, created with random values the first time. SITE_SECRETS_KEY (site servers
// and webhooks) likewise: from the environment, else .dev.vars, which gains one the first time
// servers or webhooks are on.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT } from './config.mjs'

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '47103' },
    'persist-to': { type: 'string', default: '.wrangler/state' },
    'inspector-port': { type: 'string' },
    'test-scheduled': { type: 'boolean', default: false },
    mail: { type: 'boolean', default: false },
    invites: { type: 'boolean', default: false },
    servers: { type: 'string' },
    webhooks: { type: 'boolean', default: false },
  },
})

const bin = name => join(ROOT, 'node_modules', '.bin', name)
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' }
const run = (cmd, argv) => execFileSync(cmd, argv, { cwd: ROOT, stdio: 'inherit', env })
const persistTo = resolve(ROOT, args['persist-to'])
const host = `flingcf.lvh.me:${args.port}`

run(process.execPath, [join(ROOT, 'scripts', 'build.mjs'), '--assets-only'])
run(bin('wrangler'), ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persistTo])
run(bin('tsx'), [join(ROOT, 'scripts', 'migrate.ts'), '--local', '--persist-to', persistTo])

const vars = { APP_ORIGIN: `http://${host}`, SITES_DOMAIN: host, LIVE_URL: `ws://${host}/api/live` }
if (args.mail) {
  vars.MAIL_DRIVER = 'cloudflare'
  vars.MAIL_FROM = 'fling@mail.flingcf.lvh.me'
  if (args.invites) vars.INVITES = 'on'
}
if (args.servers !== undefined) vars.SERVERS = args.servers.trim()
if (args.webhooks) {
  vars.WEBHOOKS = 'on'
  vars.WEBHOOKS_ALLOW_PRIVATE = 'on'
}
const sealing = Boolean(vars.SERVERS || vars.WEBHOOKS)
// The archive policy's settings, a Slack app's secrets and who may embed sites, from the environment when set (the e2e
// sets them).
for (const key of [
  'ARCHIVE_INACTIVE_DAYS',
  'ARCHIVE_WARN_DAYS',
  'DELETE_ARCHIVED_DAYS',
  'PURGE_DELETED_DAYS',
  'SLACK_SIGNING_SECRET',
  'SLACK_BOT_TOKEN',
  'EMBED_ORIGINS',
  'SITE_DATA_INDEX_GRACE_SECONDS',
]) {
  if (process.env[key]) vars[key] = process.env[key]
}
if (process.env.SESSION_SECRET && process.env.SITE_HMAC_KEY) {
  vars.SESSION_SECRET = process.env.SESSION_SECRET
  vars.SITE_HMAC_KEY = process.env.SITE_HMAC_KEY
} else if (!existsSync(join(ROOT, '.dev.vars'))) {
  const secret = () => randomBytes(32).toString('base64url')
  writeFileSync(
    join(ROOT, '.dev.vars'),
    `# Local secrets for wrangler dev (gitignored).\nSESSION_SECRET=${secret()}\nSITE_HMAC_KEY=${secret()}\n`
  )
}

// SITE_SECRETS_KEY isn't among wrangler.jsonc's required secrets (only a deploy with servers on
// requires it), so wrangler dev doesn't read it from .dev.vars: it goes as a var.
const devVars = join(ROOT, '.dev.vars')
const fileKey = () =>
  existsSync(devVars) ? /^SITE_SECRETS_KEY=(.+)$/m.exec(readFileSync(devVars, 'utf8'))?.[1] : null
if (process.env.SITE_SECRETS_KEY) vars.SITE_SECRETS_KEY = process.env.SITE_SECRETS_KEY
else if (sealing && vars.SESSION_SECRET) {
  vars.SITE_SECRETS_KEY = randomBytes(32).toString('hex')
} else if (sealing) {
  if (!fileKey()) appendFileSync(devVars, `SITE_SECRETS_KEY=${randomBytes(32).toString('hex')}\n`)
  vars.SITE_SECRETS_KEY = fileKey()
}

const child = spawn(
  bin('wrangler'),
  [
    'dev',
    '--port',
    args.port,
    '--ip',
    '127.0.0.1',
    '--persist-to',
    persistTo,
    '--show-interactive-dev-session=false',
    ...(args['inspector-port'] ? ['--inspector-port', args['inspector-port']] : []),
    ...(args['test-scheduled'] ? ['--test-scheduled'] : []),
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ],
  { cwd: ROOT, stdio: 'inherit', env }
)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
child.on('exit', code => process.exit(code ?? 0))
