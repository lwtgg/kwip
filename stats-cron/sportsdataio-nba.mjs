import { feedDetailPath } from '../server/utils/feed-path.ts'

// Schema sources: https://sportsdata.io/developers/api-documentation/nba
// and https://sportsdata.io/developers/data-dictionary/nba.
const maxGames = 16
const maxPlayers = 40
const maxFixtures = 200
const maxSnapshotBytes = 32 * 1024
const kickoffToleranceMs = 15 * 60_000
const futureUpdateToleranceMs = 2 * 60_000
const nbaScoreRef = /^espn:nba:[\w-]{1,64}:(?:[\w-]{1,64}|@\d{1,3})$/
const gamePrefix = 'sportsdataio:nba:'
const positions = new Set(['C', 'F', 'FC', 'G', 'GF', 'PF', 'PG', 'SF', 'SG'])
const activeTeams = new Set(('ATL BOS BKN CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN ' +
  'NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS').split(' '))
// Normalize known abbreviation variants to the same franchise key. Confirm the
// provider's actual keys and numeric IDs with an authorized NBA teams response.
const teamAliases = new Map(Object.entries({
  BRK: 'BKN', GS: 'GSW', NO: 'NOP', NY: 'NYK', PHO: 'PHX', SA: 'SAS', UTAH: 'UTA', WSH: 'WAS',
}))
const eastern = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const encoder = new TextEncoder()

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max
const providerId = value => integer(value, 1, 2_147_483_647)

function listingInteger(value) {
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) value = Number(value)
  return integer(value, 1, Number.MAX_SAFE_INTEGER) ? value : undefined
}

function teamKey(value) {
  const key = teamAliases.get(value) ?? value
  return activeTeams.has(key) ? key : undefined
}

function timestamp(value, localEastern = false) {
  if (typeof value !== 'string' || value.length > 33) return NaN
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value)
  if (!parts) return NaN
  const [, wall, fraction = '', zone] = parts
  const ms = '.' + fraction.padEnd(3, '0').slice(0, 3)
  const asUtc = Date.parse(wall + ms + 'Z')
  if (!Number.isFinite(asUtc) || new Date(asUtc).toISOString().slice(0, 19) !== wall) return NaN
  if (zone) return Date.parse(wall + ms + zone)
  if (!localEastern) return asUtc

  // NBA-era New York has two offsets. Validate against the zone rules to
  // reject the spring gap and the fall overlap without guessing an offset.
  const possible = [asUtc + 4 * 3_600_000, asUtc + 5 * 3_600_000]
    .filter(time => eastern.format(time).replace(' ', 'T') === wall)
  return possible.length === 1 ? possible[0] : NaN
}

function fixtureIdentity(target) {
  const item = target?.item
  if (item?.tag !== 'NBA' || ![0, '0'].includes(item.always_live)) return
  const path = feedDetailPath('streams', item.uri_name)
  const id = listingInteger(item.id)
  const startsAt = listingInteger(item.starts_at ?? item.start_timestamp)
  const endsAt = listingInteger(item.ends_at ?? item.end_timestamp)
  if (!path || id === undefined || startsAt === undefined || endsAt === undefined ||
      endsAt < startsAt || startsAt > 8.64e12) return

  return { path, id, startsAt }
}

function scoreIdentity(target, fixture) {
  const packed = target.item.match
  const overlay = target.score
  if (overlay && (overlay.path !== fixture.path || overlay.id !== fixture.id ||
      overlay.startsAt !== fixture.startsAt || (packed?.ref && overlay.ref !== packed.ref))) return

  const ref = packed?.ref ?? overlay?.ref
  const match = packed?.ref ? packed : overlay?.match
  const away = teamKey(match?.away?.abbreviation)
  const home = teamKey(match?.home?.abbreviation)
  if (typeof ref !== 'string' || !nbaScoreRef.test(ref) || !away || !home || away === home) return
  if (packed?.ref && overlay && (teamKey(overlay.match?.away?.abbreviation) !== away ||
      teamKey(overlay.match?.home?.abbreviation) !== home)) return
  // The ordinal fallback and an explicit competition can refer to the same
  // event. Count both under the ESPN event ID when enforcing uniqueness.
  return { away, home, ref, match, scoreEvent: ref.split(':')[2] }
}

function count(values) {
  const counts = new Map()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

function headers(batch) {
  if (!Array.isArray(batch) || batch.length > maxGames) return null
  return batch.map(box => {
    const game = box?.Game
    return {
      box, game,
      kickoff: timestamp(game?.DateTimeUTC),
      away: teamKey(game?.AwayTeam),
      home: teamKey(game?.HomeTeam),
    }
  })
}

function nullableCount(value, max = 999) {
  if (value == null) return null
  if (integer(value, 0, max)) return value
  throw new InvalidBoxScore()
}

function updateTime(value, observedAt) {
  if (value == null) return null
  const parsed = timestamp(value, true)
  if (!Number.isFinite(parsed) || parsed > observedAt + futureUpdateToleranceMs) throw new InvalidBoxScore()
  return parsed
}

class InvalidBoxScore extends Error {}

function shooting(row, field) {
  const made = nullableCount(row[field + 'Made'])
  const attempted = nullableCount(row[field + 'Attempted'])
  if (made !== null && attempted !== null && made > attempted) throw new InvalidBoxScore()
  return { made, attempted }
}

function normalizePlayer(row, status, updatedAt) {
  const { PlayerID: id, Name: name } = row
  if (!providerId(id) || typeof name !== 'string' || name.length > 50 || !name.trim() ||
      /[\u0000-\u001f\u007f]/.test(name)) throw new InvalidBoxScore()
  const games = nullableCount(row.Games, 1)
  const started = nullableCount(row.Started, 1)
  const position = positions.has(row.Position) ? row.Position : null
  const minutes = nullableCount(row.Minutes, 99)
  const seconds = nullableCount(row.Seconds, 59)
  const points = nullableCount(row.Points)
  const rebounds = nullableCount(row.Rebounds)
  const assists = nullableCount(row.Assists)
  if (games === 0 && [minutes, seconds, points, rebounds, assists].some(value => value > 0)) {
    throw new InvalidBoxScore()
  }
  // Games is the documented zero-or-one participation count. Live zero can
  // still change if the player enters. Confirm final DNP row coverage and the
  // Minutes/Seconds component convention with authorized samples.
  return {
    id, name: name.trim(), updatedAt, position, started,
    dnp: games === 1 ? false : games === 0 && status === 'final' ? true : null,
    minutes, seconds, points, rebounds, assists,
  }
}

function rowSide(row, game, away, home) {
  if (!isRecord(row) || row.GameID !== game.GameID ||
      (row.GlobalGameID != null && row.GlobalGameID !== game.GlobalGameID) ||
      (row.Season != null && row.Season !== game.Season) ||
      (row.SeasonType != null && row.SeasonType !== game.SeasonType)) throw new InvalidBoxScore()
  const side = row.TeamID === away.id && row.Team === away.key ? away :
    row.TeamID === home.id && row.Team === home.key ? home : null
  const opposite = side === away ? home : away
  if (!side ||
      (row.HomeOrAway != null && row.HomeOrAway !== (side === away ? 'AWAY' : 'HOME')) ||
      (row.GlobalTeamID != null && side.globalId != null && row.GlobalTeamID !== side.globalId) ||
      (row.OpponentID != null && row.OpponentID !== opposite.id) ||
      (row.Opponent != null && row.Opponent !== opposite.key)) throw new InvalidBoxScore()
  return side
}

function normalizeBox({ box, game, kickoff }, observedAt) {
  const status = game?.Status === 'InProgress' ? 'live' :
    ['Final', 'F/OT'].includes(game?.Status) ? 'final' : null
  if (!status || (game.Deleted != null && game.Deleted !== false) ||
      game.RescheduledGameID != null || game.RescheduledFromGameID != null ||
      !providerId(game.GameID) || !providerId(game.AwayTeamID) || !providerId(game.HomeTeamID) ||
      game.AwayTeamID === game.HomeTeamID || !providerId(game.GlobalGameID) ||
      !integer(game.Season, 2000, 9999) || ![1, 2, 3].includes(game.SeasonType) ||
      !Array.isArray(box.TeamGames) || box.TeamGames.length !== 2 ||
      !Array.isArray(box.PlayerGames) || box.PlayerGames.length > maxPlayers) return

  const away = { id: game.AwayTeamID, key: game.AwayTeam, globalId: game.GlobalAwayTeamID ?? null,
    totals: null, players: [] }
  const home = { id: game.HomeTeamID, key: game.HomeTeam, globalId: game.GlobalHomeTeamID ?? null,
    totals: null, players: [] }
  if ([away.globalId, home.globalId].some(id => id !== null && !providerId(id)) ||
      (away.globalId !== null && away.globalId === home.globalId)) return

  try {
    const gameUpdatedAt = updateTime(game.Updated, observedAt)
    const playerIds = new Set()
    for (const row of box.TeamGames) {
      const side = rowSide(row, game, away, home)
      if (side.totals) return
      side.totals = {
        updatedAt: updateTime(row.Updated, observedAt),
        points: nullableCount(row.Points), rebounds: nullableCount(row.Rebounds),
        offensiveRebounds: nullableCount(row.OffensiveRebounds), assists: nullableCount(row.Assists),
        turnovers: nullableCount(row.Turnovers),
        fieldGoals: shooting(row, 'FieldGoals'), threePointers: shooting(row, 'ThreePointers'),
        freeThrows: shooting(row, 'FreeThrows'),
      }
    }
    for (const row of box.PlayerGames) {
      const side = rowSide(row, game, away, home)
      const player = normalizePlayer(row, status, updateTime(row.Updated, observedAt))
      if (playerIds.has(player.id)) return
      playerIds.add(player.id)
      side.players.push(player)
    }
    if (!away.players.length || !home.players.length) return
    for (const side of [away, home]) side.players.sort((a, b) => a.id - b.id)
    const period = game.Quarter ?? null
    if (period !== null && !['1', '2', '3', '4', 'Half', 'OT'].includes(period)) return
    const clockMinutes = nullableCount(game.TimeRemainingMinutes, 12)
    const clockSeconds = nullableCount(game.TimeRemainingSeconds, 59)
    if (clockMinutes === 12 && clockSeconds > 0) return
    // These are record update times. The maximum is a freshness hint and
    // does not serve as an atomic revision for the whole box score.
    const clocks = [gameUpdatedAt, away.totals.updatedAt, home.totals.updatedAt,
      ...away.players.map(player => player.updatedAt), ...home.players.map(player => player.updatedAt)]
    const latestUpdate = Math.max(...clocks.filter(time => time !== null))
    const snapshot = {
      providerGameId: gamePrefix + game.GameID,
      globalGameId: game.GlobalGameID,
      sourceUpdatedAt: Number.isFinite(latestUpdate) ? latestUpdate : null,
      gameUpdatedAt,
      kickoff, season: game.Season, seasonType: game.SeasonType,
      status, period, clockSeconds: clockMinutes === null || clockSeconds === null
        ? null : clockMinutes * 60 + clockSeconds,
      away, home,
    }
    if (encoder.encode(JSON.stringify(snapshot)).byteLength <= maxSnapshotBytes) return snapshot
  } catch (error) {
    if (!(error instanceof InvalidBoxScore)) throw error
  }
}

function older(next, previous) {
  return previous != null && (next == null || next < previous)
}

export function canReplaceSportsDataIoSnapshot(next, previous) {
  if (!previous) return true
  if (next.providerGameId !== previous.providerGameId || next.globalGameId !== previous.globalGameId ||
      next.season !== previous.season || next.seasonType !== previous.seasonType ||
      (previous.status === 'final' && next.status !== 'final') ||
      older(next.gameUpdatedAt, previous.gameUpdatedAt) || older(next.sourceUpdatedAt, previous.sourceUpdatedAt)) {
    return false
  }
  return ['away', 'home'].every(key => {
    const side = next[key]
    const old = previous[key]
    const byId = new Map(side.players.map(player => [player.id, player]))
    return side.id === old.id && side.globalId === old.globalId &&
      !older(side.totals.updatedAt, old.totals.updatedAt) &&
      old.players.every(player => !older(byId.get(player.id)?.updatedAt, player.updatedAt))
  })
}

/**
 * Read a parsed SportsDataIO NBA BoxScores date response against current
 * validated listing items. Each target carries `item`, an optional trusted
 * overlay `score: {path, id, startsAt, ref, match}`, a namespaced
 * `expectedGameId` if pinned, optional `expectedTeamIds: {away, home}` from a
 * verified provider crosswalk, and/or a `previous` snapshot for the exact same
 * fixture tuple. The caller verifies the overlay's provenance and freshness.
 *
 * `date` is the requested YYYY-MM-DD Eastern date. `observedAt` and output
 * timestamps use Unix milliseconds; listing times use Unix seconds. Confirm
 * the batch day, offset conventions and record update behavior with live and
 * corrected snapshots. Before parsing, the caller must bound input bytes.
 *
 * Returns null for an invalid batch envelope, otherwise a Map keyed by listing
 * path. The caller owns clock-based eligibility, cancellation invalidation and
 * handling omitted games. Apply receipt and scheduled-slot ordering at storage.
 */
export function matchSportsDataIoNbaBatch(batch, targets, { date, observedAt } = {}) {
  const dateStart = typeof date === 'string' ? timestamp(date + 'T00:00:00') : NaN
  const games = headers(batch)
  if (!games || !Number.isFinite(dateStart) || !integer(observedAt, 1, 8.64e15) ||
      !Array.isArray(targets) || targets.length > maxFixtures) return null

  const fixtures = targets.flatMap(target => {
    const identity = fixtureIdentity(target)
    return identity ? [{ ...identity, ...scoreIdentity(target, identity), target }] : []
  })
  const paths = count(fixtures.map(fixture => fixture.path))
  const ids = count(fixtures.map(fixture => fixture.id))
  const events = count(fixtures.map(fixture => fixture.scoreEvent))
  const gameIds = count(games.map(({ game }) => game?.GameID))
  const globalIds = count(games.map(({ game }) => game?.GlobalGameID))
  const proposals = fixtures.filter(fixture => fixture.scoreEvent).map(fixture => ({
    fixture,
    candidates: games.filter(game => game.away === fixture.away && game.home === fixture.home &&
      (!Number.isFinite(game.kickoff) || Math.abs(game.kickoff - fixture.startsAt * 1000) <= kickoffToleranceMs)),
  }))
  const claims = count(proposals.flatMap(({ candidates }) => candidates))
  const results = new Map()
  for (const { fixture, candidates } of proposals) {
    if (candidates.length !== 1) continue
    const [candidate] = candidates
    const { game, kickoff } = candidate
    const { expectedGameId, expectedTeamIds, previous } = fixture.target
    if (paths.get(fixture.path) !== 1 || ids.get(fixture.id) !== 1 || events.get(fixture.scoreEvent) !== 1 ||
        claims.get(candidate) !== 1 || gameIds.get(game.GameID) !== 1 || globalIds.get(game.GlobalGameID) !== 1 ||
        !Number.isFinite(kickoff) || eastern.format(kickoff).slice(0, 10) !== date ||
        (expectedGameId != null && expectedGameId !== gamePrefix + game.GameID) ||
        (expectedTeamIds != null && (expectedTeamIds.away !== game.AwayTeamID ||
          expectedTeamIds.home !== game.HomeTeamID))) continue
    const snapshot = normalizeBox(candidate, observedAt)
    if (snapshot && canReplaceSportsDataIoSnapshot(snapshot, previous)) {
      const { path, id, startsAt, ref, match } = fixture
      results.set(path, Object.freeze({
        ...snapshot,
        fixture: Object.freeze({ path, id, startsAt, ref }),
        observedAt,
        away: { ...snapshot.away, abbreviation: fixture.away, name: match.away.name },
        home: { ...snapshot.home, abbreviation: fixture.home, name: match.home.name },
      }))
    }
  }
  return results
}
