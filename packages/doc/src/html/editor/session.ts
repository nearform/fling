/**
 * Suggesting in place: a click makes a block contenteditable and shows the toolbar over it, and
 * what is typed becomes a suggestion once it settles: after a pause in typing, on a toolbar action,
 * or on leaving the block. `onCommit` hears the block's (or, once its table's rows or columns
 * changed, the table's) cleaned markup, or null when it is back as published.
 *
 * Keys: Enter ends the suggestion (in a list it adds an item), Shift+Enter breaks the line, Tab and
 * Shift+Tab move between cells (Tab in the last cell adds a row), Esc ends the suggestion, ⌘K adds
 * a link. Pasted markup is cleaned; dropped content is refused.
 *
 * The page is another realm, so nothing here uses instanceof on its nodes. The editor's marks
 * (markers.ts) never reach a suggestion.
 */
import { isSafeUrl } from '../clean-rules.ts'
import { type Analysis, type Block, CELLS, suggestionFor } from './analyse.ts'
import { clean } from './clean-browser.ts'
import { isList, type ListTag, listFrom, takesLists } from './lists.ts'
import { EDITABLE, REFUSED, tip, untip } from './markers.ts'
import { ensureFrameStyle, unmarkSuggested } from './overlay.ts'
import { PRESENCE_TAG } from './presence.ts'
import { cellsOf, changeTable, escalate, settle, TABLE_OPS, type TableOp } from './tables.ts'
import { type Command, createToolbar } from './toolbar.ts'

export interface SuggestOptions {
  /** A block's (or table's) suggestion settled: its cleaned markup, or null when it is back as published. */
  onCommit(block: Block, html: string | null): void
  /** The block now being suggested on, or null on leaving it (for presence). */
  onActivate?(block: Block | null): void
  /** Asked before a block is entered (for advisory locks): false leaves it alone. */
  confirmEnter?(block: Block): boolean | Promise<boolean>
  /** Asks for a link's address; defaults to the page's prompt(). */
  promptLink?(): string | null | Promise<string | null>
  /** Hears an address a link may not go to; defaults to the page's alert(). */
  onUnsafeLink?(url: string): void
  /** How long a pause in typing settles a suggestion, in milliseconds. */
  pauseMs?: number
}

/** The class on <html> while suggesting, which the page's styles for the editor key on. */
export const SUGGESTING = 'fling-suggesting'

/** Turns on suggesting in `doc`, the page `analysis` was made of. Returns the function that stops it. */
export function startSuggesting(
  doc: Document,
  analysis: Analysis,
  options: SuggestOptions
): () => void {
  const win = doc.defaultView as Window
  const pauseMs = options.pauseMs ?? 400
  ensureFrameStyle(doc)
  doc.documentElement.classList.add(SUGGESTING)
  const markEditable = () => {
    for (const b of analysis.editable.values()) b.el.setAttribute(EDITABLE, '')
  }
  markEditable()
  for (const r of analysis.refused) {
    r.el.setAttribute(REFUSED, r.reason)
    tip(r.el, `Can't suggest here: ${r.reason}`)
  }
  const blockFor = (el: Element | null | undefined) => {
    if (!el) return undefined
    for (const b of analysis.editable.values()) if (b.el === el) return b
    return undefined
  }

  let active: Block | null = null
  let timer: number | undefined
  // each attempt to enter a block; an older one still waiting on confirmEnter gives way
  let entering = 0

  const commit = (b: Block | null = active) => {
    if (!b) return
    const { block, html } = suggestionFor(b)
    options.onCommit(block, html)
  }
  const soon = () => {
    win.clearTimeout(timer)
    timer = win.setTimeout(() => commit(), pauseMs)
  }

  const state = () => {
    const b = active as Block
    const sel = doc.getSelection()
    const at = sel?.anchorNode
    const anchor = at ? (at.nodeType === 1 ? (at as Element) : at.parentElement) : null
    return {
      lists: takesLists(b.el),
      table: !!b.table,
      columns: !!b.table && !b.table.spans,
      bullets: b.el.localName === 'ul',
      numbers: b.el.localName === 'ol',
      bold: doc.queryCommandState('bold'),
      italic: doc.queryCommandState('italic'),
      link: !!anchor?.closest('a'),
    }
  }
  const refresh = () => {
    if (active) toolbar.show(active.el.getBoundingClientRect(), state())
  }

  const deactivate = () => {
    if (!active) return
    win.clearTimeout(timer)
    const b = active
    active = null
    commit(b)
    b.el.removeAttribute('contenteditable')
    toolbar.hide()
    options.onActivate?.(null)
  }

  const caretAtEnd = (el: HTMLElement) => {
    const r = doc.createRange()
    r.selectNodeContents(el)
    r.collapse(false)
    doc.getSelection()?.removeAllRanges()
    doc.getSelection()?.addRange(r)
  }

  const open = (b: Block, caret: boolean) => {
    active = b
    b.el.contentEditable = 'true'
    b.el.focus()
    if (caret) caretAtEnd(b.el)
    refresh()
    options.onActivate?.(b)
  }

  const activate = async (b: Block, caret = false) => {
    if (active === b) return
    const attempt = ++entering
    deactivate()
    if (options.confirmEnter && !(await options.confirmEnter(b))) return
    if (attempt !== entering) return
    open(b, caret)
  }

  /** Swaps the block's element for `n` and carries on editing there. */
  const replace = (b: Block, n: HTMLElement) => {
    b.el.removeAttribute('contenteditable')
    b.el.replaceWith(n)
    b.el = n
    n.setAttribute(EDITABLE, '')
    n.contentEditable = 'true'
    n.focus()
    caretAtEnd(n)
  }

  const toList = (tag: ListTag) => {
    const b = active
    if (!b || b.el.localName === tag || !takesLists(b.el)) return
    replace(b, listFrom(b.el, tag))
    b.kind = 'outer'
    commit(b)
    refresh()
  }

  const tableOp = (op: TableOp) => {
    const b = active
    const t = b?.table
    if (!b || !t) return
    const cell = b.el.closest(CELLS) as HTMLElement
    if (t.spans && (op === 'colLeft' || op === 'colRight' || op === 'delCol')) return
    const focus = changeTable(t.el, cell, op)
    if (!focus) return
    win.clearTimeout(timer)
    active = null
    b.el.removeAttribute('contenteditable')
    escalate(analysis, t)
    markEditable()
    const next = blockFor(focus)
    commit(next ?? blockFor(cellsOf(t.el)[0]) ?? null)
    if (next) open(next, true)
    else {
      toolbar.hide()
      options.onActivate?.(null)
    }
  }

  const moveCell = (by: 1 | -1) => {
    const t = active?.table
    if (!active || !t) return
    const cells = cellsOf(t.el)
    const i = cells.indexOf(active.el)
    if (by === 1 && i === cells.length - 1) return tableOp('rowBelow')
    const next = blockFor(cells[i + by])
    if (next) void activate(next, true)
  }

  const fromHTML = (html: string) => {
    const tpl = doc.createElement('template')
    tpl.innerHTML = html
    return tpl.content.firstElementChild as HTMLElement
  }

  const revert = () => {
    const b = active
    if (!b) return
    const t = b.table
    if (t?.escalated) {
      win.clearTimeout(timer)
      active = null
      b.el.removeAttribute('contenteditable')
      toolbar.hide()
      t.el.innerHTML = t.publishedInner
      unmarkSuggested(t.el)
      settle(analysis, t)
      markEditable()
      options.onCommit(t, null)
      options.onActivate?.(null)
      return
    }
    if (b.kind === 'outer') {
      b.el.removeAttribute('contenteditable')
      const n = fromHTML(b.publishedOuter)
      b.el.replaceWith(n)
      b.el = n
      b.kind = 'inner'
      n.setAttribute(EDITABLE, '')
    } else b.el.innerHTML = b.publishedInner
    unmarkSuggested(b.el)
    deactivate()
  }

  const link = async () => {
    const sel = doc.getSelection()
    const saved = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null
    const url = await (
      options.promptLink ??
      (() => win.prompt('Link to: https://…, mailto:… or a page on this site'))
    )()
    if (!url || !active) return
    if (!isSafeUrl(url)) {
      ;(
        options.onUnsafeLink ??
        ((u: string) =>
          win.alert(`Links may go to http, https, mailto or a page on this site, not ${u}`))
      )(url)
      return
    }
    if (saved) {
      doc.getSelection()?.removeAllRanges()
      doc.getSelection()?.addRange(saved)
    }
    doc.execCommand('createLink', false, url.trim())
    commit()
    refresh()
  }

  const onCommand = (cmd: Command) => {
    if (!active) return
    if (cmd === 'done') return deactivate()
    if (cmd === 'revert') return revert()
    if (cmd === 'bullets') return toList('ul')
    if (cmd === 'numbers') return toList('ol')
    if ((TABLE_OPS as readonly string[]).includes(cmd)) return tableOp(cmd as TableOp)
    if (cmd === 'link') return void link()
    doc.execCommand(cmd)
    win.clearTimeout(timer)
    commit()
    refresh()
  }
  const toolbar = createToolbar(doc, onCommand)

  const onClick = (e: MouseEvent) => {
    const target = e.target as Element
    // the toolbar's, and the presence layer's (the lock prompt answering confirmEnter)
    if (target === toolbar.host || target.localName === PRESENCE_TAG) return
    // links don't navigate while suggesting: a click places the caret
    if (target.closest?.('a')) e.preventDefault()
    const block = blockFor(target.closest?.(`[${EDITABLE}]`))
    if (block) void activate(block)
    else {
      entering++
      deactivate()
    }
  }
  const onKey = (e: KeyboardEvent) => {
    if (!active) return
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'Escape') {
      e.preventDefault()
      deactivate()
    } else if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      void link()
    } else if (e.key === 'Tab') {
      if (!active.table) return deactivate()
      e.preventDefault()
      moveCell(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault()
      doc.execCommand('insertLineBreak')
    } else if (e.key === 'Enter' && !isList(active.el)) {
      // Enter makes a new item in a list; anywhere else it would make a new block, so it ends the suggestion
      e.preventDefault()
      deactivate()
    }
  }
  const onInput = () => {
    if (active) soon()
  }
  const onPaste = (e: ClipboardEvent) => {
    if (!active) return
    e.preventDefault()
    const data = e.clipboardData
    const html = data?.getData('text/html')
    const text = data?.getData('text/plain') ?? ''
    const safe = html ? clean(html) : text.replace(/[&<>]/g, c => `&#${c.charCodeAt(0)};`)
    doc.execCommand('insertHTML', false, safe)
    soon()
  }
  const onDrop = (e: DragEvent) => {
    if (active) e.preventDefault()
  }
  const onSelection = () => {
    if (active) refresh()
  }

  doc.execCommand('styleWithCSS', false, 'false')
  doc.addEventListener('click', onClick, true)
  doc.addEventListener('input', onInput)
  doc.addEventListener('keydown', onKey)
  doc.addEventListener('paste', onPaste)
  doc.addEventListener('drop', onDrop)
  doc.addEventListener('selectionchange', onSelection)
  win.addEventListener('scroll', refresh)

  return () => {
    entering++
    deactivate()
    doc.removeEventListener('click', onClick, true)
    doc.removeEventListener('input', onInput)
    doc.removeEventListener('keydown', onKey)
    doc.removeEventListener('paste', onPaste)
    doc.removeEventListener('drop', onDrop)
    doc.removeEventListener('selectionchange', onSelection)
    win.removeEventListener('scroll', refresh)
    toolbar.remove()
    doc.documentElement.classList.remove(SUGGESTING)
    for (const b of analysis.editable.values()) b.el.removeAttribute(EDITABLE)
    for (const r of analysis.refused) {
      r.el.removeAttribute(REFUSED)
      untip(r.el)
    }
  }
}
