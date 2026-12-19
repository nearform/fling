import { afterEach, describe, expect, it, vi } from 'vitest'
import { EDITABLE, REFUSED } from '../../src/html/editor/markers.ts'
import { SUGGESTING } from '../../src/html/editor/session.ts'
import { EDITOR_MARKS, FILES, pause, removeFrames, serverClean, suggesting } from './harness.ts'

afterEach(removeFrames)

const PARA = '#ask > p:nth-of-type(2)'
const CARD = '#ask .card:nth-child(3) p'

describe('suggesting on text', () => {
  it('replaces a block’s text with what is typed, committed on Enter', async () => {
    const s = await suggesting(FILES.index)
    const p = s.$(PARA)
    s.click(p)
    expect(p.contentEditable).toBe('true')
    s.selectAll(p)
    await s.type('Fling hosts the result, with comments and versions.')
    await s.type('{Enter}')
    expect(p.hasAttribute('contenteditable')).toBe(false)
    expect(p.textContent).toBe('Fling hosts the result, with comments and versions.')
    const last = s.commits.at(-1)
    expect(last?.block.el).toBe(p)
    expect(last?.html).toBe('Fling hosts the result, with comments and versions.')
  })

  it('commits after a pause in typing, without leaving the block', async () => {
    const s = await suggesting(FILES.notes)
    const h1 = s.$('h1')
    s.click(h1)
    s.caretAtEnd(h1)
    await s.type(', edited')
    expect(s.commits).toHaveLength(0)
    await pause()
    expect(s.commits.at(-1)?.html).toBe('Review notes from the December session, edited')
    expect(h1.contentEditable).toBe('true')
  })

  it('makes bold and a link with the toolbar, asking for the address', async () => {
    const promptLink = vi.fn(async () => 'https://example.com/spec')
    const s = await suggesting(FILES.index, { promptLink })
    const p = s.$(PARA)
    s.click(p)
    s.selectAll(p)
    await s.type('Fling hosts the result, with comments and versions.')
    s.selectText(p, 'Fling')
    s.press('bold')
    s.selectText(p, 'versions')
    s.press('link')
    await vi.waitFor(() => expect(p.querySelector('a')).not.toBeNull())
    s.press('done')
    expect(promptLink).toHaveBeenCalledOnce()
    const html = s.commits.at(-1)?.html ?? ''
    expect(html).toMatch(/<b>Fling<\/b>/)
    expect(html).toMatch(/<a href="https:\/\/example.com\/spec">versions<\/a>/)
  })

  it('refuses a link to an unsafe address, and ⌘K asks too', async () => {
    const onUnsafeLink = vi.fn()
    const s = await suggesting(FILES.notes, {
      promptLink: () => 'javascript:alert(1)',
      onUnsafeLink,
    })
    const p = s.$('main > p:nth-of-type(2)')
    s.click(p)
    s.selectText(p, 'Edits')
    await s.type('{Control>}k{/Control}')
    await vi.waitFor(() => expect(onUnsafeLink).toHaveBeenCalledWith('javascript:alert(1)'))
    expect(p.querySelector('a')).toBeNull()
  })

  it('cleans what is pasted: no media, scripts, handlers or script links', async () => {
    const s = await suggesting(FILES.index)
    const p = s.$('#ask .card:nth-child(2) p')
    s.click(p)
    s.selectAll(p)
    const data = new (s.win as typeof window).DataTransfer()
    data.setData(
      'text/html',
      'Pasted <img src=x onerror="alert(1)"><script>alert(2)</script><b onclick="x()">safely</b> <a href="javascript:alert(3)">here</a>'
    )
    p.dispatchEvent(
      new (s.win as typeof window).ClipboardEvent('paste', {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      })
    )
    await s.type('{Enter}')
    const html = s.commits.at(-1)?.html ?? ''
    expect(html).toMatch(/^Pasted <b>safely<\/b> <a>here<\/a>/)
    expect(html).not.toMatch(/img|script|onerror|onclick|javascript/i)
    expect(p.querySelector('img, script, [onclick]')).toBeNull()
  })

  it('pastes plain text as text', async () => {
    const s = await suggesting(FILES.notes)
    const h1 = s.$('h1')
    s.click(h1)
    s.selectAll(h1)
    const data = new (s.win as typeof window).DataTransfer()
    data.setData('text/plain', '<b>not bold</b> & more')
    h1.dispatchEvent(
      new (s.win as typeof window).ClipboardEvent('paste', {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      })
    )
    s.press('done')
    expect(s.commits.at(-1)?.html).toBe('&lt;b&gt;not bold&lt;/b&gt; &amp; more')
  })

  it("adds italic and keeps the block's own <code>", async () => {
    const s = await suggesting(FILES.index)
    const p = s.$(CARD)
    const before = p.innerHTML
    s.click(p)
    s.selectText(p, 'outside')
    s.press('italic')
    s.press('done')
    const html = s.commits.at(-1)?.html ?? ''
    expect(html).toContain('<code>.docx</code>')
    expect(html).toMatch(/<i>outside<\/i>/)
    expect(p.innerHTML).not.toBe(before)
  })

  it('reverts a block to as published, and reports no suggestion', async () => {
    const s = await suggesting(FILES.index)
    const p = s.$(CARD)
    const before = p.innerHTML
    s.click(p)
    s.selectText(p, 'outside')
    s.press('italic')
    s.press('done')
    expect(s.pending.size).toBe(1)
    s.click(p)
    s.press('revert')
    expect(p.innerHTML).toBe(before)
    expect(s.commits.at(-1)).toEqual({ block: expect.objectContaining({ el: p }), html: null })
    expect(s.pending.size).toBe(0)
    expect(p.hasAttribute('contenteditable')).toBe(false)
  })

  it('reports no suggestion when the text is typed back as it was', async () => {
    const s = await suggesting(FILES.notes)
    const h1 = s.$('h1')
    const text = h1.textContent ?? ''
    s.click(h1)
    s.selectAll(h1)
    await s.type('Something else')
    s.selectAll(h1)
    await s.type(text)
    await s.type('{Escape}')
    expect(s.commits.at(-1)?.html).toBeNull()
  })

  it('breaks the line on Shift+Enter, and ends the suggestion on Esc', async () => {
    const s = await suggesting(FILES.notes)
    const h1 = s.$('h1')
    s.click(h1)
    s.caretAtEnd(h1)
    await s.type('{Shift>}{Enter}{/Shift}')
    await s.type('second line')
    await s.type('{Escape}')
    expect(h1.hasAttribute('contenteditable')).toBe(false)
    expect(s.commits.at(-1)?.html).toMatch(/session<br>second line$/)
  })

  it('commits on leaving one block for another', async () => {
    const s = await suggesting(FILES.notes)
    const h1 = s.$('h1')
    s.click(h1)
    s.caretAtEnd(h1)
    await s.type('!')
    s.click(s.$('.byline'))
    expect(s.commits.at(-1)?.block.el).toBe(h1)
    expect(s.$('.byline').contentEditable).toBe('true')
  })

  it('does not follow links while suggesting', async () => {
    const s = await suggesting(FILES.notes)
    const a = s.$('main > p:last-of-type a')
    const click = new (s.win as typeof window).MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    })
    a.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    expect(s.$('main > p:last-of-type').contentEditable).toBe('true')
  })
})

describe('lists', () => {
  it('takes a list as one block, where Enter adds an item', async () => {
    const s = await suggesting(FILES.notes)
    const ul = s.$('main ul')
    const third = s.$('main ul li:nth-child(3)')
    s.click(third)
    expect(ul.contentEditable).toBe('true')
    s.selectText(third, 'so a doc can leave Fling.')
    await s.type('and later Slides.')
    await s.type('{Enter}')
    await s.type('A fourth item, added in the browser.')
    s.press('done')
    expect(ul.querySelectorAll('li')).toHaveLength(4)
    const html = s.commits.at(-1)?.html ?? ''
    expect(html).toContain('<li>Export to Google Docs and Word, and later Slides.</li>')
    expect(html).toContain('<li>A fourth item, added in the browser.</li>')
    expect(s.commits.at(-1)?.block.kind).toBe('inner')
  })

  it('turns a paragraph into a numbered list, replacing the whole element', async () => {
    const s = await suggesting(FILES.notes)
    const p = s.$('main > p:nth-of-type(2)')
    s.click(p)
    s.press('numbers')
    s.press('done')
    expect(s.doc.querySelectorAll('main > ol > li')).toHaveLength(1)
    const last = s.commits.at(-1)
    expect(last?.block.kind).toBe('outer')
    expect(last?.html).toMatch(
      /^<ol><li>This page lives at <code>notes\/page.html<\/code>\..*<\/li><\/ol>$/
    )
    expect(last?.block.chain).toEqual([
      ['main', 1],
      ['p', 2],
    ])
  })

  it('switches a list between bullets and numbers, and back is no suggestion', async () => {
    const s = await suggesting(FILES.notes)
    s.click(s.$('main ul li'))
    s.press('numbers')
    expect(s.commits.at(-1)?.html).toMatch(/^<ol>\s*<li>Comments on a passage/)
    expect(s.toolbar('numbers').getAttribute('aria-pressed')).toBe('true')
    s.press('bullets')
    expect(s.commits.at(-1)?.html).toBeNull()
  })

  it('puts a paragraph made a list back on Revert', async () => {
    const s = await suggesting(FILES.notes)
    const p = s.$('main > p:nth-of-type(2)')
    const before = p.outerHTML
    s.click(p)
    s.press('bullets')
    s.press('revert')
    const back = s.$('main > p:nth-of-type(2)')
    expect(back.outerHTML.replace(` ${EDITABLE}=""`, '')).toBe(
      before.replace(` ${EDITABLE}=""`, '')
    )
    expect(s.commits.at(-1)?.html).toBeNull()
    expect(s.doc.querySelector('main > ul + h2 + table')).not.toBeNull()
    expect(s.doc.querySelectorAll('main > ul')).toHaveLength(1)
  })

  it('offers no lists in a cell', async () => {
    const s = await suggesting(FILES.notes)
    s.click(s.$('tbody td'))
    expect((s.toolbar('bullets').parentElement as HTMLElement).hidden).toBe(true)
    expect((s.toolbar('rowBelow').parentElement as HTMLElement).hidden).toBe(false)
  })
})

describe('tables', () => {
  const FEB = 'tbody tr:nth-child(2) td:nth-child(3)'

  it('escalates to the table on a new row or column, keeping earlier cell suggestions in it', async () => {
    const s = await suggesting(FILES.notes)
    const feb = s.$(FEB)
    s.click(feb)
    s.selectAll(feb)
    await s.type('March')
    await s.type('{Enter}')
    expect(s.pending.get('main:1>table:1>tbody:1>tr:2>td:3')?.html).toBe('March')

    s.click(s.$(FEB))
    s.press('rowBelow')
    await s.type('Who signs off the security rules?')
    await s.type('{Tab}')
    await s.type('Product')
    s.press('done')

    s.click(s.$('thead th:nth-child(3)'))
    s.press('colRight')
    await s.type('Notes')
    s.press('done')

    const t = s.doc.querySelector('table') as HTMLTableElement
    expect(t.rows).toHaveLength(5)
    expect(t.rows[0].cells).toHaveLength(4)
    expect(t.rows[3].cells[0].textContent).toBe('Who signs off the security rules?')
    expect(t.rows[3].cells[1].textContent).toBe('Product')
    expect(t.rows[2].cells[2].textContent).toBe('March')
    expect(t.rows[0].cells[3].textContent).toBe('Notes')
    expect(t.rows[0].cells[3].localName).toBe('th')

    // one suggestion, the table's, holding its cells' suggestions
    expect([...s.pending.keys()]).toEqual(['main:1>table:1'])
    const table = s.pending.get('main:1>table:1')
    expect(table?.table).toBe(true)
    expect(table?.kind).toBe('inner')
    expect(table?.html).toMatch(/<td>March<\/td>/)
    expect(table?.html).toMatch(/<td>Who signs off the security rules\?<\/td><td>Product<\/td>/)
    expect(table?.html).toMatch(/<th>Notes<\/th>/)
    expect(table?.html).not.toMatch(EDITOR_MARKS)
    expect(serverClean(s, table as NonNullable<typeof table>)).toBe(table?.html)
  })

  it('adds a row on Tab in the last cell', async () => {
    const s = await suggesting(FILES.notes)
    const last = s.$('tbody tr:last-child td:last-child')
    s.click(last)
    s.caretAtEnd(last)
    await s.type('{Tab}')
    await s.type('New')
    s.press('done')
    const t = s.doc.querySelector('table') as HTMLTableElement
    expect(t.rows).toHaveLength(5)
    expect(t.rows[4].cells[0].textContent).toBe('New')
    expect(s.pending.get('main:1>table:1')?.html).toMatch(
      /<tr><td>New<\/td><td><\/td><td><\/td><\/tr>\s*<\/tbody>\s*$/
    )
  })

  it('moves back a cell on Shift+Tab', async () => {
    const s = await suggesting(FILES.notes)
    s.click(s.$('tbody tr td:nth-child(2)'))
    await s.type('{Shift>}{Tab}{/Shift}')
    expect(s.$('tbody tr td:nth-child(1)').contentEditable).toBe('true')
  })

  it("copies the neighbours' tag, class and scope into a new row or column, with no text", async () => {
    const source =
      '<!doctype html><body><table><thead><tr><th scope="col" class="h">A</th><th scope="col">B</th></tr></thead><tbody><tr><th scope="row" class="r">1</th><td class="n">x</td></tr></tbody></table></body>'
    const s = await suggesting(source)
    s.click(s.$('tbody td'))
    s.press('rowBelow')
    s.click(s.$('thead th'))
    s.press('colLeft')
    s.press('done')
    expect(s.pending.get('table:1')?.html).toBe(
      '<thead><tr><th scope="col" class="h"></th><th scope="col" class="h">A</th><th scope="col">B</th></tr></thead><tbody><tr><th scope="row" class="r"></th><th scope="row" class="r">1</th><td class="n">x</td></tr><tr><th scope="row" class="r"></th><th scope="row" class="r"></th><td class="n"></td></tr></tbody>'
    )
  })

  it('deletes rows and columns, but keeps one body row and one column', async () => {
    const source =
      '<!doctype html><body><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></body>'
    const s = await suggesting(source)
    s.click(s.$('td'))
    s.press('delRow')
    expect(s.doc.querySelectorAll('tr')).toHaveLength(1)
    s.press('delCol')
    expect(s.doc.querySelectorAll('td')).toHaveLength(1)
    s.press('delCol')
    expect(s.doc.querySelectorAll('td')).toHaveLength(1)
    s.press('done')
    expect(s.pending.get('table:1')?.html).toBe('<tbody><tr><td>b</td></tr></tbody>')
  })

  it('takes rows only in a table with merged cells', async () => {
    const source =
      '<!doctype html><body><table><tbody><tr><td colspan="2">wide</td></tr><tr><td>a</td><td>b</td></tr></tbody></table></body>'
    const s = await suggesting(source)
    s.click(s.$('tr:nth-child(2) td'))
    for (const cmd of ['colLeft', 'colRight', 'delCol'] as const)
      expect(s.toolbar(cmd).disabled).toBe(true)
    expect(s.toolbar('rowBelow').disabled).toBe(false)
    s.toolbar('colRight').click()
    expect(s.doc.querySelectorAll('tr:nth-child(2) td')).toHaveLength(2)
    expect(s.commits).toHaveLength(0)
    s.press('rowBelow')
    expect(s.doc.querySelectorAll('tr')).toHaveLength(3)
  })

  it('reverts an escalated table to as published, its cells blocks of their own again', async () => {
    const s = await suggesting(FILES.notes)
    const before = s.$('table').innerHTML
    s.click(s.$(FEB))
    s.press('rowBelow')
    await s.type('x')
    s.press('revert')
    expect(s.$('table').innerHTML.replaceAll(` ${EDITABLE}=""`, '')).toBe(
      before.replaceAll(` ${EDITABLE}=""`, '')
    )
    expect(s.commits.at(-1)?.html).toBeNull()
    expect(s.commits.at(-1)?.block.role).toBe('table')
    expect(s.pending.size).toBe(0)
    expect(s.analysis.editable.has('main:1>table:1>tbody:1>tr:2>td:3')).toBe(true)
    s.click(s.$(FEB))
    s.selectAll(s.$(FEB))
    await s.type('March{Enter}')
    expect([...s.pending.keys()]).toEqual(['main:1>table:1>tbody:1>tr:2>td:3'])
  })
})

describe('the session', () => {
  it('marks blocks and refusals while on, and leaves the page clean when stopped', async () => {
    const s = await suggesting(FILES.index)
    expect(s.doc.documentElement.classList.contains(SUGGESTING)).toBe(true)
    const built = s.$('#built-by-script p')
    expect(built.getAttribute(REFUSED)).toBe('not in the file: built by script')
    expect(built.title).toMatch(/built by script/)
    s.click(s.$(PARA))
    s.stop()
    expect(
      s.doc.querySelector(`[${EDITABLE}], [${REFUSED}], [contenteditable], fling-toolbar`)
    ).toBeNull()
    expect(built.hasAttribute('title')).toBe(false)
    expect(s.doc.documentElement.classList.contains(SUGGESTING)).toBe(false)
  })

  it('tells who is where, and asks before entering a block', async () => {
    const onActivate = vi.fn()
    let allow = false
    const confirmEnter = vi.fn(async () => allow)
    const s = await suggesting(FILES.notes, { onActivate, confirmEnter })
    const h1 = s.$('h1')
    s.click(h1)
    await vi.waitFor(() => expect(confirmEnter).toHaveBeenCalledOnce())
    expect(h1.hasAttribute('contenteditable')).toBe(false)
    allow = true
    s.click(h1)
    await vi.waitFor(() => expect(h1.contentEditable).toBe('true'))
    expect(onActivate).toHaveBeenLastCalledWith(expect.objectContaining({ el: h1 }))
    s.click(s.doc.body)
    expect(onActivate).toHaveBeenLastCalledWith(null)
  })

  it('keeps the toolbar out of <body>, so no chain shifts', async () => {
    const s = await suggesting(FILES.notes)
    s.click(s.$('h1'))
    const host = s.doc.querySelector('fling-toolbar') as HTMLElement
    expect(host.parentElement).toBe(s.doc.documentElement)
    expect(host.style.display).toBe('block')
    expect(
      host.shadowRoot?.querySelector('[data-cmd="clear"], [data-cmd="removeFormat"]')
    ).toBeNull()
  })

  it('commits markup the server takes as it is, with none of the editor marks', async () => {
    const s = await suggesting(FILES.index, { promptLink: () => '/notes/page.html' })
    for (const selector of [PARA, CARD, '#ask .card h3']) {
      const el = s.$(selector)
      s.click(el)
      s.selectText(el, (el.textContent ?? '').trim().split(' ')[0])
      s.press('bold')
      s.press('link')
      await vi.waitFor(() => expect(el.querySelector('a[href="/notes/page.html"]')).not.toBeNull())
      s.press('done')
    }
    expect(s.pending.size).toBe(3)
    for (const c of s.pending.values()) {
      expect(c.html).not.toMatch(EDITOR_MARKS)
      expect(serverClean(s, c)).toBe(c.html)
    }
  })
})
