/**
 * What agents get about webhooks: the remote MCP server's webhook tools (offered only with the
 * capability, never handing out a secret), and the publish hint that offers a webhook to a site
 * collecting form responses.
 */
import type { FormsConfigInput } from '@fling/shared'
import { describe, expect, it } from 'vitest'
import { APP_ORIGIN, api, createUser, type Env, file, json, setup, upload } from './helpers.ts'
import { callTool, connect, rpc } from './oauth-helpers.ts'

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const HOOK = 'https://hooks.example.test/fling'
const WEBHOOK_TOOLS = [
  'fling_webhooks',
  'fling_webhook_add',
  'fling_webhook_remove',
  'fling_webhook_test',
]

const FORMS: FormsConfigInput = {
  title: 'Labels',
  forms: [
    {
      id: 'label',
      title: 'Label this page',
      kind: 'page',
      schema: { type: 'object', properties: { verdict: { enum: ['pass', 'fail'] } } },
    },
  ],
}

/** Publish `team` as `key`; the finalize's answer, hints and all. */
async function publish(env: Env, key: string, extra: object = {}, html = '<p>hi</p>') {
  const page = file('index.html', html)
  const staged = await json(
    await api(env, key, 'POST', '/api/sites/team/deploys', {
      manifest: { files: [page.meta] },
      ...extra,
    })
  )
  await upload(env, staged.uploads, [page])
  const done = await api(env, key, 'POST', `/api/sites/team/deploys/${staged.versionId}/finalize`)
  expect(done.status).toBe(200)
  return json(done)
}

const hintCodes = (answer: { hints?: { code: string }[] }) => (answer.hints ?? []).map(h => h.code)

describe('the webhook_for_responses hint', () => {
  it('offers a webhook to the owner of a site with forms and no webhooks', async () => {
    const env = setup({ webhooks: true })
    const alice = await createUser(env, ALICE)
    const first = await publish(env, alice.key, { forms: FORMS })
    const hint = first.hints.find((h: { code: string }) => h.code === 'webhook_for_responses')
    expect(hint.message).toContain('fling_webhook_add')
    expect(hint.message).toContain('fling webhooks add team --url')
  })

  it('is left out without forms, once the site has a webhook, or with webhooks off', async () => {
    const env = setup({ webhooks: true })
    const alice = await createUser(env, ALICE)
    expect(hintCodes(await publish(env, alice.key))).not.toContain('webhook_for_responses')
    await api(env, alice.key, 'POST', '/api/sites/team/webhooks', { url: HOOK })
    const withHook = await publish(env, alice.key, { forms: FORMS }, '<p>two</p>')
    expect(hintCodes(withHook)).not.toContain('webhook_for_responses')

    const off = setup()
    const bob = await createUser(off, BOB)
    expect(hintCodes(await publish(off, bob.key, { forms: FORMS }))).not.toContain(
      'webhook_for_responses'
    )
  })
})

describe('the remote MCP webhook tools', () => {
  async function world(overrides = {}) {
    const env = setup({ webhooks: true, ...overrides })
    const alice = await createUser(env, ALICE)
    await publish(env, alice.key)
    const bearer = (await connect(env, ALICE)).accessToken
    return { env, alice, bearer }
  }

  const toolNames = async (env: Env, bearer: string): Promise<string[]> =>
    (await (await rpc(env, bearer, 'tools/list')).json()).result.tools.map(
      (t: { name: string }) => t.name
    )

  it('are offered only where the Fling has webhooks', async () => {
    const on = await world()
    expect(await toolNames(on.env, on.bearer)).toEqual(expect.arrayContaining(WEBHOOK_TOOLS))
    const off = await world({ webhooks: false })
    const offered = await toolNames(off.env, off.bearer)
    for (const name of WEBHOOK_TOOLS) expect(offered).not.toContain(name)
  })

  it('adds one and returns the link for its secret, never the secret', async () => {
    const { env, bearer } = await world()
    const r = await callTool(env, bearer, 'fling_webhook_add', {
      name: 'team',
      url: HOOK,
      events: ['response.created'],
    })
    expect(r.isError).toBeFalsy()
    const text = r.content[0]?.text ?? ''
    const id = r.structuredContent?.id ?? text.match(/Added webhook (\S+)/)?.[1]
    const secretUrl = `${APP_ORIGIN}/sites/team/settings#webhook-${id}`
    expect(text).toContain(`Added webhook ${id} to team: Fling POSTs response.created`)
    expect(text).toContain(`Give the user this link to copy the signing secret`)
    expect(text).toContain(secretUrl)
    expect(JSON.stringify(r)).not.toContain('whsec_')

    const listed = await callTool(env, bearer, 'fling_webhooks', { name: 'team', id })
    expect(listed.content[0]?.text).toMatch(
      new RegExp(
        `1 webhook on team:\\n- \\[${id}\\] ${HOOK}: response.created; on; nothing sent yet`
      )
    )
    expect(listed.content[0]?.text).toContain('No deliveries yet.')

    const test = await callTool(env, bearer, 'fling_webhook_test', { name: 'team', id })
    expect(test.content[0]?.text).toMatch(/Queued a webhook\.test message/)

    const removed = await callTool(env, bearer, 'fling_webhook_remove', { name: 'team', id })
    expect(removed.content[0]?.text).toContain(`Removed webhook ${id} from team`)
    const empty = await callTool(env, bearer, 'fling_webhooks', { name: 'team' })
    expect(empty.content[0]?.text).toMatch(/^team has no webhooks/)
  })

  it("refuses someone who doesn't own the site as if it weren't there", async () => {
    const { env } = await world()
    await createUser(env, BOB)
    const bob = (await connect(env, BOB)).accessToken
    const r = await callTool(env, bob, 'fling_webhook_add', { name: 'team', url: HOOK })
    expect(r.isError).toBe(true)
    expect(r.content[0]?.text).not.toContain('settings#webhook-')
  })
})
