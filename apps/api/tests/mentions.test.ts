/**
 * Mentions (mentions.ts): who `GET /api/sites/:name/people` suggests on public, members-only,
 * restricted and owner-only sites; which mentions reach someone when a comment is added or edited
 * (`mentionsIgnored` for the rest); the names the comments list carries for them; and who hears of
 * them (`comment.mention`), with the send-time check that a site narrowed since never reaches
 * someone who can no longer see it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MailConfig } from '../src/config.ts'
import { drain } from '../src/notifications/drain.ts'
import { api, createUser, type Env, file, json, setup, upload } from './helpers.ts'

const MAIL: MailConfig = {
  driver: 'memory',
  from: 'fling@mail.example.test',
  fromName: 'Acme Fling',
  replyTo: 'help@example.test',
}

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const CAROL = 'carol@example.test'
const DAN = 'dan@example.test'
const OUTSIDER = 'eve@elsewhere.test'

beforeEach(() => {
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {})
  }
})
afterEach(() => vi.restoreAllMocks())

const page = [file('index.html', '<h1>hi</h1>')]

async function person(env: Env, email: string, name: string) {
  const made = await createUser(env, email)
  await env.store.upsertUser(
    { email, name, picture: null, preferredSlug: email.split('@')[0] as string },
    env.deps.clock.now().toISOString()
  )
  return made
}

/** Alice owns `site`, members-only to start with; Bob, Carol and Dan are members. */
async function world() {
  const env = setup({ mail: MAIL, instanceName: 'Acme Fling' })
  const alice = await person(env, ALICE, 'Alice')
  const bob = await person(env, BOB, 'Bob')
  const carol = await person(env, CAROL, 'Carol')
  const dan = await person(env, DAN, 'Dan')
  const res = await api(env, alice.key, 'POST', '/api/sites/site/deploys', {
    manifest: { files: page.map(f => f.meta) },
    access: 'members',
  })
  const body = await json(res)
  await upload(env, body.uploads, page)
  await api(env, alice.key, 'POST', `/api/sites/site/deploys/${body.versionId}/finalize`)
  const access = async (change: object) => {
    const r = await api(env, alice.key, 'PATCH', '/api/sites/site', change)
    expect(r.status).toBe(200)
  }
  return { env, alice, bob, carol, dan, access }
}

const people = async (env: Env, key: string, query = '') => {
  const res = await api(env, key, 'GET', `/api/sites/site/people${query}`)
  return { status: res.status, body: res.status === 200 ? await json(res) : null }
}
const emailsOf = (body: { people: { email: string }[] } | null) =>
  body?.people.map(p => p.email) ?? null

const comment = async (env: Env, key: string, body: object) => {
  const res = await api(env, key, 'POST', '/api/sites/site/comments', body)
  expect(res.status).toBe(201)
  return json(res)
}

/** Long enough for any event so far to fan out and its batch to go out. */
async function settle(env: Env) {
  for (let i = 0; i < 5; i++) {
    env.advance(60_000)
    await drain(env.deps)
  }
}

const subjects = (env: Env, to: string) => env.mailer.sentTo(to).map(m => m.message.subject)

describe('who a comment may mention', () => {
  it("lists only the site's people who can see it, as its access stands now", async () => {
    const { env, alice, bob, carol, dan, access } = await world()
    // Members-only: the owner, and whoever commented. Carol may read the comments, but the site
    // names her nowhere, so she is not suggested; she sees the list as anyone else does.
    await comment(env, dan.key, { body: 'Looks good' })
    expect(emailsOf((await people(env, alice.key)).body)).toEqual([ALICE, DAN])
    expect(emailsOf((await people(env, carol.key)).body)).toEqual([ALICE, DAN])
    expect((await people(env, alice.key)).body.people[0]).toEqual({ email: ALICE, name: 'Alice' })

    // Restricted to Bob and a group with Carol in it: Dan commented, but can no longer see it.
    await api(env, carol.key, 'POST', '/api/groups', {
      slug: 'design',
      name: 'Design',
      members: [CAROL],
    })
    await access({ access: 'people', audience: { emails: [BOB], groups: ['design'] } })
    expect(emailsOf((await people(env, bob.key)).body)).toEqual([ALICE, BOB, CAROL])
    expect((await people(env, dan.key)).status).toBe(404)

    // Public: everyone the site names again, Dan included.
    await access({ access: 'public' })
    expect(emailsOf((await people(env, dan.key)).body)).toEqual([ALICE, BOB, CAROL, DAN])

    // Only its owner: nobody else may ask, and the owner is the only one left.
    await access({ access: 'only_me' })
    expect((await people(env, bob.key)).status).toBe(404)
    expect(emailsOf((await people(env, alice.key)).body)).toEqual([ALICE])
  })

  it('checks addresses for the composer without listing them', async () => {
    const { env, bob, access } = await world()
    await access({ access: 'people', audience: { emails: [BOB] } })
    const { body } = await people(
      env,
      bob.key,
      `?check=${encodeURIComponent([CAROL, BOB, OUTSIDER, 'not-an-address'].join(','))}`
    )
    expect(emailsOf(body)).toEqual([ALICE, BOB])
    expect(body.cannotSee).toEqual([CAROL, OUTSIDER])
  })

  it('needs the comments capability and a sign-in', async () => {
    const { env } = await world()
    expect((await env.app.request('/api/sites/site/people')).status).toBe(401)
    const off = setup({ comments: false })
    const { key } = await createUser(off, ALICE)
    expect((await api(off, key, 'GET', '/api/sites/site/people')).status).toBe(404)
  })
})

describe('mentioning people', () => {
  it('reaches only those who can see the site; the rest are returned as ignored', async () => {
    const { env, alice, access } = await world()
    await access({ access: 'people', audience: { emails: [BOB] } })
    const added = await comment(env, alice.key, {
      body: `@${BOB} and @${CAROL}, and @${OUTSIDER}: thoughts?`,
    })
    expect(added.mentionsIgnored).toEqual([CAROL, OUTSIDER])
    const plain = await comment(env, alice.key, { body: `Thanks @${BOB}.` })
    expect(plain.mentionsIgnored).toBeUndefined()
    // The list never carries it: it belongs to the answer only.
    const listed = await json(await api(env, alice.key, 'GET', '/api/sites/site/comments'))
    expect(listed.comments.every((c: object) => !('mentionsIgnored' in c))).toBe(true)
  })

  it('the list names only the people its comments mention, each by their profile name', async () => {
    const { env, alice, bob } = await world()
    const nameless = 'nameless@example.test'
    await person(env, nameless, nameless)
    await comment(env, alice.key, { body: `@${BOB} and @${OUTSIDER}, see this` })
    await comment(env, bob.key, { body: `Thanks @${ALICE}, and @${nameless.toUpperCase()}` })
    const listed = await json(await api(env, bob.key, 'GET', '/api/sites/site/comments'))
    // Carol and Dan are on the instance but mentioned nowhere; the outsider has no profile, and a
    // name equal to the address is no name.
    expect(listed.names).toEqual({ [ALICE]: 'Alice', [BOB]: 'Bob' })
    const page = await json(await api(env, bob.key, 'GET', '/api/sites/site/comments?path=/other'))
    expect(page.names).toEqual({})
  })

  it('refuses more than 10 mentions in one comment', async () => {
    const { env, alice } = await world()
    const body = Array.from({ length: 11 }, (_, i) => `@p${i}@example.test`).join(' ')
    const res = await api(env, alice.key, 'POST', '/api/sites/site/comments', { body })
    expect(res.status).toBe(400)
  })

  it('emails each person mentioned once, as a mention, and nobody outside the site', async () => {
    const { env, bob, access } = await world()
    await access({ access: 'people', audience: { emails: [BOB] } })
    await settle(env)
    env.mailer.clear()
    // Bob starts a thread mentioning the owner (who would hear of it as a new thread) and Carol,
    // a member the restricted site doesn't name.
    await comment(env, bob.key, { body: `@${ALICE} @${CAROL} the chart is wrong` })
    await settle(env)
    expect(subjects(env, ALICE)).toEqual(['Acme Fling: Bob mentioned you on site'])
    expect(env.mailer.sentTo(ALICE)[0]?.message.text).toContain('the chart is wrong')
    expect(subjects(env, CAROL)).toEqual([])
    expect(subjects(env, BOB)).toEqual([])
  })

  it('an edit emails only the people it newly mentions', async () => {
    const { env, alice } = await world()
    const thread = await comment(env, alice.key, { body: `@${BOB} have a look` })
    await settle(env)
    expect(subjects(env, BOB)).toEqual(['Acme Fling: Alice mentioned you on site'])
    env.mailer.clear()
    const res = await api(env, alice.key, 'PATCH', `/api/sites/site/comments/${thread.id}`, {
      body: `@${BOB} and @${DAN}, have a look; @${OUTSIDER} too`,
    })
    expect(res.status).toBe(200)
    expect((await json(res)).mentionsIgnored).toEqual([OUTSIDER])
    await settle(env)
    expect(subjects(env, DAN)).toEqual(['Acme Fling: Alice mentioned you on site'])
    expect(subjects(env, BOB)).toEqual([])
  })

  it('checks again when sending: a site narrowed meanwhile, or a mention edited out, tells nobody', async () => {
    const { env, alice, access } = await world()
    const thread = await comment(env, alice.key, { body: `@${DAN} and @${CAROL}, a look?` })
    await access({ access: 'people', audience: { emails: [BOB] } })
    await api(env, alice.key, 'PATCH', `/api/sites/site/comments/${thread.id}`, {
      body: `@${BOB} a look?`,
    })
    await settle(env)
    expect(subjects(env, DAN)).toEqual([])
    expect(subjects(env, CAROL)).toEqual([])
    expect(subjects(env, BOB)).toContain('Acme Fling: Alice mentioned you on site')
  })
})
