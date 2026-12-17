import { GAME_STATS_BYTES, parseGameStatsSnapshot, type GameStatsFixture } from '../../app/utils/liveGameStatsWire.ts'
import { readBoundedR2Text } from './bounded-r2-text.ts'
import { feedDetailPath } from './feed-path.ts'
import { gameStatsObjectKey, resolveGameStatsFixture, type GameStatsDetail, type GameStatsListingItem } from '../game-stats-fixture.ts'
import { FEED_DEADLINES_MS, withinFeedDeadline } from './feed.ts'
import { readLiveScores } from './live-scores.ts'
import { createSnapshotReader, type SnapshotBucket } from './snapshot.ts'

export { gameStatsObjectKey } from '../game-stats-fixture.ts'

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

async function currentFixture(bucket: SnapshotBucket, path: string, overlayEnabled: boolean): Promise<GameStatsFixture | undefined> {
  const reader = createSnapshotReader(bucket)
  const [manifest, { payloads }] = await withinFeedDeadline('stream', 'snapshot', FEED_DEADLINES_MS.snapshot,
    async () => [await reader.open(), await reader.read(['streams', path])] as const)
  const categories = payloads.get('streams')?.payload.streams as {
    always_live?: number
    streams: (GameStatsListingItem & { uri_name: string })[]
  }[] | undefined
  const matches = categories?.flatMap(category => category.streams
    .filter(item => feedDetailPath('streams', item.uri_name) === path)
    .map(item => ({ ...item, always_live: item.always_live ?? category.always_live })))
  const item = payloads.get(path)?.payload.data as GameStatsDetail | undefined
  const listed = matches?.[0]
  if (matches?.length !== 1) return
  const resolved = await resolveGameStatsFixture(path, listed, item, manifest,
    overlayEnabled ? () => readLiveScores(bucket) : undefined)
  return resolved?.fixture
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
