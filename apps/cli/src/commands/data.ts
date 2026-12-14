/**
 * A site server's data and files from the terminal (the `siteData` capability; site-data.ts), for
 * the site's owners and this Fling's admins:
 *
 *   fling data <site>                                   collections, documents, bytes, indexes; files; quotas
 *   fling data <site> ls <collection> [--where f=v]… [--limit n] [--cursor c] [--desc]
 *   fling data <site> get <collection> <id>
 *   fling data <site> put <collection> <id> [json]      the document from the argument, or stdin
 *   fling data <site> rm <collection> <id>
 *   fling data <site> files [prefix] [--limit n] [--cursor c]
 *   fling data <site> export [--out file]               a zip: JSONL per collection, and the files
 *   fling data <site> import <file>                     an export's documents and files, loaded
 *   fling data <site> clear --yes                       every document and file, deleted
 *
 * With `--from-dev [dir]` (export) or `--to-dev [dir]` (import), the store is `fling dev`'s in the
 * folder (default: .), in its `.fling/` (dev-data.ts), and no site is named:
 *
 *   fling data export --from-dev [dir] [--out file]
 *   fling data import <file> --to-dev [dir]
 */
import { createWriteStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  describeIndexStates,
  describeSiteData,
  formatDataBytes,
  parseWhere,
  SITE_DATA_PAGE_MAX,
} from '@fling/shared'
import { ArchiveError } from '@fling/shared/site-data-archive'
import { type CommandContext, requireClient } from '../context.ts'
import { openDevData, runningDev } from '../dev-data.ts'
import { CliError } from '../errors.ts'
import { loadInstanceWith } from '../instance.ts'
import {
  type DataStore,
  devDataStore,
  exportStore,
  importIntoStore,
  remoteDataStore,
  type WhereValue,
} from '../site-data.ts'
import { renderTable } from '../utils/output.ts'

export interface DataCommandOptions {
  where?: string[]
  limit?: number
  cursor?: string
  desc?: boolean
  out?: string
  yes?: boolean
  fromDev?: string | boolean
  toDev?: string | boolean
}

const ACTIONS = ['ls', 'get', 'put', 'rm', 'files', 'export', 'import', 'clear'] as const
type DataAction = (typeof ACTIONS)[number]
const isAction = (s: string | undefined): s is DataAction =>
  (ACTIONS as readonly string[]).includes(s ?? '')

const usage = (bin: string) =>
  `\`${bin} data <site>\`, or \`${bin} data <site> ls|get|put|rm|files|export|import|clear …\` (\`${bin} data --help\`)`

/** The instance's name, after checking it has site data (asked again if the stored copy predates it). */
async function siteDataOn(ctx: CommandContext): Promise<string> {
  const instance = await loadInstanceWith(ctx.store, ctx.config, ctx.fetch, 'siteData')
  if (instance && instance.capabilities.siteData !== true) {
    throw new CliError(`${instance.name} has no site data`, {
      hint: "Site data is what a site's server keeps (`db` and `files`), on a Fling that runs site servers with a way to it.",
    })
  }
  return instance?.name ?? 'this Fling'
}

const devDir = (flag: string | boolean | undefined) =>
  resolve(typeof flag === 'string' ? flag : '.')

function devStore(dir: string): DataStore {
  const dev = openDevData(dir, { name: basename(dir) || 'site' })
  return devDataStore(dev, `fling dev's data in ${basename(dir) || dir}/`)
}

function whereOf(list: string[] | undefined): Record<string, WhereValue> | undefined {
  if (!list?.length) return undefined
  const where: Record<string, WhereValue> = {}
  for (const text of list) {
    const parsed = parseWhere(text)
    if (!parsed) throw new CliError(`--where takes field=value, not "${text}"`)
    where[parsed[0]] = parsed[1]
  }
  return where
}

function need(value: string | undefined, what: string, bin: string): string {
  if (!value) throw new CliError(`Name the ${what}`, { hint: usage(bin) })
  return value
}

const today = () => new Date().toISOString().slice(0, 10)

export async function runData(
  ctx: CommandContext,
  args: string[],
  opts: DataCommandOptions
): Promise<void> {
  // `fling data export --from-dev` / `fling data import <file> --to-dev`: no site.
  if (opts.fromDev !== undefined || opts.toDev !== undefined) {
    const [action, ...rest] = isAction(args[0]) ? args : [args[1], ...args.slice(2)]
    if (opts.fromDev !== undefined && action === 'export') {
      const dir = devDir(opts.fromDev)
      return exportData(ctx, devStore(dir), `${basename(dir)}-dev`, opts.out)
    }
    if (opts.toDev !== undefined && action === 'import') {
      const dir = devDir(opts.toDev)
      const running = await runningDev(dir)
      if (running) {
        throw new CliError(`fling dev is running in ${basename(dir)}/ (${running})`, {
          hint: 'Stop it (Ctrl-C), import, then start it again: it reads its data when it starts.',
        })
      }
      return importData(ctx, devStore(dir), need(rest[0], 'file to import', ctx.binName))
    }
    throw new CliError('--from-dev goes with export, and --to-dev with import', {
      hint: `\`${ctx.binName} data export --from-dev [dir]\` or \`${ctx.binName} data import <file> --to-dev [dir]\``,
    })
  }

  const [site, action, ...rest] = args
  if (!site || isAction(site)) throw new CliError('Name the site', { hint: usage(ctx.binName) })
  if (action !== undefined && !isAction(action)) {
    throw new CliError(`Unknown action "${action}"`, { hint: usage(ctx.binName) })
  }
  const instanceName = await siteDataOn(ctx)
  const store = remoteDataStore(requireClient(ctx), site, { instanceName, fetch: ctx.fetch })
  switch (action) {
    case undefined:
      return summary(ctx, store)
    case 'ls':
      return list(ctx, store, need(rest[0], 'collection', ctx.binName), opts)
    case 'get': {
      const collection = need(rest[0], 'collection', ctx.binName)
      const id = need(rest[1], 'document id', ctx.binName)
      const doc = await store.get(collection, id)
      if (!doc) throw new CliError(`No document ${id} in ${collection}`)
      ctx.out.data(doc, () => JSON.stringify(doc, null, 2))
      return
    }
    case 'put': {
      const collection = need(rest[0], 'collection', ctx.binName)
      const id = need(rest[1], 'document id', ctx.binName)
      const text = rest[2] ?? (await ctx.readStdin?.())
      if (!text) {
        throw new CliError('Give the document as JSON, as an argument or on stdin', {
          hint: `\`${ctx.binName} data ${site} put ${collection} ${id} '{"title":"…"}'\``,
        })
      }
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        throw new CliError('The document is not JSON')
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new CliError('A document is a JSON object')
      }
      const doc = await store.put(collection, id, body as Record<string, unknown>)
      ctx.out.data(doc, () => '')
      ctx.log.success(`Wrote ${id} in ${collection} on ${site}`)
      return
    }
    case 'rm': {
      const collection = need(rest[0], 'collection', ctx.binName)
      const id = need(rest[1], 'document id', ctx.binName)
      const deleted = await store.delete(collection, id)
      ctx.out.data({ collection, id, deleted }, () => '')
      if (deleted) ctx.log.success(`Deleted ${id} from ${collection} on ${site}`)
      else ctx.log.info(`${collection} on ${site} has no ${id}`)
      return
    }
    case 'files':
      return files(ctx, store, rest[0], opts)
    case 'export':
      return exportData(ctx, store, site, opts.out)
    case 'import':
      return importData(ctx, store, need(rest[0], 'file to import', ctx.binName))
    case 'clear': {
      if (!opts.yes) {
        const ok =
          ctx.interactive &&
          (await ctx.confirm(`Delete every document and file of ${site}? This can't be undone.`))
        if (!ok) {
          throw new CliError(`Not cleared: confirm with --yes`, {
            hint: `\`${ctx.binName} data ${site} export\` first keeps a copy.`,
          })
        }
      }
      await store.clear(site)
      ctx.out.data({ site, cleared: true }, () => '')
      ctx.log.success(`Deleted every document and file of ${site}`)
      return
    }
  }
}

async function summary(ctx: CommandContext, store: DataStore) {
  const s = await store.summary()
  ctx.out.data(s, () => {
    const empty = s.data.collections.length === 0 && s.files.files === 0
    return [
      ...describeSiteData(s),
      ...describeIndexStates(s),
      ...(empty ? ["Nothing stored yet: the site's server writes with `db` and `files`."] : []),
    ].join('\n')
  })
}

async function list(
  ctx: CommandContext,
  store: DataStore,
  collection: string,
  opts: DataCommandOptions
) {
  const limit = opts.limit ?? 20
  if (limit > SITE_DATA_PAGE_MAX) throw new CliError(`--limit is at most ${SITE_DATA_PAGE_MAX}`)
  const where = whereOf(opts.where)
  const page = await store.documents(collection, {
    limit,
    ...(where ? { where } : {}),
    ...(opts.desc ? { order: 'desc' as const } : {}),
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
  })
  ctx.out.data(page, () => {
    if (!page.items.length) return `No documents in ${collection}${where ? ' match' : ''}`
    const lines = page.items.map(d => {
      const { id, _rev, _updated, _expires, ...fields } = d
      return `${id}  ${JSON.stringify(fields)}`
    })
    const more = page.cursor ? [`more: --cursor ${page.cursor}`] : []
    return [...lines, ...more].join('\n')
  })
}

async function files(
  ctx: CommandContext,
  store: DataStore,
  prefix: string | undefined,
  opts: DataCommandOptions
) {
  const page = await store.files({
    ...(prefix ? { prefix } : {}),
    limit: opts.limit ?? SITE_DATA_PAGE_MAX,
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
  })
  ctx.out.data(page, () => {
    if (!page.items.length) return `No files${prefix ? ` under ${prefix}` : ''}`
    const table = renderTable(page.items, [
      { header: 'KEY', value: f => f.key },
      { header: 'SIZE', value: f => formatDataBytes(f.size) },
      { header: 'UPDATED', value: f => f.updated },
    ])
    return page.cursor ? `${table}\nmore: --cursor ${page.cursor}` : table
  })
}

async function exportData(
  ctx: CommandContext,
  store: DataStore,
  name: string,
  out: string | undefined
) {
  const file = resolve(out ?? `${name}-data-${today()}.zip`)
  ctx.progress(`exporting ${store.label}…`)
  try {
    const stream = await exportStore(store, name)
    await pipeline(Readable.fromWeb(stream as never), createWriteStream(file))
  } finally {
    ctx.progress(null)
  }
  const size = (await stat(file)).size
  ctx.out.data({ file, bytes: size }, () => '')
  ctx.log.success(`Exported ${store.label} to ${file} (${formatDataBytes(size)})`)
}

async function importData(ctx: CommandContext, store: DataStore, input: string) {
  const bytes = await readFile(resolve(input)).catch(() => {
    throw new CliError(`Can't read ${input}`)
  })
  try {
    const outcome = await importIntoStore(store, new Uint8Array(bytes), (done, total) =>
      ctx.progress(`importing ${done}/${total}`)
    )
    ctx.progress(null)
    ctx.out.data(outcome, () => '')
    const expired = outcome.expired ? ` (${outcome.expired} expired, left out)` : ''
    ctx.log.success(
      `Imported ${outcome.documents} document${outcome.documents === 1 ? '' : 's'}${expired} and ${outcome.files} file${outcome.files === 1 ? '' : 's'} into ${store.label}`
    )
  } catch (error) {
    ctx.progress(null)
    if (error instanceof ArchiveError) throw new CliError(error.message)
    throw error
  }
}
