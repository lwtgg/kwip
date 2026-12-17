import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SCORE_BYTES, emptyScores, validateScores, type FeedMatch, type ScoreEntry,
} from '../app/utils/liveScoreWire.ts'
import { readLiveScores } from '../server/utils/live-scores.ts'
import type { SnapshotBucket } from '../server/utils/snapshot.ts'
import {
  effectiveScoreMatch, effectiveScoreObservation, newestScorePayload, scoreFixture, scorePollClosesAt, scoreUpdatesDelayed, selectScores,
  type ScoreSelections,
} from '../app/utils/liveScoreOverlay.ts'

const now = 1_797_192_000_000
const path = 'streams/basketball/hou-mia'
const ref = 'espn:nba:100:101'
const item = {
  uri_name: path.slice(8), id: 42, starts_at: now / 1000 + 180, ends_at: now / 1000 + 7200,
  name: 'Houston Rockets vs. Miami Heat', tag: 'NBA', always_live: 0,
}
function match(score: number | null, state: FeedMatch['state'] = 'in', detail = 'Q2 7:42'): FeedMatch {
  return { state, detail,
    away: { name: 'Miami Heat', abbreviation: 'MIA', color: '#aa0000', logo: null, score },
    home: { name: 'Houston Rockets', abbreviation: 'HOU', color: null, logo: null, score },
  }
}
function entry(observedAt = now, points = 3): ScoreEntry {
  return { id: item.id, startsAt: item.starts_at, ref, observedAt, match: match(points) }
}
function wire(events: Record<string, unknown>, generatedAt = now, seq = Math.floor(generatedAt / 60_000)) {
  return { schema: 1, seq, generatedAt, events, completed: { [path]: { id: item.id } } }
}
const empty: ScoreSelections = new Map()
const snapshot = { ...item, match: { ...match(null, 'pre', ''), ref } }
const fixture = scoreFixture(snapshot, { scorePublishedAt: now - 5_000, scoreObservedAt: { NBA: now - 40_000 } })!

test('score validation sanitizes entries, rejects malformed identity and clocks, and caps in collector order', () => {
  const result = validateScores(wire({
    'streams/../bad': entry(),
    'streams//bad': entry(),
    'vods/no': entry(),
    'streams/bad-ref': { ...entry(), ref: 'NBA:100' },
    'streams/bad-id': { ...entry(), id: '42' },
    'streams/bad-start': { ...entry(), startsAt: -1 },
    'streams/huge-start': { ...entry(), startsAt: Number.MAX_SAFE_INTEGER },
    'streams/future-observation': entry(now + 1),
    'streams/bad-score': entry(now, 1000),
    'streams/missing-score': { ...entry(), match: match(null) },
    'streams/bad-detail': { ...entry(), match: match(2, 'in', 'Q2\n7:42') },
    'streams/bad-logo': { ...entry(), match: { ...match(2), home: { ...match(2).home, logo: 'http://example.com' } } },
    [path]: { ...entry(), finalSince: now - 10000, match: { ...match(3), extra: true } },
    ...Object.fromEntries(Array.from({ length: 210 }, (_, index) => [`streams/match-${index}`, entry()])),
  }), now)
  assert.equal(Object.keys(result.events).length, 200)
  assert.deepEqual(Object.keys(result.events).slice(0, 2), [path, 'streams/match-0'])
  assert.equal(Object.keys(result.events).at(-1), 'streams/match-198')
  assert.deepEqual(result.events[path], entry())
  assert.equal('completed' in result, false)
  assert.equal(validateScores({ ...wire({}), schema: 2 }, now), emptyScores)
  assert.equal(validateScores(wire({}, now + 11_000), now), emptyScores)
  assert.equal(validateScores(wire({}, now, Number.MAX_SAFE_INTEGER), now), emptyScores)
})

function bodyBucket(body: ReadableStream, size: number): SnapshotBucket {
  return { async get(key, options) {
    assert.equal(key, 'scores/v1/live.json')
    assert.equal(options, undefined)
    return { size, etag: '', body, arrayBuffer: () => assert.fail('must stream the object') }
  } }
}

test('reader accepts exact-limit bytes and fails closed on missing, invalid or unavailable objects', async () => {
  const time = Date.now()
  const data = JSON.stringify(wire({ [path]: entry(time) }, time))
  const bytes = Buffer.from(data.padEnd(SCORE_BYTES))
  assert.deepEqual((await readLiveScores(bodyBucket(new Response(bytes).body!, bytes.length))).events[path], entry(time))
  assert.equal(await readLiveScores(bodyBucket(new Response('{').body!, 1)), emptyScores)
  assert.equal(await readLiveScores(bodyBucket(new Response(Uint8Array.of(255)).body!, 1)), emptyScores)
  assert.equal(await readLiveScores({ async get() { return null } }), emptyScores)
  assert.equal(await readLiveScores({ async get() { throw new Error('unavailable') } }), emptyScores)
  assert.equal(await readLiveScores(), emptyScores)
})

test('reader cancels advertised and actual oversize bodies and a stalled stream', async () => {
  for (const declared of [SCORE_BYTES, SCORE_BYTES + 1]) {
    let cancelled = false
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(SCORE_BYTES))
        controller.enqueue(Uint8Array.of(1))
      },
      cancel() { cancelled = true },
    })
    assert.equal(await readLiveScores(bodyBucket(stream, declared)), emptyScores)
    assert.ok(cancelled)
  }
  let cancelled = false
  const stalled = new ReadableStream({ cancel() { cancelled = true } })
  assert.equal(await readLiveScores(bodyBucket(stalled, 10), 5), emptyScores)
  assert.ok(cancelled)

  const late = Promise.withResolvers<Awaited<ReturnType<SnapshotBucket['get']>>>()
  assert.equal(await readLiveScores({ get: () => late.promise }, 5), emptyScores)
  cancelled = false
  const lateBucket = bodyBucket(new ReadableStream({ cancel() { cancelled = true } }), 10)
  late.resolve(await lateBucket.get('scores/v1/live.json'))
  await Promise.resolve()
  assert.ok(cancelled)
})

test('score ordering holds through repeated digits, quiet snapshots, failures and corrections', () => {
  function scores(observed: number, points: number) {
    return validateScores(wire({ [path]: entry(observed, points) }, observed), observed)
  }
  const initial = scores(now, 3)
  let state = selectScores([fixture], empty, initial, now)
  const shown = effectiveScoreMatch(fixture, state)
  assert.equal(shown?.state, 'in')
  assert.equal(shown?.away.score, 3)
  assert.equal(snapshot.match.state, 'pre')

  const later = now + 60_000
  const repeated = scores(later, 3)
  state = selectScores([fixture], state, repeated, later)
  assert.equal(state.get(path)?.at, later)
  assert.equal(effectiveScoreMatch(fixture, state), shown)
  assert.equal(newestScorePayload(repeated, initial), repeated)
  assert.equal(newestScorePayload(repeated, emptyScores), repeated)

  const quietManifest = {
    listsVerifiedAt: later + 60_000, scorePublishedAt: now - 5000, scoreObservedAt: { NBA: now - 40_000 },
  }
  const quiet = scoreFixture(snapshot, quietManifest)!
  state = selectScores([quiet], state, undefined, later + 60_000)
  assert.equal(effectiveScoreMatch(quiet, state), shown)
  const omitted = validateScores(wire({}, later + 60_000), later + 60_000)
  state = selectScores([quiet], state, omitted, later + 120_000)
  assert.equal(effectiveScoreMatch(quiet, state), shown)

  const correction = scores(later + 120_000, 2)
  state = selectScores([quiet], state, correction, later + 120_000)
  assert.equal(effectiveScoreMatch(quiet, state)?.away.score, 2)
  assert.equal(selectScores([quiet], empty, initial, later + 120_000).size, 0)

  const newerSnapshot = { ...quiet, snapshotAt: later + 120_001, match: match(1) }
  state = selectScores([newerSnapshot], state, correction, later + 120_001)
  assert.equal(effectiveScoreMatch(newerSnapshot, state)?.away.score, 1)
  state = selectScores([quiet], state, correction, later + 120_002)
  assert.equal(effectiveScoreMatch(quiet, state)?.away.score, 1)
})

test('identity, kickoff, league, provider ref and snapshot skew gate observations', () => {
  const scores = validateScores(wire({ [path]: entry() }), now)
  for (const changed of [
    { ...fixture, path: `${path}-other` }, { ...fixture, id: 43 }, { ...fixture, startsAt: item.starts_at + 1 },
    { ...fixture, ref: 'espn:nba:other:101' }, { ...fixture, refPrefix: 'espn:nfl:' },
  ]) {
    assert.equal(selectScores([changed], empty, scores, now).size, 0)
    const retained = selectScores([fixture], empty, scores, now)
    assert.equal(selectScores([changed], retained, scores, now).size, 0)
  }
  const legacy = { ...snapshot, match: match(null, 'pre', '') }
  for (const provenance of [{}, { scorePublishedAt: now - 9999 }]) {
    assert.equal(selectScores([scoreFixture(legacy, provenance)!], empty, scores, now).size, 0)
  }
  const knownLegacy = scoreFixture(legacy, { scorePublishedAt: now - 10_000 })!
  assert.equal(selectScores([knownLegacy], empty, scores, now).size, 1)
  assert.equal(selectScores([fixture], empty, scores, fixture.opensAt - 1).size, 0)
  assert.equal(selectScores([], empty, scores, now).size, 0)
  const unscored = scoreFixture(item, { scorePublishedAt: now + 1000 })!
  const enriched = selectScores([unscored], empty, scores, now)
  assert.equal(effectiveScoreMatch(unscored, enriched)?.away.score, 3)
  const differentLeague = scoreFixture({ ...snapshot, match: { ...snapshot.match, ref: 'espn:nfl:100:101' } },
    { scorePublishedAt: now - 40_000 })!
  assert.equal(selectScores([differentLeague], empty, scores, now).size, 0)
})

test('the delay label uses only a matching score receipt, including immutable snapshot observations', () => {
  const live = { ...item, match: { ...match(3), ref } }
  const provenance = { scorePublishedAt: now - 20_000, scoreObservedAt: { NBA: now - 180_000 } }
  const scored = scoreFixture(live, provenance)!
  assert.deepEqual(effectiveScoreObservation(scored, empty), { ref, observedAt: now - 180_000, match: live.match })
  assert.equal(scoreUpdatesDelayed(scored, empty, now - 1), false)
  assert.equal(scoreUpdatesDelayed(scored, empty, now), true)
  assert.equal(scoreUpdatesDelayed(scored, empty, scored.closesAt), false)

  const selected = selectScores([scored], empty, validateScores(wire({ [path]: entry() }), now), now)
  assert.equal(scoreUpdatesDelayed(scored, selected, now), false)
  assert.equal(scoreUpdatesDelayed(scored, selected, now + 180_000), true)
  for (const excluded of [
    { ...live, always_live: 1 },
    { ...live, tag: 'Unsupported' },
    { ...live, match: { ...live.match, state: 'pre' as const } },
    { ...live, match: { ...live.match, state: 'post' as const } },
    { ...live, match: { ...live.match, away: { ...live.match.away, score: null } } },
    { ...live, match: { ...live.match, ref: 'espn:nfl:100:101' } },
    { ...live, match: { ...live.match, ref: undefined } },
  ]) {
    assert.equal(scoreUpdatesDelayed(scoreFixture(excluded, provenance), empty, now), false)
  }

  const legacy = { scorePublishedAt: now - 180_000 }
  assert.equal(scoreUpdatesDelayed(scoreFixture(live, legacy), empty, now), false)
  const replacement = scoreFixture({ ...live, id: item.id + 1 }, legacy)
  assert.equal(scoreUpdatesDelayed(replacement, selected, now + 180_000), false)
  // A legacy publication can win score ordering without supplying an observation time.
  const newerLegacy = scoreFixture(live, { scorePublishedAt: now + 1 })!
  const superseded = selectScores([newerLegacy], selected, undefined, now + 180_000)
  assert.equal(effectiveScoreObservation(scored, superseded), undefined)
  assert.equal(scoreUpdatesDelayed(scored, superseded, now + 180_000), false)
})

test('final corrections remain eligible for 15 minutes and retention ends with the fixture window', () => {
  const final = (time: number, points: number) => validateScores(wire({
    [path]: { ...entry(time), match: match(points, 'post', 'Final') },
  }, time), time)
  let state = selectScores([fixture], empty, final(now, 3), now)
  const closes = scorePollClosesAt(fixture, state)
  assert.equal(closes, now + 15 * 60_000)
  state = selectScores([fixture], state, final(closes - 1, 2), closes - 1)
  assert.equal(effectiveScoreMatch(fixture, state)?.away.score, 2)
  assert.equal(scorePollClosesAt(fixture, state), closes)
  state = selectScores([fixture], state, final(closes, 1), closes)
  assert.equal(effectiveScoreMatch(fixture, state)?.away.score, 2)
  assert.equal(selectScores([fixture], state, undefined, fixture.closesAt).size, 0)
})
