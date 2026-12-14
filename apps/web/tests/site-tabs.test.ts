import { describe, expect, it } from 'vitest'
import { dataTabShown } from '../src/lib/site-data'
import { siteTabOf, siteTabParam, siteTabsFor } from '../src/lib/site-tabs'

const everything = { access: true, server: true, data: true, settings: true }

describe('the site page’s tabs', () => {
  it('opens on Access when the address names no tab', () => {
    const tabs = siteTabsFor(everything)
    expect(siteTabOf(null, tabs)).toBe('access')
  })

  it('opens the tab ?tab= names when the viewer has it', () => {
    const tabs = siteTabsFor(everything)
    for (const tab of tabs) expect(siteTabOf(tab, tabs)).toBe(tab)
  })

  it('falls back to Access for a tab that does not exist', () => {
    expect(siteTabOf('nonsense', siteTabsFor(everything))).toBe('access')
    expect(siteTabOf('', siteTabsFor(everything))).toBe('access')
  })

  it('leaves out Server when the site has no server, secrets or a publish waiting for them', () => {
    const tabs = siteTabsFor({ ...everything, server: false })
    expect(tabs).not.toContain('server')
    expect(siteTabOf('server', tabs)).toBe('access')
  })

  it('offers Server when the site has one', () => {
    expect(siteTabsFor(everything)).toContain('server')
  })

  it('leaves out Settings for a publisher', () => {
    const tabs = siteTabsFor({ ...everything, settings: false })
    expect(tabs).not.toContain('settings')
    expect(siteTabOf('settings', tabs)).toBe('access')
  })

  it('opens on Versions when there is nothing in Access', () => {
    const tabs = siteTabsFor({ access: false, server: false, data: false, settings: true })
    expect(tabs).not.toContain('access')
    expect(siteTabOf(null, tabs)).toBe('versions')
    expect(siteTabOf('access', tabs)).toBe('versions')
  })

  it('keeps the first tab out of the address, and names every other', () => {
    const tabs = siteTabsFor(everything)
    expect(siteTabParam('access', tabs)).toBeNull()
    expect(siteTabParam('server', tabs)).toBe('server')
    const noAccess = siteTabsFor({ ...everything, access: false })
    expect(siteTabParam('versions', noAccess)).toBeNull()
  })
})

describe('the Data tab', () => {
  const on = { capabilities: { siteData: true, siteFiles: true } } as never
  const off = { capabilities: {} } as never

  it('sits between Server and Settings', () => {
    const tabs = siteTabsFor(everything)
    expect(tabs.indexOf('data')).toBe(tabs.indexOf('server') + 1)
    expect(tabs.indexOf('settings')).toBe(tabs.indexOf('data') + 1)
    expect(siteTabOf('data', tabs)).toBe('data')
  })

  it('is offered to an owner, who may change the data', () => {
    expect(dataTabShown({ siteData: { write: true } }, on)).toBe(true)
  })

  it('is offered to an admin, who reads the data even when they may not change it', () => {
    expect(dataTabShown({ siteData: { write: false } }, on)).toBe(true)
  })

  it('is not offered to a publisher who is not an owner: the site says nothing of its data', () => {
    expect(dataTabShown({}, on)).toBe(false)
    const tabs = siteTabsFor({ ...everything, data: false })
    expect(tabs).not.toContain('data')
    expect(siteTabOf('data', tabs)).toBe('access')
  })

  it('is not offered where the instance keeps neither site data nor site files', () => {
    expect(dataTabShown({ siteData: { write: true } }, off)).toBe(false)
    expect(dataTabShown({ siteData: { write: true } }, null)).toBe(false)
    const filesOnly = { capabilities: { siteFiles: true } } as never
    expect(dataTabShown({ siteData: { write: true } }, filesOnly)).toBe(true)
  })
})
