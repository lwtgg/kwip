import { GAME_STATS_BYTES, parseGameStatsSnapshot } from '../app/utils/liveGameStatsWire.ts'
import { serializeSportsDataIoGameStats } from './game-stats-snapshot.mjs'
import { canReplaceSportsDataIoSnapshot } from './sportsdataio-nba.mjs'

const decoder = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()

export async function boundedBytes(body, limit, signal) {
  if (!body) throw new Error('missing-body')
  const reader = body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const chunks = []
  let size = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new Error('body-limit')
      chunks.push(value)
    }
    signal.throwIfAborted()
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export function decode(bytes) {
  return decoder.decode(bytes)
}

export async function readStored(bucket, key, limit, signal) {
  const object = await bucket.get(key)
  if (!object) return
  if (!Number.isSafeInteger(object.size) || object.size < 1 || object.size > limit) {
    void object.body.cancel().catch(() => {})
    throw new Error('object-size')
  }
  const bytes = await boundedBytes(object.body, limit, signal)
  if (bytes.byteLength !== object.size) throw new Error('object-size')
  return { text: decode(bytes), etag: object.etag, order: object.customMetadata?.order }
}

export function conditionalPut(bucket, key, body, etag, customMetadata) {
  return bucket.put(key, body, {
    onlyIf: etag === undefined ? new Headers({ 'If-None-Match': '*' }) : { etagMatches: etag },
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    customMetadata,
  })
}

function sideOrder(side) {
  return {
    globalId: side.globalId,
    totalsAt: side.totals.updatedAt,
    playersAt: Object.fromEntries(side.players.filter(player => player.updatedAt !== null)
      .map(player => [player.id, player.updatedAt])),
  }
}

// Store ordering hints atomically with the reader's unmodified wire object.
function orderMetadata(candidate, slot) {
  const { globalGameId, season, seasonType, sourceUpdatedAt, gameUpdatedAt, away, home } = candidate
  return JSON.stringify({ schema: 1, slot, globalGameId, season, seasonType, sourceUpdatedAt, gameUpdatedAt,
    away: sideOrder(away), home: sideOrder(home) })
}

function previousSide(side, order) {
  return {
    id: Number(side.id), globalId: order.globalId, totals: { updatedAt: order.totalsAt },
    players: side.players.map(player => ({ id: Number(player.id), updatedAt: order.playersAt[player.id] ?? null })),
  }
}

export async function readObservation(bucket, key, fixture, now, signal, slot) {
  const object = await readStored(bucket, key, GAME_STATS_BYTES, signal)
  if (!object) return
  const order = object.order === undefined ? undefined : JSON.parse(object.order)
  if (object.order !== undefined && (order?.schema !== 1 || !Number.isSafeInteger(order.slot) || order.slot < 0
    || !order.away?.playersAt || !order.home?.playersAt)) throw new Error('invalid-stored-order')
  if (order && order.slot >= slot) return { slot: order.slot }
  const snapshot = parseGameStatsSnapshot(object.text, fixture, now)
  if (!snapshot) throw new Error('invalid-stored-observation')
  const previous = order && {
    ...order, providerGameId: snapshot.providerGameId.replace(/^sportsdataio-nba-/, 'sportsdataio:nba:'),
    status: snapshot.state === 'post' ? 'final' : 'live',
    away: previousSide(snapshot.away, order.away), home: previousSide(snapshot.home, order.home),
  }
  return { etag: object.etag, snapshot, slot: order?.slot ?? -1, previous }
}

export async function publishObservation(bucket, { key, prior }, candidate, slot, now, signal) {
  const body = serializeSportsDataIoGameStats(candidate, now())
  if (!body) return 'invalid-wire'
  const order = orderMetadata(candidate, slot)
  if (encoder.encode(order).byteLength > 1900) return 'order-limit'
  for (let attempt = 0; attempt < 2; attempt++) {
    if (prior && (prior.slot >= slot || prior.snapshot.observedAt >= candidate.observedAt
        || prior.snapshot.state === 'post'
        || prior.snapshot.providerGameId !== candidate.providerGameId.replaceAll(':', '-')
        || !canReplaceSportsDataIoSnapshot(candidate, prior.previous))) return 'retained'
    if (await conditionalPut(bucket, key, body, prior?.etag, { order })) return 'published'
    if (attempt === 0) prior = await readObservation(bucket, key, candidate.fixture, now(), signal, slot)
  }
  return 'write-race'
}
