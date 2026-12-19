// Forms (the `forms` capability): a site's deploy can carry a forms config (`fling.forms.json` at the
// root of the folder, sent as `DeployRequest.forms` and never served), and reviewers answer its
// forms on the review page. A **form** is a JSON Schema (draft 2020-12) with an optional UI schema
// for the web's renderer; a **response** is a comment carrying JSON valid against it
// (`Comment.response`). Browser-safe: zod and @cfworker/json-schema, which validates without eval,
// so the API on every platform, the CLI and the web agree on what is valid.
//
// - `title` names the feature wherever this site's forms appear (e.g. "Labels", "Evals").
// - `kind: "page"`: one response per reviewer per page, which they change by answering again.
//   `kind: "comment"`: a comment type in the composer; each response is a new thread, pinned.
// - `paths` are globs over the review path (`formsForPath`): `*` within a segment, `**` across
//   them, `?` one character; one starting with `!` excludes. No `paths`: every page.
// - `visibility: "own"`: reviewers see only their own responses; owners and admins see all.
// - The root schema is `type: "object"`; `$ref`s are local only (no remote schemas are fetched).
//
// A schema runs on the API with every response, so its cost is bounded when it is deployed
// (`checkFormSchema`): its size and nesting, its `$ref` expansion (no cycles), and each `pattern`
// and `patternProperties` regular expression (short, and no nested repeats, by safe-regex2). A
// stored schema that fails those checks takes no responses (`validateResponse`). Globs are matched
// in time linear in the path (`globMatches`), never as regular expressions.

import { Validator } from '@cfworker/json-schema'
import safeRegex from 'safe-regex2'
import { z } from 'zod'
import { COMMENT_MAX_CHARS, FormIdSchema, jsonBytes, normalizeCommentPath } from './comments.ts'
import { JSON_SCHEMA_2020_12, METASCHEMA_2020_12 } from './json-schema-meta.ts'

/** Characters in the config's title. */
export const FORMS_TITLE_MAX = 40
/** Characters in a form's title. */
export const FORM_TITLE_MAX = 80
/** Forms one config may hold. */
export const FORMS_MAX = 20
/** The most a forms config may weigh, as JSON (UTF-8 bytes). */
export const FORMS_CONFIG_MAX_BYTES = 64 * 1024
/** Globs one form may list, and characters in one. */
export const FORM_PATHS_MAX = 50
export const FORM_GLOB_MAX = 200
/** Characters in one `pattern` (or `patternProperties` key) of a form's schema. */
export const FORM_PATTERN_MAX = 200
/**
 * How costly one pattern may be: its open-ended repeats (`*`, `+`, `{2,}`), plus one when it is
 * not anchored with `^` (it is tried from every position). A backtracking match can cost the text's
 * length to this power, so 2 keeps a 2048-character text to a few million steps.
 */
export const FORM_PATTERN_DEGREE_MAX = 2
/**
 * Characters in each string (and object key) of a response to a form whose schema has a pattern:
 * with FORM_PATTERN_DEGREE_MAX, each pattern then costs at most about 2048² / 2 steps per string,
 * where the 16 KB response limit alone would allow a single string 64 times that.
 */
export const FORM_PATTERN_TEXT_MAX = 2048
/** How deep a forms config's JSON may nest (a form's schema, a little less). */
export const FORMS_CONFIG_DEPTH_MAX = 64
/** Schema nodes a form's schema may expand to with its `$ref`s followed (its evaluation cost). */
export const FORM_SCHEMA_EXPANSION_MAX = 5000
/** `$ref`s one chain may follow before reaching a schema without one. */
export const FORM_REF_DEPTH_MAX = 32
/** The forms config's file name, at the root of a deployed folder. */
export const FORMS_FILE = 'fling.forms.json'

export const FormKindSchema = z.enum(['page', 'comment'])
export type FormKind = z.infer<typeof FormKindSchema>

export const FormVisibilitySchema = z.enum(['everyone', 'own'])
export type FormVisibility = z.infer<typeof FormVisibilitySchema>

/** A JSON Schema or UI schema object, as written. */
export type JsonObject = Record<string, unknown>

/** Why a glob is refused, or null when it will do. */
function globProblem(glob: string): string | null {
  const body = glob.startsWith('!') ? glob.slice(1) : glob
  if (body === '') return 'is empty'
  if (/\s/.test(body)) return 'has whitespace'
  if (body.includes('!')) return 'may only start with `!`'
  if (body.split('/').some(s => s === '.' || s === '..')) return 'has `.` or `..` segments'
  return null
}

const GlobSchema = z
  .string()
  .max(FORM_GLOB_MAX)
  .superRefine((glob, ctx) => {
    const problem = globProblem(glob)
    if (problem) ctx.addIssue({ code: 'custom', message: `"${glob}" ${problem}` })
  })

const formShape = {
  id: FormIdSchema,
  title: z.string().trim().min(1).max(FORM_TITLE_MAX),
  kind: FormKindSchema.default('page'),
  paths: z.array(GlobSchema).max(FORM_PATHS_MAX).optional(),
  visibility: FormVisibilitySchema.default('everyone'),
  schema: z.record(z.string(), z.unknown()),
  uiSchema: z.record(z.string(), z.unknown()).optional(),
}

/** A form as a deploy sends it: its schema passes `checkFormSchema`. */
export const FormDefinitionSchema = z.object(formShape).superRefine((form, ctx) => {
  for (const problem of checkFormSchema(form.schema)) {
    ctx.addIssue({ code: 'custom', message: problem, path: ['schema'] })
  }
})
export type FormDefinition = z.infer<typeof FormDefinitionSchema>

const formsConfigShape = {
  title: z.string().trim().min(1).max(FORMS_TITLE_MAX),
  forms: z.array(FormDefinitionSchema).min(1).max(FORMS_MAX),
}

const FormsConfigObjectSchema = z.object(formsConfigShape).superRefine((config, ctx) => {
  const seen = new Set<string>()
  config.forms.forEach((form, i) => {
    if (seen.has(form.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `"${form.id}" is used twice`,
        path: ['forms', i, 'id'],
      })
    }
    seen.add(form.id)
  })
})

/**
 * The forms config: `fling.forms.json`, `DeployRequest.forms`. Its size and nesting are checked
 * before anything else, so no schema is walked in a config over the limits.
 */
export const FormsConfigSchema = z
  .unknown()
  .superRefine((config, ctx) => {
    const problem = weightProblem(config, FORMS_CONFIG_DEPTH_MAX, 'A forms config')
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })
  .pipe(FormsConfigObjectSchema)
export type FormsConfig = z.infer<typeof FormsConfigSchema>
/** A forms config as written, before defaults (`kind`, `visibility`) are filled in. */
export type FormsConfigInput = z.input<typeof FormsConfigObjectSchema>

/**
 * A forms config as stored with a version, read back: the same shape, without checking the
 * schemas again (one stored before a check existed still reads; `validateResponse` refuses it).
 */
const StoredFormDefinitionSchema = z.object(formShape)
const StoredFormsConfigSchema = z.object({
  ...formsConfigShape,
  forms: z.array(StoredFormDefinitionSchema).min(1).max(FORMS_MAX),
})

// --- schemas -------------------------------------------------------------------------------------

/** Keywords whose values are data, not schemas: a `$ref` inside them is just a string. */
const DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples'])

/** Every `$ref` (and keyword we refuse) in a schema, with where it is. */
function walkSchema(
  node: unknown,
  at: string,
  visit: (key: string, value: unknown, at: string) => void
) {
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries()) walkSchema(item, `${at}/${i}`, visit)
    return
  }
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    visit(key, value, at)
    if (!DATA_KEYWORDS.has(key)) walkSchema(value, `${at}/${key}`, visit)
  }
}

/** Whether JSON nests deeper than `max` levels; stops looking at `max`, so it never recurses deeper. */
function nestsDeeperThan(node: unknown, max: number): boolean {
  if (node === null || typeof node !== 'object') return false
  if (max === 0) return true
  for (const value of Object.values(node)) if (nestsDeeperThan(value, max - 1)) return true
  return false
}

/** Why JSON is too deep or too heavy to look into (`what`: how to name it), or null. */
function weightProblem(value: unknown, maxDepth: number, what: string): string | null {
  if (nestsDeeperThan(value, maxDepth)) return `${what} is nested more than ${maxDepth} levels deep`
  if (jsonBytes(value) > FORMS_CONFIG_MAX_BYTES) {
    return `${what} may be at most ${FORMS_CONFIG_MAX_BYTES / 1024} KB`
  }
  return null
}

/** Each `$anchor` in a schema and the subschema it names (the first, when one is used twice). */
function schemaAnchors(root: JsonObject): Map<string, JsonObject> {
  const anchors = new Map<string, JsonObject>()
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (node === null || typeof node !== 'object') return
    const anchor = (node as JsonObject).$anchor
    if (typeof anchor === 'string' && !anchors.has(anchor)) anchors.set(anchor, node as JsonObject)
    for (const [key, value] of Object.entries(node)) if (!DATA_KEYWORDS.has(key)) visit(value)
  }
  visit(root)
  return anchors
}

/** The subschema a local `$ref` (`#`, `#/json/pointer` or `#anchor`) points at, if any. */
function resolveLocalRef(
  root: JsonObject,
  anchors: ReadonlyMap<string, JsonObject>,
  ref: string
): unknown {
  const fragment = ref.slice(1)
  if (fragment === '') return root
  if (!fragment.startsWith('/')) return anchors.get(fragment)
  let node: unknown = root
  for (const raw of fragment.slice(1).split('/')) {
    let part: string
    try {
      part = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~')
    } catch {
      return undefined
    }
    if (node === null || typeof node !== 'object') return undefined
    node = Object.hasOwn(node, part) ? (node as Record<string, unknown>)[part] : undefined
    if (node === undefined) return undefined
  }
  return node
}

/**
 * A pattern's cost as a power of the text's length (see FORM_PATTERN_DEGREE_MAX): its open-ended
 * repeats, and one more unless it starts with `^` and has no `|`. Read from the source without
 * parsing it fully: escapes and character classes are skipped, and a `{n,m}` range wider than 8
 * counts as open-ended.
 */
function patternDegree(pattern: string): number {
  let repeats = 0
  let alternates = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i++
      // \p{…}, \u{…}, \k<…>: their braces are not a repeat.
      if ('pPu'.includes(pattern[i] ?? '') && pattern[i + 1] === '{') {
        i = pattern.indexOf('}', i) === -1 ? pattern.length : pattern.indexOf('}', i)
      } else if (pattern[i] === 'k' && pattern[i + 1] === '<') {
        i = pattern.indexOf('>', i) === -1 ? pattern.length : pattern.indexOf('>', i)
      }
    } else if (ch === '[') {
      for (i++; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i++
    } else if (ch === '*' || ch === '+') repeats++
    else if (ch === '|') alternates = true
    else if (ch === '{') {
      const range = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i))
      if (range?.[2] !== undefined) {
        const [, low, , high] = range
        if (!high || Number(high) - Number(low) > 8) repeats++
      }
    }
  }
  return repeats + (pattern.startsWith('^') && !alternates ? 0 : 1)
}

/** Why a `pattern` (or `patternProperties` key) is refused, or null when it will do. */
function patternProblem(pattern: string): string | null {
  if (pattern.length > FORM_PATTERN_MAX) return `may be at most ${FORM_PATTERN_MAX} characters`
  if (!safeRegex(pattern) || patternDegree(pattern) > FORM_PATTERN_DEGREE_MAX) {
    return (
      'could take too long to check (nested or too many open-ended repeats): anchor it with `^`, ' +
      'use fewer `*` and `+`, or use a `format` such as "email"'
    )
  }
  return null
}

/** Whether a schema has a `pattern` or `patternProperties` anywhere. */
function hasPatterns(schema: JsonObject): boolean {
  let found = false
  walkSchema(schema, '#', (key, value) => {
    if (key === 'pattern' && typeof value === 'string') found = true
    if (key === 'patternProperties' && value !== null && typeof value === 'object') found = true
  })
  return found
}

/** The first string or key in data longer than `max` characters, as a field (`a/0`), or null. */
function longText(data: unknown, max: number, at: string[] = []): string | null {
  if (typeof data === 'string') return data.length > max ? at.join('/') : null
  if (data === null || typeof data !== 'object') return null
  for (const [key, value] of Object.entries(data)) {
    if (!Array.isArray(data) && key.length > max) return [...at, `${key.slice(0, 20)}…`].join('/')
    const found = longText(value, max, [...at, key])
    if (found !== null) return found
  }
  return null
}

/** `"…"` for a message, cut short. */
const quoted = (text: string) => JSON.stringify(text.length > 60 ? `${text.slice(0, 59)}…` : text)

class ExpansionLimit extends Error {}

/**
 * Why following a schema's `$ref`s would cost too much, or null: a `$ref` that leads back to a
 * schema containing it (the validator would follow it as long as the data nests, or forever), a
 * chain of more than FORM_REF_DEPTH_MAX `$ref`s, or more than FORM_SCHEMA_EXPANSION_MAX schema
 * nodes with every `$ref` replaced by what it points at (`allOf` of two `$ref`s to a schema that
 * does the same, level after level, doubles each time).
 */
function expansionProblem(root: JsonObject, anchors: ReadonlyMap<string, JsonObject>) {
  const sizes = new Map<object, number>()
  const open = new Set<object>()
  const size = (node: unknown, refs: number): number => {
    if (node === null || typeof node !== 'object') return 0
    const known = sizes.get(node)
    if (known !== undefined) return known
    if (open.has(node)) throw new ExpansionLimit('cycle')
    open.add(node)
    let total = Array.isArray(node) ? 0 : 1
    for (const [key, value] of Object.entries(node)) {
      if (DATA_KEYWORDS.has(key) && !Array.isArray(node)) continue
      total += size(value, refs)
      if (key === '$ref' && typeof value === 'string' && value.startsWith('#')) {
        if (refs >= FORM_REF_DEPTH_MAX) throw new ExpansionLimit('depth')
        total += size(resolveLocalRef(root, anchors, value), refs + 1)
      }
      if (total > FORM_SCHEMA_EXPANSION_MAX) throw new ExpansionLimit('size')
    }
    open.delete(node)
    sizes.set(node, total)
    return total
  }
  try {
    size(root, 0)
    return null
  } catch (err) {
    if (!(err instanceof ExpansionLimit)) throw err
    if (err.message === 'cycle') {
      return 'A $ref refers back to itself (to a schema that contains it); recursive schemas are not supported'
    }
    if (err.message === 'depth')
      return `$refs may lead through at most ${FORM_REF_DEPTH_MAX} others`
    return `The schema expands to more than ${FORM_SCHEMA_EXPANSION_MAX} subschemas through its $refs; use fewer of them`
  }
}

const metaValidator = new Validator(METASCHEMA_2020_12 as unknown as JsonObject, '2020-12', false)

/**
 * What is wrong with a form's schema (none: it will do): it must be a draft 2020-12 schema (checked
 * against the metaschema) whose root is `type: "object"`, whose `$ref`s are local and resolve, and
 * which uses no keyword the validator lacks (`$dynamicRef`, `$recursiveRef`) or a nested `$id`.
 * What it costs to run is bounded: it is weighed and its depth checked before anything else, its
 * `$ref`s may not cycle or expand too far, and each regular expression must be short and safe.
 */
export function checkFormSchema(schema: unknown): string[] {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return ['The schema must be a JSON object']
  }
  const root = schema as JsonObject
  const weight = weightProblem(root, FORMS_CONFIG_DEPTH_MAX - 4, 'The schema')
  if (weight) return [weight]
  const problems: string[] = []
  if (root.$schema !== undefined && root.$schema !== JSON_SCHEMA_2020_12) {
    problems.push(`Only draft 2020-12 schemas are supported ("$schema": "${JSON_SCHEMA_2020_12}")`)
  }
  if (root.type !== 'object') problems.push('The root schema must be `"type": "object"`')
  const meta = metaValidator.validate(root)
  if (!meta.valid) {
    for (const e of fieldErrors(meta.errors).slice(0, 10)) {
      problems.push(`Not a valid JSON Schema: ${e.field ? `${e.field} ` : ''}${e.message}`)
    }
  }
  const anchors = schemaAnchors(root)
  let refsResolve = true
  walkSchema(root, '#', (key, value, at) => {
    if (key === '$ref' && typeof value === 'string') {
      if (!value.startsWith('#')) {
        refsResolve = false
        problems.push(`${at}: $ref "${value}" is remote; only local refs ("#/$defs/…") are allowed`)
      } else if (resolveLocalRef(root, anchors, value) === undefined) {
        refsResolve = false
        problems.push(`${at}: $ref "${value}" points at nothing`)
      }
    }
    if ((key === '$dynamicRef' || key === '$recursiveRef') && typeof value === 'string') {
      problems.push(`${at}: ${key} is not supported; use $ref`)
    }
    if (key === '$id' && at !== '#' && typeof value === 'string') {
      problems.push(`${at}: $id is only allowed at the root`)
    }
    if (key === 'pattern' && typeof value === 'string') {
      const problem = patternProblem(value)
      if (problem) problems.push(`${at}: pattern ${quoted(value)} ${problem}`)
    }
    if (key === 'patternProperties' && value !== null && typeof value === 'object') {
      for (const pattern of Object.keys(value)) {
        const problem = patternProblem(pattern)
        if (problem) problems.push(`${at}: patternProperties ${quoted(pattern)} ${problem}`)
      }
    }
  })
  if (refsResolve) {
    const expansion = expansionProblem(root, anchors)
    if (expansion) problems.push(expansion)
  }
  return problems
}

/** One thing wrong with a response: the field (`notes`, `scores/clarity`; '' for the whole). */
export const FieldErrorSchema = z.object({ field: z.string(), message: z.string() })
export type FieldError = z.infer<typeof FieldErrorSchema>

type OutputUnit = {
  keyword: string
  keywordLocation: string
  instanceLocation: string
  error: string
}

/** Keywords that only say a subschema failed: the subschema's own errors say how. */
const WRAPPERS = new Set([
  'properties',
  'patternProperties',
  'additionalProperties',
  'items',
  'prefixItems',
  'contains',
  '$ref',
  'allOf',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'unevaluatedProperties',
  'unevaluatedItems',
])

const fieldOf = (instanceLocation: string) =>
  instanceLocation
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .map(s => decodeURIComponent(s).replace(/~1/g, '/').replace(/~0/g, '~'))
    .join('/')

/** A validator's output as one message per field, the most specific first. */
function fieldErrors(units: readonly OutputUnit[]): FieldError[] {
  // A failed oneOf/anyOf stands for its branches: drop what each branch said.
  const choices = units
    .filter(u => u.keyword === 'oneOf' || u.keyword === 'anyOf')
    .map(u => `${u.keywordLocation}/`)
  const out: FieldError[] = []
  const seen = new Set<string>()
  for (const u of units) {
    if (WRAPPERS.has(u.keyword) && /subschema|does not match schema|do not match/i.test(u.error)) {
      continue
    }
    if (choices.some(c => u.keywordLocation.startsWith(c))) continue
    let field = fieldOf(u.instanceLocation)
    let message = u.error
    const missing = u.keyword === 'required' && /"([^"]+)"/.exec(u.error)
    if (missing) {
      field = field ? `${field}/${missing[1]}` : (missing[1] as string)
      message = 'is required'
    }
    const key = `${field}\u0000${message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ field, message })
  }
  return out
}

/** Does a choice list of `const`s say which values are allowed (for a friendlier message)? */
function choicesAt(schema: JsonObject, field: string): string[] | null {
  let node: unknown = schema
  for (const part of field.split('/').filter(Boolean)) {
    const props = (node as { properties?: Record<string, unknown> } | null)?.properties
    node = props?.[part]
    if (!node) return null
  }
  const options = choiceOptions(node)
  return options ? options.map(o => o.title) : null
}

/** A property's choices: `oneOf`/`anyOf` of `const`s with titles, or an `enum`. */
function choiceOptions(node: unknown): { value: unknown; title: string }[] | null {
  if (node === null || typeof node !== 'object') return null
  const n = node as { oneOf?: unknown; anyOf?: unknown; enum?: unknown; items?: unknown }
  const list = Array.isArray(n.oneOf) ? n.oneOf : Array.isArray(n.anyOf) ? n.anyOf : null
  if (list?.every(o => o && typeof o === 'object' && 'const' in o)) {
    return list.map(o => {
      const { const: value, title } = o as { const: unknown; title?: unknown }
      return { value, title: typeof title === 'string' ? title : String(value) }
    })
  }
  if (Array.isArray(n.enum)) return n.enum.map(value => ({ value, title: String(value) }))
  return null
}

/** The result of checking a response's data against its form. */
export type ResponseCheck = { ok: true } | { ok: false; errors: FieldError[] }

/**
 * Whether `data` fits the form's schema (draft 2020-12, every error, no remote `$ref`s), and if
 * not, what is wrong with each field. A schema `checkFormSchema` refuses (one stored before it
 * did) is never run: every response to it is refused until a deploy sends a schema that passes.
 * When the schema has a pattern, each string and key in `data` may be at most
 * FORM_PATTERN_TEXT_MAX characters, which bounds what its patterns cost.
 */
export function validateResponse(
  form: Pick<FormDefinition, 'schema'>,
  data: unknown
): ResponseCheck {
  const unusable = checkFormSchema(form.schema)[0]
  const tooLong = unusable
    ? null
    : hasPatterns(form.schema)
      ? longText(data, FORM_PATTERN_TEXT_MAX)
      : null
  if (tooLong !== null) {
    return {
      ok: false,
      errors: [
        {
          field: tooLong,
          message: `may be at most ${FORM_PATTERN_TEXT_MAX} characters (this form checks its answers against patterns)`,
        },
      ],
    }
  }
  if (unusable) {
    return {
      ok: false,
      errors: [{ field: '', message: `The form's schema can't be used: ${unusable}` }],
    }
  }
  let result: { valid: boolean; errors: OutputUnit[] }
  try {
    result = new Validator(form.schema as JsonObject, '2020-12', false).validate(data)
  } catch (err) {
    // checkFormSchema refuses what makes the validator throw (an unresolvable $ref); kept as a guard.
    return {
      ok: false,
      errors: [
        {
          field: '',
          message: `The form's schema can't be used: ${(err as Error).message.split('\n')[0]}`,
        },
      ],
    }
  }
  if (result.valid) return { ok: true }
  const errors = fieldErrors(result.errors).map(e => {
    if (!/exactly one subschema|any subschema|enum/i.test(e.message)) return e
    const choices = choicesAt(form.schema as JsonObject, e.field)
    return choices ? { ...e, message: `must be one of: ${choices.join(', ')}` } : e
  })
  return { ok: false, errors }
}

// --- paths ---------------------------------------------------------------------------------------

// One step of a glob: a character, `?`, `*` (within a segment), `**`, or `**/` (folders, or none).
type GlobStep =
  | { kind: 'char'; code: number }
  | { kind: 'one' }
  | { kind: 'segment' }
  | { kind: 'any' }
  | { kind: 'folders' }

const SLASH = 47
const globCache = new Map<string, GlobStep[]>()

/** A glob (without its `!`) as steps over a site-relative path with no leading slash. */
function globSteps(glob: string): GlobStep[] {
  const cached = globCache.get(glob)
  if (cached) return cached
  const g = glob.replace(/^\/+/, '')
  const steps: GlobStep[] = []
  for (let i = 0; i < g.length; i++) {
    const ch = g[i] as string
    if (ch === '*') {
      if (g[i + 1] === '*') {
        i++
        if (g[i + 1] === '/') {
          i++
          steps.push({ kind: 'folders' })
        } else steps.push({ kind: 'any' })
      } else steps.push({ kind: 'segment' })
    } else if (ch === '?') steps.push({ kind: 'one' })
    else steps.push({ kind: 'char', code: g.charCodeAt(i) })
  }
  if (globCache.size > 1000) globCache.clear()
  globCache.set(glob, steps)
  return steps
}

// Whether glob steps match all of `text`, by running them as a set of states (step i reached)
// over the text once: time is the text's length times the steps, whatever the glob, with no
// backtracking. A wildcard step may be skipped (`**/` as a whole is optional) or repeat over the
// character in hand (`*` never over `/`); `**/` moves on only past a `/`.
function stepsMatch(steps: readonly GlobStep[], text: string): boolean {
  const n = steps.length
  let current = new Uint8Array(n + 1)
  let next = new Uint8Array(n + 1)
  const close = (states: Uint8Array) => {
    for (let i = 0; i < n; i++) {
      const kind = (steps[i] as GlobStep).kind
      if (states[i] && (kind === 'segment' || kind === 'any' || kind === 'folders')) {
        states[i + 1] = 1
      }
    }
  }
  current[0] = 1
  close(current)
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    next.fill(0)
    let alive = false
    const reach = (state: number) => {
      next[state] = 1
      alive = true
    }
    for (let i = 0; i < n; i++) {
      if (!current[i]) continue
      const step = steps[i] as GlobStep
      if (step.kind === 'char') {
        if (step.code === code) reach(i + 1)
      } else if (step.kind === 'one') {
        if (code !== SLASH) reach(i + 1)
      } else if (step.kind === 'segment') {
        if (code !== SLASH) reach(i)
      } else {
        reach(i)
        if (step.kind === 'folders' && code === SLASH) reach(i + 1)
      }
    }
    if (!alive) return false
    close(next)
    ;[current, next] = [next, current]
  }
  return current[n] === 1
}

/**
 * Whether a glob matches a review path. A folder page (`/docs/`) is also `docs` and
 * `docs/index.html`, and the home page (`/`) is also `index.html`, so globs written either way work.
 */
function globMatches(glob: string, path: string): boolean {
  const rel = path.replace(/^\/+/, '')
  const steps = globSteps(glob)
  const names =
    rel === '' || rel.endsWith('/') ? [rel, rel.replace(/\/$/, ''), `${rel}index.html`] : [rel]
  return names.some(n => stepsMatch(steps, n))
}

/** Whether a form applies to a page (a review path, as normalizeCommentPath writes it). */
export function formAppliesTo(form: Pick<FormDefinition, 'paths'>, path: string): boolean {
  const globs = form.paths ?? []
  const include = globs.filter(g => !g.startsWith('!'))
  const exclude = globs.filter(g => g.startsWith('!')).map(g => g.slice(1))
  if (include.length > 0 && !include.some(g => globMatches(g, path))) return false
  return !exclude.some(g => globMatches(g, path))
}

/** The forms of a config that apply to a page (any spelling normalizeCommentPath accepts). */
export function formsForPath(
  config: FormsConfig | null | undefined,
  path: string
): FormDefinition[] {
  const page = normalizeCommentPath(path)
  if (!config || page === null) return []
  return config.forms.filter(f => formAppliesTo(f, page))
}

/**
 * The pages reviewers comment on among a site's paths, sorted: its HTML files as review paths
 * (`docs/index.html` → `/docs/`, `about.html` → `/about.html`). Paths that already are review
 * paths of a folder (`/docs/`) are kept.
 */
export function reviewPages(paths: readonly string[]): string[] {
  const pages = new Set<string>()
  for (const p of paths) {
    if (!/\.html?$/i.test(p) && !p.endsWith('/')) continue
    const page = normalizeCommentPath(p)
    if (page !== null) pages.add(page)
  }
  return [...pages].sort()
}

// --- checking a config before publishing ---------------------------------------------------------

/** What a config holds, form by form, and how it lands on the site's pages. */
export interface FormsSummary {
  title: string
  forms: {
    id: string
    title: string
    kind: FormKind
    visibility: FormVisibility
    /** the pages it applies to, when the site's paths were given */
    pages: string[] | null
  }[]
  /** things that are allowed but probably wrong (a glob that matches no page, a form on no page) */
  warnings: string[]
}

export interface FormsCheck {
  ok: boolean
  /** why the config is refused, each with where (`forms.0.schema: …`) */
  errors: string[]
  /** null when the envelope can't be read at all */
  summary: FormsSummary | null
}

/**
 * Check a forms config as a deploy will (the envelope, each schema against the metaschema, the
 * limits and the globs). With the site's `paths` (file paths as in the folder, or review paths),
 * the summary says which pages each form applies to and warns about globs that match none.
 */
export function checkFormsConfig(config: unknown, paths?: readonly string[]): FormsCheck {
  const parsed = FormsConfigSchema.safeParse(config)
  if (!parsed.success) {
    const errors = parsed.error.issues.map(i =>
      i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message
    )
    return { ok: false, errors, summary: null }
  }
  const pages = paths ? reviewPages(paths) : null
  const warnings: string[] = []
  const forms = parsed.data.forms.map(form => {
    const matched = pages ? pages.filter(p => formAppliesTo(form, p)) : null
    if (pages) {
      for (const glob of form.paths ?? []) {
        const body = glob.startsWith('!') ? glob.slice(1) : glob
        if (!pages.some(p => globMatches(body, p))) {
          warnings.push(`${form.id}: "${glob}" matches no page`)
        }
      }
      if (matched?.length === 0) warnings.push(`${form.id}: applies to no page`)
    }
    return {
      id: form.id,
      title: form.title,
      kind: form.kind,
      visibility: form.visibility,
      pages: matched,
    }
  })
  return { ok: true, errors: [], summary: { title: parsed.data.title, forms, warnings } }
}

/** A summary as lines for a terminal or an agent: one per form, then the warnings. */
export function formsSummaryLines(summary: FormsSummary): string[] {
  return [
    ...summary.forms.map(f => {
      const where =
        f.pages === null ? '' : `, ${f.pages.length} page${f.pages.length === 1 ? '' : 's'}`
      const own = f.visibility === 'own' ? ', each reviewer sees only their own' : ''
      return `${summary.title} · ${f.title} (${f.id}): ${f.kind === 'page' ? 'one per reviewer per page' : 'a comment type'}${where}${own}`
    }),
    ...summary.warnings.map(w => `warning: ${w}`),
  ]
}

// --- showing a response --------------------------------------------------------------------------

/** A response's answers in the schema's order, labelled with its titles. */
export function responseFields(
  form: Pick<FormDefinition, 'schema'>,
  data: Record<string, unknown>
): { key: string; label: string; value: string }[] {
  const props = (form.schema.properties ?? {}) as Record<string, unknown>
  const keys = [...Object.keys(props), ...Object.keys(data).filter(k => !(k in props))]
  const out: { key: string; label: string; value: string }[] = []
  for (const key of keys) {
    if (!(key in data) || data[key] === undefined || data[key] === '') continue
    const prop = props[key] as { title?: unknown; items?: unknown } | undefined
    const label = typeof prop?.title === 'string' ? prop.title : key
    out.push({ key, label, value: displayValue(prop, data[key]) })
  }
  return out
}

function displayValue(prop: unknown, value: unknown): string {
  const options = choiceOptions(prop)
  const titleOf = (v: unknown, opts: ReturnType<typeof choiceOptions>) =>
    opts?.find(o => o.value === v)?.title ?? (typeof v === 'string' ? v : JSON.stringify(v))
  if (options && !Array.isArray(value)) return titleOf(value, options)
  if (Array.isArray(value)) {
    const itemOptions = choiceOptions((prop as { items?: unknown } | undefined)?.items)
    return value.map(v => titleOf(v, itemOptions)).join(', ')
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * The text a response's comment carries as its `body`: the form's title, then each answer. Clients
 * that don't know forms show it as the comment.
 */
export function responseSummary(
  form: Pick<FormDefinition, 'title' | 'schema'>,
  data: Record<string, unknown>
): string {
  const lines = responseFields(form, data).map(f => `${f.label}: ${f.value}`)
  const text = [form.title, ...lines].join('\n')
  return text.length > COMMENT_MAX_CHARS ? `${text.slice(0, COMMENT_MAX_CHARS - 1)}…` : text
}

// --- the API -------------------------------------------------------------------------------------

/**
 * GET /api/sites/:name/forms[?path=] (`forms` capability; who may read comments): the live
 * version's forms config (`config`, null when it has none) and the forms that apply to `path`
 * (all of them without it).
 */
export const FormsResponseSchema = z.object({
  versionId: z.string().nullable(),
  config: StoredFormsConfigSchema.nullable(),
  path: z.string().optional(),
  forms: z.array(StoredFormDefinitionSchema),
})
export type FormsResponse = z.infer<typeof FormsResponseSchema>

export const RESPONSE_EXPORT_FORMATS = ['json', 'jsonl', 'csv'] as const
export const ResponseExportFormatSchema = z.enum(RESPONSE_EXPORT_FORMATS)
export type ResponseExportFormat = z.infer<typeof ResponseExportFormatSchema>

/** One response, as the export lists it. `author` is the reviewer's email. */
export const ResponseRowSchema = z.object({
  id: z.string(),
  path: z.string(),
  formId: z.string(),
  author: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  versionId: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
})
export type ResponseRow = z.infer<typeof ResponseRowSchema>

/**
 * How far a form's reviewing has got: the live version's pages it applies to, who has answered it,
 * and, for each page with responses, who answered there.
 */
export const FormProgressSchema = z.object({
  form: z.string(),
  pages: z.array(z.string()),
  reviewers: z.array(z.string()),
  done: z.record(z.string(), z.array(z.string())),
})
export type FormProgress = z.infer<typeof FormProgressSchema>

/**
 * GET /api/sites/:name/responses?form=&path=&format=json (`forms` capability): the responses the
 * caller may see (on an `own` form, only their own unless they own the site or are an admin),
 * oldest first, and each form's progress. `format=jsonl` is the rows alone, one per line;
 * `format=csv` is the rows with each top-level answer in its own column (`responsesCsv`).
 */
export const ResponsesExportSchema = z.object({
  site: z.object({ name: z.string(), currentVersionId: z.string().nullable() }),
  /** the config's title, null when the live version has no forms */
  title: z.string().nullable(),
  forms: z.array(StoredFormDefinitionSchema),
  responses: z.array(ResponseRowSchema),
  progress: z.array(FormProgressSchema),
})
export type ResponsesExport = z.infer<typeof ResponsesExportSchema>

/** Progress for one form, from the pages it applies to and the responses to it. */
export function formProgress(
  form: Pick<FormDefinition, 'id' | 'paths'>,
  pages: readonly string[],
  rows: readonly Pick<ResponseRow, 'formId' | 'path' | 'author'>[]
): FormProgress {
  const mine = rows.filter(r => r.formId === form.id)
  const done: Record<string, string[]> = {}
  for (const r of mine) {
    const authors = done[r.path] ?? []
    if (!authors.includes(r.author)) authors.push(r.author)
    done[r.path] = authors
  }
  return {
    form: form.id,
    pages: pages.filter(p => formAppliesTo(form, p)),
    reviewers: [...new Set(mine.map(r => r.author))].sort(),
    done,
  }
}

const csvCell = (value: unknown): string => {
  const text =
    value === undefined || value === null
      ? ''
      : typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : JSON.stringify(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/**
 * Responses as CSV (RFC 4180, CRLF): the row's fields, then one column per top-level answer, in
 * the forms' schema order and then any others met. Nested answers are JSON in their cell.
 */
export function responsesCsv(
  rows: readonly ResponseRow[],
  forms: readonly Pick<FormDefinition, 'schema'>[] = []
): string {
  const columns: string[] = []
  const add = (k: string) => {
    if (!columns.includes(k)) columns.push(k)
  }
  for (const form of forms) Object.keys((form.schema.properties ?? {}) as object).forEach(add)
  for (const row of rows) Object.keys(row.data).forEach(add)
  const fixed = ['id', 'path', 'formId', 'author', 'createdAt', 'updatedAt', 'versionId'] as const
  const header = [...fixed, ...columns.map(c => (fixed.includes(c as never) ? `data.${c}` : c))]
  const lines = [header.map(csvCell).join(',')]
  for (const row of rows) {
    lines.push(
      [...fixed.map(k => csvCell(row[k])), ...columns.map(c => csvCell(row.data[c]))].join(',')
    )
  }
  return `${lines.join('\r\n')}\r\n`
}

/** Responses as JSON Lines: one row per line. */
export const responsesJsonl = (rows: readonly ResponseRow[]) =>
  rows.map(r => `${JSON.stringify(r)}\n`).join('')

/** A file name for an export: `<site>-<title>.<format>` (`interviewkit-labels.csv`). */
export function responsesFileName(
  site: string,
  title: string | null,
  format: ResponseExportFormat
) {
  const slug = (title ?? 'responses')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${site}-${slug || 'responses'}.${format}`
}

/**
 * The site's responses page on the app (`/sites/<name>/responses`): who has answered which page,
 * and the exports. Its heading is the config's title.
 */
export function responsesPageUrl(appOrigin: string, name: string): string {
  return `${appOrigin.replace(/\/+$/, '')}/sites/${encodeURIComponent(name)}/responses`
}

/** How far each form has got, a line each: `Label this page (label): 12 / 51 pages, 3 reviewers`. */
export function progressLines(
  exported: Pick<ResponsesExport, 'forms' | 'progress' | 'responses'>
): string[] {
  return exported.progress.map(p => {
    const form = exported.forms.find(f => f.id === p.form)
    const done = p.pages.filter(page => (p.done[page]?.length ?? 0) > 0).length
    const count = exported.responses.filter(r => r.formId === p.form).length
    const where =
      form?.kind === 'comment'
        ? `${count} response${count === 1 ? '' : 's'} on ${Object.keys(p.done).length} of ${p.pages.length} pages`
        : `${done} / ${p.pages.length} page${p.pages.length === 1 ? '' : 's'} answered`
    return `${form?.title ?? p.form} (${p.form}): ${where}, ${p.reviewers.length} reviewer${p.reviewers.length === 1 ? '' : 's'}`
  })
}
