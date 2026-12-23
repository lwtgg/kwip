import { GAME_STATS_REF_PREFIX, type GameStatsFixture } from '../app/utils/liveGameStatsWire.ts'
import { effectiveScoreObservation, scoreFixture, selectScores } from '../app/utils/liveScoreOverlay.ts'
import { positiveInteger, validScoreRef, type FeedMatch, type ScorePayload } from '../app/utils/liveScoreWire.ts'

export interface GameStatsListingItem {
  always_live?: number
  match?: FeedMatch
}

export interface GameStatsDetail extends GameStatsListingItem {
  id: number
  tag: string
  name: string
  starts_at?: number
  start_timestamp?: number
  ends_at?: number
  end_timestamp?: number
}

export async function gameStatsObjectKey({ path, id, startsAt, ref }: GameStatsFixture) {
  const tuple = new TextEncoder().encode(JSON.stringify([path, id, startsAt, ref]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', tuple))
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  return 'stats/v1/nba/by-fixture/' + hex + '.json'
}

export async function resolveGameStatsFixture(
  path: string, listed: GameStatsListingItem | undefined, item: GameStatsDetail | undefined,
  manifest: { publishedAt: number; scoreObservedAt?: Record<string, number> },
  readScores?: () => Promise<ScorePayload>, clock = Date.now,
) {
  if (!listed || item?.tag !== 'NBA'
    || Number(item.always_live ?? listed.always_live ?? 0) !== 0) return
  const { match } = item
  if (listed.match?.ref != null && match?.ref != null && listed.match.ref !== match.ref) return
  const id = Number(item.id)
  const startsAt = Number(item.starts_at ?? item.start_timestamp)
  const endsAt = Number(item.ends_at ?? item.end_timestamp)
  if (!/^[1-9]\d{0,15}$/.test(String(item.id)) || !positiveInteger(id)
    || !positiveInteger(startsAt) || !positiveInteger(endsAt) || endsAt < startsAt) return
  let ref = match?.ref
  let trustedMatch = match
  if (ref == null && readScores) {
    const fixture = scoreFixture({
      ...item, uri_name: path.slice('streams/'.length), always_live: 0, starts_at: startsAt, ends_at: endsAt,
    }, { scorePublishedAt: manifest.publishedAt, scoreObservedAt: manifest.scoreObservedAt })
    const now = clock()
    if (!fixture || now < fixture.opensAt || now >= fixture.closesAt) return
    const scores = await readScores()
    const selected = selectScores([fixture], new Map(), scores, clock())
    const observation = effectiveScoreObservation(fixture, selected)
    ref = observation?.ref
    trustedMatch = observation?.match
    if (listed.match?.ref != null && listed.match.ref !== ref) return
  }
  if (validScoreRef(ref) && ref.startsWith(GAME_STATS_REF_PREFIX)) {
    return { fixture: { path, id, startsAt, ref }, match: trustedMatch, endsAt }
  }
}
