/**
 * The page under test, as the review shell has it: the published file loaded into an iframe (another
 * realm, with its scripts run), analysed, and suggested on. Commits are collected as the shell would
 * keep them: the latest per block, and a table's suggestion replacing its cells'.
 */
import { userEvent } from 'vitest/browser'
import { cleanCore, shapeOf } from '../../src/html/clean.ts'
import { type Analysis, analyse, type Block } from '../../src/html/editor/analyse.ts'
import { type SuggestOptions, startSuggesting } from '../../src/html/editor/session.ts'
import type { Command } from '../../src/html/editor/toolbar.ts'
import { blockInFile, type Chain, type Kind } from '../../src/html/source.ts'
import index from '../fixtures/sample/index.html?raw'
import notes from '../fixtures/sample/notes/page.html?raw'

export const FILES = { index, notes }

export interface Frame {
  frame: HTMLIFrameElement
  doc: Document
  win: Window
  source: string
  $: (selector: string) => HTMLElement
}

const frames: HTMLIFrameElement[] = []

/** Loads `source` into a new iframe and waits for its scripts to run. */
export async function loadFrame(source: string): Promise<Frame> {
  const frame = document.createElement('iframe')
  frame.style.cssText = 'width: 1200px; height: 900px; border: 0'
  frame.srcdoc = source
  const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }))
  document.body.append(frame)
  frames.push(frame)
  await loaded
  const doc = frame.contentDocument as Document
  const $ = (selector: string) => {
    const el = doc.querySelector<HTMLElement>(selector)
    if (!el) throw new Error(`no ${selector}`)
    return el
  }
  return { frame, doc, win: frame.contentWindow as Window, source, $ }
}

export function removeFrames() {
  for (const f of frames.splice(0)) f.remove()
}

export interface Committed {
  key: string
  chain: Chain
  kind: Kind
  table: boolean
  html: string
}

export interface Suggesting extends Frame {
  analysis: Analysis
  /** every commit, in order, null for "back as published" */
  commits: { block: Block; html: string | null }[]
  /** the suggestions as the shell keeps them */
  pending: Map<string, Committed>
  stop: () => void
  /** clicks an element, as a person does: on the element, in the frame */
  click: (el: Element) => void
  toolbar: (cmd: Command) => HTMLButtonElement
  press: (cmd: Command) => void
  type: (text: string) => Promise<void>
  selectAll: (el: Element) => void
  selectText: (el: Element, word: string) => void
  caretAtEnd: (el: Element) => void
}

/** Loads `source`, analyses it and starts suggesting, recording what is committed. */
export async function suggesting(
  source: string,
  options: Partial<SuggestOptions> = {}
): Promise<Suggesting> {
  const f = await loadFrame(source)
  const analysis = analyse(f.doc, source)
  const commits: Suggesting['commits'] = []
  const pending = new Map<string, Committed>()
  const stop = startSuggesting(f.doc, analysis, {
    ...options,
    onCommit(block, html) {
      commits.push({ block, html })
      if (html === null) pending.delete(block.key)
      else {
        const table = block.role === 'table'
        if (table)
          for (const key of pending.keys()) if (key.startsWith(`${block.key}>`)) pending.delete(key)
        pending.set(block.key, {
          key: block.key,
          chain: block.chain,
          kind: block.kind,
          table,
          html,
        })
      }
      options.onCommit?.(block, html)
    },
  })
  const select = (range: Range) => {
    const sel = f.doc.getSelection() as Selection
    sel.removeAllRanges()
    sel.addRange(range)
  }
  const toolbar = (cmd: Command) => {
    const host = f.doc.querySelector('fling-toolbar')
    const b = host?.shadowRoot?.querySelector<HTMLButtonElement>(`[data-cmd="${cmd}"]`)
    if (!b) throw new Error(`no ${cmd} button`)
    return b
  }
  return {
    ...f,
    analysis,
    commits,
    pending,
    stop,
    click: el =>
      el.dispatchEvent(
        new (f.win as typeof window).MouseEvent('click', { bubbles: true, cancelable: true })
      ),
    toolbar,
    press: cmd => toolbar(cmd).click(),
    type: text => userEvent.keyboard(text),
    selectAll(el) {
      const r = f.doc.createRange()
      r.selectNodeContents(el)
      select(r)
    },
    selectText(el, word) {
      const walker = f.doc.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const i = (t.textContent ?? '').indexOf(word)
        if (i < 0) continue
        const r = f.doc.createRange()
        r.setStart(t, i)
        r.setEnd(t, i + word.length)
        return select(r)
      }
      throw new Error(`no "${word}"`)
    },
    caretAtEnd(el) {
      const r = f.doc.createRange()
      r.selectNodeContents(el)
      r.collapse(false)
      select(r)
    },
  }
}

/** Waits past the pause that settles a suggestion. */
export const pause = (ms = 500) => new Promise(resolve => setTimeout(resolve, ms))

/** What the server would do with a commit: clean it again, by the shape its place implies. */
export function serverClean(s: Suggesting, c: Committed): string | null {
  if (blockInFile(s.source, c.chain, c.kind) === null) return null
  return cleanCore(c.html, shapeOf(c))
}

/** The editor's own marks, which must never reach a suggestion. */
export const EDITOR_MARKS = /data-fling|contenteditable|title=/
