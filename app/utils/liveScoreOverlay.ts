import { leaguePaths, scoreboardEligible } from '../../scripts/scoreboard.mjs'
import { feedDetailPath } from '../../server/utils/feed-path.ts'
import {
  SCORE_ENTRIES, SCORE_FINAL_MS, SCORE_FRESH_MS, SCORE_SKEW_MS, positiveInteger, validScoreRef,
  type FeedMatch, type ScoreSide, type ScorePayload,
} from './liveScoreWire.ts'

interface ScoreFixtureInput {
  uri_name: string
  id: number
  starts_at: number
  ends_at: number
  always_live?: number
  tag: string
  name: string
  match?: FeedMatch
}

interface ScoreProvenance {
  scorePublishedAt?: number
  scoreObservedAt?: Record<string, number>
}

export interface ScoreFixture {
  path: string
  id: number
  startsAt: number
  opensAt: number
  closesAt: number
  refPrefix: string
  ref?: string
  match?: FeedMatch
  snapshotAt?: number
  snapshotObservedAt?: number
}

interface SelectedScore {
  id: number
  startsAt: number
  ref: string
  at: number
  observedAt?: number
  match: FeedMatch
  finalSince?: number
}

export type ScoreSelections = ReadonlyMap<string, SelectedScore>

const marginMs = 30 * 60_000
const liveWindowMs = 12 * 60 * 60_000
const scoreDelayMs = 3 * 60_000

export function scoreFixture(item: ScoreFixtureInput, provenance: ScoreProvenance, alwaysLive = item.always_live ?? 0): ScoreFixture | undefined {
  const path = feedDetailPath('streams', item.uri_name)
  const id = Number(item.id)
  const startsAt = Number(item.starts_at)
  const endsAt = Number(item.ends_at)
  if (!path || !/^[1-9]\d{0,15}$/.test(String(item.id)) || !Number.isSafeInteger(id)
      || !Number.isSafeInteger(startsAt) || startsAt <= 0
      || !Number.isSafeInteger(endsAt) || endsAt < startsAt
      || !scoreboardEligible({ ...item, always_live: Number(alwaysLive) })) return
  const refPrefix = `espn:${leaguePaths[item.tag as keyof typeof leaguePaths].split('/')[1]}:`
  const ref = validScoreRef(item.match?.ref) ? item.match.ref : undefined
  const receipt = ref?.startsWith(refPrefix) ? provenance.scoreObservedAt?.[item.tag] : undefined
  const snapshotObservedAt = positiveInteger(receipt) ? receipt : undefined
  // Legacy publication time orders scores but does not date an observation.
  const snapshotAt = item.match ? snapshotObservedAt ?? provenance.scorePublishedAt : undefined
  return {
    path, id, startsAt, refPrefix, ref, match: item.match, snapshotAt, snapshotObservedAt,
    opensAt: startsAt * 1000 - marginMs,
    closesAt: Math.max(endsAt * 1000 + marginMs, item.match?.state === 'in' ? startsAt * 1000 + liveWindowMs : 0),
  }
}

function sameFixture(fixture: ScoreFixture, observation: { id: number; startsAt: number; ref: string }) {
  return observation.id === fixture.id && observation.startsAt === fixture.startsAt
    && observation.ref.startsWith(fixture.refPrefix)
    && (!fixture.ref || observation.ref === fixture.ref)
}

function sameSide(a: ScoreSide, b: ScoreSide) {
  return a.name === b.name && a.abbreviation === b.abbreviation && a.color === b.color && a.logo === b.logo && a.score === b.score
}

function sameMatch(a: FeedMatch, b: FeedMatch) {
  return a.state === b.state && a.detail === b.detail && sameSide(a.away, b.away) && sameSide(a.home, b.home)
}

function withScoreClock(match: FeedMatch, observedAt: number) {
  // Only soccer's regulation-minute display extrapolates between observations.
  return match.state === 'in' && /^\d+'$/.test(match.detail) ? { ...match, observedAt } : match
}

export function newestScorePayload(previous: ScorePayload | undefined, incoming: ScorePayload) {
  return incoming.seq !== null && (previous?.seq == null || incoming.seq > previous.seq) ? incoming : previous
}

/** Keep a selected score (or a snapshot that superseded it) across missing and failed polls. */
export function selectScores(
  fixtures: Iterable<ScoreFixture>, previous: ScoreSelections, payload: ScorePayload | undefined, now: number,
): ScoreSelections {
  const next = new Map<string, SelectedScore>()
  for (const fixture of fixtures) {
    if (next.size >= SCORE_ENTRIES) break
    if (now < fixture.opensAt || now >= fixture.closesAt) continue
    const { path, match, snapshotAt } = fixture
    const retained = previous.get(path)
    let selected = retained && sameFixture(fixture, retained) ? retained : undefined
    if (selected && match && snapshotAt !== undefined && snapshotAt >= selected.at) {
      const finalSince = match.state === 'post' ? selected.finalSince ?? snapshotAt : undefined
      if (snapshotAt > selected.at || !sameMatch(selected.match, match)) {
        selected = { id: fixture.id, startsAt: fixture.startsAt, ref: fixture.ref ?? selected.ref,
          at: snapshotAt, observedAt: fixture.snapshotObservedAt, match: withScoreClock(match, snapshotAt), finalSince }
      }
    }
    const candidate = payload?.events[path]
    const finalSince = selected?.finalSince ?? (match?.state === 'post' ? snapshotAt : undefined)
    if (candidate && sameFixture(fixture, candidate)
        && (!selected?.ref || candidate.ref === selected.ref)
        && (finalSince === undefined || now < finalSince + SCORE_FINAL_MS)
        && candidate.observedAt >= now - SCORE_FRESH_MS && candidate.observedAt <= now + SCORE_SKEW_MS
        && (!match || (snapshotAt !== undefined && candidate.observedAt >= snapshotAt + SCORE_SKEW_MS))
        && (!selected || candidate.observedAt > selected.at)) {
      const observed = withScoreClock(candidate.match, candidate.observedAt)
      selected = {
        id: candidate.id, startsAt: candidate.startsAt, ref: candidate.ref, at: candidate.observedAt, observedAt: candidate.observedAt,
        match: selected && selected.match.observedAt === observed.observedAt && sameMatch(selected.match, observed)
          ? selected.match : observed,
        finalSince: candidate.match.state === 'post' ? finalSince ?? candidate.observedAt : undefined,
      }
    }
    if (selected) next.set(path, selected)
  }
  return next
}

export function scorePollClosesAt(fixture: ScoreFixture, selected: ScoreSelections) {
  const finalSince = selected.get(fixture.path)?.finalSince
    ?? (fixture.match?.state === 'post' ? fixture.snapshotAt : undefined)
  return Math.min(fixture.closesAt, finalSince === undefined ? Infinity : finalSince + SCORE_FINAL_MS)
}

function effectiveSelectedScore(fixture: ScoreFixture, selected: ScoreSelections) {
  const entry = selected.get(fixture.path)
  if (entry && sameFixture(fixture, entry) && (!fixture.snapshotAt || fixture.snapshotAt < entry.at)) return entry
}

export function effectiveScoreMatch(fixture: ScoreFixture | undefined, selected: ScoreSelections) {
  if (fixture) return effectiveSelectedScore(fixture, selected)?.match ?? fixture.match
}

export interface ScoreObservation {
  ref: string
  observedAt: number
  match: FeedMatch
}

export function effectiveScoreObservation(fixture: ScoreFixture, selected: ScoreSelections): ScoreObservation | undefined {
  const entry = effectiveSelectedScore(fixture, selected)
  const match = entry?.match ?? fixture.match
  const ref = entry?.ref ?? fixture.ref
  const observedAt = entry ? entry.observedAt : fixture.snapshotObservedAt
  if (match && ref && observedAt !== undefined) return { match, ref, observedAt }
}

export function scoreUpdatesDelayed(fixture: ScoreFixture | undefined, selected: ScoreSelections, now: number) {
  if (!fixture || now < fixture.opensAt || now >= fixture.closesAt) return false
  const observation = effectiveScoreObservation(fixture, selected)
  return observation?.match.state === 'in' && observation.match.away.score != null && observation.match.home.score != null
    && now - observation.observedAt >= scoreDelayMs
}
