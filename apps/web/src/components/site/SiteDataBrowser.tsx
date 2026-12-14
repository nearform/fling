/**
 * The Data tab's Collections panel: the site's collections, each with its documents, sizes and
 * indexes (a chip each, ready or building), and Files last. A collection opens its documents a
 * page at a time, by id or by one indexed field's value; a row shows the document's first fields
 * as `name: value`, and the one selected opens below the table as a list of its fields, with its
 * JSON one switch away. Files open a table of keys with Download and, for those who may change
 * the data (`siteData.write`), Delete. Nothing here edits a document: the site's server does that.
 */
import {
  formatDataBytes,
  type SiteDataCollection,
  type SiteDataDocument,
  type SiteDataSummary,
} from '@fling/shared'
import { ArrowDownTrayIcon } from '@heroicons/react/24/outline'
import { type ReactNode, useEffect, useState } from 'react'
import {
  useSiteDataActions,
  useSiteDataDocuments,
  useSiteFileKeys,
  useSiteFiles,
} from '../../hooks/queries'
import { api, errorMessage } from '../../lib/api'
import { saveBlob } from '../../lib/download'
import { fullDate, timeAgo } from '../../lib/format'
import {
  DATA_PAGE,
  type DocumentMode,
  documentView,
  exportCollection,
  fieldsPreview,
  fileKeyCandidates,
  fileTypeOf,
  indexedFieldsOf,
  shortId,
} from '../../lib/site-data'
import { showToast } from '../../lib/toast'
import { ConfirmModal } from '../ConfirmModal'

/** The Files entry of the list: not a collection name, which never holds a NUL. */
const FILES = '\u0000files'

/** A soft focus ring, as the rest of the tab's controls have. */
export const RING =
  'focus-visible:outline-none focus-visible:[box-shadow:0_0_0_3px_color-mix(in_oklch,var(--accent)_30%,transparent)]'
const CHIP = 'inline-flex items-center gap-1 rounded-full px-2 text-[11.5px] whitespace-nowrap'
const CHIP_TONES = {
  ready: 'bg-[var(--tone-success-surface)] text-success',
  building: 'bg-[var(--tone-warning-surface)] text-warning',
  plain: 'bg-[var(--surface-hover)] text-secondary',
}
const TABLE = 'w-full border-collapse text-[12.5px]'
const TH =
  'border-b border-[color:var(--border-subtle)] px-2 py-1.5 text-left text-[11.5px] font-medium text-muted'
const TD = 'border-b border-[color:var(--border-subtle)] px-2 py-1.5 align-top'
/** Row actions: shown on hover, focus or selection. */
const REVEAL = 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
export const BTN = `btn btn-sm h-7 min-h-7 px-2.5 text-[12.5px] font-normal ${RING}`
/** A row's action: as small as the row's text, so a hidden one doesn't make the row taller. */
const ROW_BTN = `btn btn-xs h-6 min-h-6 px-2 text-[12px] font-normal ${RING}`

export function Chip({
  tone = 'plain',
  children,
}: {
  tone?: keyof typeof CHIP_TONES
  children: ReactNode
}) {
  return <span className={`${CHIP} ${CHIP_TONES[tone]}`}>{children}</span>
}

export function SiteDataBrowser({
  name,
  summary,
  files,
  write,
}: {
  name: string
  summary: SiteDataSummary
  /** the instance keeps site files (`siteFiles`) */
  files: boolean
  /** the viewer may delete (`siteData.write`) */
  write: boolean
}) {
  const collections = summary.data.collections
  const first = collections[0]?.name ?? (files ? FILES : null)
  const [chosen, setChosen] = useState<string | null>(first)
  // A collection cleared or gone since: the first one there is.
  const open =
    chosen === FILES && files ? FILES : collections.some(c => c.name === chosen) ? chosen : first

  if (!open) {
    return (
      <p className="text-[13px] text-muted">
        Nothing stored yet. What the site’s server writes with <code>db</code> and{' '}
        <code>files</code> shows here.
      </p>
    )
  }

  const collection = collections.find(c => c.name === open)
  return (
    <div className="grid min-h-[22rem] gap-3 md:grid-cols-[13rem_minmax(0,1fr)]">
      <div className="grid content-start gap-0.5" role="listbox" aria-label="Collections">
        {collections.map(c => (
          <ListItem
            key={c.name}
            selected={c.name === open}
            onSelect={() => setChosen(c.name)}
            name={c.name}
            count={c.documents}
            meta={
              <>
                {formatDataBytes(c.bytes)}
                {c.indexes
                  .filter(i => i.state !== 'dropping')
                  .map(i => (
                    <Chip key={i.fields.join()} tone={i.state === 'ready' ? 'ready' : 'building'}>
                      {i.fields.join(', ')}
                      {i.state === 'building' && ' · building'}
                    </Chip>
                  ))}
              </>
            }
          />
        ))}
        {files && (
          <ListItem
            selected={open === FILES}
            onSelect={() => setChosen(FILES)}
            name="Files"
            count={summary.files.files}
            meta={formatDataBytes(summary.files.bytes)}
          />
        )}
      </div>
      <div className="min-w-0">
        {open === FILES ? (
          <FilesPane name={name} total={summary.files.files} write={write} />
        ) : (
          collection && (
            <DocumentsPane
              key={collection.name}
              name={name}
              collection={collection}
              files={files}
              write={write}
            />
          )
        )}
      </div>
    </div>
  )
}

function ListItem({
  selected,
  onSelect,
  name,
  count,
  meta,
}: {
  selected: boolean
  onSelect: () => void
  name: string
  count: number
  meta: ReactNode
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      className={`grid gap-0.5 rounded-[9px] px-2.5 py-1.5 text-left text-[13px] ${RING} ${
        selected
          ? 'bg-[var(--tone-info-surface)] shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--accent)_25%,transparent)]'
          : 'hover:bg-[var(--surface-hover)]'
      }`}
    >
      <span className="flex justify-between gap-2 font-medium">
        <span className="truncate">{name}</span>
        <span className="text-xs font-normal text-muted tabular-nums">{count}</span>
      </span>
      <span className="flex flex-wrap items-center gap-1 text-xs text-muted">{meta}</span>
    </button>
  )
}

/** Pages read so far: the cursor each starts at, so Previous goes back without a cursor of its own. */
function usePages() {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined])
  const page = cursors.length - 1
  return {
    page,
    cursor: cursors[page],
    next: (cursor: string) => setCursors(c => [...c, cursor]),
    previous: () => setCursors(c => (c.length > 1 ? c.slice(0, -1) : c)),
    reset: () => setCursors([undefined]),
  }
}

/** A value typed in a filter, settled once typing stops. */
function useSettled(value: string, ms = 300) {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return settled
}

function PageFoot({
  start,
  shown,
  total,
  hasPrevious,
  next,
  onPrevious,
  onNext,
}: {
  start: number
  shown: number
  /** how many there are in all, when the page isn't filtered */
  total: number | null
  hasPrevious: boolean
  next: string | null
  onPrevious: () => void
  onNext: (cursor: string) => void
}) {
  if (!hasPrevious && !next && shown === 0) return null
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-muted tabular-nums">
        {shown === 0 ? 'None' : `${start + 1}–${start + shown}`}
        {total !== null && total >= start + shown && ` of ${total}`}
      </span>
      <span className="flex gap-1">
        {hasPrevious && (
          <button type="button" className={BTN} onClick={onPrevious}>
            Previous
          </button>
        )}
        {next && (
          <button type="button" className={BTN} onClick={() => onNext(next)}>
            Next
          </button>
        )}
      </span>
    </div>
  )
}

async function openFile(name: string, key: string) {
  try {
    const link = await api.siteFileLink(name, key)
    window.open(link.url, '_blank', 'noopener')
  } catch (error) {
    showToast(errorMessage(error), 'error')
  }
}

function DocumentsPane({
  name,
  collection,
  files,
  write,
}: {
  name: string
  collection: SiteDataCollection
  /** the instance keeps site files, so a value may be one's key */
  files: boolean
  write: boolean
}) {
  const fields = [
    ...new Set(collection.indexes.filter(i => i.state !== 'dropping').flatMap(i => i.fields)),
  ]
  const [field, setField] = useState('')
  const [typed, setTyped] = useState('')
  const value = useSettled(typed)
  const where: [string, string] | undefined = field && value !== '' ? [field, value] : undefined
  const pages = usePages()
  const whereKey = where?.join('=') ?? ''
  // A new filter starts from the first page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on a new filter only
  useEffect(() => pages.reset(), [whereKey])
  const list = useSiteDataDocuments(name, collection.name, {
    limit: DATA_PAGE,
    ...(where ? { where } : {}),
    ...(pages.cursor ? { cursor: pages.cursor } : {}),
  })
  const [selected, setSelected] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const actions = useSiteDataActions(name)
  const items = list.data?.items ?? []
  const open = items.find(d => d.id === selected) ?? null

  const exportIt = async () => {
    setExporting(true)
    try {
      const text = await exportCollection(cursor =>
        api.siteDataDocuments(name, collection.name, {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })
      )
      saveBlob(
        new Blob([text], { type: 'application/x-ndjson' }),
        `${encodeURIComponent(collection.name)}.jsonl`
      )
    } catch (error) {
      showToast(errorMessage(error), 'error')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="grid content-start gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <select
          className={`select select-sm h-7 min-h-7 w-auto text-[12.5px] ${RING}`}
          aria-label="Index"
          value={field}
          onChange={e => setField(e.target.value)}
          disabled={fields.length === 0}
        >
          <option value="">All, by id</option>
          {fields.map(f => (
            <option key={f} value={f}>
              {f} =
            </option>
          ))}
        </select>
        {field && (
          <input
            className={`input input-sm h-7 min-h-7 w-44 text-[12.5px] ${RING}`}
            placeholder="value"
            aria-label="Value"
            value={typed}
            onChange={e => setTyped(e.target.value)}
          />
        )}
        <span className="flex-1" />
        <button
          type="button"
          className={`${BTN} btn-ghost`}
          onClick={exportIt}
          disabled={exporting || collection.documents === 0}
        >
          {exporting && <span className="loading loading-spinner loading-xs" />}
          Export collection
        </button>
      </div>

      {list.isError ? (
        <p className="text-[13px] text-error" role="alert">
          {errorMessage(list.error)}
        </p>
      ) : list.isPending ? (
        <span
          className="loading loading-spinner loading-sm text-muted"
          role="status"
          aria-label="Loading"
        />
      ) : items.length === 0 ? (
        <p className="text-[13px] text-muted">
          {where ? `No documents with ${where[0]} = ${where[1]}.` : 'No documents.'}
        </p>
      ) : (
        <table className={TABLE}>
          <thead>
            <tr>
              <th className={TH}>id</th>
              <th className={TH}>Fields</th>
              <th className={TH}>Updated</th>
              <th className={TH}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map(doc => {
              const on = doc.id === selected
              const preview = fieldsPreview(doc)
              return (
                <tr
                  key={doc.id}
                  className={`group cursor-pointer ${on ? 'bg-[var(--tone-info-surface)]' : 'hover:bg-[var(--surface-hover)]'}`}
                  onClick={() => setSelected(on ? null : doc.id)}
                >
                  <td className={`${TD} whitespace-nowrap`}>
                    <button
                      type="button"
                      className={`rounded font-mono text-xs ${RING}`}
                      title={doc.id}
                      aria-expanded={on}
                      onClick={e => {
                        e.stopPropagation()
                        setSelected(on ? null : doc.id)
                      }}
                    >
                      {shortId(doc.id)}
                    </button>
                  </td>
                  <td className={`${TD} max-w-0 w-full`}>
                    <div className="flex gap-x-3.5 overflow-hidden whitespace-nowrap">
                      {preview.fields.map(f => (
                        <span key={f.name} className="max-w-56 truncate">
                          <span className="text-muted">{f.name}:</span> {f.text}
                        </span>
                      ))}
                      {preview.more > 0 && (
                        <span className="text-xs text-muted">+{preview.more} more</span>
                      )}
                    </div>
                  </td>
                  <td
                    className={`${TD} whitespace-nowrap text-xs text-muted`}
                    title={fullDate(doc._updated)}
                  >
                    {timeAgo(doc._updated)}
                  </td>
                  <td className={`${TD} w-px py-1 text-right whitespace-nowrap`}>
                    {write && (
                      <button
                        type="button"
                        className={`${ROW_BTN} btn-ghost text-error ${on ? '' : REVEAL}`}
                        onClick={e => {
                          e.stopPropagation()
                          setDeleting(doc.id)
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {open && (
        <DocumentCard
          name={name}
          collection={collection}
          doc={open}
          files={files}
          onDelete={write ? () => setDeleting(open.id) : null}
        />
      )}

      <PageFoot
        start={pages.page * DATA_PAGE}
        shown={items.length}
        total={where ? null : collection.documents}
        hasPrevious={pages.page > 0}
        next={list.data?.cursor ?? null}
        onPrevious={() => {
          setSelected(null)
          pages.previous()
        }}
        onNext={cursor => {
          setSelected(null)
          pages.next(cursor)
        }}
      />

      <ConfirmModal
        isOpen={deleting !== null}
        title="Delete this document?"
        message={
          <>
            <code className="text-xs">{deleting}</code> goes from {collection.name} for good, as if
            the site’s server had deleted it. Pages watching the collection hear the change.
          </>
        }
        confirmText="Delete"
        confirmButtonClass="btn-error"
        isLoading={actions.deleteDocument.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return
          actions.deleteDocument.mutate(
            { collection: collection.name, id: deleting },
            {
              onSuccess: () => setSelected(s => (s === deleting ? null : s)),
              onSettled: () => setDeleting(null),
            }
          )
        }}
      />
    </div>
  )
}

/** The selected document: its fields as name | value, or its JSON, and Delete. */
function DocumentCard({
  name,
  collection,
  doc,
  files,
  onDelete,
}: {
  name: string
  collection: SiteDataCollection
  doc: SiteDataDocument
  files: boolean
  onDelete: (() => void) | null
}) {
  const [mode, setMode] = useState<DocumentMode>('fields')
  const candidates = fileKeyCandidates(doc)
  const fileKeys = useSiteFileKeys(name, candidates, files && mode === 'fields')
  const view = documentView(doc, mode, {
    indexed: indexedFieldsOf(collection),
    files: fileKeys.data ?? new Set(),
  })

  return (
    <section
      aria-label={`Document ${doc.id}`}
      className="grid gap-2 rounded-[10px] bg-[var(--surface-hover)] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--border-subtle)]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <code className="text-xs" title={doc.id}>
          {collection.name} / {shortId(doc.id)}
        </code>
        <span className="text-xs text-muted">
          rev {doc._rev} · updated {fullDate(doc._updated)}
          {doc._expires && ` · expires ${fullDate(doc._expires)}`}
        </span>
        <span className="flex-1" />
        <fieldset className="inline-flex overflow-hidden rounded-lg border border-[color:var(--border-default)] bg-[var(--surface-panel)]">
          <legend className="sr-only">View</legend>
          {(['fields', 'json'] as const).map(m => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={`px-2.5 py-0.5 text-xs ${RING} ${
                mode === m ? 'bg-[var(--surface-hover)] text-base-content' : 'text-muted'
              }`}
            >
              {m === 'fields' ? 'Fields' : 'JSON'}
            </button>
          ))}
        </fieldset>
        {onDelete && (
          <button
            type="button"
            className={`${BTN} border-[color:var(--border-default)] text-error`}
            onClick={onDelete}
          >
            Delete
          </button>
        )}
      </div>
      {view.mode === 'json' ? (
        <pre className="m-0 overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre-wrap">
          {view.text}
        </pre>
      ) : view.rows.length === 0 ? (
        <p className="text-[12.5px] text-muted">No fields but its id.</p>
      ) : (
        <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-1 text-[12.5px]">
          {view.rows.map(row => (
            <div key={row.name} className="contents">
              <dt className="text-muted">{row.name}</dt>
              <dd className="m-0 [overflow-wrap:anywhere]">
                {row.fileKey ? <code className="text-xs">{row.text}</code> : row.text}
                {row.indexed && (
                  <>
                    {' '}
                    <Chip tone="ready">indexed</Chip>
                  </>
                )}
                {row.fileKey && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className={`link link-accent no-underline hover:underline ${RING}`}
                      onClick={() => openFile(name, row.fileKey as string)}
                    >
                      open file
                    </button>
                  </>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  )
}

function FilesPane({ name, total, write }: { name: string; total: number; write: boolean }) {
  const [typed, setTyped] = useState('')
  const prefix = useSettled(typed)
  const pages = usePages()
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on a new prefix only
  useEffect(() => pages.reset(), [prefix])
  const list = useSiteFiles(name, {
    prefix,
    limit: DATA_PAGE,
    ...(pages.cursor ? { cursor: pages.cursor } : {}),
  })
  const [deleting, setDeleting] = useState<string | null>(null)
  const actions = useSiteDataActions(name)
  const items = list.data?.items ?? []

  return (
    <div className="grid content-start gap-2.5">
      <div className="flex items-center gap-2">
        <input
          className={`input input-sm h-7 min-h-7 w-56 text-[12.5px] ${RING}`}
          placeholder="Key starts with…"
          aria-label="Prefix"
          value={typed}
          onChange={e => setTyped(e.target.value)}
        />
      </div>
      {list.isError ? (
        <p className="text-[13px] text-error" role="alert">
          {errorMessage(list.error)}
        </p>
      ) : list.isPending ? (
        <span
          className="loading loading-spinner loading-sm text-muted"
          role="status"
          aria-label="Loading"
        />
      ) : items.length === 0 ? (
        <p className="text-[13px] text-muted">
          {prefix ? `No files under ${prefix}.` : 'No files.'}
        </p>
      ) : (
        <table className={TABLE}>
          <thead>
            <tr>
              <th className={TH}>Key</th>
              <th className={TH}>Type</th>
              <th className={`${TH} text-right`}>Size</th>
              <th className={TH}>Updated</th>
              <th className={TH}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map(f => (
              <tr key={f.key} className="group hover:bg-[var(--surface-hover)]">
                <td className={`${TD} max-w-0 w-full`}>
                  <code className="block truncate text-xs" title={f.key}>
                    {f.key}
                  </code>
                </td>
                <td className={`${TD} text-muted`}>{fileTypeOf(f.key) || '—'}</td>
                <td className={`${TD} text-right whitespace-nowrap tabular-nums`}>
                  {formatDataBytes(f.size)}
                </td>
                <td
                  className={`${TD} whitespace-nowrap text-xs text-muted`}
                  title={fullDate(f.updated)}
                >
                  {timeAgo(f.updated)}
                </td>
                <td className={`${TD} w-px py-1 text-right whitespace-nowrap`}>
                  <button
                    type="button"
                    className={`${ROW_BTN} btn-ghost ${REVEAL}`}
                    aria-label={`Download ${f.key}`}
                    title="Download"
                    onClick={() => openFile(name, f.key)}
                  >
                    <ArrowDownTrayIcon className="size-3.5" aria-hidden />
                    Download
                  </button>
                  {write && (
                    <button
                      type="button"
                      className={`${ROW_BTN} btn-ghost text-error ${REVEAL}`}
                      onClick={() => setDeleting(f.key)}
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <PageFoot
        start={pages.page * DATA_PAGE}
        shown={items.length}
        total={prefix ? null : total}
        hasPrevious={pages.page > 0}
        next={list.data?.cursor ?? null}
        onPrevious={pages.previous}
        onNext={pages.next}
      />
      <ConfirmModal
        isOpen={deleting !== null}
        title="Delete this file?"
        message={
          <>
            <code className="text-xs">{deleting}</code> is deleted for good. A document that names
            it keeps the name.
          </>
        }
        confirmText="Delete"
        confirmButtonClass="btn-error"
        isLoading={actions.deleteFile.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return
          actions.deleteFile.mutate(deleting, { onSettled: () => setDeleting(null) })
        }}
      />
    </div>
  )
}
