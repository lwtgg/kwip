import { createSnapshotReader } from '../server/utils/snapshot.ts'

const decoder = new TextDecoder('utf-8', { fatal: true })
const snapshotLimit = 2 * 1024 ** 2
export const stateLimit = 1024

export class InvalidBody extends Error {}

async function boundedBytes(body, limit, size) {
  if (size > limit) {
    await body?.cancel().catch(() => {})
    throw new InvalidBody('body too large')
  }
  if (!body) throw new InvalidBody('missing body')
  const reader = body.getReader()
  const bytes = new Uint8Array(size ?? limit)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > bytes.length) throw new InvalidBody('body too large')
      bytes.set(value, offset)
      offset += value.byteLength
    }
    if (size !== undefined && offset !== size) throw new InvalidBody('unexpected body size')
    return bytes.subarray(0, offset)
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

export async function readJson(object, limit, size) {
  const bytes = await boundedBytes(object.body, limit, size)
  try {
    return JSON.parse(decoder.decode(bytes))
  } catch {
    throw new InvalidBody('invalid JSON')
  }
}

export function listingReader(read) {
  return createSnapshotReader({ async get(key, options) {
    const object = await read(key, options)
    if (!object) return null
    const range = options?.range
    if (!Number.isSafeInteger(object.size) || object.size <= 0 ||
        (range && (object.range?.offset !== range.offset || object.range?.length !== range.length))) {
      await object.body?.cancel().catch(() => {})
      throw new InvalidBody('invalid snapshot metadata')
    }
    return {
      size: object.size, etag: object.etag, body: object.body,
      async arrayBuffer() {
        const bytes = await boundedBytes(object.body, snapshotLimit, range?.length ?? object.size)
        return bytes.buffer
      },
    }
  } }, { streamTimingAliases: true })
}

export async function readStored(read, key, limit) {
  const object = await read(key)
  if (!object) return null
  if (!Number.isSafeInteger(object.size) || object.size <= 0) {
    await object.body?.cancel().catch(() => {})
    throw new InvalidBody('invalid object size')
  }
  return { value: await readJson(object, limit, object.size), etag: object.etag }
}
