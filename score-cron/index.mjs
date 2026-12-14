import { enrichScoreboards, leaguePaths, scoreboardEligible } from '../scripts/scoreboard.mjs'
import { feedDetailPath } from '../server/utils/feed-path.ts'
import { createSnapshotReader } from '../server/utils/snapshot.ts'

const leaseKey = 'scores/v1/lease.json'
const liveKey = 'scores/v1/live.json'
const minute = 60_000
const maxBudgetMs = 25_000
const targetMargin = 30 * 60
const stillLiveWindow = 12 * 60 * 60
const holdTime = 15 * minute
const liveLimit = 64 * 1024
const inputLimit = 2 * 1024 ** 2
const maxEvents = 200
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const leagueByURL = new Map(Object.entries(leaguePaths).map(([tag, path]) =>
  [`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard`, tag]))

/**
 * @typedef {{tag: string, status?: number, durationMs?: number, failure?: string, errorType?: string, day?: string, ok?: boolean}} LeagueMetric
 * @typedef {{type: string, seq: number, scheduledTime: number, startedAt: number, startDelayMs: number,
 * leagues: LeagueMetric[], r2Reads: number, r2Writes: number, status?: string, basis?: string, eligible?: number, targets?: number,
 * matched?: number, observed?: number, events?: number, bytes?: number, durationMs?: number, subrequests?: number}} TickMetrics
 */

class InvalidBodyError extends Error {}

async function boundedBytes(body, limit, signal) {
  if (!body) throw new InvalidBodyError('missing-body')
  const reader = body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new InvalidBodyError('oversized-body')
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

async function readStored(bucket, key, limit, signal) {
  signal.throwIfAborted()
  const object = await bucket.get(key)
  if (!object) return { value: null, etag: null }
  if (object.size > limit || signal.aborted) {
    void object.body.cancel().catch(() => {})
    throw new Error('invalid-score-object')
  }
  const bytes = await boundedBytes(object.body, limit, signal)
  if (bytes.byteLength !== object.size) throw new Error('invalid-score-size')
  return { value: JSON.parse(decoder.decode(bytes)), etag: object.etag }
}

function conditionalPut(bucket, key, value, etag) {
  return bucket.put(key, value, {
    onlyIf: etag === null ? new Headers({ 'If-None-Match': '*' }) : { etagMatches: etag },
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  })
}

function snapshotReader(bucket, signal) {
  return createSnapshotReader({ async get(key, options) {
    signal.throwIfAborted()
    const object = await bucket.get(key, options)
    if (!object) return null
    const range = options?.range
    if (signal.aborted || (range && (object.range?.offset !== range.offset || object.range?.length !== range.length))) {
      void object.body.cancel().catch(() => {})
      throw new Error('invalid-snapshot-range')
    }
    return {
      size: object.size, etag: object.etag, body: object.body,
      async arrayBuffer() {
        const bytes = await boundedBytes(object.body, range?.length ?? inputLimit, signal)
        if (bytes.byteLength !== (range?.length ?? object.size)) throw new Error('invalid-snapshot-size')
        return bytes.buffer
      },
    }
  } }, { streamTimingAliases: true })
}

function fixtureId(value) {
  if (!/^[1-9]\d{0,15}$/.test(String(value))) return
  const id = Number(value)
  if (Number.isSafeInteger(id)) return id
}

function fixturesFrom(listing, now) {
  const fixtures = new Map()
  const eligible = new Set()
  const seconds = now / 1000
  for (const category of listing.streams) {
    for (const item of category.streams) {
      const path = feedDetailPath('streams', item.uri_name)
      const id = fixtureId(item.id)
      const startsAt = Number(item.starts_at ?? item.start_timestamp)
      const endsAt = Number(item.ends_at ?? item.end_timestamp)
      const alwaysLive = item.always_live ?? category.always_live
      const normalized = { ...item, starts_at: startsAt,
        always_live: alwaysLive !== null && typeof alwaysLive === 'object' ? NaN : Number(alwaysLive) }
      if (!path || id === undefined || !Number.isSafeInteger(startsAt) || startsAt <= 0 ||
          !Number.isSafeInteger(endsAt) || endsAt < startsAt || !scoreboardEligible(normalized)) continue
      eligible.add(path)
      if (seconds < startsAt - targetMargin) continue
      const inWindow = seconds <= endsAt + targetMargin
      const stillLive = item.match?.state === 'in' && seconds <= startsAt + stillLiveWindow
      if (inWindow || stillLive) {
        if (!fixtures.has(path)) fixtures.set(path, { item: normalized, path, id, startsAt })
      }
    }
  }
  return { fixtures, eligible: eligible.size }
}

function validSide(side) {
  return typeof side?.name === 'string' && side.name.length <= 60 &&
    typeof side.abbreviation === 'string' && side.abbreviation.length <= 5 &&
    (side.color === null || (typeof side.color === 'string' && /^#[\da-f]{6}$/i.test(side.color))) &&
    (side.logo === null || (typeof side.logo === 'string' && URL.parse(side.logo)?.protocol === 'https:')) &&
    (side.score === null || (Number.isInteger(side.score) && side.score >= 0 && side.score <= 999))
}

function validMatch(match) {
  return ['pre', 'in', 'post'].includes(match?.state) && typeof match.detail === 'string' && match.detail.length <= 24 &&
    validSide(match.away) && validSide(match.home) &&
    (match.state === 'pre' || (match.away.score !== null && match.home.score !== null))
}

function priorEntry(events, fixture, now) {
  const entry = events?.[fixture.path]
  const league = leaguePaths[fixture.item.tag].split('/')[1]
  const prefix = `espn:${league}:`
  if (entry?.id !== fixture.id || entry.startsAt !== fixture.startsAt ||
      !Number.isSafeInteger(entry.observedAt) || entry.observedAt > now ||
      typeof entry.ref !== 'string' || !entry.ref.startsWith(prefix) ||
      !/^[\w-]{1,64}:(?:[\w-]{1,64}|@\d{1,3})$/.test(entry.ref.slice(prefix.length)) ||
      !validMatch(entry.match)) return
  return entry
}

function finalSince(entry) {
  return Number.isSafeInteger(entry.finalSince) && entry.finalSince > 0 && entry.finalSince <= entry.observedAt
    ? entry.finalSince : entry.observedAt
}

function pack(epoch, events, completed) {
  const priority = { in: 0, post: 1, pre: 2 }
  events.sort(([, a], [, b]) => priority[a.match.state] - priority[b.match.state] || b.observedAt - a.observedAt)
  const prefix = JSON.stringify(epoch).slice(0, -1) + ',"events":{'
  const suffix = ',"completed":{'
  let size = encoder.encode(prefix + suffix).byteLength + 3
  const entries = []
  for (const [path, event] of events) {
    if (entries.length === maxEvents) break
    const entry = `${JSON.stringify(path)}:${JSON.stringify(event)}`
    const length = encoder.encode(entry).byteLength + (entries.length ? 1 : 0)
    if (size + length > liveLimit) continue
    entries.push(entry)
    size += length
  }
  const stops = []
  for (const [path, entry] of completed) {
    if (stops.length === maxEvents) break
    const encoded = `${JSON.stringify(path)}:${JSON.stringify(entry)}`
    const length = encoder.encode(encoded).byteLength + (stops.length ? 1 : 0)
    if (size + length > liveLimit) break
    stops.push(encoded)
    size += length
  }
  return { body: prefix + entries.join(',') + '}' + suffix + stops.join(',') + '}}', events: entries.length, bytes: size }
}

function sequence(value) {
  if (value === null) return -1
  if (value?.schema !== 1 || !Number.isSafeInteger(value.seq) || value.seq < 0) {
    throw new Error('invalid-score-sequence')
  }
  return value.seq
}

async function collect(bucket, fetcher, now, signal, deadline, checkDeadline, metrics) {
  const { seq, startedAt } = metrics
  const reader = snapshotReader(bucket, signal)
  metrics.status = 'snapshot'
  const generation = await reader.open()
  const { payloads } = await reader.read(['streams'])
  const listing = payloads.get('streams')?.payload
  if (!listing) throw new Error('missing-streams-range')
  const { fixtures, eligible } = fixturesFrom(listing, startedAt)
  metrics.basis = generation.commitId
  metrics.eligible = eligible

  metrics.status = 'storage'
  let previous = await readStored(bucket, liveKey, liveLimit, signal)
  if (sequence(previous.value) >= seq) return 'duplicate-or-delayed'
  const completed = new Map()
  const targets = [...fixtures.values()].filter(fixture => {
    const old = priorEntry(previous.value?.events, fixture, startedAt)
    const stopped = previous.value?.completed?.[fixture.path]
    if ((stopped?.id === fixture.id && stopped.startsAt === fixture.startsAt && stopped.tag === fixture.item.tag) ||
        (old?.match.state === 'post' && startedAt - finalSince(old) >= holdTime)) {
      completed.set(fixture.path, { id: fixture.id, startsAt: fixture.startsAt, tag: fixture.item.tag })
      return false
    }
    return true
  })
  metrics.targets = targets.length
  if (!targets.length && !Object.keys(previous.value?.events ?? {}).length &&
      completed.size === Object.keys(previous.value?.completed ?? {}).length) return 'idle'

  const lease = await readStored(bucket, leaseKey, 256, signal)
  if (sequence(lease.value) >= seq) return 'duplicate-or-delayed'
  if (!await conditionalPut(bucket, leaseKey, JSON.stringify({ schema: 1, seq }), lease.etag)) return 'lease-race'
  checkDeadline()

  const targetByItem = new Map(targets.map(fixture => [fixture.item, fixture]))
  const observations = new Map()
  const remaining = deadline - performance.now()
  const providerDeadline = deadline - Math.min(2000, Math.max(0, remaining / 5))
  const result = await enrichScoreboards(targets.map(({ item }) => item), {
    deadline: providerDeadline, maxRequests: 16, now,
    async fetcher(url, options) {
      checkDeadline()
      options.signal.throwIfAborted()
      const tag = leagueByURL.get(url)
      if (!tag) throw new Error('invalid-score-request')
      const start = now()
      /** @type {LeagueMetric} */
      const metric = { tag }
      metrics.leagues.push(metric)
      const requestSignal = AbortSignal.any([signal, options.signal])
      let failure = 'transport'
      try {
        const response = await fetcher(url, { redirect: 'manual', signal: requestSignal })
        metric.status = response.status
        if (response.status !== 200) {
          metric.failure = 'http'
          void response.body?.cancel().catch(() => {})
          return { status: response.status }
        }
        const bytes = await boundedBytes(response.body, inputLimit, requestSignal)
        requestSignal.throwIfAborted()
        failure = 'invalid-body'
        const payload = JSON.parse(decoder.decode(bytes))
        if (!Array.isArray(payload?.events)) throw new InvalidBodyError('invalid-scoreboard')
        if (typeof payload.day?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.day.date)) {
          metric.day = payload.day.date
        }
        metric.ok = true
        return { status: 200, json: async () => payload }
      } catch (error) {
        metric.failure = requestSignal.aborted ? 'deadline' : error instanceof InvalidBodyError ? 'invalid-body' : failure
        if (metric.failure === 'transport') {
          metric.errorType = error instanceof TypeError ? 'TypeError' : error instanceof Error ? 'Error' : 'Other'
        }
        throw error
      } finally {
        metric.durationMs = now() - start
      }
    },
    onMatch({ item, ref, observedAt, match }) {
      if (!ref || !validMatch(match)) return
      const { path, id, startsAt } = targetByItem.get(item)
      observations.set(path, { id, startsAt, ref, observedAt, match })
    },
  })
  metrics.matched = result.matched
  metrics.observed = observations.size

  // A preceding minute can finish after our read. Retry only the R2 compare-and-swap.
  for (let attempt = 0; attempt < 2; attempt++) {
    const generatedAt = now()
    const events = []
    for (const fixture of targets) {
      const old = priorEntry(previous.value?.events, fixture, generatedAt)
      const fresh = observations.get(fixture.path)
      if (fresh && (!old || fresh.observedAt >= old.observedAt)) {
        if (fresh.match.state === 'post') {
          fresh.finalSince = old?.match.state === 'post' && old.ref === fresh.ref ? finalSince(old) : fresh.observedAt
        }
        events.push([fixture.path, fresh])
      } else if (old && generatedAt - old.observedAt < holdTime) {
        events.push([fixture.path, old])
      }
    }
    const packed = pack({ schema: 1, seq, generatedAt, basis: generation.commitId }, events, completed)
    if (await conditionalPut(bucket, liveKey, packed.body, previous.etag)) {
      metrics.events = packed.events
      metrics.bytes = packed.bytes
      return targets.length ? 'published' : 'cleared'
    }
    if (attempt === 1) break
    previous = await readStored(bucket, liveKey, liveLimit, signal)
    if (sequence(previous.value) >= seq) return 'superseded'
  }
  return 'publish-race'
}

export async function tick({ bucket, scheduledTime, fetcher = fetch, now = Date.now,
  log = console.log, budgetMs = maxBudgetMs }) {
  const startedAt = now()
  const seq = Math.floor(scheduledTime / minute)
  /** @type {TickMetrics} */
  const metrics = { type: 'score-tick', seq, scheduledTime, startedAt, startDelayMs: startedAt - scheduledTime,
    leagues: [], r2Reads: 0, r2Writes: 0 }
  const slotEnd = scheduledTime + minute
  const budget = Math.min(budgetMs, maxBudgetMs, slotEnd - startedAt)
  if (!Number.isSafeInteger(scheduledTime) || seq < 0 || startedAt < scheduledTime || budget <= 0) {
    metrics.status = 'duplicate-or-delayed'
  } else {
    const controller = new AbortController()
    const deadline = performance.now() + budget
    const expired = () => performance.now() >= deadline || now() >= slotEnd
    const checkDeadline = () => {
      controller.signal.throwIfAborted()
      if (expired()) throw new Error('score-deadline')
    }
    const meteredBucket = {
      get(...args) {
        checkDeadline()
        metrics.r2Reads++
        return bucket.get(...args)
      },
      put(...args) {
        checkDeadline()
        metrics.r2Writes++
        return bucket.put(...args)
      },
    }
    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        controller.abort()
        resolve('deadline')
      }, budget)
    })
    try {
      metrics.status = await Promise.race([
        timeout, collect(meteredBucket, fetcher, now, controller.signal, deadline, checkDeadline, metrics),
      ])
    } catch {
      metrics.status = controller.signal.aborted || expired() ? 'deadline' : `${metrics.status}-error`
    } finally {
      clearTimeout(timer)
    }
  }
  metrics.durationMs = now() - startedAt
  if (metrics.status === 'deadline') {
    for (const metric of metrics.leagues) {
      if (metric.durationMs !== undefined) continue
      metric.failure = 'deadline'
    }
  }
  metrics.subrequests = metrics.r2Reads + metrics.r2Writes + metrics.leagues.length
  log(JSON.stringify(metrics))
  return metrics
}

export default {
  async scheduled(controller, env) {
    await tick({ bucket: env.FEED_SNAPSHOTS, scheduledTime: controller.scheduledTime })
  },
}
