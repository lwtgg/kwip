import { SCORE_BYTES, emptyScores, validateScores } from '../../app/utils/liveScoreWire.ts'
import { readBoundedR2Text } from './bounded-r2-text.ts'
import type { SnapshotBucket } from './snapshot.ts'

export async function readLiveScores(bucket?: SnapshotBucket, deadlineMs = 1000) {
  if (!bucket) return emptyScores
  const body = await readBoundedR2Text(bucket, 'scores/v1/live.json', SCORE_BYTES, deadlineMs)
  if (body === undefined) return emptyScores
  try {
    return validateScores(JSON.parse(body), Date.now())
  } catch {
    return emptyScores
  }
}
