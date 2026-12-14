import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker, { tick } from '../score-cron/index.mjs'
import { leaguePaths } from '../scripts/scoreboard.mjs'

const lease = 'scores/v1/lease.json'
const live = 'scores/v1/live.json'
const current = 'current.json'
const commit = '20261124T200000Z-00112233'
const payload = 'snapshots/20261124T195000Z-11112222.bin'
const minute = 60_000
const kickoff = Date.parse('2026-11-24T20:00:00Z')
const iso = new Date(kickoff).toISOString()
const path = 'streams/away-home'
const item = (extra: any = {}) => ({
  id: '32235', uri_name: 'away-home', name: 'Away vs Home', tag: 'Premier League',
  always_live: 0, starts_at: kickoff / 1000, ends_at: kickoff / 1000 + 7200, ...extra,
})
const matchSide = { name: 'Team', abbreviation: '', color: null, logo: null, score: 0 }
const match = (state: string) => ({ state, detail: '', home: matchSide, away: matchSide })
let version = 0

class Bucket {
  objects = new Map<string, { bytes: Buffer, etag: string }>()
  gets: any[] = []
  puts: any[] = []
  afterGet?: (key: string, object: any) => any
  beforePut?: (key: string, value: any) => Promise<void>

  seed(key: string, body: string | Buffer) {
    this.objects.set(key, { bytes: Buffer.from(body), etag: String(++version) })
  }

  json(key: string) {
    const object = this.objects.get(key)
    return object && JSON.parse(object.bytes.toString())
  }

  listing(items: any[], category: Record<string, unknown> = {}) {
    const other = Buffer.from('{"success":true,"vods":[]}')
    const listing = Buffer.from(JSON.stringify({ success: true, streams: [{ category: 'Sports', ...category, streams: items }] }))
    this.seed(payload, Buffer.concat([other, listing]))
    this.seed(current, JSON.stringify({
      schema: 1, commitId: commit, payloadKey: payload, size: other.length + listing.length,
      publishedAt: iso, listsVerifiedAt: iso, detailsVerifiedAt: iso,
      endpoints: [{ path: 'vods', offset: 0, length: other.length },
        { path: 'streams', offset: other.length, length: listing.length }],
    }))
  }

  async get(key: string, options?: any) {
    this.gets.push({ key, range: options?.range })
    const object = this.objects.get(key)
    if (!object) return null
    const { bytes, etag } = object
    const range = options?.range
    const body = new Response(new Uint8Array(range ? bytes.subarray(range.offset, range.offset + range.length) : bytes)).body
    const result = { size: bytes.byteLength, etag, body, range }
    return this.afterGet ? this.afterGet(key, result) : result
  }

  async put(key: string, body: string, options: any) {
    const value = JSON.parse(body)
    this.puts.push({ key, value })
    await this.beforePut?.(key, value)
    const current = this.objects.get(key)
    const condition = options.onlyIf
    const matches = condition instanceof Headers ? !current && condition.get('If-None-Match') === '*'
      : !!current && condition.etagMatches === current.etag
    if (!matches) return null
    this.seed(key, body)
    return this.objects.get(key)
  }
}

function event(score = 2, state = 'in', index = 0, logo?: string) {
  const suffix = index || ''
  return { id: String(100 + index), competitions: [{
    id: String(300 + index), date: iso,
    status: { type: { state, description: 'In Progress' }, period: 1, displayClock: '7:42' },
    competitors: [
      { homeAway: 'away', score: '0', team: { displayName: 'Away' + suffix, logo } },
      { homeAway: 'home', score: String(score), team: { displayName: 'Home' + suffix, logo } },
    ],
  }] }
}

function board(...events: any[]) {
  return new Response(JSON.stringify({ day: { date: '2026-11-24' }, events }))
}

function run(bucket: Bucket, scheduledTime: number, fetcher: any = async () => board(event()),
  extra: Record<string, unknown> = {}) {
  return tick({ bucket, scheduledTime, now: () => scheduledTime + 4_000, fetcher, log: () => {}, ...extra })
}

function deferred() {
  let resolve!: () => void
  const pending = new Promise<void>(done => { resolve = done })
  return { pending, resolve }
}

test('reads only the streams range and collects early kickoff, score corrections and a provider final', async () => {
  const bucket = new Bucket()
  bucket.listing([item({ match: match('pre') })])
  const scores = [2, 3, 2, 2]
  for (const [index, score] of scores.entries()) {
    const scheduledTime = kickoff + (index - 3) * minute
    const state = index === 3 ? 'post' : 'in'
    const metrics = await run(bucket, scheduledTime, async (url: string, options: RequestInit) => {
      assert.equal(url, 'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard')
      assert.equal(options.redirect, 'manual')
      return board(event(score, state))
    })
    const value = bucket.json(live)
    assert.equal(metrics.status, 'published')
    assert.equal(metrics.bytes, bucket.objects.get(live)?.bytes.length)
    assert.equal(metrics.leagues[0]?.day, '2026-11-24')
    assert.equal(value.schema, 1)
    assert.equal(value.basis, commit)
    assert.equal(value.seq, scheduledTime / minute)
    assert.deepEqual(value.events[path], {
      id: 32235, startsAt: kickoff / 1000, ref: 'espn:eng.1:100:300', observedAt: scheduledTime + 4_000,
      match: { state, detail: state === 'post' ? 'Final' : '7:42',
        away: { ...matchSide, name: 'Away' }, home: { ...matchSide, name: 'Home', score } },
      ...(state === 'post' ? { finalSince: scheduledTime + 4_000 } : {}),
    })
  }
  const manifest = bucket.json(current)
  assert.equal(bucket.gets.filter(get => get.key === payload).length, scores.length)
  assert.ok(bucket.gets.filter(get => get.key === payload).every(get => {
    const { offset, length } = manifest.endpoints[1]
    return get.range.offset === offset && get.range.length === length
  }))
  assert.deepEqual(new Set(bucket.puts.map(put => put.key)), new Set([lease, live]))
  assert.deepEqual(Object.keys(worker), ['scheduled'])
})

test('unmatched or invalid fixtures produce no observation and idle ticks do not write or poll', async () => {
  const bucket = new Bucket()
  let calls = 0
  const fetcher = async () => { calls++; return board() }
  bucket.listing([
    item({ id: 0 }), item({ id: '0002' }), item({ id: '9007199254740993' }),
    item({ id: -2 }), item({ always_live: 1 }), item({ tag: 'toString' }),
    item({ starts_at: kickoff / 1000 + 3600 }), item({ ends_at: 0 }),
    item({ starts_at: kickoff / 1000 - 86400, ends_at: kickoff / 1000 - 80000, match: match('in') }),
  ].map((entry, index) => ({ ...entry, uri_name: `invalid-${index}` })))
  assert.equal((await run(bucket, kickoff, fetcher)).status, 'idle')
  assert.equal(calls, 0)
  assert.equal(bucket.puts.length, 0)
  bucket.listing([item()])
  assert.equal((await run(bucket, kickoff, fetcher)).status, 'published')
  assert.deepEqual(bucket.json(live).events, {})
  assert.equal(calls, 1)
  bucket.listing([item({ uri_name: '../fixture' })])
  assert.equal((await run(bucket, kickoff + minute, fetcher)).status, 'snapshot-error')
  assert.equal(calls, 1)
})

test('a bounded still-live fixture is polled and an expired final drops without restarting polling', async () => {
  const bucket = new Bucket()
  bucket.listing([item({ ends_at: kickoff / 1000, match: match('in') })])
  let calls = 0
  const fetcher = async () => { calls++; return board(event(2, 'post')) }
  assert.equal((await run(bucket, kickoff + 45 * minute, fetcher)).status, 'published')
  assert.equal((await run(bucket, kickoff + 59 * minute, fetcher)).status, 'published')
  assert.equal(bucket.json(live).events[path].finalSince, kickoff + 45 * minute + 4_000)
  assert.equal((await run(bucket, kickoff + 60 * minute, fetcher)).status, 'cleared')
  assert.equal((await run(bucket, kickoff + 61 * minute, fetcher)).status, 'idle')
  assert.equal(calls, 2)
  assert.deepEqual(bucket.json(live).events, {})
  bucket.listing([])
  assert.equal((await run(bucket, kickoff + 62 * minute, fetcher)).status, 'cleared')
  assert.equal((await run(bucket, kickoff + 63 * minute, fetcher)).status, 'idle')
  assert.deepEqual(bucket.json(live).completed, {})
})

test('matches legacy timing aliases and category defaults while respecting explicit listing fields', async () => {
  const bucket = new Bucket()
  const legacy = item({ starts_at: null, ends_at: undefined, always_live: undefined,
    start_timestamp: String(kickoff / 1000), end_timestamp: String(kickoff / 1000 + 7200) })
  bucket.listing([
    legacy,
    { ...legacy, id: 2, uri_name: 'channel', always_live: '1', tag: 'NFL' },
    { ...legacy, id: 3, uri_name: 'upcoming', starts_at: kickoff / 1000 + 3600, tag: 'NBA' },
    { ...legacy, id: 4, uri_name: 'ended', ends_at: kickoff / 1000 - 2400,
      start_timestamp: kickoff / 1000 - 7200, tag: 'NHL' },
  ], { always_live: '0' })
  const metrics = await run(bucket, kickoff)
  assert.equal(metrics.eligible, 3)
  assert.equal(metrics.targets, 1)
  assert.deepEqual(metrics.leagues.map(({ tag }) => tag), ['Premier League'])
  assert.equal(bucket.json(live).events[path].startsAt, kickoff / 1000)

  const channels = new Bucket()
  channels.listing([legacy], { always_live: '1' })
  assert.equal((await run(channels, kickoff, async () => assert.fail('unexpected upstream call'))).status, 'idle')
  channels.listing([{ ...legacy, always_live: '0' }], { always_live: '1' })
  assert.equal((await run(channels, kickoff)).status, 'published')
  assert.equal(channels.json(live).events[path].startsAt, kickoff / 1000)
})

test('outages and incomplete scoreboards preserve the original observation for a bounded age and identity', async () => {
  const bucket = new Bucket()
  bucket.listing([item()])
  await run(bucket, kickoff)
  const entry = bucket.json(live).events[path]
  const transport = { failure: 'transport', errorType: 'TypeError' }
  const invalidBody = { status: 200, failure: 'invalid-body' }
  const ok = { status: 200, ok: true, day: '2026-11-24' }
  const cases: [() => Promise<Response>, object][] = [
    [async () => new Response(null, { status: 503 }), { status: 503, failure: 'http' }],
    [async () => { throw new TypeError('private transport details') }, transport],
    [async () => new Response(new ReadableStream({ start: controller => controller.error(new TypeError('private transport details')) })),
      { ...transport, status: 200 }],
    [async () => new Response('private malformed response'), invalidBody],
    [async () => Response.json({ events: {} }), invalidBody],
    [async () => new Response(null, { status: 302, headers: { location: 'https://example.com/private' } }),
      { status: 302, failure: 'http' }],
    [async () => board(), ok],
    [async () => board(event(NaN)), ok],
    [async () => {
      const game = event()
      return board({ ...game, competitions: [{ ...game.competitions[0], date: { toString: null } }] })
    }, ok],
    [async () => new Response(new Uint8Array(2 * 1024 ** 2 + 1)), invalidBody],
  ]
  for (const [index, [failing, expected]] of cases.entries()) {
    const metrics = await run(bucket, kickoff + (index + 1) * minute, failing)
    assert.deepEqual(metrics.leagues, [{ tag: 'Premier League', durationMs: 0, ...expected }])
    assert.deepEqual(bucket.json(live).events[path], entry)
  }
  await run(bucket, kickoff + 15 * minute, async () => board())
  assert.deepEqual(bucket.json(live).events, {})
  await run(bucket, kickoff + 16 * minute)
  bucket.listing([item({ id: 1234 })])
  await run(bucket, kickoff + 17 * minute, async () => board())
  assert.deepEqual(bucket.json(live).events, {})
})

test('rejects malformed manifests, wrong ranges and oversized stream reads before provider I/O', async () => {
  const bucket = new Bucket()
  const fetcher = async () => assert.fail('unexpected upstream read')
  for (const alter of [
    ({ size, ...manifest }: any) => ({ ...manifest, size: size + 1 }),
    (manifest: any) => ({ ...manifest, payloadId: '20261124T200000Z-11112222' }),
    (manifest: any) => ({ ...manifest, endpoints: [manifest.endpoints[0], { ...manifest.endpoints[1], offset: 0 }] }),
    (manifest: any) => ({ ...manifest, commitId: 'invalid' }),
  ]) {
    bucket.listing([item()])
    bucket.seed(current, JSON.stringify(alter(bucket.json(current))))
    assert.equal((await run(bucket, kickoff, fetcher)).status, 'snapshot-error')
  }
  bucket.seed(current, ' '.repeat(2 * 1024 ** 2 + 1))
  assert.equal((await run(bucket, kickoff, fetcher)).status, 'snapshot-error')
  bucket.listing([item()])
  bucket.afterGet = (key, object) => key === payload ? { ...object, range: { ...object.range, offset: 0 } } : object
  assert.equal((await run(bucket, kickoff, fetcher)).status, 'snapshot-error')
  bucket.listing([item()])
  bucket.afterGet = (key, object) => key === payload ? { ...object, body: new Response(' '.repeat(2 * 1024 ** 2 + 1)).body } : object
  assert.equal((await run(bucket, kickoff, fetcher)).status, 'snapshot-error')
  assert.equal(bucket.puts.length, 0)
})

test('a blocked R2 read spends the tick budget and cannot initiate a late provider call', async () => {
  const bucket = new Bucket()
  bucket.listing([item()])
  const gate = deferred()
  bucket.afterGet = async (key, object) => {
    if (key === current) await gate.pending
    return object
  }
  assert.equal((await run(bucket, kickoff, async () => assert.fail('unexpected provider call'), { budgetMs: 20 })).status, 'deadline')
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bucket.puts.length, 0)
})

test('a :58 invocation can claim on time and fetch after UTC rollover', async () => {
  const bucket = new Bucket()
  bucket.listing([item()])
  const scheduledTime = kickoff + 58_000
  let clock = scheduledTime
  bucket.beforePut = async key => {
    if (key === lease) clock += 4_000
  }
  const metrics = await run(bucket, scheduledTime, undefined, { now: () => clock })
  assert.equal(metrics.status, 'published')
  assert.equal(metrics.leagues.length, 1)
  assert.deepEqual(bucket.json(lease), { schema: 1, seq: kickoff / minute })
  assert.equal(bucket.json(live).events[path].observedAt, scheduledTime + 4_000)
})

test('a :58 invocation starting at or beyond the next scheduled slot does no I/O', async () => {
  const bucket = new Bucket()
  bucket.listing([item()])
  const scheduledTime = kickoff + 58_000
  for (const delay of [minute, minute + 1]) {
    assert.equal((await run(bucket, scheduledTime, undefined, { now: () => scheduledTime + delay })).status,
      'duplicate-or-delayed')
  }
  assert.deepEqual(bucket.gets, [])
  assert.deepEqual(bucket.puts, [])
})

test('a lease that resolves at the next scheduled slot cannot start provider calls or publish', async () => {
  const bucket = new Bucket()
  bucket.listing([item()])
  const scheduledTime = kickoff + 58_000
  let clock = scheduledTime + 55_000
  bucket.beforePut = async key => {
    if (key === lease) clock = scheduledTime + minute
  }
  const metrics = await run(bucket, scheduledTime, undefined, { now: () => clock })
  assert.equal(metrics.status, 'deadline')
  assert.deepEqual(metrics.leagues, [])
  assert.deepEqual(bucket.puts.map(({ key }) => key), [lease])
})

test('provider timeout leaves time to publish the prior observation, with no upstream retry', async () => {
  const bucket = new Bucket()
  bucket.listing([item()])
  await run(bucket, kickoff)
  const observedAt = bucket.json(live).events[path].observedAt
  let calls = 0
  const result = await run(bucket, kickoff + minute, async (_url: string, { signal }: { signal: AbortSignal }) => {
    calls++
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }, { budgetMs: 200 })
  assert.equal(result.status, 'published')
  assert.deepEqual(result.leagues, [{ tag: 'Premier League', failure: 'deadline', durationMs: 0 }])
  assert.equal(bucket.json(live).events[path].observedAt, observedAt)
  assert.equal(calls, 1)
})

test('deduplicates concurrent minutes and makes one call per supported active league, capped at 16', async () => {
  const bucket = new Bucket()
  bucket.listing(Object.keys(leaguePaths).flatMap((tag, index) => [
    item({ tag, id: index * 2 + 1, uri_name: `event-${index}` }),
    item({ tag, id: index * 2 + 2, uri_name: `other-${index}` }),
  ]))
  const calls: string[] = []
  const fetcher = async (url: string) => { calls.push(url); return board(event()) }
  const scheduledTime = kickoff + 58_000
  const results = await Promise.all([run(bucket, scheduledTime, fetcher), run(bucket, scheduledTime, fetcher)])
  assert.deepEqual(results.map(result => result.status).sort(), ['lease-race', 'published'])
  assert.equal(calls.length, 16)
  assert.equal(new Set(calls).size, 16)
  assert.equal((await run(bucket, scheduledTime, fetcher)).status, 'duplicate-or-delayed')
  assert.equal((await run(bucket, scheduledTime - minute, fetcher, { now: () => scheduledTime })).status, 'duplicate-or-delayed')
  assert.equal(calls.length, 16)
  const published = results.find(result => result.status === 'published')
  assert.equal(published?.subrequests, 22)
})

test('conditional publication cannot overwrite a newer minute and a newer tick can win after a conflict', { timeout: 2000 }, async () => {
  for (const blockNewer of [false, true]) {
    const bucket = new Bucket()
    bucket.listing([item()])
    const blocked = deferred()
    const release = deferred()
    const oldSeq = kickoff / minute
    const newerSeq = oldSeq + 1
    bucket.beforePut = async (key, value) => {
      if (key === live && value.seq === (blockNewer ? newerSeq : oldSeq)) {
        blocked.resolve()
        await release.pending
      }
    }
    const olderCall = deferred()
    const old = run(bucket, kickoff, async () => {
      olderCall.resolve()
      if (blockNewer) await blocked.pending
      return board(event(2))
    })
    await olderCall.pending
    if (!blockNewer) await blocked.pending
    const newer = run(bucket, kickoff + minute, async () => board(event(3)))
    try {
      if (blockNewer) assert.equal((await old).status, 'published')
      else assert.equal((await newer).status, 'published')
    } finally {
      release.resolve()
    }
    const [older, latest] = await Promise.all([old, newer])
    assert.equal(older.status, blockNewer ? 'published' : 'superseded')
    assert.equal(latest.status, 'published')
    assert.equal(bucket.json(live).seq, newerSeq)
    assert.equal(bucket.json(live).events[path].match.home.score, 3)
    assert.equal(bucket.puts.filter(put => put.key === lease).length, 2)
  }
})

test('bounds UTF-8 output and event count, preferring live games on overflow', async () => {
  for (const logo of [undefined, 'https://example.com/' + 'é'.repeat(320)]) {
    const bucket = new Bucket()
    const indices = Array.from({ length: 220 }, (_, index) => index)
    bucket.listing(indices.map(index => item({
      id: index + 1, uri_name: 'x' + index, name: `Away${index || ''} vs Home${index || ''}`,
    })))
    const games = indices.map(index => event(2, index < 10 ? 'pre' : 'in', index, logo))
    const result = await run(bucket, kickoff, async () => board(...games))
    const entries = Object.values<any>(bucket.json(live).events)
    assert.equal(result.status, 'published')
    assert.equal(result.bytes, bucket.objects.get(live)?.bytes.length)
    assert.ok(result.bytes !== undefined)
    assert.ok(result.bytes <= 64 * 1024)
    if (logo) assert.ok(entries.length > 0 && entries.length < 200)
    else assert.equal(entries.length, 200)
    assert.ok(entries.every(entry => entry.match.state === 'in'))
  }
})
