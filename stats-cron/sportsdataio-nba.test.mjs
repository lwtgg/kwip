import assert from 'node:assert/strict'
import test from 'node:test'
import { matchSportsDataIoNbaBatch } from './sportsdataio-nba.mjs'

// All IDs, dates, participants, statistics and revisions in these box scores
// are hand-authored. The team keys are public franchise abbreviations.
const date = '2032-01-15'
const kickoff = Date.parse('2032-01-16T00:30:00Z')
const observedAt = Date.parse('2032-01-16T03:00:00Z')
const path = 'streams/nba/example'
const updated = '2032-01-15T21:40:00.125'
const options = { date, observedAt }

function target({ away = 'GSW', home = 'NYK', slug = 'example', id = 70001,
  start = kickoff / 1000, ref = 'espn:nba:synthetic-event:synthetic-competition' } = {}) {
  return { item: {
    tag: 'NBA', id, uri_name: 'nba/' + slug, starts_at: start, ends_at: start + 10_800, always_live: 0,
    name: 'Intentionally home first', match: { ref, away: { abbreviation: away }, home: { abbreviation: home } },
  } }
}

function box({ gameId = 70011, away = 'GS', home = 'NY', status = 'InProgress' } = {}) {
  const Game = {
    GameID: gameId, GlobalGameID: gameId + 1000, AwayTeam: away, HomeTeam: home,
    AwayTeamID: away === 'GS' ? 70101 : 70103, HomeTeamID: home === 'NY' ? 70102 : 70104, DateTimeUTC: '2032-01-16T00:30:00',
    DateTime: '2032-01-15T19:30:00', Season: 2032, SeasonType: 1,
    Status: status, Updated: updated, Quarter: 'Half', TimeRemainingMinutes: 0, TimeRemainingSeconds: 0,
  }
  const row = (team, opponent, isHome) => ({
    GameID: gameId, GlobalGameID: Game.GlobalGameID, Team: team, Opponent: opponent,
    TeamID: isHome ? Game.HomeTeamID : Game.AwayTeamID, OpponentID: isHome ? Game.AwayTeamID : Game.HomeTeamID,
    HomeOrAway: isHome ? 'HOME' : 'AWAY', Updated: updated,
  })
  const awayRow = row(away, home, false)
  const homeRow = row(home, away, true)
  return {
    Game,
    TeamGames: [
      { ...homeRow, FieldGoalsMade: 20, FieldGoalsAttempted: 40, ThreePointersMade: 0,
        ThreePointersAttempted: 5, FreeThrowsMade: null, FreeThrowsAttempted: null, Points: 40,
        Rebounds: 0, Turnovers: 1 },
      { ...awayRow, FieldGoalsMade: 15, FieldGoalsAttempted: 29, Rebounds: null, Turnovers: 0 },
    ],
    PlayerGames: [
      { ...awayRow, PlayerID: 70203, Name: 'Example Bench', Games: 0, Minutes: 0, Points: 0 },
      { ...homeRow, PlayerID: 70202, Name: 'Example Home', Games: 1, Minutes: 12, Seconds: 7,
        Points: 6, Rebounds: 0, Assists: 1 },
      { ...awayRow, PlayerID: 70201, Name: 'Example Away', Games: 1, Minutes: 0, Seconds: 0,
        Points: 0, Rebounds: 0, Assists: null },
      { ...homeRow, PlayerID: 70204, Name: 'Example Unspecified', Games: null, Points: null },
    ],
  }
}

const match = (game = box(), fixture = target(), context = options) =>
  matchSportsDataIoNbaBatch([game], [fixture], context).get(path)

test('matches a date slate using verified ordered sides, aliases and Eastern day', () => {
  const second = target({ away: 'BOS', home: 'PHX', slug: 'other', id: 70002, ref: 'espn:nba:another:@0' })
  const matched = matchSportsDataIoNbaBatch(
    [box({ gameId: 70012, away: 'BOS', home: 'PHO' }), box()], [target(), second], options,
  )
  assert.deepEqual([...matched.keys()], [path, 'streams/nba/other'])
  const result = matched.get(path)
  assert.equal(result.providerGameId, 'sportsdataio:nba:70011')
  assert.equal(result.kickoff, kickoff)
  assert.equal(result.gameUpdatedAt, Date.parse('2032-01-16T02:40:00.125Z'))
  assert.equal(result.sourceUpdatedAt, result.gameUpdatedAt)
  assert.equal(result.away.key, 'GS')
  assert.equal(result.home.key, 'NY')
  assert.equal(result.away.abbreviation, 'GSW')
  assert.equal(result.home.abbreviation, 'NYK')
  assert.equal(result.period, 'Half')
  assert.equal(result.clockSeconds, 0)
  assert.equal(result.status, 'live')
  assert.equal(match(box(), target(), { ...options, date: '2032-01-16' }), undefined)
})

test('normalizes team shooting and player totals while retaining zero, null and stable row order', () => {
  const game = box()
  const original = structuredClone(game)
  const result = match(game)
  assert.deepEqual(game, original)
  assert.deepEqual(result.home.totals, {
    updatedAt: result.gameUpdatedAt,
    points: 40, rebounds: 0, turnovers: 1, offensiveRebounds: null, assists: null,
    fieldGoals: { made: 20, attempted: 40 },
    threePointers: { made: 0, attempted: 5 },
    freeThrows: { made: null, attempted: null },
  })
  assert.equal(result.away.totals.rebounds, null)
  assert.equal(result.away.totals.turnovers, 0)
  assert.deepEqual(result.away.players.map(row => row.id), [70201, 70203])
  assert.deepEqual(result.away.players[0], {
    id: 70201, name: 'Example Away', updatedAt: result.gameUpdatedAt,
    position: null, started: null,
    dnp: false, minutes: 0, seconds: 0, points: 0, rebounds: 0, assists: null,
  })
  assert.equal(result.away.players[1].dnp, null)
  assert.equal(result.home.players[0].seconds, 7)
  assert.equal(result.home.players[1].dnp, null)

  game.Game.Status = 'F/OT'
  assert.equal(match(game).status, 'final')
  assert.equal(match(game).away.players[1].dnp, true)
  assert.equal(match(game).home.players[1].dnp, null)
})

test('requires a valid timed NBA listing and identity-matched trusted NBA score ref', () => {
  for (const patch of [
    { tag: 'WNBA' }, { always_live: 1 }, { uri_name: '../other' }, { id: true }, { starts_at: 0 },
    { ends_at: kickoff / 1000 - 1 }, { match: { ...target().item.match, ref: 'espn:wnba:some:game' } },
    { match: { ...target().item.match, ref: 'espn:nba:incomplete' } },
    { match: { ...target().item.match, away: { abbreviation: 'UNKNOWN' } } },
  ]) assert.equal(match(box(), { item: { ...target().item, ...patch } }), undefined)

  const fixture = target()
  const { match: trustedMatch, starts_at, ends_at, ...item } = fixture.item
  fixture.item = { ...item, start_timestamp: String(starts_at), end_timestamp: String(ends_at), id: String(item.id) }
  assert.equal(match(box(), fixture), undefined)
  fixture.score = { path, id: item.id, startsAt: starts_at, ref: trustedMatch.ref, match: trustedMatch }
  assert.ok(match(box(), fixture))
  assert.equal(match(box(), { ...fixture, score: { ...fixture.score, startsAt: starts_at + 1 } }), undefined)
  fixture.item.match = { ...trustedMatch, ref: 'espn:nba:conflicting:ref' }
  assert.equal(match(box(), fixture), undefined)
})

test('allows a 15 minute kickoff discrepancy inclusive and requires correct side order and pinned ID', () => {
  const game = box()
  assert.ok(match(game, target({ start: kickoff / 1000 - 900 })))
  assert.equal(match(game, target({ start: kickoff / 1000 - 901 })), undefined)
  assert.equal(match(game, target({ away: 'NYK', home: 'GSW' })), undefined)
  assert.ok(match(game, { ...target(), expectedGameId: 'sportsdataio:nba:70011' }))
  assert.equal(match(game, { ...target(), expectedGameId: 'sportsdataio:nba:70012' }), undefined)
  assert.equal(match(game, { ...target(), expectedGameId: 70011 }), undefined)
  assert.ok(match(game, { ...target(), expectedTeamIds: { away: 70101, home: 70102 } }))
  assert.equal(match(game, { ...target(), expectedTeamIds: { away: 70102, home: 70101 } }), undefined)
})

test('rejects duplicate or ambiguous provider games, including a malformed competing header', () => {
  const game = box()
  for (const competitor of [
    structuredClone(game),
    box({ gameId: 70013 }),
    Object.assign(box({ gameId: 70013 }), { Game: { ...game.Game, GameID: 70013 } }),
    { Game: { ...box({ gameId: 70013 }).Game, DateTimeUTC: 'unknown' } },
    box({ gameId: 70013, status: 'Postponed' }),
  ]) {
    const fixture = { ...target(), expectedGameId: 'sportsdataio:nba:70011' }
    assert.equal(matchSportsDataIoNbaBatch([game, competitor], [fixture], options).size, 0)
  }
  const duplicateId = box({ away: 'BOS', home: 'PHI' })
  assert.equal(matchSportsDataIoNbaBatch([game, duplicateId], [target()], options).size, 0)
})

test('rejects conflicting listings and all claims to the same game', () => {
  const game = box()
  for (const other of [
    target({ id: 70002, ref: 'espn:nba:another:@0' }),
    target({ slug: 'another', ref: 'espn:nba:another:@1' }),
    target({ slug: 'another', id: 70002, ref: 'espn:nba:synthetic-event:@0' }),
    target({ slug: 'another', id: 70002, ref: 'espn:nba:another:@1' }),
  ]) assert.equal(matchSportsDataIoNbaBatch([game], [target(), other], options).size, 0)

  const competitor = box({ gameId: 70013 })
  competitor.Game.DateTimeUTC = '2032-01-16T00:45:00Z'
  const early = target({ start: kickoff / 1000 - 60, slug: 'early', id: 70002, ref: 'espn:nba:early:@0' })
  assert.equal(matchSportsDataIoNbaBatch([game, competitor], [target(), early], options).size, 0)
})

test('rejects cancelled, postponed, rescheduled, unsupported and undated games', () => {
  for (const status of ['Scheduled', 'Postponed', 'Canceled', 'Delayed', 'Suspended', 'Forfeit', 'NotNecessary', 'live', null]) {
    assert.equal(match(box({ status })), undefined, status)
  }
  for (const patch of [
    { Deleted: true }, { RescheduledGameID: 70012 }, { RescheduledFromGameID: 70012 },
    { DateTimeUTC: null }, { DateTimeUTC: '2032-02-30T00:30:00Z' }, { DateTimeUTC: '2032-01-16T24:00:00Z' },
    { SeasonType: 5 }, { GameID: '70011' }, { AwayTeamID: 70102 }, { TimeRemainingSeconds: 60 },
  ]) {
    const game = box()
    Object.assign(game.Game, patch)
    assert.equal(match(game), undefined)
  }
})

test('rejects mismatched or duplicate nested rows, malformed counts and over-limit input', () => {
  for (const change of [
    game => game.TeamGames.pop(),
    game => { game.TeamGames[0] = game.TeamGames[1] },
    game => { game.PlayerGames[1].PlayerID = game.PlayerGames[0].PlayerID },
    game => { game.TeamGames[0].HomeOrAway = 'AWAY' },
    game => { game.PlayerGames[0].GameID++ },
    game => { game.TeamGames[0].GlobalGameID++ },
    game => { game.PlayerGames[0].TeamID++ },
    game => { game.PlayerGames[0].OpponentID++ },
    game => { game.PlayerGames[0].Season = 2031 },
    game => { game.PlayerGames = [] },
    game => { game.PlayerGames = game.PlayerGames.filter(row => row.HomeOrAway === 'HOME') },
    game => { game.PlayerGames.length = 41 },
    game => { game.TeamGames[1].FieldGoalsMade = 30 },
    game => { game.TeamGames[1].FreeThrowsMade = 2.5 },
    game => { game.TeamGames[1].Rebounds = '1' },
    game => { game.PlayerGames[1].Assists = NaN },
    game => { game.PlayerGames[1].Points = -1 },
    game => { game.PlayerGames[1].Minutes = Infinity },
    game => { game.PlayerGames[0].Seconds = 1 },
  ]) {
    const game = box()
    change(game)
    assert.equal(match(game), undefined, change.toString())
  }
  assert.equal(matchSportsDataIoNbaBatch({ Games: [] }, [], options), null)
  assert.equal(matchSportsDataIoNbaBatch(Array(17).fill(box()), [target()], options), null)
  assert.equal(matchSportsDataIoNbaBatch([], [], { ...options, date: '2032-02-30' }), null)

  const bad = box({ gameId: 70012, away: 'BOS', home: 'PHO' })
  bad.PlayerGames = null
  assert.equal(matchSportsDataIoNbaBatch([bad, box()], [target()], options).size, 1)
})

test('keeps documented timestamps, rejects ambiguous time and accepts explicit offsets', () => {
  const game = box()
  game.Game.DateTimeUTC = '2032-01-15T19:30:00-05:00'
  game.Game.Updated = '2032-01-16T02:40:00.125Z'
  assert.equal(match(game).kickoff, kickoff)
  assert.equal(match(game).gameUpdatedAt, Date.parse('2032-01-16T02:40:00.125Z'))
  game.Game.DateTimeUTC = '2032-07-16T00:30:00Z'
  game.Game.Updated = '2032-07-15T22:45:00'
  for (const row of [...game.PlayerGames, ...game.TeamGames]) row.Updated = null
  const summerKickoff = Date.parse(game.Game.DateTimeUTC)
  assert.equal(match(game, target({ start: summerKickoff / 1000 }),
    { date: '2032-07-15', observedAt: summerKickoff + 10_800_000 }).gameUpdatedAt,
  Date.parse('2032-07-16T02:45:00Z'))
  const lateReceipt = { ...options, observedAt: Date.parse('2032-12-01T00:00:00Z') }
  for (const time of ['2032-11-07T01:30:00', '2032-03-14T02:30:00', '2032-01-15']) {
    game.Game.DateTimeUTC = '2032-01-16T00:30:00Z'
    game.Game.Updated = time
    assert.equal(match(game, target(), lateReceipt), undefined, time)
  }
  game.Game.Updated = '2032-01-16T03:30:00Z'
  assert.equal(match(game), undefined)
  game.Game.Updated = null
  assert.equal(match(game).sourceUpdatedAt, null)
})

test('rejects stale revisions and Final-to-Live regressions, allows downward corrections', () => {
  const final = box({ status: 'Final' })
  const previous = match(final)
  const fixture = { ...target(), previous }
  assert.deepEqual(match(final, fixture), previous)
  assert.equal(match(box(), fixture), undefined)
  assert.equal(match(box({ status: 'Final', gameId: 70099 }), fixture), undefined)
  final.Game.Updated = '2032-01-15T21:41:00'
  final.PlayerGames[1].Updated = '2032-01-15T21:39:00'
  final.PlayerGames[1].Points = 5
  assert.equal(match(final, fixture), undefined)
  final.PlayerGames[1].Updated = '2032-01-15T21:42:00'
  const corrected = match(final, fixture)
  assert.equal(corrected.home.players[0].points, 5)
  assert.equal(corrected.sourceUpdatedAt, Date.parse('2032-01-16T02:42:00Z'))
  assert.equal(match(box({ status: 'Final' }), { ...fixture, previous: corrected }), undefined)
})
