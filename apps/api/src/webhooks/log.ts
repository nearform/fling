/**
 * Webhooks' log lines: JSON, one per line, like the rest of the API. They name webhooks by id and
 * events by type, never a URL (it can carry a token) or a message body.
 */
export { errorName } from '../notifications/log.ts'

export function logWebhook(
  level: 'info' | 'warn' | 'error',
  msg: string,
  fields: Record<string, unknown> = {}
) {
  const line = JSON.stringify({ level, msg, ...fields })
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}
