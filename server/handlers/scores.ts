import { getFeedSnapshotBucket } from '../utils/feed.ts'
import { readLiveScores } from '../utils/live-scores.ts'

export default defineEventHandler(event => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const config = useRuntimeConfig(event)
  if (config.public.liveScores !== true) {
    setResponseStatus(event, 404)
    return { error: 'Not Found' }
  }
  return readLiveScores(getFeedSnapshotBucket(event, config.feedSnapshotBinding))
})
