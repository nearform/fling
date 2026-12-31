// The Guide's facts the API owns are pinned in @fling/shared (it cannot import the API): they
// match the constants that decide them.
import { MAX_AFTER_BYTES } from '@fling/doc/html'
import { PINNED_GUIDE_FACTS } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import { AUDIT_TTL_DAYS } from '../src/audit.ts'
import { IMPERSONATION_TTL_SECONDS } from '../src/auth/session.ts'
import { INVITATION_LINK_TTL_SECONDS } from '../src/auth/sign-in-link.ts'
import { loadBaseConfig } from '../src/config.ts'
import { SUPPRESSION_MS } from '../src/notifications/drain.ts'
import { MAX_COUNTED_BYTES, MAX_COUNTED_PAGES } from '../src/rendering.ts'
import { DOCUMENT_MAX_BYTES } from '../src/servers/site-data/store.ts'
import {
  SUGGESTIONS_BYTES_PER_TARGET_MAX,
  SUGGESTIONS_PER_AUTHOR_MAX,
  SUGGESTIONS_PER_TARGET_MAX,
} from '../src/suggestion-service.ts'
import { WEBHOOK_RETRY_MINUTES, WEBHOOK_TIMEOUT_MS } from '../src/webhooks/drain.ts'

const DAY = 24 * 60 * 60

describe('the Guide facts pinned from the API', () => {
  it('match the constants', () => {
    expect(PINNED_GUIDE_FACTS['audit-days']).toBe(`${AUDIT_TTL_DAYS} days`)
    expect(IMPERSONATION_TTL_SECONDS).toBe(60 * 60)
    expect(PINNED_GUIDE_FACTS['impersonation-ttl']).toBe('an hour')
    expect(PINNED_GUIDE_FACTS['invite-link-ttl']).toBe(`${INVITATION_LINK_TTL_SECONDS / DAY} days`)
    expect(PINNED_GUIDE_FACTS['suppression-days']).toBe(`${SUPPRESSION_MS / 1000 / DAY} days`)
    expect(PINNED_GUIDE_FACTS['counted-pages-max']).toBe(MAX_COUNTED_PAGES.toLocaleString('en-GB'))
    expect(PINNED_GUIDE_FACTS['counted-page-max-size']).toBe(
      `${MAX_COUNTED_BYTES / 1024 / 1024} MB`
    )
    expect(PINNED_GUIDE_FACTS['site-document-max']).toBe(`${DOCUMENT_MAX_BYTES / 1024} KB`)
    expect(PINNED_GUIDE_FACTS['suggestion-max']).toBe(`${MAX_AFTER_BYTES / 1024} KB`)
    expect(PINNED_GUIDE_FACTS['suggestions-max']).toBe(
      SUGGESTIONS_PER_TARGET_MAX.toLocaleString('en-GB')
    )
    expect(PINNED_GUIDE_FACTS['suggestions-per-person-max']).toBe(
      SUGGESTIONS_PER_AUTHOR_MAX.toLocaleString('en-GB')
    )
    expect(PINNED_GUIDE_FACTS['suggestions-size-max']).toBe(
      `${SUGGESTIONS_BYTES_PER_TARGET_MAX / 1024 / 1024} MB`
    )
    expect(PINNED_GUIDE_FACTS['webhook-timeout']).toBe(`${WEBHOOK_TIMEOUT_MS / 1000} seconds`)
    const waits = WEBHOOK_RETRY_MINUTES.map(String)
    expect(PINNED_GUIDE_FACTS['webhook-retries']).toBe(
      `${waits.slice(0, -1).join(', ')} and ${waits.at(-1)} minutes`
    )
  })

  it('match the default an instance gets when it configures nothing', () => {
    expect(PINNED_GUIDE_FACTS['invites-per-day']).toBe(String(loadBaseConfig({}).invitesPerDay))
    expect(PINNED_GUIDE_FACTS['api-key-idle']).toBe(`${loadBaseConfig({}).apiKeyIdleDays} days`)
    const { limits } = loadBaseConfig({}).servers
    expect(PINNED_GUIDE_FACTS['server-timeout']).toBe(`${limits.timeoutSeconds} seconds`)
    expect(PINNED_GUIDE_FACTS['server-body-max']).toBe(`${limits.bodyBytes / 1024 / 1024} MB`)
    expect(PINNED_GUIDE_FACTS['server-rps']).toBe(String(limits.rps))
    const { dataBytes, filesBytes, fileBytes } = loadBaseConfig({}).servers
    expect(PINNED_GUIDE_FACTS['site-data-max']).toBe(`${dataBytes / 1024 / 1024} MB`)
    expect(PINNED_GUIDE_FACTS['site-files-max']).toBe(`${filesBytes / 1024 / 1024 / 1024} GB`)
    expect(PINNED_GUIDE_FACTS['site-file-max']).toBe(`${fileBytes / 1024 / 1024} MB`)
  })
})
