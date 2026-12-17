import {
  GAME_STATS_BYTES, GAME_STATS_SCHEMA, validateGameStatsSnapshot,
} from '../app/utils/liveGameStatsWire.ts'

function wireTeam({ id, name, abbreviation, totals, players }) {
  const { points, fieldGoals, threePointers, freeThrows, rebounds, offensiveRebounds, assists, turnovers } = totals
  return {
    id: String(id), name, abbreviation,
    totals: {
      points, fieldGoalsMade: fieldGoals.made, fieldGoalsAttempted: fieldGoals.attempted,
      threePointersMade: threePointers.made, threePointersAttempted: threePointers.attempted,
      freeThrowsMade: freeThrows.made, freeThrowsAttempted: freeThrows.attempted,
      rebounds, offensiveRebounds, assists, turnovers,
    },
    players: players.map(row => {
      const dnp = row.dnp === true
      return {
        id: String(row.id), name: row.name, position: row.position,
        starter: row.started === 1, dnp,
        minutes: dnp ? null : row.minutes, points: dnp ? null : row.points,
        rebounds: dnp ? null : row.rebounds, assists: dnp ? null : row.assists,
      }
    }),
  }
}

/** Serialize a matched SportsDataIO candidate for R2. `now` validates its original receipt. */
export function serializeSportsDataIoGameStats(candidate, now) {
  const { fixture, observedAt, providerGameId, status, period: quarter, clockSeconds, away, home } = candidate
  // Game.Quarter only provides an unnumbered OT marker. It can't distinguish multiple overtimes.
  const period = /^[1-4]$/.test(quarter) ? Number(quarter) : null
  const label = period ? 'Q' + period : quarter === 'OT' ? 'OT' : ''
  const remaining = label && clockSeconds !== null
    ? ' ' + Math.floor(clockSeconds / 60) + ':' + String(clockSeconds % 60).padStart(2, '0') : ''
  const clock = status === 'final' ? 'Final' : quarter === 'Half' ? 'Halftime' : label + remaining || 'Live'
  const snapshot = validateGameStatsSnapshot({
    ...fixture, schema: GAME_STATS_SCHEMA, observedAt, period, clock,
    providerGameId: providerGameId.replaceAll(':', '-'),
    state: status === 'final' ? 'post' : 'in',
    away: wireTeam(away), home: wireTeam(home),
  }, fixture, now)
  if (!snapshot) return
  const body = JSON.stringify(snapshot)
  if (new TextEncoder().encode(body).byteLength <= GAME_STATS_BYTES) return body
}
