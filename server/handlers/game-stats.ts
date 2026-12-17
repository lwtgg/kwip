import { getFeedSnapshotBucket, isGenerationFeed } from '../utils/feed.ts'
import { gameStatsListingPath, readLiveGameStats } from '../utils/live-game-stats.ts'

export default defineEventHandler(async event => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const missing = () => {
    setResponseStatus(event, 404)
    return { error: 'Not Found' }
  }
  const config = useRuntimeConfig(event)
  if (config.public.liveGameStats !== true) return missing()
  const path = gameStatsListingPath(event.path)
  if (!path) return missing()
  const feed = getFeedSnapshotBucket(event, config.feedSnapshotBinding)
  const stats = getFeedSnapshotBucket(event, config.gameStatsBinding)
  if (!feed || !stats) return missing()
  const overlayEnabled = config.public.liveScores === true && isGenerationFeed(config.public.feedBase)
  return await readLiveGameStats(path, feed, stats, overlayEnabled) ?? missing()
})
