/**
 * What a tool says when it fails, for both MCP servers: a refusal already in the words the agent
 * needs (`ToolError`), the Fling's own refusal (`OperationError`, which each server's operations
 * adapter turns its API errors into), or a bad input. Anything else is unexpected: each server
 * says that its own way (the remote logs it under a reference; the local one passes the message on).
 */
import { ZodError } from 'zod'
import { describeServerError, isPathsLimitError, PATHS_LIMIT_NOTE } from '../mcp-tools.ts'

/** A refusal in the words the agent needs: said as it is. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}

/** The Fling refused an operation: its status, its error code and message, and any extra fields. */
export class OperationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'OperationError'
  }
}

/**
 * The operations with every refusal as an `OperationError`: `convert` reads the adapter's own error
 * type (undefined: not a refusal, passed on as it is).
 */
export function withOperationErrors<T extends object>(
  ops: T,
  convert: (err: unknown) => OperationError | undefined
): T {
  const wrapped: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(ops)) {
    wrapped[key] =
      typeof value === 'function'
        ? async (...args: unknown[]) => {
            try {
              return await value.apply(ops, args)
            } catch (err) {
              throw convert(err) ?? err
            }
          }
        : value
  }
  return wrapped as T
}

/** The issues of a bad input, as the API's error handler words them. */
const zodIssues = (err: ZodError) =>
  err.issues
    .slice(0, 5)
    .map(i => `${i.path.join('.') || '(input)'}: ${i.message}`)
    .join('; ')

/** A failed tool call as the text the agent gets. */
export function describeError(
  err: unknown,
  opts: { unexpected: (err: unknown) => string }
): string {
  if (err instanceof ToolError) return err.message
  if (err instanceof OperationError) {
    if (err.code === 'name_taken') {
      const suggestions = (err.extra.suggestions as string[] | undefined) ?? []
      const pick = suggestions.length ? ` Free alternatives: ${suggestions.join(', ')}.` : ''
      return (
        `Not published: ${err.message.replace(/ Try .*$/, '')}${pick} Ask the user which name to use ` +
        '(one of these or their own), then call again with that `name`.'
      )
    }
    if (err.code === 'not_found') return err.message
    if (isPathsLimitError({ code: err.code, ...err.extra })) {
      return `${err.message} (${err.code})\n${PATHS_LIMIT_NOTE}`
    }
    return `${err.message} (${err.code})`
  }
  if (err instanceof ZodError) return `${zodIssues(err)} (validation_failed)`
  return opts.unexpected(err)
}

/**
 * Run a publish or a rollback, its site server's refusals (SERVER_ERRORS) said as what to do next:
 * `retryWith` is the tool to call again.
 */
export async function serverAware<T>(
  opts: { site: string; retryWith: string; local?: boolean },
  op: () => Promise<T>
): Promise<T> {
  try {
    return await op()
  } catch (err) {
    if (err instanceof OperationError) {
      const extra = err.extra as { secrets?: string[]; logs?: string[] }
      const text = describeServerError(err.code, err.message, extra, opts)
      if (text) throw new ToolError(text)
    }
    throw err
  }
}
