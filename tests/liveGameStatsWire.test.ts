import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  GAME_STATS_BYTES, GAME_STATS_PLAYERS_PER_TEAM, gameStatsUrl, newerGameStats, parseGameStatsSnapshot,
  stablePlayerOrder, statLeader, validateGameStatsSnapshot, type GameStatsFixture,
} from '../app/utils/liveGameStatsWire.ts'

const now = 1_797_192_000_000
const fixture: GameStatsFixture = { path: 'streams/basketball/hou-mia', id: 42, startsAt: now / 1000 - 3600, ref: 'espn:nba:401:402' }

function totals(overrides: Record<string, unknown> = {}) {
  return {
    points: 50, fieldGoalsMade: 20, fieldGoalsAttempted: 41, threePointersMade: 6, threePointersAttempted: 17,
    freeThrowsMade: 4, freeThrowsAttempted: 5, rebounds: 22, offensiveRebounds: 5, assists: 12, turnovers: 7, ...overrides,
  }
}
function player(id: string, overrides: Record<string, unknown> = {}) {
  return { id, name: `Player ${id}`, position: 'G', starter: true, dnp: false, minutes: 20, points: 10, rebounds: 4, assists: 3, ...overrides }
}
function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    schema: 1, ...fixture, providerGameId: '401', observedAt: now - 1000, state: 'in', period: 3, clock: 'Q3 7:42',
    away: { id: '14', name: 'Miami Heat', abbreviation: 'MIA', totals: totals(), players: [player('a1'), player('a2', { dnp: true, minutes: null, points: null, rebounds: null, assists: null })] },
    home: { id: '10', name: 'Houston Rockets', abbreviation: 'HOU', totals: totals(), players: [player('h1', { points: 0 })] },
    ...overrides,
  }
}

test('accepts a valid snapshot and drops unknown fields', () => {
  const parsed = validateGameStatsSnapshot({ ...snapshot(), raw: { provider: true } }, fixture, now)
  assert.ok(parsed)
  assert.equal('raw' in parsed, false)
  assert.equal(parsed.away.players[1]!.dnp, true)
  assert.equal(parsed.home.players[0]!.points, 0)
})

test('rejects a snapshot for any other fixture identity', () => {
  for (const change of [
    { path: 'streams/basketball/bos-was' }, { id: 43 }, { startsAt: fixture.startsAt + 60 }, { ref: 'espn:nba:401:999' },
  ]) {
    assert.equal(validateGameStatsSnapshot(snapshot(change), fixture, now), undefined, JSON.stringify(change))
  }
  // A non-NBA reference is rejected even when the page asks for it.
  const nfl = { ...fixture, ref: 'espn:nfl:401:402' }
  assert.equal(validateGameStatsSnapshot(snapshot({ ref: nfl.ref }), nfl, now), undefined)
})

test('rejects bad time, schema and typed values', () => {
  const bad = [
    { schema: 2 }, { observedAt: now + 60_000 }, { observedAt: fixture.startsAt * 1000 - 7 * 3600_000 }, { observedAt: 1.5 },
    { state: 'live' }, { period: 0 }, { period: 11 }, { clock: '' }, { clock: 'x'.repeat(25) }, { providerGameId: 'a/b' },
    { path: 'streams/../x' },
  ]
  for (const change of bad) assert.equal(validateGameStatsSnapshot(snapshot(change), fixture, now), undefined, JSON.stringify(change))
  const team = (overrides: Record<string, unknown>) => ({ ...snapshot().away, ...overrides })
  for (const away of [
    team({ totals: totals({ points: -1 }) }), team({ totals: totals({ fieldGoalsMade: 42 }) }), team({ totals: totals({ rebounds: '22' }) }),
    team({ totals: { ...totals(), turnovers: undefined } }), team({ players: [player('a1', { points: 1.5 })] }),
    team({ players: [player('a1', { dnp: true })] }), team({ players: [player('a1', { name: 'A\u202eB' })] }),
    team({ id: '10' }), team({ players: [player('h1')] }),
    team({ players: Array.from({ length: GAME_STATS_PLAYERS_PER_TEAM + 1 }, (_, index) => player(`p${index}`)) }),
  ]) assert.equal(validateGameStatsSnapshot(snapshot({ away }), fixture, now), undefined, JSON.stringify(away).slice(0, 80))
})

test('nullable stats stay null and an empty roster is allowed', () => {
  const parsed = validateGameStatsSnapshot(snapshot({
    state: 'pre', period: null, clock: '7:30 PM',
    away: { ...snapshot().away, players: [], totals: Object.fromEntries(Object.keys(totals()).map(key => [key, null])) },
  }), fixture, now)
  assert.ok(parsed)
  assert.equal(parsed.away.totals.points, null)
  assert.deepEqual(parsed.away.players, [])
})

test('enforces the wire byte cap before parsing', () => {
  const body = JSON.stringify(snapshot())
  assert.ok(parseGameStatsSnapshot(body, fixture, now))
  assert.equal(parseGameStatsSnapshot(body + ' '.repeat(GAME_STATS_BYTES), fixture, now), undefined)
  assert.equal(parseGameStatsSnapshot('{', fixture, now), undefined)
  // Multi-byte text counts in bytes, not characters.
  const wide = body + ' '.repeat(GAME_STATS_BYTES / 2 - body.length) + 'é'.repeat(GAME_STATS_BYTES / 4)
  assert.ok(wide.length <= GAME_STATS_BYTES)
  assert.equal(parseGameStatsSnapshot(wide, fixture, now), undefined)
})

test('an older observation never replaces a newer one', () => {
  const first = validateGameStatsSnapshot(snapshot({ observedAt: now - 1000 }), fixture, now)!
  const older = validateGameStatsSnapshot(snapshot({ observedAt: now - 5000 }), fixture, now)!
  const newer = validateGameStatsSnapshot(snapshot({ observedAt: now }), fixture, now)!
  assert.equal(newerGameStats(first, older), first)
  assert.equal(newerGameStats(first, newer), newer)
  assert.equal(newerGameStats(undefined, older), older)
})

test('a remapped provider game id cannot roll the same fixture back', () => {
  const shown = validateGameStatsSnapshot(snapshot({ observedAt: now - 1000 }), fixture, now)!
  const remappedOlder = validateGameStatsSnapshot(snapshot({ observedAt: now - 5000, providerGameId: '999' }), fixture, now)!
  const remappedSame = validateGameStatsSnapshot(snapshot({ observedAt: now - 1000, providerGameId: '999' }), fixture, now)!
  const remappedNewer = validateGameStatsSnapshot(snapshot({ observedAt: now, providerGameId: '999' }), fixture, now)!
  assert.equal(newerGameStats(shown, remappedOlder), shown)
  assert.equal(newerGameStats(shown, remappedSame), remappedSame)
  assert.equal(newerGameStats(shown, remappedNewer), remappedNewer)
  // Another fixture is a reset, not a rollback.
  const other = { ...fixture, id: 43 }
  const reset = validateGameStatsSnapshot(snapshot({ id: 43, observedAt: now - 5000 }), other, now)!
  assert.equal(newerGameStats(shown, reset), reset)
})

test('player order is stable across refreshes', () => {
  const rows = (ids: string[]) => ids.map(id => validateGameStatsSnapshot(snapshot({ away: { ...snapshot().away, players: [player(id)] } }), fixture, now)!.away.players[0]!)
  assert.deepEqual(stablePlayerOrder(undefined, rows(['b', 'a'])), ['b', 'a'])
  assert.deepEqual(stablePlayerOrder(['b', 'a'], rows(['a', 'c', 'b'])), ['b', 'a', 'c'])
  assert.deepEqual(stablePlayerOrder(['b', 'a', 'c'], rows(['c', 'a'])), ['a', 'c'])
})

test('leaders skip empty values and keep the first on a tie', () => {
  const parsed = validateGameStatsSnapshot(snapshot({
    away: { ...snapshot().away, players: [player('a1', { points: 12 }), player('a2', { points: 12, assists: null }), player('a3', { points: null, assists: 0 })] },
  }), fixture, now)!
  assert.equal(statLeader(parsed.away, 'points')?.id, 'a1')
  assert.equal(statLeader(parsed.home, 'points'), undefined)
})

test('builds the read route from the listing path only', () => {
  assert.equal(gameStatsUrl('streams/basketball/hou-mia'), '/api/game-stats/basketball/hou-mia')
  assert.equal(gameStatsUrl('streams/a b/c?d'), '/api/game-stats/a%20b/c%3Fd')
  assert.equal(gameStatsUrl('streams/../x'), undefined)
  assert.equal(gameStatsUrl('vods/x'), undefined)
})
