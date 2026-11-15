import assert from 'node:assert/strict'
import { before, after, test } from 'node:test'
import { InternalWorkHarness, fixtureJob } from './internal-work-helpers.mjs'

const harness = new InternalWorkHarness()
const endpoints = [
  '/api/ingest/devremote',
  '/api/ingest/fourdayweek',
  '/api/ingest/himalayas',
  '/api/ingest/remoteok',
  '/api/ingest/remotive',
  '/api/ingest/trulyremote',
  '/api/ingest/workingnomads',
  '/api/queue/process',
]
const authorized = () => ({ authorization: `Bearer ${harness.token}` })
const partner = () => ({ authorization: `Bearer ${harness.partnerToken}` })
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const cursorOf = raw => Buffer.from(raw, 'utf8').toString('base64url')
const rejectedMethod = status => assert.ok([404, 405].includes(status), `Expected method rejection (404/405), received ${status}`)

// Register teardown before setup so partially failed fixture startup is cleaned up too.
const interrupts = new Map(['SIGINT', 'SIGTERM'].map((signal, index) => {
  const listener = () => {
    void harness.close().then(
      () => process.exit(index === 0 ? 130 : 143),
      (error) => {
        console.error(error)
        process.exit(1)
      },
    )
  }
  process.once(signal, listener)
  return [signal, listener]
}))
after(async () => {
  try {
    await harness.close()
  }
  finally {
    for (const [signal, listener] of interrupts) process.off(signal, listener)
  }
})
before(async () => {
  await harness.start()
}, { timeout: 120000 })

// Keep this as an independently selectable, security-invariant test. Against the
// original build it fails after reporting the actual GET response and mutation.
test('unauthenticated worker GET cannot mutate a seeded queue', { timeout: 30000 }, async (t) => {
  await harness.reset()
  await harness.seedQueue()
  const before = await harness.snapshot()
  const response = await harness.request('/api/queue/process')
  const state = await harness.snapshot()
  t.diagnostic(`GET /api/queue/process: status=${response.status}; body=${response.text}; queue=${before.job_queues.length}->${state.job_queues.length}; jobs=${before.jobs.length}->${state.jobs.length}`)
  assert.deepEqual(state, before, 'Anonymous worker GET mutated the seeded queue/database')
  assert.deepEqual(await harness.attempts(), [], 'Anonymous worker GET attempted provider I/O')
  assert.equal(harness.providerRequests.length, 0)
  rejectedMethod(response.status)
})

test('all internal POST routes reject absent, invalid, or non-header credentials without work', { timeout: 120000 }, async (t) => {
  await harness.reset()
  await harness.seedQueue()
  const variants = [
    { name: 'anonymous', options: {} },
    { name: 'wrong bearer', options: { headers: { authorization: 'Bearer wrong-test-token' } } },
    { name: 'wrong same-length bearer', options: { headers: { authorization: `Bearer ${harness.token.slice(0, -1)}${harness.token.endsWith('a') ? 'b' : 'a'}` } } },
    { name: 'malformed scheme', options: { headers: { authorization: `Basic ${harness.token}` } } },
    { name: 'missing bearer value', options: { headers: { authorization: 'Bearer' } } },
    { name: 'extra bearer material', options: { headers: { authorization: `Bearer ${harness.token} extra` } } },
    { name: 'query-only token', query: `?token=${harness.token}&workerToken=${harness.token}`, options: {} },
    { name: 'cookie-only token', options: { headers: { cookie: `token=${harness.token}; workerToken=${harness.token}; NUXT_WORKER_TOKEN=${harness.token}` } } },
    { name: 'body-only token', options: { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: harness.token, workerToken: harness.token }) } },
  ]
  for (const endpoint of endpoints) {
    for (const variant of variants) {
      await t.test(`${endpoint}: ${variant.name}`, async () => {
        const response = await harness.assertNoWork(() => harness.request(endpoint + (variant.query || ''), { method: 'POST', ...variant.options }))
        assert.equal(response.status, 401)
        assert.equal(response.headers.get('www-authenticate'), 'Bearer')
      })
    }
  }
  assert.deepEqual(await harness.attempts(), [])
  assert.equal(harness.providerRequests.length, 0)
})

test('GET HEAD and unsupported methods never perform internal work even with a valid token', { timeout: 120000 }, async (t) => {
  await harness.reset()
  await harness.seedQueue()
  for (const endpoint of endpoints) {
    for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const authenticated of [false, true]) {
        await t.test(`${method} ${endpoint}: ${authenticated ? 'valid token' : 'anonymous'}`, async () => {
          const response = await harness.assertNoWork(() => harness.request(endpoint, { method, headers: authenticated ? authorized() : {} }))
          // OPTIONS may be answered generically, but must never execute the handler.
          if (method === 'OPTIONS') assert.ok(response.status < 500)
          else rejectedMethod(response.status)
          if (method === 'HEAD') assert.equal(response.text, '')
        })
      }
    }
  }
  assert.deepEqual(await harness.attempts(), [])
  assert.equal(harness.providerRequests.length, 0)
})

test('unconfigured secrets fail closed on every internal POST route and the partner API', { timeout: 120000 }, async (t) => {
  await harness.reset()
  await harness.seedQueue()
  const app = await harness.startApp('', '')
  for (const headers of [{}, partner(), authorized()]) {
    await t.test(`GET /api/v1/jobs: ${headers.authorization ? 'bearer supplied' : 'anonymous'}`, async () => {
      const response = await harness.assertNoWork(() => harness.request('/api/v1/jobs', { headers }, app), app)
      assert.equal(response.status, 503)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    })
  }
  for (const endpoint of endpoints) {
    for (const authenticated of [false, true]) {
      await t.test(`${endpoint}: ${authenticated ? 'bearer supplied' : 'anonymous'}`, async () => {
        const response = await harness.assertNoWork(() => harness.request(endpoint, {
          method: 'POST', headers: authenticated ? authorized() : {},
        }, app), app)
        assert.equal(response.status, 503)
      })
    }
  }
  assert.deepEqual(await harness.attempts(app), [])
  assert.equal(harness.providerRequests.length, 0)
})

test('authorized ingestion and processing persist a real relational job while public reads stay anonymous', { timeout: 60000 }, async () => {
  await harness.reset()
  const hitsBefore = harness.providerRequests.length
  const attemptsBefore = (await harness.attempts()).length
  const ingestion = await harness.request('/api/ingest/remotive', { method: 'POST', headers: authorized() })
  assert.equal(ingestion.status, 200, ingestion.text)
  assert.equal(ingestion.json().queuedCount, 1)
  assert.equal(harness.providerRequests.length, hitsBefore + 1)
  assert.equal(new URL(harness.providerRequests.at(-1), harness.fixtureOrigin).pathname, '/remotive')
  const attempts = await harness.attempts()
  assert.equal(attempts.length, attemptsBefore + 1)
  assert.equal(new URL(attempts.at(-1)).origin, 'https://remotive.com')
  const queued = await harness.snapshot()
  assert.equal(queued.job_queues.length, 1)
  assert.equal(queued.jobs.length, 0)
  assert.equal(queued.job_queues[0].link, fixtureJob.url)
  assert.equal(queued.job_queues[0].job_details.title, fixtureJob.title)
  assert.equal(queued.job_queues[0].job_details.company.name, fixtureJob.company_name)

  const processed = await harness.request('/api/queue/process', { method: 'POST', headers: authorized() })
  assert.equal(processed.status, 200, processed.text)
  const state = await harness.snapshot()
  assert.equal(state.job_queues.length, 0)
  for (const [table, rows] of Object.entries(state)) {
    if (table !== 'job_queues') assert.equal(rows.length, 1, `Expected one persisted ${table} record`)
  }
  const job = state.jobs[0]
  assert.equal(job.id, processed.json().jobId)
  assert.equal(job.link, fixtureJob.url)
  assert.equal(job.title, fixtureJob.title)
  assert.equal(job.description, fixtureJob.description)
  assert.equal(job.salary, fixtureJob.salary)
  assert.equal(job.posted_at, fixtureJob.publication_date.replace('Z', ''))
  assert.equal(state.companies[0].name, fixtureJob.company_name)
  for (const [column, table] of [['company_id', 'companies'], ['duration_id', 'durations'], ['role_id', 'roles'], ['experience_level_id', 'experience_levels']]) {
    assert.equal(job[column], state[table][0].id, `Persisted ${column} references its lookup`)
  }
  for (const [join, lookup, foreignKey] of [['jobs_to_locations', 'locations', 'location_id'], ['jobs_to_tags', 'tags', 'tag_id'], ['jobs_to_benefits', 'benefits', 'benefit_id']]) {
    assert.equal(state[join][0].job_id, job.id)
    assert.equal(state[join][0][foreignKey], state[lookup][0].id)
  }
  assert.deepEqual(await harness.attempts(), attempts, 'Queue processing must not fetch providers')

  const empty = await harness.assertNoWork(() => harness.request('/api/queue/process', { method: 'POST', headers: authorized() }))
  assert.equal(empty.status, 200)
  assert.equal(empty.json().message, 'No jobs in queue')

  const listing = await harness.assertNoWork(() => harness.request('/api/jobs'))
  assert.equal(listing.status, 200)
  assert.equal(listing.json().meta.total, 1)
  assert.equal(listing.json().data[0].id, job.id)
  const detail = await harness.assertNoWork(() => harness.request(`/api/jobs/${job.slug}`))
  assert.equal(detail.status, 200)
  assert.equal(detail.json().id, job.id)
  const filters = await harness.assertNoWork(() => harness.request('/api/filters'))
  assert.equal(filters.status, 200)
  assert.ok(filters.json().roles.some(role => role.slug === state.roles[0].slug))
  const metadata = await harness.assertNoWork(() => harness.request(`/api/metadata/company/${state.companies[0].slug}`))
  assert.equal(metadata.status, 200)
  assert.equal(metadata.json().name, fixtureJob.company_name)
  const sitemap = await harness.assertNoWork(() => harness.request('/api/_sitemap-urls'))
  assert.equal(sitemap.status, 200)
  assert.ok(sitemap.json().some(entry => new URL(entry.loc).pathname === `/jobs/${job.slug}`))

  // Inspect real Nuxt HTML/payload serialization, not source/runtime-config internals.
  const beforePage = await harness.snapshot()
  const page = await harness.request('/')
  assert.deepEqual(await harness.snapshot(), beforePage, 'Public page request changed the database')
  assert.equal(page.status, 200)
  assert.ok(!page.text.includes(harness.token), 'Private worker secret leaked into serialized Nuxt output')
})

test('partner API rejects absent, invalid, worker, or non-header credentials without work', { timeout: 60000 }, async (t) => {
  await harness.reset()
  await harness.seedPartnerJobs([{ createdAt: '2026-01-01 00:00:00' }])
  const token = harness.partnerToken
  const variants = [
    { name: 'anonymous', headers: {} },
    { name: 'wrong bearer', headers: { authorization: 'Bearer wrong-test-token' } },
    { name: 'wrong same-length bearer', headers: { authorization: `Bearer ${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}` } },
    { name: 'worker token', headers: authorized() },
    { name: 'malformed scheme', headers: { authorization: `Basic ${token}` } },
    { name: 'extra bearer material', headers: { authorization: `Bearer ${token} extra` } },
    { name: 'query-only token', query: `?token=${token}&partnerApiToken=${token}&access_token=${token}`, headers: {} },
    { name: 'cookie-only token', headers: { cookie: `token=${token}; partnerApiToken=${token}; NUXT_PARTNER_API_TOKEN=${token}` } },
  ]
  for (const variant of variants) {
    await t.test(variant.name, async () => {
      const response = await harness.assertNoWork(() => harness.request(`/api/v1/jobs${variant.query || ''}`, { headers: variant.headers }))
      assert.equal(response.status, 401)
      assert.equal(response.headers.get('www-authenticate'), 'Bearer')
      assert.equal(response.headers.get('cache-control'), 'no-store')
    })
  }
})

test('partner token cannot call internal ingestion or queue routes', { timeout: 60000 }, async (t) => {
  await harness.reset()
  await harness.seedQueue()
  for (const endpoint of endpoints) {
    await t.test(endpoint, async () => {
      const response = await harness.assertNoWork(() => harness.request(endpoint, { method: 'POST', headers: partner() }))
      assert.equal(response.status, 401)
      assert.equal(response.headers.get('www-authenticate'), 'Bearer')
    })
  }
})

test('partner API returns the documented job shape without side effects', { timeout: 30000 }, async () => {
  await harness.reset()
  await harness.seedPartnerJobs([
    {
      id: uuid(1),
      title: 'Staff Platform Engineer',
      description: '<p>Synthetic platform role.</p>',
      link: 'https://remotive.com/remote-jobs/software-dev/staff-platform-engineer-1',
      salary: '$150000',
      postedAt: '2025-12-24 08:30:00',
      createdAt: '2026-01-02 03:04:05.678912',
      locations: [{ name: 'Worldwide', slug: 'worldwide' }],
      tags: [{ name: 'Node.js', slug: 'nodejs' }],
    },
    {
      id: uuid(2),
      link: 'https://boards.greenhouse.io/partner/jobs/2',
      salary: 'unknown salary',
      createdAt: '2026-01-03 00:00:00',
      locations: [{ name: 'USA Only', slug: 'usa-only' }],
    },
  ])
  const response = await harness.assertNoWork(() => harness.request('/api/v1/jobs', { headers: partner() }))
  assert.equal(response.status, 200, response.text)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(response.headers.get('content-type'), /^application\/json/)
  const body = response.json()
  assert.deepEqual(body.meta, { limit: 50, nextCursor: cursorOf(`2026-01-03T00:00:00.000000Z|${uuid(2)}`), hasMore: false })
  assert.deepEqual(body.data, [
    {
      id: uuid(1),
      title: 'Staff Platform Engineer',
      description: '<p>Synthetic platform role.</p>',
      link: 'https://remotive.com/remote-jobs/software-dev/staff-platform-engineer-1',
      provider: 'remotive',
      postedAt: '2025-12-24T08:30:00.000Z',
      createdAt: '2026-01-02T03:04:05.678Z',
      salary: '$150000',
      company: { name: 'Partner Fixture Company', slug: 'partner-fixture-company' },
      locations: [{ name: 'Worldwide', slug: 'worldwide' }],
      tags: ['Node.js'],
      role: 'Backend',
      experienceLevel: 'Senior',
      duration: 'Full Time',
    },
    {
      id: uuid(2),
      title: 'Partner Fixture Job',
      description: '<p>Synthetic partner job.</p>',
      link: 'https://boards.greenhouse.io/partner/jobs/2',
      provider: null,
      postedAt: '2025-12-01T00:00:00.000Z',
      createdAt: '2026-01-03T00:00:00.000Z',
      salary: null,
      company: { name: 'Partner Fixture Company', slug: 'partner-fixture-company' },
      locations: [{ name: 'USA Only', slug: 'usa-only' }],
      tags: [],
      role: 'Backend',
      experienceLevel: 'Senior',
      duration: 'Full Time',
    },
  ])
  const post = await harness.assertNoWork(() => harness.request('/api/v1/jobs', { method: 'POST', headers: partner() }))
  rejectedMethod(post.status)
})

test('partner API since filters by ingestion time, not posting time', { timeout: 30000 }, async () => {
  await harness.reset()
  await harness.seedPartnerJobs([
    { id: uuid(1), createdAt: '2026-02-28 23:59:59.999999', postedAt: '2026-03-10 00:00:00' },
    { id: uuid(2), createdAt: '2026-03-01 00:00:00', postedAt: '2026-03-10 00:00:00' },
    { id: uuid(3), createdAt: '2026-03-01 00:00:00.000001', postedAt: '2020-01-01 00:00:00' },
    { id: uuid(4), createdAt: '2026-03-02 12:00:00', postedAt: '2020-01-01 00:00:00' },
  ])
  for (const since of ['2026-03-01T00:00:00Z', '2026-03-01T05:45:00+05:45', '2026-02-28T19:00:00.000-05:00']) {
    const response = await harness.request(`/api/v1/jobs?since=${encodeURIComponent(since)}`, { headers: partner() })
    assert.equal(response.status, 200, response.text)
    assert.deepEqual(response.json().data.map(job => job.id), [uuid(3), uuid(4)], since)
  }
})

test('partner API locations filter matches any listed slug', { timeout: 30000 }, async () => {
  await harness.reset()
  await harness.seedPartnerJobs([
    { id: uuid(1), createdAt: '2026-01-01 00:00:01', locations: ['worldwide'] },
    { id: uuid(2), createdAt: '2026-01-01 00:00:02', locations: ['probably-worldwide'] },
    { id: uuid(3), createdAt: '2026-01-01 00:00:03', locations: ['usa-only'] },
    { id: uuid(4), createdAt: '2026-01-01 00:00:04', locations: ['europe', 'worldwide'] },
  ])
  const response = await harness.request('/api/v1/jobs?locations=worldwide,probably-worldwide', { headers: partner() })
  assert.equal(response.status, 200, response.text)
  assert.deepEqual(response.json().data.map(job => job.id), [uuid(1), uuid(2), uuid(4)])
  assert.deepEqual(response.json().data[2].locations.map(location => location.slug).sort(), ['europe', 'worldwide'])
  const none = await harness.request('/api/v1/jobs?locations=antarctica', { headers: partner() })
  assert.deepEqual(none.json(), { data: [], meta: { limit: 50, nextCursor: null, hasMore: false } })
})

test('partner API cursor paging returns every row once in createdAt, id order and stays resumable', { timeout: 30000 }, async () => {
  await harness.reset()
  // Includes identical timestamps (id tie-break) and rows differing only below millisecond precision.
  const specs = [
    { id: uuid(7), createdAt: '2026-01-01 00:00:00.123456' },
    { id: uuid(3), createdAt: '2026-01-01 00:00:00.123456' },
    { id: uuid(5), createdAt: '2026-01-01 00:00:00.123789' },
    { id: uuid(1), createdAt: '2026-01-01 00:00:01' },
    { id: uuid(2), createdAt: '2026-01-01 00:00:02' },
    { id: uuid(6), createdAt: '2026-01-01 00:00:02' },
    { id: uuid(4), createdAt: '2026-01-02 00:00:00' },
  ]
  await harness.seedPartnerJobs(specs)
  const expected = [uuid(3), uuid(7), uuid(5), uuid(1), uuid(2), uuid(6), uuid(4)]
  const page = async (query) => {
    const response = await harness.assertNoWork(() => harness.request(`/api/v1/jobs?${query}`, { headers: partner() }))
    assert.equal(response.status, 200, response.text)
    return response.json()
  }
  const seen = []
  const pages = []
  let cursor = null
  for (let hasMore = true; hasMore;) {
    const { data, meta } = await page(`limit=3${cursor ? `&cursor=${cursor}` : ''}`)
    assert.equal(meta.limit, 3)
    seen.push(...data.map(job => job.id))
    pages.push([data.length, meta.hasMore])
    assert.ok(meta.nextCursor, 'Non-empty pages always return a cursor')
    cursor = meta.nextCursor
    hasMore = meta.hasMore
    assert.ok(pages.length <= 4, 'Cursor paging did not terminate')
  }
  assert.deepEqual(seen, expected)
  assert.deepEqual(pages, [[3, true], [3, true], [1, false]])
  assert.equal(cursor, cursorOf(`2026-01-02T00:00:00.000000Z|${uuid(4)}`), 'Final cursor points at the last returned row')

  // A drained cursor is echoed back, so a stored watermark survives empty polls and picks up later rows.
  assert.deepEqual(await page(`limit=3&cursor=${cursor}`), { data: [], meta: { limit: 3, nextCursor: cursor, hasMore: false } })
  await harness.seedPartnerJobs([{ id: uuid(8), createdAt: '2026-01-03 00:00:00' }])
  const resumed = await page(`limit=3&cursor=${cursor}`)
  assert.deepEqual(resumed.data.map(job => job.id), [uuid(8)])
  assert.deepEqual(resumed.meta, { limit: 3, nextCursor: cursorOf(`2026-01-03T00:00:00.000000Z|${uuid(8)}`), hasMore: false })

  // Exactly `limit` rows with nothing after them is not "more".
  const exact = await page('limit=8')
  assert.equal(exact.data.length, 8)
  assert.equal(exact.meta.hasMore, false)
  const clamped = await page('limit=1000')
  assert.equal(clamped.meta.limit, 100)
  const first = await page('limit=2&since=2026-01-01T00:00:00.5Z')
  assert.deepEqual(first.data.map(job => job.id), [uuid(1), uuid(2)])
  assert.equal(first.meta.hasMore, true)
  const rest = await page(`limit=2&since=2026-01-01T00:00:00.5Z&cursor=${first.meta.nextCursor}`)
  assert.deepEqual(rest.data.map(job => job.id), [uuid(6), uuid(4)])
  assert.equal(rest.meta.hasMore, true)
})

test('partner API rejects invalid since and cursor values', { timeout: 30000 }, async (t) => {
  await harness.reset()
  await harness.seedPartnerJobs([{ createdAt: '2026-01-01 00:00:00' }])
  const invalid = [
    ...['yesterday', '2026-01-01', '2026-01-01T00:00:00', '2026-02-30T00:00:00Z', '2026-01-01T24:00:00Z', ''].map(value => `since=${encodeURIComponent(value)}`),
    ...['garbage', cursorOf('2026-01-01T00:00:00.000000Z'), cursorOf(`2026-01-01T00:00:00.000000Z|not-a-uuid`), cursorOf(`2026-13-01T00:00:00.000000Z|${uuid(1)}`), cursorOf(`2026-01-01T00:00:00+01:00|${uuid(1)}`)].map(value => `cursor=${encodeURIComponent(value)}`),
  ]
  for (const query of invalid) {
    await t.test(query, async () => {
      const response = await harness.assertNoWork(() => harness.request(`/api/v1/jobs?${query}`, { headers: partner() }))
      assert.equal(response.status, 400, response.text)
    })
  }
})
