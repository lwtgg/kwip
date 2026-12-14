import { feedDetailPath } from '../../server/utils/feed-path.ts'

export const SCORE_BYTES = 64 * 1024
export const SCORE_ENTRIES = 200
export const SCORE_SKEW_MS = 10_000
export const SCORE_FRESH_MS = 120_000
export const SCORE_FINAL_MS = 15 * 60_000

export interface ScoreSide {
  name: string
  abbreviation: string
  color: string | null
  logo: string | null
  score: number | null
}

export interface FeedMatch {
  state: 'pre' | 'in' | 'post'
  detail: string
  away: ScoreSide
  home: ScoreSide
  ref?: string
  /** Set on browser display values when the score has its own clock anchor. */
  observedAt?: number
}

export interface ScoreEntry {
  id: number
  startsAt: number
  ref: string
  observedAt: number
  match: FeedMatch
}

export interface ScorePayload {
  schema: 1
  seq: number | null
  generatedAt: number | null
  events: Record<string, ScoreEntry>
}

export const emptyScores: ScorePayload = { schema: 1, seq: null, generatedAt: null, events: {} }

export function scoreRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function validScoreRef(value: unknown): value is string {
  return typeof value === 'string' && /^espn:[a-z0-9.-]{1,40}:[\w-]{1,64}:(?:[\w-]{1,64}|@\d{1,3})$/.test(value)
}

function displayText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
}

function scoreSide(value: unknown): ScoreSide | undefined {
  const { name, abbreviation, color, logo, score } = scoreRecord(value) ?? {}
  if (!displayText(name, 60) || !name.trim() || !displayText(abbreviation, 5)) return
  if (color !== null && (typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color))) return
  if (logo !== null && (typeof logo !== 'string' || logo.length > 1024 || URL.parse(logo)?.protocol !== 'https:')) return
  if (score !== null && score !== 0 && (!positiveInteger(score) || score > 999)) return
  return { name, abbreviation, color, logo, score }
}

function scoreMatch(value: unknown): FeedMatch | undefined {
  const { state, detail, away, home } = scoreRecord(value) ?? {}
  if ((state !== 'pre' && state !== 'in' && state !== 'post') || !displayText(detail, 24)) return
  const awaySide = scoreSide(away)
  const homeSide = scoreSide(home)
  if (!awaySide || !homeSide) return
  if (state === 'pre' ? awaySide.score !== null || homeSide.score !== null
    : awaySide.score === null || homeSide.score === null) return
  return { state, detail, away: awaySide, home: homeSide }
}

/** Keep collector order, which prioritizes live fixtures. Invalid entries take no slot. */
export function validateScores(value: unknown, now: number): ScorePayload {
  const { schema, seq, generatedAt, events } = scoreRecord(value) ?? {}
  const entries = scoreRecord(events)
  if (schema !== 1 || (seq !== 0 && !positiveInteger(seq)) || !positiveInteger(generatedAt)
      || generatedAt > now + SCORE_SKEW_MS || seq > Math.floor(generatedAt / 60_000) || !entries) return emptyScores
  const output: ScorePayload = { schema, seq, generatedAt, events: {} }
  let accepted = 0
  for (const [path, raw] of Object.entries(entries)) {
    if (accepted >= SCORE_ENTRIES) break
    if (path.length > 512 || !path.startsWith('streams/') || feedDetailPath('streams', path.slice(8)) !== path) continue
    const { id, startsAt, ref, observedAt, match } = scoreRecord(raw) ?? {}
    if (!positiveInteger(id) || !positiveInteger(startsAt) || startsAt > 8.64e12 || !validScoreRef(ref)
        || !positiveInteger(observedAt) || observedAt > generatedAt) continue
    const parsed = scoreMatch(match)
    if (!parsed) continue
    output.events[path] = { id, startsAt, ref, observedAt, match: parsed }
    accepted++
  }
  return output
}
