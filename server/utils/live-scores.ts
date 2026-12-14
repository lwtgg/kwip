import { SCORE_BYTES, emptyScores, validateScores } from '../../app/utils/liveScoreWire.ts'
import type { SnapshotBucket } from './snapshot.ts'

const decoder = new TextDecoder('utf-8', { fatal: true })

export async function readLiveScores(bucket?: SnapshotBucket, deadlineMs = 1000) {
  if (!bucket) return emptyScores

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let expired = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof emptyScores>(resolve => {
    timeout = setTimeout(() => {
      expired = true
      void reader?.cancel().catch(() => {})
      resolve(emptyScores)
    }, deadlineMs)
  })
  async function read(bucket: SnapshotBucket) {
    try {
      const object = await bucket.get('scores/v1/live.json')
      if (!object) return emptyScores
      if (expired || !Number.isSafeInteger(object.size) || object.size <= 0 || object.size > SCORE_BYTES) {
        void object.body.cancel().catch(() => {})
        return emptyScores
      }

      const bytes = new Uint8Array(object.size)
      reader = object.body.getReader()
      let offset = 0
      while (!expired) {
        const { done, value } = await reader.read()
        if (done) break
        if (offset + value.byteLength > bytes.byteLength) {
          void reader.cancel().catch(() => {})
          return emptyScores
        }
        bytes.set(value, offset)
        offset += value.byteLength
      }
      if (expired || offset !== bytes.byteLength) return emptyScores
      return validateScores(JSON.parse(decoder.decode(bytes)), Date.now())
    } catch {
      void reader?.cancel().catch(() => {})
      return emptyScores
    } finally {
      reader?.releaseLock()
      reader = undefined
    }
  }

  try {
    return await Promise.race([read(bucket), deadline])
  } finally {
    clearTimeout(timeout)
  }
}
