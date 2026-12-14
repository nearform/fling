/**
 * The site page's Data tab (`siteData`, `siteFiles`), for whoever may read the site's data
 * (`siteData` on the site: its owners and the instance's admins): what the site's server keeps
 * through its `db` and `files` helpers.
 *
 *   Usage                the data and the files against their quotas, with their counts
 *   Collections          each collection's documents and the files (SiteDataBrowser)
 *   Export and import    the export as one zip (lib/site-data.ts `exportAll`), an import of a zip
 *                        or a collection's JSON lines in batches, and clearing everything once the
 *                        site's name is typed
 *
 * Deleting, importing and clearing need `siteData.write`: owners, and admins from their browser
 * session, on a site that isn't archived. There is no editing here: the site's server owns the
 * shape of its documents.
 */
import {
  formatDataBytes,
  SITE_DATA_PAGE_MAX,
  type SiteDataSummary,
  type SiteDetail,
} from '@fling/shared'
import { ArrowDownTrayIcon, ArrowUpTrayIcon, TrashIcon } from '@heroicons/react/24/outline'
import { useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useInstance } from '../../hooks/instance'
import { queryKeys, useSiteData } from '../../hooks/queries'
import { api, errorMessage } from '../../lib/api'
import { saveBlob } from '../../lib/download'
import {
  clearAll,
  clearConfirmed,
  collectionOfFile,
  exportAll,
  exportFileName,
  type ImportPlan,
  type ImportProgress,
  importOutcomeText,
  meterPercent,
  planJsonl,
  planZip,
  runImport,
} from '../../lib/site-data'
import { showToast } from '../../lib/toast'
import { Modal } from '../Modal'
import { BTN, SiteDataBrowser } from './SiteDataBrowser'
import { SiteSection } from './SiteSection'

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

export function SiteData({ site }: { site: Pick<SiteDetail, 'name' | 'archived' | 'siteData'> }) {
  const summary = useSiteData(site.name)
  const instance = useInstance()
  const files = instance?.capabilities.siteFiles === true
  const write = site.siteData?.write === true

  if (summary.isPending) {
    return (
      <div className="grid place-items-center py-8">
        <span
          className="loading loading-spinner loading-md text-muted"
          role="status"
          aria-label="Loading"
        />
      </div>
    )
  }
  if (summary.isError) {
    return (
      <div className="alert alert-error text-sm" role="alert">
        {errorMessage(summary.error)}
        <button type="button" className="btn btn-sm" onClick={() => summary.refetch()}>
          Try again
        </button>
      </div>
    )
  }
  const data = summary.data
  return (
    <div className="space-y-4 text-[13px]">
      <SiteSection
        title="Usage"
        description="What the site’s server has stored. It stays when you deploy or roll back, and goes when the site is deleted."
      >
        <Usage summary={data} files={files} />
      </SiteSection>
      <SiteSection
        title="Collections"
        description={
          <>
            The documents the server keeps
            {files ? ', and its files' : ''}. Indexes come from the live version’s{' '}
            <code className="text-xs">fling.json</code>.
          </>
        }
      >
        <SiteDataBrowser name={site.name} summary={data} files={files} write={write} />
      </SiteSection>
      <ExportImport
        name={site.name}
        summary={data}
        files={files}
        write={write}
        archived={site.archived}
      />
    </div>
  )
}

function Meter({
  label,
  bytes,
  quota,
  meta,
}: {
  label: string
  bytes: number
  quota: number
  meta: string
}) {
  const percent = meterPercent(bytes, quota)
  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">{label}</span>
        <span className="text-xs text-muted tabular-nums">
          {formatDataBytes(bytes)} of {formatDataBytes(quota)}
        </span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-[var(--border-subtle)]"
        role="meter"
        aria-label={`${label} used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div
          className={`h-full rounded-full ${percent >= 90 ? 'bg-warning' : 'bg-primary'}`}
          style={{ width: `${percent}%` }}
        />
      </div>
      <span className="text-xs text-muted">{meta}</span>
    </div>
  )
}

function Usage({ summary, files }: { summary: SiteDataSummary; files: boolean }) {
  const collections = summary.data.collections
  const documents = collections.reduce((n, c) => n + c.documents, 0)
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] gap-x-10 gap-y-4">
      <Meter
        label="Data"
        bytes={summary.data.bytes}
        quota={summary.data.quotaBytes}
        meta={`${plural(collections.length, 'collection')} · ${plural(documents, 'document')}`}
      />
      {files && (
        <Meter
          label="Files"
          bytes={summary.files.bytes}
          quota={summary.files.quotaBytes}
          meta={`${plural(summary.files.files, 'file')} · each up to ${formatDataBytes(summary.files.fileBytes)}`}
        />
      )}
    </div>
  )
}

function ExportImport({
  name,
  summary,
  files,
  write,
  archived,
}: {
  name: string
  summary: SiteDataSummary
  files: boolean
  write: boolean
  archived: boolean
}) {
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.siteData(name) })
  const [exporting, setExporting] = useState<string | null>(null)
  const [exported, setExported] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'import' | 'clear' | null>(null)
  const empty = summary.data.collections.length === 0 && summary.files.files === 0

  const exportIt = async () => {
    setExported(null)
    setExporting('Starting…')
    try {
      const out = await exportAll(
        {
          site: name,
          collections: summary.data.collections.map(c => c.name),
          documents: (collection, cursor) =>
            api.siteDataDocuments(name, collection, {
              limit: SITE_DATA_PAGE_MAX,
              ...(cursor ? { cursor } : {}),
            }),
          files: cursor =>
            files
              ? api.siteFiles(name, { limit: SITE_DATA_PAGE_MAX, ...(cursor ? { cursor } : {}) })
              : Promise.resolve({ items: [], cursor: null }),
          fileLink: key => api.siteFileLink(name, key),
          fetch: (input, init) => fetch(input, init),
        },
        setExporting
      )
      saveBlob(out.zip, exportFileName(name))
      setExported(
        out.filesSkipped > 0
          ? `Exported without ${plural(out.filesSkipped, 'file')}: this page can’t download them from where they are stored. Download each from Files, or run fling data export ${name}, which includes them.`
          : null
      )
    } catch (error) {
      showToast(errorMessage(error), 'error')
    } finally {
      setExporting(null)
    }
  }

  return (
    <SiteSection
      title="Export and import"
      description={
        files
          ? 'One zip with every collection, as JSON lines, and every file: the same as fling data export. Importing adds to what’s there and replaces documents and files with the same id or key.'
          : 'One zip with every collection, as JSON lines: the same as fling data export. Importing adds to what’s there and replaces documents with the same id.'
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BTN} onClick={exportIt} disabled={exporting !== null}>
          {exporting !== null ? (
            <span className="loading loading-spinner loading-xs" />
          ) : (
            <ArrowDownTrayIcon className="size-3.5" aria-hidden />
          )}
          Export everything
        </button>
        {write && (
          <button type="button" className={BTN} onClick={() => setDialog('import')}>
            <ArrowUpTrayIcon className="size-3.5" aria-hidden />
            Import…
          </button>
        )}
        {exporting && (
          <span className="text-xs text-muted" role="status">
            {exporting}
          </span>
        )}
        <span className="flex-1" />
        {write && (
          <button
            type="button"
            className={`${BTN} border-[color:var(--border-default)] text-error`}
            onClick={() => setDialog('clear')}
            disabled={empty}
          >
            <TrashIcon className="size-3.5" aria-hidden />
            Clear all data{files ? ' and files' : ''}…
          </button>
        )}
      </div>
      {exported && (
        <p className="text-xs text-warning" role="status">
          {exported}
        </p>
      )}
      {!write && archived && (
        <p className="text-xs text-muted">The site is archived: its data is read-only.</p>
      )}
      {write && (
        <>
          <ImportModal
            name={name}
            open={dialog === 'import'}
            onClose={() => setDialog(null)}
            onImported={refresh}
          />
          <ClearModal
            name={name}
            files={files}
            open={dialog === 'clear'}
            onClose={() => setDialog(null)}
            onCleared={refresh}
          />
        </>
      )}
    </SiteSection>
  )
}

function ImportModal({
  name,
  open,
  onClose,
  onImported,
}: {
  name: string
  open: boolean
  onClose: () => void
  onImported: () => void
}) {
  const formId = useId()
  const [file, setFile] = useState<File | null>(null)
  const [collection, setCollection] = useState('')
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<string | null>(null)
  const zip = file?.name.toLowerCase().endsWith('.zip') === true
  const close = () => {
    if (busy) return
    setFile(null)
    setCollection('')
    setProgress(null)
    setProblem(null)
    setOutcome(null)
    onClose()
  }

  const start = async () => {
    if (!file) return
    setBusy(true)
    setProblem(null)
    setOutcome(null)
    try {
      const plan: ImportPlan = zip
        ? planZip(new Uint8Array(await file.arrayBuffer()))
        : planJsonl(await file.text(), collection.trim())
      setProgress({ done: 0, total: plan.documents.length + plan.files.length })
      const out = await runImport(
        plan,
        {
          importDocuments: docs => api.importSiteData(name, docs),
          uploadLink: f => api.siteFileUploadLink(name, f),
          put: (input, init) => fetch(input, init),
        },
        setProgress
      )
      setOutcome(importOutcomeText(out))
    } catch (error) {
      setProblem(errorMessage(error))
    } finally {
      setBusy(false)
      onImported()
    }
  }

  return (
    <Modal
      open={open}
      onClose={close}
      title="Import data"
      closeButton={false}
      actions={
        outcome ? (
          <button type="button" className="btn btn-sm btn-primary" onClick={close}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-sm" onClick={close} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              form={formId}
              className="btn btn-sm btn-primary"
              disabled={busy || !file || (!zip && collection.trim() === '')}
            >
              {busy ? <span className="loading loading-spinner loading-xs" /> : 'Import'}
            </button>
          </>
        )
      }
    >
      <form
        id={formId}
        className="space-y-3 text-sm"
        onSubmit={e => {
          e.preventDefault()
          void start()
        }}
      >
        <p className="text-secondary">
          An export’s zip (Export everything, or fling data export), or one collection’s documents
          as JSON lines, one document with its id a line. Each replaces any with the same id or key.
        </p>
        <input
          type="file"
          className="file-input file-input-sm w-full"
          accept=".zip,.jsonl,.ndjson,application/zip"
          aria-label="File to import"
          disabled={busy}
          onChange={e => {
            const chosen = e.target.files?.[0] ?? null
            setFile(chosen)
            setOutcome(null)
            setProblem(null)
            if (chosen && !chosen.name.toLowerCase().endsWith('.zip')) {
              setCollection(collectionOfFile(chosen.name))
            }
          }}
        />
        {file && !zip && (
          <label className="block space-y-1">
            <span>Collection</span>
            <input
              className="input input-sm w-full font-mono"
              value={collection}
              disabled={busy}
              onChange={e => setCollection(e.target.value)}
              spellCheck={false}
            />
          </label>
        )}
        {progress && progress.total > 0 && (
          <div className="space-y-1">
            <progress
              className="progress progress-primary w-full"
              value={progress.done}
              max={progress.total}
            />
            <p className="text-xs text-muted tabular-nums" role="status">
              {progress.done} of {progress.total}
            </p>
          </div>
        )}
        {outcome && (
          <p className="text-success" role="status">
            {outcome}
          </p>
        )}
        {problem && (
          <p className="text-error" role="alert">
            {problem}
          </p>
        )}
      </form>
    </Modal>
  )
}

/** Clear everything: the site's name typed to confirm, then delete batch after batch until done. */
function ClearModal({
  name,
  files,
  open,
  onClose,
  onCleared,
}: {
  name: string
  files: boolean
  open: boolean
  onClose: () => void
  onCleared: () => void
}) {
  const formId = useId()
  const [typed, setTyped] = useState('')
  const [round, setRound] = useState(0)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const matches = clearConfirmed(typed, name)
  const close = () => {
    if (busy) return
    setTyped('')
    setRound(0)
    setProblem(null)
    onClose()
  }
  const clear = async () => {
    setBusy(true)
    setProblem(null)
    try {
      await clearAll(() => api.clearSiteData(name, name), setRound)
      showToast(`Cleared ${name}’s data${files ? ' and files' : ''}`)
      setBusy(false)
      setTyped('')
      setRound(0)
      onClose()
    } catch (error) {
      setProblem(errorMessage(error))
      setBusy(false)
    } finally {
      onCleared()
    }
  }

  return (
    <Modal
      open={open}
      onClose={close}
      title={`Clear all data${files ? ' and files' : ''}`}
      closeButton={false}
      actions={
        <>
          <button type="button" className="btn btn-sm" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            className="btn btn-sm btn-error"
            disabled={!matches || busy}
          >
            {busy ? <span className="loading loading-spinner loading-xs" /> : 'Clear for good'}
          </button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-3 text-sm"
        onSubmit={e => {
          e.preventDefault()
          if (matches) void clear()
        }}
      >
        <p>
          Every document in every collection{files ? ', and every file,' : ''} is deleted for good.
          The site and its versions stay, and the live version’s indexes are declared again. Export
          first to keep a copy.
        </p>
        <label className="block space-y-1.5">
          <span>
            Type <code className="font-semibold text-base-content">{name}</code> to confirm
          </span>
          <input
            className="input input-sm w-full font-mono"
            value={typed}
            onChange={e => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            aria-label="Site name"
          />
        </label>
        {busy && round > 0 && (
          <p className="text-xs text-muted" role="status">
            Still deleting… ({round} {round === 1 ? 'batch' : 'batches'} so far)
          </p>
        )}
        {problem && (
          <p className="text-error" role="alert">
            {problem}
          </p>
        )}
      </form>
    </Modal>
  )
}
