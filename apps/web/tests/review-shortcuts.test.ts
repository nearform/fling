import { describe, expect, it } from 'vitest'
import {
  isCopyKey,
  isSendKey,
  isTyping,
  keyLabels,
  SHORTCUT_GROUPS,
  SHORTCUT_KEYS,
  SHORTCUTS,
  shortcutFor,
} from '../src/lib/review-shortcuts'

describe('review shortcuts', () => {
  it('maps each handled key to its action, Shift being part of the key', () => {
    for (const s of SHORTCUTS) {
      if (s.action && s.key) expect(shortcutFor({ key: s.key })).toBe(s.action)
    }
    expect(shortcutFor({ key: 'c' })).toBe('comment')
    expect(shortcutFor({ key: 'C' })).toBe('togglePins')
    expect(shortcutFor({ key: 's' })).toBe('suggest')
    expect(shortcutFor({ key: 'x' })).toBeNull()
  })

  it('leaves keys alone while Ctrl, ⌘ or Alt is held', () => {
    expect(shortcutFor({ key: 'c', metaKey: true })).toBeNull()
    expect(shortcutFor({ key: 'j', ctrlKey: true })).toBeNull()
    expect(shortcutFor({ key: 'e', altKey: true })).toBeNull()
  })

  it('gives every key one action, and every shortcut a group the help shows', () => {
    expect(new Set(SHORTCUT_KEYS).size).toBe(SHORTCUT_KEYS.length)
    for (const s of SHORTCUTS) expect(SHORTCUT_GROUPS).toContain(s.group)
  })

  it("labels the modifiers as the reader's keyboard does", () => {
    const alt = SHORTCUTS.find(s => s.keys.includes('Alt'))
    if (!alt) throw new Error('missing shortcut')
    const mod = { keys: ['Mod', 'K'], label: 'An example', group: 'Comment' as const }
    expect(keyLabels(alt, true)[0]).toBe('⌥')
    expect(keyLabels(alt, false)[0]).toBe('Alt')
    expect(keyLabels(mod, true)[0]).toBe('⌘')
    expect(keyLabels(mod, false)[0]).toBe('Ctrl')
  })

  it('knows when the reviewer is typing', () => {
    // Just enough of an element for isTyping: its own tag and attributes, and closest() up a chain.
    const el = (tag: string, attrs: Record<string, string> = {}, parent?: object): EventTarget => {
      const self = {
        tagName: tag.toUpperCase(),
        isContentEditable: attrs.contenteditable === 'true',
        getAttribute: (name: string) => attrs[name] ?? null,
        closest: (selector: string): unknown => {
          const tags = selector.split(',').map(s => s.trim())
          if (tags.includes(tag) || (attrs.contenteditable && tags.includes('[contenteditable]')))
            return self
          return (
            (parent as { closest?: (s: string) => unknown } | undefined)?.closest?.(selector) ??
            null
          )
        },
      }
      return self as unknown as EventTarget
    }
    expect(isTyping(el('textarea'))).toBe(true)
    expect(isTyping(el('input'))).toBe(true)
    expect(isTyping(el('input', { type: 'search' }))).toBe(true)
    expect(isTyping(el('input', { type: 'checkbox' }))).toBe(false)
    expect(isTyping(el('select'))).toBe(true)
    expect(isTyping(el('button'))).toBe(false)
    expect(isTyping(null)).toBe(false)
    expect(isTyping(el('span', {}, el('div', { contenteditable: 'true' })))).toBe(true)
  })

  it('sends a comment on Enter, but not with Shift or while an input method composes', () => {
    expect(isSendKey({ key: 'Enter' })).toBe(true)
    expect(isSendKey({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(isSendKey({ key: 'Enter', isComposing: true })).toBe(false)
    expect(isSendKey({ key: 'a' })).toBe(false)
  })
})

describe('isCopyKey', () => {
  it('is Ctrl+C or ⌘C, either case', () => {
    expect(isCopyKey({ key: 'c', ctrlKey: true })).toBe(true)
    expect(isCopyKey({ key: 'c', metaKey: true })).toBe(true)
    expect(isCopyKey({ key: 'C', ctrlKey: true })).toBe(true)
  })

  it('is not C alone (the comment shortcut), nor with Shift or Alt', () => {
    expect(isCopyKey({ key: 'c' })).toBe(false)
    expect(isCopyKey({ key: 'C', ctrlKey: true, shiftKey: true })).toBe(false)
    expect(isCopyKey({ key: 'c', metaKey: true, altKey: true })).toBe(false)
  })
})
