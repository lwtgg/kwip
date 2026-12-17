import { feedDetailPath } from '../../server/utils/feed-path.ts'
import { positiveInteger, scoreRecord, validScoreRef } from './liveScoreWire.ts'

/**
 * The bounded wire format for one game's box score (schema 1).
 *
 * The read route serves this object, and only this object, for one listing path. The browser
 * accepts it only for the exact fixture it was asked about: listing path, listing id, kickoff
 * and the trusted score reference from the feed must all match. Anything else is rejected
 * whole; a snapshot is never partly trusted.
 */
export const GAME_STATS_SCHEMA = 1
/** UTF-8 bytes of the response body. Larger responses are rejected before parsing. */
export const GAME_STATS_BYTES = 32 * 1024
export const GAME_STATS_PLAYERS_PER_TEAM = 20
export const GAME_STATS_SKEW_MS = 10_000
/** Observations from before this long ahead of kickoff cannot describe the game. */
export const GAME_STATS_EARLY_MS = 6 * 60 * 60_000
export const GAME_STATS_POLL_MS = 45_000
export const GAME_STATS_DELAYED_MS = 3 * 60_000
/** Score references that may carry NBA stats. */
export const GAME_STATS_REF_PREFIX = 'espn:nba:'

export type GameStatsState = 'pre' | 'in' | 'post'
export type StatValue = number | null

export interface GameStatsTotals {
  points: StatValue
  fieldGoalsMade: StatValue
  fieldGoalsAttempted: StatValue
  threePointersMade: StatValue
  threePointersAttempted: StatValue
  freeThrowsMade: StatValue
  freeThrowsAttempted: StatValue
  rebounds: StatValue
  offensiveRebounds: StatValue
  assists: StatValue
  turnovers: StatValue
}

export interface GameStatsPlayer {
  /** Stable provider athlete id, unique within the snapshot. */
  id: string
  name: string
  position: string | null
  starter: boolean
  /** Did not play. Every stat is null when set. */
  dnp: boolean
  minutes: StatValue
  points: StatValue
  rebounds: StatValue
  assists: StatValue
}

export interface GameStatsTeam {
  id: string
  name: string
  abbreviation: string
  totals: GameStatsTotals
  players: GameStatsPlayer[]
}

export interface GameStatsSnapshot {
  schema: typeof GAME_STATS_SCHEMA
  /** Listing identity in the feed's `streams/<uri>` form. */
  path: string
  /** Listing id from the feed. */
  id: number
  /** Kickoff, Unix seconds, as the feed's `starts_at`. */
  startsAt: number
  /** The trusted score reference the feed carries for this listing. */
  ref: string
  providerGameId: string
  /** When the provider data was received, Unix milliseconds. */
  observedAt: number
  state: GameStatsState
  /** 1–4 regulation, 5+ overtime, null before tip-off. */
  period: number | null
  /** Display clock such as `Q3 7:42`, `Halftime` or `Final`. */
  clock: string
  away: GameStatsTeam
  home: GameStatsTeam
}

export interface GameStatsFixture {
  path: string
  id: number
  startsAt: number
  ref: string
}

export const GAME_STATS_TOTAL_KEYS = [
  'points', 'fieldGoalsMade', 'fieldGoalsAttempted', 'threePointersMade', 'threePointersAttempted',
  'freeThrowsMade', 'freeThrowsAttempted', 'rebounds', 'offensiveRebounds', 'assists', 'turnovers',
] as const satisfies readonly (keyof GameStatsTotals)[]

const pairs = [
  ['fieldGoalsMade', 'fieldGoalsAttempted'],
  ['threePointersMade', 'threePointersAttempted'],
  ['freeThrowsMade', 'freeThrowsAttempted'],
] as const

function displayText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
    && !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
}

function providerId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,64}$/.test(value)
}

function stat(value: unknown, max: number): value is StatValue {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max)
}

function totals(value: unknown): GameStatsTotals | undefined {
  const record = scoreRecord(value)
  if (!record) return
  const output = {} as GameStatsTotals
  for (const key of GAME_STATS_TOTAL_KEYS) {
    if (!stat(record[key], 999)) return
    output[key] = record[key]
  }
  for (const [made, attempted] of pairs) {
    if (output[made] !== null && output[attempted] !== null && output[made] > output[attempted]) return
  }
  if (output.offensiveRebounds !== null && output.rebounds !== null && output.offensiveRebounds > output.rebounds) return
  return output
}

function player(value: unknown): GameStatsPlayer | undefined {
  const { id, name, position, starter, dnp, minutes, points, rebounds, assists } = scoreRecord(value) ?? {}
  if (!providerId(id) || !displayText(name, 60) || (position !== null && !displayText(position, 4))
    || typeof starter !== 'boolean' || typeof dnp !== 'boolean'
    || !stat(minutes, 99) || !stat(points, 199) || !stat(rebounds, 99) || !stat(assists, 99)) return
  if (dnp && (minutes !== null || points !== null || rebounds !== null || assists !== null)) return
  return { id, name, position, starter, dnp, minutes, points, rebounds, assists }
}

function team(value: unknown): GameStatsTeam | undefined {
  const { id, name, abbreviation, totals: rawTotals, players } = scoreRecord(value) ?? {}
  if (!providerId(id) || !displayText(name, 60) || !displayText(abbreviation, 5)) return
  const parsedTotals = totals(rawTotals)
  if (!parsedTotals || !Array.isArray(players) || players.length > GAME_STATS_PLAYERS_PER_TEAM) return
  const rows: GameStatsPlayer[] = []
  for (const raw of players) {
    const row = player(raw)
    if (!row) return
    rows.push(row)
  }
  return { id, name, abbreviation, totals: parsedTotals, players: rows }
}

export function sameGameStatsFixture(snapshot: Pick<GameStatsSnapshot, keyof GameStatsFixture>, fixture: GameStatsFixture) {
  return snapshot.path === fixture.path && snapshot.id === fixture.id
    && snapshot.startsAt === fixture.startsAt && snapshot.ref === fixture.ref
}

/**
 * Rebuild a snapshot from untrusted JSON for one expected fixture. Unknown fields are dropped,
 * so a provider payload passed through by mistake never reaches the page.
 */
export function validateGameStatsSnapshot(value: unknown, fixture: GameStatsFixture, now: number): GameStatsSnapshot | undefined {
  const { schema, path, id, startsAt, ref, providerGameId, observedAt, state, period, clock, away, home } = scoreRecord(value) ?? {}
  if (schema !== GAME_STATS_SCHEMA || typeof path !== 'string' || path.length > 512
    || !path.startsWith('streams/') || feedDetailPath('streams', path.slice(8)) !== path
    || !positiveInteger(id) || !positiveInteger(startsAt) || startsAt > 8.64e12 / 1000
    || !validScoreRef(ref) || !ref.startsWith(GAME_STATS_REF_PREFIX) || !providerId(providerGameId)
    || !positiveInteger(observedAt) || observedAt > now + GAME_STATS_SKEW_MS
    || observedAt < startsAt * 1000 - GAME_STATS_EARLY_MS
    || (state !== 'pre' && state !== 'in' && state !== 'post')
    || (period !== null && (!positiveInteger(period) || period > 10))
    || !displayText(clock, 24)) return
  if (!sameGameStatsFixture({ path, id, startsAt, ref }, fixture)) return
  const awayTeam = team(away)
  const homeTeam = team(home)
  if (!awayTeam || !homeTeam || awayTeam.id === homeTeam.id) return
  const ids = new Set([...awayTeam.players, ...homeTeam.players].map(row => row.id))
  if (ids.size !== awayTeam.players.length + homeTeam.players.length) return
  return { schema, path, id, startsAt, ref, providerGameId, observedAt, state, period, clock, away: awayTeam, home: homeTeam }
}

/** Parse a response body, enforcing the byte cap before any JSON is built. */
export function parseGameStatsSnapshot(body: string, fixture: GameStatsFixture, now: number): GameStatsSnapshot | undefined {
  if (body.length > GAME_STATS_BYTES || new TextEncoder().encode(body).byteLength > GAME_STATS_BYTES) return
  try {
    return validateGameStatsSnapshot(JSON.parse(body), fixture, now)
  } catch {
    return undefined
  }
}

/** The read route for a listing path, one encoded segment per URI segment. */
export function gameStatsUrl(path: string): string | undefined {
  if (!path.startsWith('streams/') || feedDetailPath('streams', path.slice(8)) !== path) return
  return '/api/game-stats/' + path.slice(8).split('/').map(encodeURIComponent).join('/')
}

/**
 * Accept a newer or equal observation of the same fixture; an older one never replaces it, even
 * when the provider game id changed. A different fixture starts over.
 */
export function newerGameStats(previous: GameStatsSnapshot | undefined, incoming: GameStatsSnapshot) {
  if (!previous || !sameGameStatsFixture(previous, incoming)) return incoming
  return incoming.observedAt >= previous.observedAt ? incoming : previous
}

/**
 * Keep each team's rows in the order they were first seen, appending new players at the end,
 * so a refresh never reshuffles the table under the reader.
 */
export function stablePlayerOrder(previous: readonly string[] | undefined, players: readonly GameStatsPlayer[]): string[] {
  const present = new Set(players.map(row => row.id))
  const kept = (previous ?? []).filter(id => present.has(id))
  const seen = new Set(kept)
  return [...kept, ...players.map(row => row.id).filter(id => !seen.has(id))]
}

export type LeaderStat = 'points' | 'rebounds' | 'assists'

/** The single leader per team and stat; ties keep the earlier row, no leader when nobody has a value. */
export function statLeader(team: GameStatsTeam, key: LeaderStat): GameStatsPlayer | undefined {
  let best: GameStatsPlayer | undefined
  for (const row of team.players) {
    const value = row[key]
    if (value === null || value <= 0) continue
    if (!best || value > (best[key] ?? -1)) best = row
  }
  return best
}
