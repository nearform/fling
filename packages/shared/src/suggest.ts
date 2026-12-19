// Who can suggest edits to a site: the second question in its Access section, under "Who can open
// this site". Suggested edits change the text, lists and tables of an html site's pages on the
// review page, and reach the site only when its owners or publishers take them in with a publish
// (the `suggestEdits` capability). The contract every client shares (the API's `suggest`, `fling
// suggestions`, `fling_set_suggestions`, the web's Access section): the levels, their labels, the
// input and how the API reports it, and the words the CLI and both MCP servers use.
// Browser-safe (zod only).
//
//   off       Nobody (the default): nobody suggests, owners and publishers included
//   people    Specific people and teams: the addresses and groups named, plus the owners and
//             publishers (naming nobody leaves the owners and publishers alone)
//   everyone  Everyone who can open it: everyone signed in who can open the site
//
// Suggesting needs sign-in and guests never suggest, so on a public site `everyone` means everyone
// signed in. A Path has no setting of its own: its pages take the site's. Only owners and
// publishers take suggestions in.

import { z } from 'zod'
import { AudienceEmailSchema, AudienceGroupSchema } from './audience.ts'
import { EmailInputSchema } from './text.ts'

export const SUGGEST_LEVELS = ['off', 'people', 'everyone'] as const
export const SuggestLevelSchema = z.enum(SUGGEST_LEVELS)
export type SuggestLevel = z.infer<typeof SuggestLevelSchema>

/** The most addresses the setting names. */
export const SUGGEST_EMAILS_MAX = 100
/** The most groups the setting names. */
export const SUGGEST_GROUPS_MAX = 10

/** A level's label, as the Access section offers it. */
export const SUGGEST_LABELS: Record<SuggestLevel, string> = {
  off: 'Nobody',
  people: 'Specific people and teams',
  everyone: 'Everyone who can open it',
}

/** A level's one-line description. */
export function suggestDescription(level: SuggestLevel): string {
  switch (level) {
    case 'off':
      return 'Nobody can suggest edits.'
    case 'people':
      return 'The owners, the publishers and the people and teams you name can suggest edits.'
    case 'everyone':
      return 'Everyone signed in who can open it can suggest edits.'
  }
}

/**
 * PATCH /api/sites/:name { suggest }: the whole new setting. `people` names addresses and groups
 * (by slug; none leaves the owners and publishers alone); `off` and `everyone` name nobody
 * (`suggestProblem`). Each address must be a member of the instance, each group must exist.
 */
export const SuggestInputSchema = z.object({
  level: SuggestLevelSchema,
  emails: z
    .array(EmailInputSchema)
    .max(SUGGEST_EMAILS_MAX, `Suggesting names at most ${SUGGEST_EMAILS_MAX} addresses`)
    .default([]),
  groups: z
    .array(z.string().trim().toLowerCase().min(1).max(100))
    .max(SUGGEST_GROUPS_MAX, `Suggesting names at most ${SUGGEST_GROUPS_MAX} groups`)
    .default([]),
})
export type SuggestInput = z.input<typeof SuggestInputSchema>

/** The setting as the API reports it to the site's owners and publishers: groups by slug. */
export const SuggestSettingSchema = z.object({
  level: SuggestLevelSchema,
  emails: z.array(AudienceEmailSchema).default([]),
  groups: z.array(AudienceGroupSchema).default([]),
})
export type SuggestSetting = z.infer<typeof SuggestSettingSchema>

/** Why `input` can't be the setting (a 400's message), or null: only `people` names anyone. */
export function suggestProblem(input: SuggestInput): string | null {
  const named = (input.emails?.length ?? 0) + (input.groups?.length ?? 0)
  if (input.level === 'people' || named === 0) return null
  return `Suggesting "${input.level}" names nobody: leave out \`emails\` and \`groups\``
}

/** `off`, `nobody`, `none`, `people`, `teams`, `everyone`, `all` → the level, or null. */
export function parseSuggestLevel(value: string): SuggestLevel | null {
  const v = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  const aliases: Record<string, SuggestLevel> = {
    nobody: 'off',
    none: 'off',
    person: 'people',
    specific: 'people',
    specific_people: 'people',
    specific_people_and_teams: 'people',
    teams: 'people',
    team: 'people',
    groups: 'people',
    group: 'people',
    emails: 'people',
    all: 'everyone',
    anyone: 'everyone',
    everyone_who_can_open_it: 'everyone',
  }
  return (SUGGEST_LEVELS as readonly string[]).includes(v)
    ? (v as SuggestLevel)
    : (aliases[v] ?? null)
}

/**
 * Who can suggest edits, in a sentence, for the CLI and both MCP servers: `Nobody can suggest
 * edits.`, `The owners, the publishers, 2 people and 1 group can suggest edits.`, …
 */
export function describeSuggest(setting: {
  level: SuggestLevel
  emails?: readonly unknown[]
  groups?: readonly unknown[]
}): string {
  if (setting.level !== 'people') return suggestDescription(setting.level)
  const people = setting.emails?.length ?? 0
  const groups = setting.groups?.length ?? 0
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const named = [
    people ? count(people, 'person', 'people') : '',
    groups ? count(groups, 'group', 'groups') : '',
  ].filter(Boolean)
  return named.length
    ? `The owners, the publishers, ${named.join(' and ')} can suggest edits.`
    : 'Only the owners and publishers can suggest edits.'
}
