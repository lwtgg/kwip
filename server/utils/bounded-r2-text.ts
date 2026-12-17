import type { SnapshotBucket } from './snapshot.ts'

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Read a whole object within the advertised byte count and a single get/body deadline. */
export async function readBoundedR2Text(bucket: SnapshotBucket, key: string, maxBytes: number, deadlineMs = 1000) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let expired = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<undefined>(resolve => {
    timeout = setTimeout(() => {
      expired = true
      void reader?.cancel().catch(() => {})
      resolve(undefined)
    }, deadlineMs)
  })
  async function read() {
    try {
      const object = await bucket.get(key)
      if (!object) return
      if (expired || !Number.isSafeInteger(object.size) || object.size <= 0 || object.size > maxBytes) {
        void object.body.cancel().catch(() => {})
        return
      }
      const bytes = new Uint8Array(object.size)
      reader = object.body.getReader()
      let offset = 0
      while (!expired) {
        const { done, value } = await reader.read()
        if (done) break
        if (offset + value.byteLength > bytes.byteLength) {
          void reader.cancel().catch(() => {})
          return
        }
        bytes.set(value, offset)
        offset += value.byteLength
      }
      if (!expired && offset === bytes.byteLength) return decoder.decode(bytes)
    } catch {
      void reader?.cancel().catch(() => {})
    } finally {
      reader?.releaseLock()
      reader = undefined
    }
  }
  try {
    return await Promise.race([read(), deadline])
  } finally {
    clearTimeout(timeout)
  }
}
