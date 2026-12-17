import {
  GAME_STATS_BYTES, GAME_STATS_REF_PREFIX, parseGameStatsSnapshot, type GameStatsFixture,
} from '../../app/utils/liveGameStatsWire.ts'
import { effectiveScoreObservation, scoreFixture, selectScores } from '../../app/utils/liveScoreOverlay.ts'
import { positiveInteger, validScoreRef, type FeedMatch } from '../../app/utils/liveScoreWire.ts'
import { readBoundedR2Text } from './bounded-r2-text.ts'
import { feedDetailPath } from './feed-path.ts'
import { FEED_DEADLINES_MS, withinFeedDeadline } from './feed.ts'
import { readLiveScores } from './live-scores.ts'
import { createSnapshotReader, type SnapshotBucket } from './snapshot.ts'

const routePrefix = '/api/game-stats/'
const maxPathLength = 512
const maxLiveReceiptAgeMs = 15 * 60_000

export function gameStatsListingPath(target: string) {
  if (!target.startsWith(routePrefix) || target.length > routePrefix.length + 9 * maxPathLength
    || target.includes('?')) return
  try {
    const segments = target.slice(routePrefix.length).split('/').map(decodeURIComponent)
    if (segments.some(segment => !segment || segment.includes('/'))) return
    const path = feedDetailPath('streams', segments.join('/'))
    if (path && path.length <= maxPathLength) return path
  } catch {
    // Malformed percent encoding.
  }
}

export async function gameStatsObjectKey({ path, id, startsAt, ref }: GameStatsFixture) {
  const tuple = new TextEncoder().encode(JSON.stringify([path, id, startsAt, ref]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', tuple))
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  return 'stats/v1/nba/by-fixture/' + hex + '.json'
}

async function currentFixture(bucket: SnapshotBucket, path: string, overlayEnabled: boolean): Promise<GameStatsFixture | undefined> {
  const reader = createSnapshotReader(bucket)
  const [manifest, { payloads }] = await withinFeedDeadline('stream', 'snapshot', FEED_DEADLINES_MS.snapshot,
    async () => [await reader.open(), await reader.read(['streams', path])] as const)
  const categories = payloads.get('streams')?.payload.streams as {
    always_live?: number
    streams: { uri_name: string; always_live?: number; match?: FeedMatch }[]
  }[] | undefined
  const matches = categories?.flatMap(category => category.streams
    .filter(item => feedDetailPath('streams', item.uri_name) === path)
    .map(item => ({ ...item, always_live: item.always_live ?? category.always_live })))
  const item = payloads.get(path)?.payload.data as {
    id: number; tag: string; name: string; always_live?: number; match?: FeedMatch
    starts_at?: number; start_timestamp?: number; ends_at?: number; end_timestamp?: number
  } | undefined
  const listed = matches?.[0]
  if (!listed || matches?.length !== 1 || item?.tag !== 'NBA'
    || Number(item.always_live ?? listed.always_live ?? 0) !== 0) return
  const { match } = item
  if (listed.match?.ref != null && match?.ref != null && listed.match.ref !== match.ref) return
  const id = Number(item.id)
  const startsAt = Number(item.starts_at ?? item.start_timestamp)
  const endsAt = Number(item.ends_at ?? item.end_timestamp)
  if (!/^[1-9]\d{0,15}$/.test(String(item.id)) || !positiveInteger(id)
    || !positiveInteger(startsAt) || !positiveInteger(endsAt) || endsAt < startsAt) return
  let ref = match?.ref
  if (ref == null && overlayEnabled) {
    const fixture = scoreFixture({
      ...item, uri_name: path.slice('streams/'.length), always_live: 0, starts_at: startsAt, ends_at: endsAt,
    }, { scorePublishedAt: manifest.publishedAt, scoreObservedAt: manifest.scoreObservedAt })
    const now = Date.now()
    if (!fixture || now < fixture.opensAt || now >= fixture.closesAt) return
    const scores = await readLiveScores(bucket)
    const selected = selectScores([fixture], new Map(), scores, Date.now())
    ref = effectiveScoreObservation(fixture, selected)?.ref
    if (listed.match?.ref != null && listed.match.ref !== ref) return
  }
  if (validScoreRef(ref) && ref.startsWith(GAME_STATS_REF_PREFIX)) return { path, id, startsAt, ref }
}

export async function readLiveGameStats(
  path: string, feedBucket: SnapshotBucket, statsBucket: SnapshotBucket, overlayEnabled: boolean,
) {
  try {
    const fixture = await currentFixture(feedBucket, path, overlayEnabled)
    if (!fixture) return
    const body = await readBoundedR2Text(statsBucket, await gameStatsObjectKey(fixture), GAME_STATS_BYTES)
    if (body === undefined) return
    const now = Date.now()
    const snapshot = parseGameStatsSnapshot(body, fixture, now)
    if (snapshot && (snapshot.state === 'post' || now - snapshot.observedAt < maxLiveReceiptAgeMs)) return snapshot
  } catch {
    // Storage and snapshot failures use the same response as an unavailable fixture.
  }
}
