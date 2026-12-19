import { describe, expect, it } from 'vitest'
import { UpdateSiteRequestSchema } from '../src/api.ts'
import {
  describeSuggest,
  parseSuggestLevel,
  SUGGEST_GROUPS_MAX,
  SUGGEST_LABELS,
  SUGGEST_LEVELS,
  SuggestInputSchema,
  suggestProblem,
} from '../src/suggest.ts'

describe('who can suggest edits', () => {
  it('parses each level and the words people use for it', () => {
    for (const level of SUGGEST_LEVELS) expect(parseSuggestLevel(level)).toBe(level)
    expect(parseSuggestLevel('Nobody')).toBe('off')
    expect(parseSuggestLevel('specific people and teams')).toBe('people')
    expect(parseSuggestLevel('teams')).toBe('people')
    expect(parseSuggestLevel('Everyone who can open it')).toBe('everyone')
    expect(parseSuggestLevel('anyone')).toBe('everyone')
    expect(parseSuggestLevel('sometimes')).toBeNull()
  })

  it('labels every level', () => {
    for (const level of SUGGEST_LEVELS) expect(SUGGEST_LABELS[level]).toBeTruthy()
  })

  it('names people and groups only at people, where naming nobody is allowed', () => {
    expect(suggestProblem({ level: 'people' })).toBeNull()
    expect(suggestProblem({ level: 'people', emails: ['a@example.test'] })).toBeNull()
    expect(suggestProblem({ level: 'everyone' })).toBeNull()
    expect(suggestProblem({ level: 'off', emails: [] })).toBeNull()
    expect(suggestProblem({ level: 'everyone', groups: ['design'] })).toMatch(/names nobody/)
    expect(suggestProblem({ level: 'off', emails: ['a@example.test'] })).toMatch(/names nobody/)
  })

  it('takes the setting in a PATCH, normalised and within its caps', () => {
    const patch = UpdateSiteRequestSchema.parse({
      suggest: { level: 'people', emails: [' A@Example.test '], groups: [' Design '] },
    })
    expect(patch.suggest).toEqual({
      level: 'people',
      emails: ['a@example.test'],
      groups: ['design'],
    })
    expect(SuggestInputSchema.parse({ level: 'off' })).toEqual({
      level: 'off',
      emails: [],
      groups: [],
    })
    const many = Array.from({ length: SUGGEST_GROUPS_MAX + 1 }, (_, i) => `g${i}`)
    expect(SuggestInputSchema.safeParse({ level: 'people', groups: many }).success).toBe(false)
  })

  it('says who can suggest, in a sentence', () => {
    expect(describeSuggest({ level: 'off' })).toBe('Nobody can suggest edits.')
    expect(describeSuggest({ level: 'people' })).toBe(
      'Only the owners and publishers can suggest edits.'
    )
    expect(describeSuggest({ level: 'people', emails: [1, 2], groups: [1] })).toBe(
      'The owners, the publishers, 2 people and 1 group can suggest edits.'
    )
    expect(describeSuggest({ level: 'everyone' })).toMatch(/Everyone signed in/)
  })
})

import { fileForPath, pathForFile } from '../src/suggestions.ts'

describe('fileForPath and pathForFile', () => {
  it('maps pages to files as the sites router serves them', () => {
    expect(fileForPath('/')).toBe('index.html')
    expect(fileForPath('/notes/')).toBe('notes/index.html')
    expect(fileForPath('/notes/page.html')).toBe('notes/page.html')
    expect(fileForPath('/a%20b/')).toBe('a b/index.html')
    expect(fileForPath('/notes')).toBeNull()
    expect(fileForPath('/style.css')).toBeNull()
    expect(fileForPath('/notes/?x=1#y')).toBe('notes/index.html')
  })
  it('maps files back to pages', () => {
    expect(pathForFile('index.html')).toBe('/')
    expect(pathForFile('notes/index.html')).toBe('/notes/')
    expect(pathForFile('notes/page.html')).toBe('/notes/page.html')
  })
})

import { withHintsFor } from '../src/api.ts'

describe('withHintsFor', () => {
  const answer = {
    status: 'published',
    hints: [
      { code: 'paths_index_missing', message: 'a' },
      { code: 'suggestions_off', message: 'b' },
    ],
  }
  it('gives every hint to a client that reads any code', () => {
    expect(withHintsFor(answer, 'any')).toBe(answer)
  })
  it('gives an older client only the codes it knows, and no empty list', () => {
    expect(withHintsFor(answer, null).hints?.map(h => h.code)).toEqual(['paths_index_missing'])
    const only = { status: 'published', hints: [{ code: 'suggestions_off', message: 'b' }] }
    expect(withHintsFor(only, undefined)).toEqual({ status: 'published' })
  })
})
