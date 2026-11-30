/**
 * The platform runtime's Node-only part, apart from @fling/api/runtime so the rest stays importable
 * on Workers: the instance file.
 *
 * A Node-based platform's build (AWS, Google Cloud, Azure: scripts/build.mjs) can ship the
 * instance's values (INSTANCE_NAME, ALLOWED_EMAIL_DOMAINS, BRAND_*, …) as `instance.json` beside
 * the bundle, a flat object of env-style keys, so a deploy supplies them without touching the
 * runtime's configuration. The entry point puts its own environment over it.
 */
import { readFileSync } from 'node:fs'

export type Env = Record<string, string | undefined>

/** The instance file at `url` (`new URL('./instance.json', import.meta.url)`), or {} without one. */
export function instanceFileEnv(url: URL): Env {
  let raw: string
  try {
    raw = readFileSync(url, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('instance.json must be a JSON object')
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]))
}
