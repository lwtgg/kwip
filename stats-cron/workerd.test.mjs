import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseGameStatsSnapshot } from '../app/utils/liveGameStatsWire.ts'
import { gameStatsObjectKey } from '../server/game-stats-fixture.ts'
import { providerBoxScore, statsFixtureObject } from '../tests/fixtures/nba-game-stats.mjs'

const require = createRequire(import.meta.resolve('wrangler'))
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
const configPath = fileURLToPath(new URL('./wrangler.jsonc', import.meta.url))
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const providerHost = 'https://api.sportsdata.io'
const providerPath = '/v3/nba/stats/json/BoxScores/'
const gateUrl = 'https://gate.invalid/old-publication'
const fakeKey = 'synthetic-fixture-header'
const controlKey = 'stats/v1/control/nba-sportsdataio.json'
const kickoff = Date.parse('2026-12-17T03:30:00Z') // Dec 16 in US Eastern.
const slot = Date.parse('2026-12-17T05:05:00Z')
const minute = 60_000
const commitId = '20261217T050000Z-01234567'
const payloadKey = 'snapshots/' + commitId + '.bin'
const side = (name, abbreviation) => ({ name, abbreviation, score: 80, color: null, logo: null })
const fixture = (i, startsAt = kickoff / 1000, away = side('Miami Heat', 'MIA'), home = side('Houston Rockets', 'HOU')) => ({
  id: 32000 + i, uri_name: 'nba/synthetic-' + i, name: away.name + ' at ' + home.name,
  tag: 'NBA', always_live: 0, starts_at: startsAt, ends_at: startsAt + 10_800,
  match: { ref: 'espn:nba:event-' + i + ':fixture', state: 'in', detail: 'Q3 2:00', away, home },
})
const first = fixture(1)
const second = fixture(2, kickoff / 1000 + 1200, side('Boston Celtics', 'BOS'), side('New York Knicks', 'NYK'))
const tuple = item => ({ path: 'streams/' + item.uri_name, id: item.id, startsAt: item.starts_at, ref: item.match.ref })
let output
let bundle

before(() => {
  output = mkdtempSync(join(tmpdir(), 'kwip-stats-workerd-'))
  const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))
  execFileSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--config', configPath, '--outdir', output])
  bundle = readFileSync(join(output, 'index.js'), 'utf8')
})
after(() => { if (output) rmSync(output, { recursive: true, force: true }) })

function box(item, points, { final = false, updated = slot - minute } = {}) {
  const source = providerBoxScore(item.starts_at)
  const suffix = item.id - 32000
  const game = {
    ...source.Game,
    GameID: 71000 + suffix, GlobalGameID: 72000 + suffix,
    AwayTeam: item.match.away.abbreviation, HomeTeam: item.match.home.abbreviation,
    AwayTeamID: 73000 + suffix * 2, HomeTeamID: 73001 + suffix * 2,
    Status: final ? 'Final' : 'InProgress', Quarter: final ? '4' : '3',
    Updated: new Date(updated).toISOString(),
  }
  const row = (entry, i) => ({
    ...entry, GameID: game.GameID, Updated: game.Updated,
    Team: entry.HomeOrAway === 'AWAY' ? game.AwayTeam : game.HomeTeam,
    TeamID: entry.HomeOrAway === 'AWAY' ? game.AwayTeamID : game.HomeTeamID,
    ...(entry.PlayerID ? { PlayerID: entry.PlayerID + suffix * 10 } : {}),
    ...(i === 0 ? { Points: points } : {}),
  })
  return { Game: game, TeamGames: source.TeamGames.map(row), PlayerGames: source.PlayerGames.map(row) }
}

async function seedFeed(bucket, items, detailItems = items) {
  const publishedAt = new Date(slot - 5 * minute).toISOString()
  const entries = [['streams', { success: true, streams: [{ category: 'NBA', streams: items }] }],
    ...detailItems.map(item => ['streams/' + item.uri_name, { success: true, data: item }])]
  const chunks = []
  const endpoints = []
  let size = 0
  for (const [path, json] of entries) {
    const body = Buffer.from(JSON.stringify(json))
    chunks.push(body)
    endpoints.push({ path, offset: size, length: body.length })
    size += body.length
  }
  await bucket.put(payloadKey, Buffer.concat(chunks))
  await bucket.put('current.json', JSON.stringify({
    schema: 1, commitId, payloadKey, size, publishedAt, listsVerifiedAt: publishedAt, detailsVerifiedAt: publishedAt, endpoints,
  }))
}

async function setup(t, reply = () => new Response(null, { status: 500 }), gate) {
  const calls = []
  const ticks = []
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    compatibilityDate: config.compatibility_date,
    modules: [
      { type: 'ESModule', path: join(output, 'test.mjs'), contents: `
        import { tick } from './index.js'
        export default { async scheduled({ scheduledTime, cron }, bindings) {
          const env = { ...bindings, STATS_PREVIEW_ENABLED: cron !== 'off' ? 'true' : 'false',
            STATS_PREVIEW_FREEZE: cron === 'freeze' ? 'true' : 'false',
            STATS_PREVIEW_LIVE_SCORES: 'true', SPORTSDATAIO_API_KEY: cron === 'no-key' ? undefined : '${fakeKey}' }
          if (cron === 'hold-write') {
            const bucket = env.GAME_STATS
            env.GAME_STATS = { get: (...args) => bucket.get(...args), async put(key, ...args) {
              if (key.startsWith('stats/v1/nba/by-fixture/')) await fetch('${gateUrl}')
              return bucket.put(key, ...args)
            } }
          }
          await tick({ env, scheduledTime, now: () => scheduledTime + 1000 })
        } }
      ` },
      { type: 'ESModule', path: join(output, 'index.js'), contents: bundle },
    ],
    modulesRoot: output,
    r2Buckets: ['FEED_SNAPSHOTS', 'GAME_STATS'],
    handleStructuredLogs({ message }) {
      if (message.includes('"type":"stats-tick"')) {
        assert.ok(!message.includes(fakeKey))
        ticks.push(JSON.parse(message))
      }
    },
    outboundService(request) {
      if (request.url === gateUrl && gate) return gate()
      calls.push({ url: request.url, header: request.headers.get('ocp-apim-subscription-key'), method: request.method })
      if (new URL(request.url).origin !== providerHost) return new Response(null, { status: 502 })
      return reply(request, calls.length)
    },
  }))
  t.after(() => mf.dispose())
  const [feed, stats, worker] = await Promise.all([
    mf.getR2Bucket('FEED_SNAPSHOTS'), mf.getR2Bucket('GAME_STATS'), mf.getWorker(),
  ])
  async function run(time = slot, cron = '* * * * *') {
    assert.equal((await worker.scheduled({ scheduledTime: new Date(time), cron })).outcome, 'ok')
    const metric = ticks.findLast(line => line.scheduledTime === time)
    assert.ok(metric)
    assert.ok(metric.subrequests <= config.limits.subrequests)
    return metric
  }
  async function stored(item = first, time = slot) {
    const key = await gameStatsObjectKey(tuple(item))
    const object = await stats.get(key)
    const body = await object?.text()
    const snapshot = body && parseGameStatsSnapshot(body, tuple(item), time + 1000)
    return { body, snapshot, key }
  }
  return { calls, feed, stats, run, stored }
}

test('off, frozen, missing credentials, idle and unreadable listings make no outbound calls', async t => {
  const { calls, feed, stats, run } = await setup(t)
  for (const [mode, status] of [['off', 'off'], ['freeze', 'off'], ['no-key', 'missing-credentials']]) {
    const metric = await run(slot, mode)
    assert.equal(metric.status, status)
    assert.equal(metric.subrequests, 0)
  }
  assert.equal((await run()).status, 'listing-error')
  await seedFeed(feed, [first])
  await feed.put(payloadKey, 'bad listing bytes')
  assert.equal((await run()).status, 'listing-error')
  await seedFeed(feed, [{ ...first, starts_at: (slot + minute) / 1000 }])
  assert.equal((await run()).status, 'idle')
  assert.deepEqual(calls, [])
  assert.deepEqual((await stats.list()).objects, [])
})

test('one full Eastern-date response updates two fixtures, preserves lower revisions and stops at final', async t => {
  const batches = [
    [box(first, 82), box(second, 75)],
    [box(first, 88, { updated: slot }), box(second, 80, { updated: slot })],
    [box(first, 4), box(second, 3)],
    [box(first, 110, { final: true, updated: slot + minute }), box(second, 97, { final: true, updated: slot + minute })],
  ]
  const { calls, feed, run, stored } = await setup(t, (_, n) => Response.json(batches[n - 1]))
  await seedFeed(feed, [first, second])
  assert.equal((await run()).published, 2)
  assert.deepEqual(calls, [{ url: providerHost + providerPath + '2026-12-16', header: fakeKey, method: 'GET' }])
  assert.equal((await run()).status, 'duplicate-or-delayed')
  const initial = await stored()
  assert.equal(initial.snapshot.away.totals.points, 82)
  assert.equal(initial.key, (await statsFixtureObject({ item: first }, slot)).key)
  assert.equal((await run(slot + minute)).published, 2)
  const advanced = await stored(first, slot + minute)
  assert.equal(advanced.snapshot.away.totals.points, 88)
  assert.equal(advanced.snapshot.observedAt, slot + minute + 1000)
  assert.equal((await stored(second, slot + minute)).snapshot.away.totals.points, 80)
  assert.equal((await run(slot + 2 * minute)).retained, 2)
  assert.equal((await stored()).body, advanced.body)
  await seedFeed(feed, [first, second].map(item => ({
    ...item, ends_at: (slot - 31 * minute) / 1000, match: { ...item.match, state: 'post' },
  })))
  assert.equal((await run(slot + 3 * minute)).finals, 2)
  const finished = await stored(first, slot + 3 * minute)
  assert.equal(finished.snapshot.state, 'post')
  assert.equal(finished.snapshot.clock, 'Final')
  assert.equal((await run(slot + 4 * minute)).status, 'idle')
  assert.equal(calls.length, 4)
})

test('429 records a bounded durable cooldown and preserves the original receipt', async t => {
  const { calls, feed, stats, run, stored } = await setup(t, (_, n) => n === 2
    ? new Response(null, { status: 429, headers: { 'Retry-After': '125' } })
    : Response.json([box(first, 72 + n)]))
  await seedFeed(feed, [first])
  await run()
  const previous = await stored()
  const rejected = await run(slot + minute)
  assert.equal(rejected.status, 'provider-backoff')
  assert.equal(rejected.provider[0].result, 'rate-limit')
  assert.equal((await (await stats.get(controlKey)).json()).until, slot + 3 * minute + 6000)
  for (const minutes of [2, 3]) assert.equal((await run(slot + minutes * minute)).status, 'backoff')
  assert.equal(calls.length, 2)
  assert.equal((await stored()).body, previous.body)
  assert.equal(previous.snapshot.observedAt, slot + 1000)
  assert.equal((await run(slot + 4 * minute)).published, 1)
  assert.equal(calls.length, 3)
})

test('duplicate and overlapping slots cannot overwrite a newer stored observation', async t => {
  const reached = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { calls, feed, run, stored } = await setup(t,
    (_, n) => Response.json([box(first, n === 1 ? 82 : 91)]),
    async () => { reached.resolve(); await release.promise; return new Response(null) })
  await seedFeed(feed, [first])
  const earlier = run(slot, 'hold-write')
  try {
    await Promise.race([reached.promise, earlier.then(metric => { throw new Error(JSON.stringify(metric)) })])
    assert.equal((await run(slot + minute)).published, 1)
  } finally {
    release.resolve()
  }
  assert.equal((await earlier).retained, 1)
  const newer = await stored(first, slot + minute)
  assert.equal(newer.snapshot.away.totals.points, 91)
  assert.equal(newer.snapshot.observedAt, slot + minute + 1000)
  assert.equal((await run(slot)).status, 'duplicate-or-delayed')
  assert.equal(calls.length, 2)
})

test('simultaneous invocations reserve a slot only once', async t => {
  const { calls, feed, run, stored } = await setup(t, () => Response.json([box(first, 86)]))
  await seedFeed(feed, [first])
  await Promise.all([run(), run()])
  assert.equal(calls.length, 1)
  assert.equal((await stored()).snapshot.away.totals.points, 86)
})

test('uses only the exact fresh overlay and requests each side of Eastern midnight once', async t => {
  const overnight = { ...second, starts_at: (slot - 2 * minute) / 1000, ends_at: (slot + 90 * minute) / 1000 }
  const overlayItem = { ...overnight, match: undefined }
  const { calls, feed, run, stored } = await setup(t, request => Response.json([
    new URL(request.url).pathname.endsWith('2026-12-16') ? box(first, 81) : box(overnight, 40),
  ]))
  await seedFeed(feed, [first, overlayItem])
  const overlay = observedAt => feed.put('scores/v1/live.json', JSON.stringify({
    schema: 1, seq: Math.floor(slot / minute), generatedAt: slot,
    events: { [tuple(overnight).path]: { ...tuple(overnight), observedAt, match: overnight.match } },
  }))
  await overlay(slot - 5 * minute)
  assert.equal((await run()).published, 1)
  assert.equal(calls.length, 1)
  await overlay(slot)
  assert.equal((await run(slot + minute)).published, 2)
  assert.equal((await stored(overnight, slot + minute)).snapshot.away.totals.points, 40)
  assert.deepEqual(calls.slice(1).map(({ url }) => url.slice(-10)), ['2026-12-16', '2026-12-17'])
})

test('oversized streamed bodies and redirects retain snapshots without a same-slot retry', async t => {
  const { calls, feed, run, stored } = await setup(t, (_, n) => {
    if (n === 1) return Response.json([box(first, 77)])
    if (n === 2) {
      const chunk = new Uint8Array(1024 * 1024)
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < 3; i++) controller.enqueue(chunk)
        controller.close()
      } }))
    }
    return new Response(null, { status: 302, headers: { Location: 'https://redirect.invalid/' } })
  })
  await seedFeed(feed, [first])
  await run()
  const previous = await stored()
  assert.equal((await run(slot + minute)).provider[0].result, 'invalid-body')
  assert.equal((await run(slot + 2 * minute)).provider[0].result, 'http')
  assert.equal((await stored()).body, previous.body)
  assert.equal(calls.length, 3)
  assert.ok(calls.every(({ url }) => url.startsWith(providerHost)))
})

test('an open response body reaches the provider deadline and releases the tick into backoff', { timeout: 12_000 }, async t => {
  const { calls, feed, run, stored } = await setup(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('[')) },
  })))
  await seedFeed(feed, [first])
  const result = await run()
  assert.equal(result.status, 'provider-backoff')
  assert.equal(result.provider[0].result, 'provider-deadline')
  assert.ok(result.provider[0].durationMs >= 3800 && result.provider[0].durationMs < 8000)
  assert.equal(calls.length, 1)
  assert.equal((await stored()).body, undefined)
})

test('auth errors and Retry-After beyond the preview limit freeze future slots', async t => {
  for (const [status, headers] of [[403, {}], [429, { 'Retry-After': '172800' }]]) {
    const { calls, feed, run } = await setup(t, () => new Response(null, { status, headers }))
    await seedFeed(feed, [first])
    assert.equal((await run()).status, 'provider-frozen')
    assert.equal((await run(slot + 10 * minute)).status, 'provider-frozen')
    assert.equal(calls.length, 1)
  }
})
