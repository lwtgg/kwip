import { readFileSync } from 'node:fs'
import { matchSportsDataIoNbaBatch } from '../../stats-cron/sportsdataio-nba.mjs'
import { serializeSportsDataIoGameStats } from '../../stats-cron/game-stats-snapshot.mjs'
import { gameStatsObjectKey } from '../../server/utils/live-game-stats.ts'

const eastern = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short' })

// Hand-authored box score for the Miami-at-Houston listing used in browser fixtures.
export function providerBoxScore(startsAt) {
  const Game = {
    GameID: 71001, GlobalGameID: 72001, AwayTeam: 'MIA', HomeTeam: 'HOU',
    AwayTeamID: 73001, HomeTeamID: 73002, DateTimeUTC: new Date(startsAt * 1000).toISOString(),
    Season: new Date(startsAt * 1000).getUTCFullYear(), SeasonType: 1,
    Status: 'F/OT', Quarter: 'OT', TimeRemainingMinutes: 0, TimeRemainingSeconds: 0,
  }
  const away = { GameID: Game.GameID, TeamID: Game.AwayTeamID, Team: Game.AwayTeam, HomeOrAway: 'AWAY' }
  const home = { GameID: Game.GameID, TeamID: Game.HomeTeamID, Team: Game.HomeTeam, HomeOrAway: 'HOME' }
  return {
    Game,
    TeamGames: [
      { ...away, Points: 109, FieldGoalsMade: 40, FieldGoalsAttempted: 83, Rebounds: 37, OffensiveRebounds: 7, Assists: 28 },
      { ...home, Points: 103, Rebounds: 32, OffensiveRebounds: 0, Assists: 24 },
    ],
    PlayerGames: [
      { ...away, PlayerID: 74001, Name: 'Fixture Guard', Games: 1, Started: 1, Position: 'PG',
        Minutes: 31, Seconds: 9, Points: 31, Rebounds: 0, Assists: 9 },
      { ...away, PlayerID: 74002, Name: 'Fixture Bench', Games: 0, Started: 0, Minutes: 0, Points: 0 },
      { ...home, PlayerID: 74003, Name: 'Fixture Forward', Games: 1, Minutes: 20, Points: 0, Assists: null },
    ],
  }
}

export function statsCandidate(target, observedAt, box = providerBoxScore(target.item.starts_at)) {
  return matchSportsDataIoNbaBatch([box], [target], {
    date: eastern.format(target.item.starts_at * 1000), observedAt,
  }).get('streams/' + target.item.uri_name)
}

export async function statsFixtureObject(target, observedAt) {
  const candidate = statsCandidate(target, observedAt)
  if (!candidate) throw new Error('Fixture did not match the hand-authored provider batch')
  const body = serializeSportsDataIoGameStats(candidate, observedAt)
  if (!body) throw new Error('Fixture did not produce a valid game stats snapshot')
  return { key: await gameStatsObjectKey(candidate.fixture), body }
}

if (import.meta.main) {
  const { target, observedAt } = JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(await statsFixtureObject(target, observedAt)))
}
