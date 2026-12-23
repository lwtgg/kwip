// Run after pnpm build: node --test tests/game-stats-reader.worker.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { GAME_STATS_BYTES, gameStatsUrl } from '../app/utils/liveGameStatsWire.ts'
import { gameStatsObjectKey } from '../server/utils/live-game-stats.ts'
import { statsFixtureObject } from './fixtures/nba-game-stats.mjs'

const wrangler = createRequire(import.meta.resolve('wrangler'))
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare')
const server = resolve(process.env.KWIP_TEST_OUTPUT || '.output', 'server')
const chunks = await readdir(join(server, 'chunks'), { recursive: true })
const modules = ['index.mjs', ...chunks.filter(path => path.endsWith('.mjs')).map(path => join('chunks', path))]
const now = Math.floor(Date.now() / 1000)
const team = (name, abbreviation, score) => ({ name, abbreviation, score, logo: null, color: null })
const ref = 'espn:nba:synthetic:fixture'
const wrongRef = 'espn:nba:synthetic:other'
const match = {
  ref, state: 'in', detail: 'Q4 2:00', away: team('Miami Heat', 'MIA', 98), home: team('Houston Rockets', 'HOU', 94),
}
const item = {
  id: 32235, tag: 'NBA', always_live: 0, uri_name: 'basketball/miami % houston',
  name: 'Houston Rockets vs Miami Heat', starts_at: now - 600, ends_at: now + 7200, match,
}
const path = 'streams/' + item.uri_name
const fixture = { path, id: item.id, startsAt: item.starts_at, ref }
const url = gameStatsUrl(path)
const scoreKey = 'scores/v1/live.json'
const { body, key } = await statsFixtureObject({ item }, now * 1000)
const commitId = '20261216T000000Z-01234567'
const payloadKey = 'snapshots/' + commitId + '.bin'

function start(t, { enabled = true, liveScores = true, feedBase = '/api/feed', statsBinding = 'FIXTURE_STATS' } = {}) {
  const outbound = []
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [
      { type: 'ESModule', path: join(server, 'fixture-worker.mjs'), contents: `
        import worker from './index.mjs'
        export default { async fetch(request, env, ctx) {
          const reads = []
          const wrapped = { ...env }
          for (const name of ['FEED_SNAPSHOTS', 'FIXTURE_STATS']) {
            wrapped[name] = { get(...args) {
              reads.push(name + ':' + args[0])
              return env[name].get(...args)
            } }
          }
          const result = await worker.fetch(request, wrapped, ctx)
          const response = new Response(result.body, result)
          response.headers.set('x-fixture-reads', JSON.stringify(reads))
          return response
        } }
      ` },
      ...modules.map(path => ({ type: 'ESModule', path: join(server, path) })),
    ],
    modulesRoot: server,
    compatibilityDate: '2025-07-15', compatibilityFlags: ['nodejs_compat'],
    bindings: {
      NUXT_PUBLIC_LIVE_GAME_STATS: String(enabled), NUXT_PUBLIC_LIVE_SCORES: String(liveScores),
      NUXT_PUBLIC_FEED_BASE: feedBase, NUXT_GAME_STATS_BINDING: statsBinding,
    },
    r2Buckets: ['FEED_SNAPSHOTS', 'FIXTURE_STATS'],
    outboundService(request) {
      outbound.push(request.url)
      return new Response(null, { status: 502 })
    },
  }))
  t.after(async () => {
    await mf.dispose()
    assert.deepEqual(outbound, [])
  })
  return mf
}

async function seedFeed(bucket, listing = item, detail = listing) {
  const publishedAt = new Date((now - 30) * 1000).toISOString()
  const entries = [['streams', { success: true, streams: [{ category: 'Sports', streams: [listing] }] }],
    [path, { success: true, data: detail }]]
  const chunks = []
  const endpoints = []
  let size = 0
  for (const [path, json] of entries) {
    const chunk = Buffer.from(JSON.stringify(json))
    endpoints.push({ path, offset: size, length: chunk.length })
    chunks.push(chunk)
    size += chunk.length
  }
  await bucket.put(payloadKey, Buffer.concat(chunks))
  await bucket.put('current.json', JSON.stringify({
    schema: 1, commitId, payloadKey, size, publishedAt, listsVerifiedAt: publishedAt, detailsVerifiedAt: publishedAt, endpoints,
  }))
}

function seedOverlay(bucket, { observedAt = now * 1000, ...overrides } = {}) {
  return bucket.put(scoreKey, JSON.stringify({
    schema: 1, seq: Math.floor(now / 60), generatedAt: now * 1000,
    events: { [path]: { id: item.id, startsAt: item.starts_at, ref, observedAt, match, ...overrides } },
  }))
}

async function get(mf, route = url, status = 200) {
  const response = await mf.dispatchFetch('https://kwip.fyi' + route, { headers: { accept: 'application/json' } })
  assert.equal(response.status, status, route)
  assert.equal(response.headers.get('cache-control'), 'no-store', route)
  const json = await response.json()
  if (status === 404) assert.deepEqual(json, { error: 'Not Found' }, route)
  return { json, reads: JSON.parse(response.headers.get('x-fixture-reads')) }
}

const feedReads = ['FEED_SNAPSHOTS:current.json', 'FEED_SNAPSHOTS:' + payloadKey, 'FEED_SNAPSHOTS:' + payloadKey]
const statsRead = 'FIXTURE_STATS:' + key

test('GET serves the adapter-normalized R2 envelope for a validated packed fixture', async t => {
  const digest = createHash('sha256').update(JSON.stringify([path, item.id, item.starts_at, ref])).digest('hex')
  assert.equal(key, 'stats/v1/nba/by-fixture/' + digest + '.json')
  const mf = start(t)
  const [feed, stats] = await Promise.all([mf.getR2Bucket('FEED_SNAPSHOTS'), mf.getR2Bucket('FIXTURE_STATS')])
  await seedFeed(feed)
  await seedOverlay(feed, { ref: wrongRef })
  await stats.put(key, JSON.stringify({ ...JSON.parse(body), rawProviderField: 'drop this' }))
  const result = await get(mf)
  assert.deepEqual(result.json, JSON.parse(body))
  assert.deepEqual(result.reads, [...feedReads, statsRead])
  assert.equal(result.json.away.players[1].dnp, true)

  for (const bad of [
    '/api/game-stats', '/api/game-stats/', url + '?ignored=1', url + '/',
    '/api/game-stats/basketball%2Fmiami', '/api/game-stats/basketball/%ZZ',
    '/api/game-stats/basketball/%00', '/api/game-stats/basketball//miami',
  ]) assert.deepEqual((await get(mf, bad, 404)).reads, [])
  assert.deepEqual((await get(mf, '/api/game-stats/nba/unlisted', 404)).reads, feedReads.slice(0, 2))
  assert.equal((await mf.dispatchFetch('https://kwip.fyi' + url, { method: 'POST' })).status, 404)
})

test('GET rejects missing, malformed, oversized, stale and mismatched stats objects', async t => {
  const mf = start(t)
  const [feed, stats] = await Promise.all([mf.getR2Bucket('FEED_SNAPSHOTS'), mf.getR2Bucket('FIXTURE_STATS')])
  await seedFeed(feed)
  assert.deepEqual((await get(mf, url, 404)).reads, [...feedReads, statsRead])
  const snapshot = JSON.parse(body)
  for (const invalid of [
    '{', ' '.repeat(GAME_STATS_BYTES + 1), Buffer.from([0xff, 0xff]),
    ...[
      { path: 'streams/other' }, { id: item.id + 1 }, { startsAt: item.starts_at + 1 }, { ref: wrongRef },
      { state: 'in', observedAt: (now - 901) * 1000 }, { observedAt: (now + 30) * 1000 },
    ].map(overrides => JSON.stringify({ ...snapshot, ...overrides })),
  ]) {
    await stats.put(key, invalid)
    assert.deepEqual((await get(mf, url, 404)).reads, [...feedReads, statsRead])
  }
  await stats.put(key, body)
  // A reschedule, relink or listing-ID change cannot read the old key.
  for (const overrides of [{ starts_at: item.starts_at + 60 }, { match: { ...match, ref: wrongRef } }, { id: item.id + 1 }]) {
    await seedFeed(feed, { ...item, ...overrides })
    const { reads } = await get(mf, url, 404)
    assert.equal(reads.length, 4)
    assert.notEqual(reads[3], statsRead)
  }
  await seedFeed(feed, item, { ...item, id: item.id + 1 })
  assert.deepEqual((await get(mf, url, 404)).reads, feedReads)
  await feed.delete('current.json')
  assert.deepEqual((await get(mf, url, 404)).reads, ['FEED_SNAPSHOTS:current.json'])
})

test('GET can use a recent, exact overlay only when the packed score ref is absent and eligible', async t => {
  const mf = start(t)
  const [feed, stats] = await Promise.all([mf.getR2Bucket('FEED_SNAPSHOTS'), mf.getR2Bucket('FIXTURE_STATS')])
  const unpacked = { ...item, match: undefined }
  await seedFeed(feed, unpacked)
  await stats.put(key, body)
  await seedOverlay(feed)
  const withOverlay = [...feedReads, 'FEED_SNAPSHOTS:' + scoreKey]
  assert.deepEqual((await get(mf)).reads, [...withOverlay, statsRead])
  for (const invalid of [
    { id: item.id + 1 }, { startsAt: item.starts_at + 1 }, { ref: 'espn:nfl:synthetic:fixture' },
    { observedAt: (now - 300) * 1000 }, { match: { ...match, away: null } },
  ]) {
    await seedOverlay(feed, invalid)
    assert.deepEqual((await get(mf, url, 404)).reads, withOverlay)
  }
  await seedOverlay(feed, { ref: wrongRef })
  assert.deepEqual((await get(mf, url, 404)).reads, [
    ...withOverlay, 'FIXTURE_STATS:' + await gameStatsObjectKey({ ...fixture, ref: wrongRef }),
  ])
  await seedFeed(feed, { ...unpacked, starts_at: now + 3600 })
  assert.deepEqual((await get(mf, url, 404)).reads, feedReads)
  await seedFeed(feed, { ...item, match: { ...match, ref: 'bogus' } })
  assert.deepEqual((await get(mf, url, 404)).reads, feedReads)
})

test('flag off is a no-store 404 without any reads', async t => {
  const mf = start(t, { enabled: false })
  assert.deepEqual((await get(mf, url, 404)).reads, [])
})

test('an unbound stats bucket is unavailable without loading the feed', async t => {
  const mf = start(t, { statsBinding: 'UNBOUND_STATS' })
  assert.deepEqual((await get(mf, url, 404)).reads, [])
})

test('score overlay fallback requires live scores and the generation feed', async t => {
  for (const options of [{ liveScores: false }, { feedBase: '/fixtures' }]) {
    const mf = start(t, options)
    const feed = await mf.getR2Bucket('FEED_SNAPSHOTS')
    await seedFeed(feed, { ...item, match: undefined })
    await seedOverlay(feed)
    assert.deepEqual((await get(mf, url, 404)).reads, feedReads)
  }
})
