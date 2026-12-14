import assert from 'node:assert/strict'
import { test } from 'node:test'
import { leaguePaths } from '../scripts/scoreboard.mjs'
import { runScoreWatch, scoreAlertKey } from './score-watch.mjs'

const minute = 60_000
const start = Date.parse('2026-12-14T00:00:00Z')
const repo = 'https://api.github.com/repos/lwtgg/kwip'
const scoreKey = 'scores/v1/live.json'
const commitId = '20261214T000000Z-12345678'
const payloadKey = `snapshots/${commitId}.bin`
const side = { name: 'Team', abbreviation: 'T', color: null, logo: null, score: 2 }
let etag = 0

function fixture(tag = 'NHL', id = 1, state = 'in') {
  return { tag, id, starts_at: start / 1000 - 1800, ends_at: start / 1000 + 7200, always_live: 0,
    name: 'One vs Two', uri_name: `game-${id}`,
    match: { state, detail: 'Live', away: side, home: side, ref: `espn:${leaguePaths[tag].split('/')[1]}:${id}:2` } }
}

function entry(f, observedAt, overrides = {}) {
  return { id: Number(f.id), startsAt: Number(f.starts_at ?? f.start_timestamp), ref: f.match.ref, observedAt,
    match: f.match, ...overrides }
}

function harness({ mode = 'on', token = 'alert-token' } = {}) {
  const objects = new Map()
  const calls = []
  const requests = []
  let openIssue
  let scoreError
  let createStatus
  let beforeCreate
  let mutateRead
  function put(key, data) {
    const bytes = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))
    objects.set(key, { bytes, etag: String(++etag) })
    return objects.get(key)
  }
  const bucket = {
    async get(key, { range } = {}) {
      calls.push(['get', key])
      if (key === scoreKey && scoreError) throw new Error('R2 unavailable')
      const record = objects.get(key)
      if (record) {
        const { bytes, etag } = record
        const body = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes
        const result = { etag, size: bytes.length, range, body: new Response(body).body }
        return mutateRead ? mutateRead(key, result) : result
      }
      return null
    },
    async put(key, data, { onlyIf }) {
      calls.push(['put', key])
      assert.equal(key, scoreAlertKey)
      const current = objects.get(key)
      if (current ? onlyIf.etagMatches !== current.etag : onlyIf.get?.('If-None-Match') !== '*') return null
      return put(key, data)
    },
  }
  const env = { WATCHDOG_STATE: bucket, SCORE_ALERT: mode, GITHUB_ALERT_TOKEN: token, GITHUB_REFRESH_TOKEN: 'unused' }
  return {
    calls, requests, env, put,
    remove: key => objects.delete(key),
    failReads: value => { scoreError = value },
    setReadFilter: filter => { mutateRead = filter },
    rejectCreate: status => { createStatus = status },
    onCreate: handler => { beforeCreate = handler },
    state: () => JSON.parse(objects.get(scoreAlertKey)?.bytes.toString() ?? '{}'),
    issue: () => openIssue,
    listing(items, timestamp = start) {
      const streams = JSON.stringify({ success: true, streams: [{ category: 'Sports', always_live: '0', streams: items }] })
      const vods = '{"success":true,"vods":[]}'
      put(payloadKey, vods + streams)
      const date = new Date(timestamp).toISOString()
      put('current.json', { schema: 1, commitId, payloadKey, size: Buffer.byteLength(vods + streams),
        publishedAt: date, listsVerifiedAt: date, detailsVerifiedAt: date, endpoints: [
          { path: 'vods', offset: 0, length: vods.length },
          { path: 'streams', offset: vods.length, length: Buffer.byteLength(streams) },
        ] })
    },
    scores(generatedAt, observations = [], overrides = {}) {
      put(scoreKey, { schema: 1, seq: Math.floor(generatedAt / minute), generatedAt, basis: commitId,
        events: Object.fromEntries(observations.map(([f, data]) => [`streams/${f.uri_name}`, data])),
        ...overrides })
    },
    tick(now = start, scheduledTime = now) {
      return runScoreWatch(env, scheduledTime, now, async (url, opts) => {
        const { pathname, searchParams, origin } = new URL(url)
        assert.equal(origin, 'https://api.github.com')
        const method = opts.method ?? 'GET'
        const body = opts.body && JSON.parse(opts.body)
        requests.push({ pathname, method, body })
        assert.equal(opts.headers.Authorization, 'Bearer alert-token')
        assert.equal(opts.redirect, 'manual')
        if (pathname === '/search/issues') {
          assert.equal(searchParams.get('q'), 'repo:lwtgg/kwip is:issue is:open label:score-stale')
          const items = openIssue?.state === 'open' ? [openIssue] : []
          return Response.json({ incomplete_results: false, total_count: items.length, items })
        }
        if (pathname === '/repos/lwtgg/kwip/issues' && method === 'POST') {
          assert.deepEqual(body.labels, ['score-stale'])
          assert.equal(body.title, 'Live scores stalled')
          if (createStatus) return new Response(null, { status: createStatus })
          const created = { ...body, number: 9, state: 'open', repository_url: repo, updated_at: new Date(now).toISOString() }
          if (beforeCreate) await beforeCreate(() => { openIssue = created })
          openIssue = created
          return Response.json(openIssue, { status: 201 })
        }
        assert.ok(openIssue)
        if (method === 'GET') return Response.json(openIssue)
        if (method === 'PATCH') Object.assign(openIssue, body)
        openIssue.updated_at = new Date(now).toISOString()
        return Response.json(openIssue, { status: 200 })
      })
    },
  }
}

test('quiet games, missing or overnight scores use four reads and never notify', async () => {
  const h = harness()
  const unmatched = { ...fixture('NHL', 3), match: undefined }
  h.listing([fixture('NHL', 1, 'pre'), fixture('NHL', 2, 'post'), unmatched])
  for (const withScore of [false, true]) {
    if (withScore) h.scores(start - 6 * 60 * minute)
    const result = await h.tick()
    assert.equal(result.expected, 0)
    assert.equal(result.action, 'none')
    assert.equal(result.subrequests, 4)
    assert.equal(result.r2Writes, 0)
  }
  assert.equal(h.requests.length, 0)
})

test('unchanged digits with fresh receipts and a single missed request are healthy', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  for (const lag of [70_000, 150_000]) {
    h.scores(start, [[f, entry(f, start - lag)]])
    const result = await h.tick()
    assert.equal(result.leagues.NHL, lag)
    assert.equal(result.action, 'none')
    assert.equal(result.r2Writes, 0)
  }
})

test('fresh Serie A does not mask stalled NHL, and a duplicate slot cannot confirm', async () => {
  const h = harness()
  const nhl = fixture()
  const serie = fixture('Serie A', 2)
  h.listing([nhl, serie])
  const first = start + 40_000
  const lagging = entry(nhl, start - 7 * minute)
  h.scores(first, [[nhl, lagging], [serie, entry(serie, first)]])
  assert.equal((await h.tick(first, start)).stallReason, 'league-stalled')
  assert.equal((await h.tick(start + minute, start + minute)).action, 'none')
  assert.equal((await h.tick(first + minute, start)).action, 'none')
  assert.equal(h.requests.length, 0)
  h.scores(first + minute, [[nhl, lagging], [serie, entry(serie, first + minute)]])
  const alert = await h.tick(first + minute, start + minute)
  assert.equal(alert.action, 'create')
  assert.equal(alert.subrequests, 8)
  assert.match(h.issue().body, /NHL: 520s lag/)
  assert.doesNotMatch(h.issue().body, /Serie A/)
  assert.equal(h.state().on.issue, 9)
  assert.ok(h.calls.every(([, key]) => ['current.json', payloadKey, scoreKey, scoreAlertKey].includes(key)))
})

test('a different stale league cannot confirm the earlier observation', async () => {
  const h = harness()
  const nhl = fixture()
  const serie = fixture('Serie A', 2)
  h.listing([nhl, serie])
  h.scores(start, [[nhl, entry(nhl, start - 7 * minute)], [serie, entry(serie, start)]])
  await h.tick()
  h.scores(start + minute, [[nhl, entry(nhl, start + minute)], [serie, entry(serie, start - 7 * minute)]])
  assert.equal((await h.tick(start + minute)).action, 'none')
  assert.equal((await h.tick(start + 2 * minute)).action, 'create')
  assert.match(h.issue().body, /Serie A/)
  assert.doesNotMatch(h.issue().body, /NHL/)
})

test('collector dead midgame takes priority over league lag', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  const first = await h.tick()
  assert.equal(first.stallReason, 'collector-stalled')
  assert.equal(first.r2Writes, 1)
  assert.equal((await h.tick(start + minute)).action, 'create')
})

for (const kind of ['overnight', 'missing', 'expired']) {
  test(`newly active league with ${kind} events gets missing grace and subsequent confirmation`, async () => {
    const h = harness()
    const f = fixture()
    h.listing([f])
    if (kind === 'overnight') h.scores(start - 3 * 60 * minute)
    if (kind === 'expired') h.scores(start)
    const first = await h.tick()
    assert.equal(first.leagues.NHL, null)
    assert.equal(first.r2Writes, 1)
    assert.equal((await h.tick(start + minute)).r2Writes, 0)
    if (kind === 'expired') h.scores(start + 6 * minute)
    const stale = await h.tick(start + 6 * minute)
    assert.equal(stale.stallReason, kind === 'expired' ? 'league-stalled' : 'collector-stalled')
    assert.equal(stale.action, 'none')
    assert.equal((await h.tick(start + 7 * minute)).action, 'create')
  })
}

test('invalid, pregame, future and mismatched observations cannot report a league fresh', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  const invalid = [
    { observedAt: start + 5000 },
    { id: 99 },
    { startsAt: f.starts_at + 1 },
    { ref: 'espn:nhl:99:2' },
    { match: { state: 'pre', detail: 'Upcoming', away: { ...side, score: null }, home: { ...side, score: null } } },
    { match: { state: 'in' } },
  ]
  for (const overrides of invalid) {
    h.scores(start + 5000, [[f, entry(f, start - minute, overrides)]])
    const result = await h.tick()
    assert.deepEqual(result.leagues, { NHL: null })
  }
  h.scores(start + 6 * minute, [[f, entry(f, start + 6 * minute, invalid[3])]])
  assert.equal((await h.tick(start + 6 * minute)).stallReason, 'league-stalled')
  assert.equal((await h.tick(start + 7 * minute)).action, 'create')
  assert.match(h.issue().body, /expected espn:nhl:1:2 \| stored espn:nhl:99:2/)
})

test('legacy listing id, URI, timing and always-live fields normalize like the collector', async () => {
  const h = harness()
  const f = fixture()
  const { starts_at, ends_at, uri_name, ...legacy } = f
  h.listing([{ ...legacy, id: '1', uri: uri_name, always_live: undefined,
    start_timestamp: String(starts_at), end_timestamp: String(ends_at) }])
  h.scores(start, [[f, entry(f, start)]])
  assert.deepEqual((await h.tick()).leagues, { NHL: 0 })
})

test('matched final and completed markers satisfy fixtures and a departed fixture clears unpaged state', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  const marker = { id: f.id, startsAt: f.starts_at, tag: f.tag }
  h.scores(start, [], { completed: { 'streams/game-1': { ...marker, startsAt: marker.startsAt - 1 } } })
  assert.deepEqual((await h.tick()).leagues, { NHL: null })
  h.scores(start, [], { completed: { 'streams/game-1': marker } })
  assert.deepEqual((await h.tick()).leagues, {})
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute, { match: { ...f.match, state: 'post' } })]])
  assert.deepEqual((await h.tick()).leagues, {})
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  await h.tick()
  assert.ok(h.state().on.stale)
  h.listing([])
  assert.equal((await h.tick(start + minute)).r2Writes, 1)
  assert.deepEqual(h.state(), { v: 1 })
})

test('old or unreadable feed defers without inspecting or changing an open score issue', async () => {
  const h = harness()
  const f = fixture()
  h.put(scoreAlertKey, { v: 1, on: { issue: 9 } })
  for (const setup of [
    () => h.listing([f], start - 16 * minute),
    () => h.put('current.json', 'invalid'),
    () => { h.listing([f]); h.remove(payloadKey) },
    () => { h.listing([f]); h.setReadFilter((key, obj) => key === payloadKey ? { ...obj, range: undefined } : obj) },
  ]) {
    setup()
    h.calls.length = 0
    const result = await h.tick()
    assert.equal(result.action, 'suppressed')
    assert.equal(result.reason, 'feed-watchdog')
    assert.ok(h.calls.every(([method, key]) => method === 'get' && ['current.json', payloadKey].includes(key)))
    assert.deepEqual(h.state(), { v: 1, on: { issue: 9 } })
  }
  assert.equal(h.requests.length, 0)
})

test('score read errors have independent grace and cannot resolve an issue', async () => {
  const h = harness()
  h.listing([fixture()])
  h.failReads(true)
  const first = await h.tick()
  assert.equal(first.scoreStatus, 'error')
  assert.ok(h.state().on.firstFailureAt)
  assert.equal((await h.tick(start + 6 * minute)).action, 'none')
  assert.equal((await h.tick(start + 7 * minute)).action, 'create')
  assert.match(h.issue().body, /score-state-unavailable/)
  assert.equal((await h.tick(start + 8 * minute)).action, 'none')
  assert.equal(h.issue().state, 'open')
})

test('oversized manifest, score, state and streamed range fail within the body limits', async () => {
  const h = harness()
  h.put('current.json', ' '.repeat(2 * 1024 ** 2 + 1))
  assert.equal((await h.tick()).action, 'suppressed')
  h.listing([fixture()])
  h.put(scoreKey, ' '.repeat(64 * 1024 + 1))
  assert.equal((await h.tick()).scoreStatus, 'invalid')
  h.put(scoreAlertKey, ' '.repeat(1025))
  assert.equal((await h.tick()).stage, 'state-read')
  h.listing([fixture()])
  h.setReadFilter((key, obj) => key === payloadKey ? { ...obj,
    body: new Response(Buffer.alloc(obj.range.length + 1)).body } : obj)
  assert.equal((await h.tick()).action, 'suppressed')
})

test('ambiguous create never repeats POST, including after positive recovery', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  h.onCreate(() => { throw new Error('response lost') })
  await h.tick()
  assert.equal((await h.tick(start + minute)).stage, 'create')
  assert.equal(h.state().on.pendingCreate, true)
  assert.equal((await h.tick(start + 2 * minute)).action, 'unconfirmed')
  h.scores(start + 3 * minute, [[f, entry(f, start + 3 * minute)]])
  assert.equal((await h.tick(start + 3 * minute)).action, 'unconfirmed')
  assert.equal(h.requests.filter(r => r.method === 'POST').length, 1)
})

test('a create that succeeded before its response was lost is adopted by search', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  h.onCreate(accept => {
    accept()
    throw new Error('response lost after acceptance')
  })
  await h.tick()
  await h.tick(start + minute)
  assert.equal(h.state().on.pendingCreate, true)
  assert.equal((await h.tick(start + 2 * minute)).action, 'none')
  assert.equal(h.state().on.pendingCreate, undefined)
  assert.equal(h.state().on.issue, 9)
  assert.equal(h.requests.filter(r => r.method === 'POST').length, 1)
})

test('a missing observation clears on a valid receipt within the grace period', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  await h.tick()
  h.scores(start + 5 * minute, [[f, entry(f, start + 5 * minute)]])
  const result = await h.tick(start + 5 * minute)
  assert.equal(result.r2Writes, 1)
  assert.equal(result.githubRequests, 0)
  assert.deepEqual(h.state(), { v: 1 })
})

test('both modes fit the state limit with every supported league missing', async () => {
  const h = harness({ mode: 'shadow' })
  h.listing(Object.keys(leaguePaths).map((tag, index) => fixture(tag, index + 1)))
  await h.tick()
  await h.tick(start + 6 * minute)
  assert.equal((await h.tick(start + 7 * minute)).wouldAction, 'notify')
  h.env.SCORE_ALERT = 'on'
  await h.tick(start + 8 * minute)
  await h.tick(start + 14 * minute)
  assert.equal((await h.tick(start + 15 * minute)).action, 'create')
  assert.equal(h.state().on.issue, 9)
  assert.ok(Buffer.byteLength(JSON.stringify(h.state())) <= 1024)
})

test('definitive create rejection clears intent and retries only in a later slot', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  h.rejectCreate(422)
  await h.tick()
  const result = await h.tick(start + minute)
  assert.equal(result.reason, 'alert-create-failed')
  assert.equal(result.subrequests, 8)
  assert.equal(h.state().on.pendingCreate, undefined)
  assert.equal((await h.tick(start + 2 * minute, start + minute)).action, 'duplicate')
  h.rejectCreate(undefined)
  assert.equal((await h.tick(start + 2 * minute)).action, 'create')
})

test('concurrent score checks reserve no more than one create', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  await h.tick()
  const results = await Promise.all([h.tick(start + minute), h.tick(start + minute)])
  assert.deepEqual(results.map(r => r.action).sort(), ['conflict', 'create'])
  assert.equal(h.requests.filter(r => r.method === 'POST').length, 1)
})

test('a known issue throttles comments and can be adopted if state is lost', async () => {
  const h = harness()
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  await h.tick()
  await h.tick(start + minute)
  h.remove(scoreAlertKey)
  await h.tick(start + 2 * minute)
  assert.equal((await h.tick(start + 3 * minute)).action, 'none')
  assert.equal(h.state().on.issue, 9)
  h.listing([f], start + 30 * minute)
  assert.equal((await h.tick(start + 30 * minute)).action, 'none')
  assert.equal((await h.tick(start + 32 * minute)).action, 'comment')
  assert.equal((await h.tick(start + 33 * minute)).action, 'none')
  assert.deepEqual(h.requests.filter(r => r.method === 'POST').map(r => r.pathname),
    ['/repos/lwtgg/kwip/issues', '/repos/lwtgg/kwip/issues/9/comments'])
})

for (const quiet of [false, true]) {
  test(`recovery closes after positive ${quiet ? 'cleared publish' : 'live freshness'} evidence`, async () => {
    const h = harness()
    const f = fixture()
    h.listing([f])
    h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
    await h.tick()
    await h.tick(start + minute)
    if (quiet) {
      h.listing([])
      assert.equal((await h.tick(start + 2 * minute)).githubRequests, 0)
      assert.equal(h.issue().state, 'open')
      h.scores(start + 3 * minute)
    } else {
      h.scores(start + 3 * minute, [[f, entry(f, start + 3 * minute)]])
    }
    const result = await h.tick(start + 3 * minute)
    assert.equal(result.action, 'close')
    assert.equal(result.subrequests, 8)
    assert.equal(h.issue().state, 'closed')
    assert.match(h.issue().body, /Recovered: collector seq/)
    assert.deepEqual(h.state(), { v: 1 })
  })
}

test('off has no I/O and shadow decisions do not seed or replace on history', async () => {
  const h = harness({ mode: 'off' })
  assert.equal((await h.tick()).subrequests, 0)
  assert.deepEqual(h.calls, [])
  h.env.SCORE_ALERT = 'shadow'
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  assert.equal((await h.tick()).wouldAction, 'none')
  assert.equal((await h.tick(start + minute)).wouldAction, 'notify')
  assert.equal(h.requests.length, 0)
  assert.equal(h.state().on, undefined)
  h.env.SCORE_ALERT = 'on'
  assert.equal((await h.tick(start + 2 * minute)).action, 'none')
  assert.equal(h.requests.length, 0)
  assert.equal((await h.tick(start + 3 * minute)).action, 'create')
  h.env.SCORE_ALERT = 'shadow'
  h.scores(start + 4 * minute, [[f, entry(f, start + 4 * minute)]])
  assert.equal((await h.tick(start + 4 * minute)).wouldAction, 'close')
  assert.equal(h.state().on.issue, 9)
  assert.equal(h.issue().state, 'open')
})

test('a missing independent token never uses the refresh credential', async () => {
  const h = harness({ token: '' })
  const f = fixture()
  h.listing([f])
  h.scores(start - 7 * minute, [[f, entry(f, start - 7 * minute)]])
  await h.tick()
  const result = await h.tick(start + minute)
  assert.equal(result.reason, 'missing-github-token')
  assert.equal(result.githubRequests, 0)
  assert.equal(h.requests.length, 0)
})
