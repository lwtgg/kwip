import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseGameStatsSnapshot } from '../app/utils/liveGameStatsWire.ts'
import { serializeSportsDataIoGameStats } from '../stats-cron/game-stats-snapshot.mjs'
import { providerBoxScore, statsCandidate } from './fixtures/nba-game-stats.mjs'

const observedAt = Date.parse('2032-01-16T03:00:00Z')
const starts = Date.parse('2032-01-16T00:30:00Z') / 1000
const fixture = { path: 'streams/nba/fixture', id: 50001, startsAt: starts, ref: 'espn:nba:box:competition' }

function target() {
  return { item: {
    id: fixture.id, uri_name: 'nba/fixture', starts_at: starts, ends_at: starts + 14_400,
    always_live: 0, tag: 'NBA', name: 'Fixture Home vs Fixture Away',
    match: { ref: fixture.ref, away: { abbreviation: 'MIA', name: 'Fixture Away' },
      home: { abbreviation: 'HOU', name: 'Fixture Home' } },
  } }
}

test('candidate serializes the accepted receipt, listing identity and precisely mapped wire fields', () => {
  const input = target()
  const candidate = statsCandidate(input, observedAt)!
  input.item.id++
  input.item.match.away.name = 'Changed name'
  assert.ok(Object.isFrozen(candidate.fixture))
  const body = serializeSportsDataIoGameStats(candidate, observedAt + 2000)!
  const snapshot = parseGameStatsSnapshot(body, fixture, observedAt + 2000)!
  assert.deepEqual(JSON.parse(body), snapshot)
  assert.equal(snapshot.observedAt, observedAt)
  assert.equal(snapshot.providerGameId, 'sportsdataio-nba-71001')
  assert.equal(snapshot.state, 'post')
  assert.equal(snapshot.period, null)
  assert.equal(snapshot.clock, 'Final')
  assert.equal(snapshot.away.id, '73001')
  assert.equal(snapshot.away.name, 'Fixture Away')
  assert.equal(snapshot.away.abbreviation, 'MIA')
  assert.equal(snapshot.away.totals.offensiveRebounds, 7)
  assert.equal(snapshot.home.totals.offensiveRebounds, 0)
  assert.equal(snapshot.away.totals.assists, 28)
  assert.equal(snapshot.away.totals.turnovers, null)
  assert.deepEqual(snapshot.away.players, [
    { id: '74001', name: 'Fixture Guard', position: 'PG', starter: true, dnp: false,
      minutes: 31, points: 31, rebounds: 0, assists: 9 },
    { id: '74002', name: 'Fixture Bench', position: null, starter: false, dnp: true,
      minutes: null, points: null, rebounds: null, assists: null },
  ])
  assert.equal(snapshot.home.players[0]?.assists, null)
  assert.equal(snapshot.home.players[0]?.points, 0)
  assert.equal(serializeSportsDataIoGameStats(candidate, observedAt - 11_000), undefined)
})

test('live regulation, halftime and unnumbered overtime preserve documented clock precision', () => {
  for (const [quarter, seconds, period, clock] of [
    ['3', 9, 3, 'Q3 2:09'], ['Half', 0, null, 'Halftime'], ['OT', 8, null, 'OT 2:08'],
    ['4', null, 4, 'Q4'], [null, null, null, 'Live'],
  ] as const) {
    const box = providerBoxScore(starts)
    Object.assign(box.Game, { Status: 'InProgress', Quarter: quarter, TimeRemainingMinutes: 2, TimeRemainingSeconds: seconds })
    const body = serializeSportsDataIoGameStats(statsCandidate(target(), observedAt, box)!, observedAt)!
    const snapshot = parseGameStatsSnapshot(body, fixture, observedAt)!
    assert.deepEqual([snapshot.state, snapshot.period, snapshot.clock], ['in', period, clock])
    assert.equal(snapshot.away.players[1]?.dnp, false)
  }
})

test('candidate that fails the schema cannot become a stats object', () => {
  const box = providerBoxScore(starts)
  box.PlayerGames[0]!.Points = 200
  assert.equal(serializeSportsDataIoGameStats(statsCandidate(target(), observedAt, box)!, observedAt), undefined)
})
