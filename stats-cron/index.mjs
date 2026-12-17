import { SCORE_BYTES, emptyScores, validateScores } from '../app/utils/liveScoreWire.ts'
import { feedDetailPath } from '../server/utils/feed-path.ts'
import { gameStatsObjectKey, resolveGameStatsFixture } from '../server/game-stats-fixture.ts'
import { createSnapshotReader } from '../server/utils/snapshot.ts'
import { matchSportsDataIoNbaBatch } from './sportsdataio-nba.mjs'
import { boundedBytes, conditionalPut, decode, publishObservation, readObservation, readStored } from './storage.mjs'

const minute = 60_000
const maxWallMs = 25_000
const providerMs = 4_000
const maxSubrequests = 50
const maxGames = 8
const maxDates = 2
const bodyLimit = 2 * 1024 ** 2
const maxBackoffMs = 15 * minute
const maxRetryAfterMs = 24 * 60 * minute
const eastern = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short' })
const providerUrl = 'https://api.sportsdata.io/v3/nba/stats/json/BoxScores/'
const controlKey = 'stats/v1/control/nba-sportsdataio.json'

function snapshotReader(feed, signal) {
  return createSnapshotReader({ async get(key, options) {
    const object = await feed.get(key, options)
    if (!object) return null
    const range = options?.range
    if (signal.aborted || (range && (object.range?.offset !== range.offset || object.range?.length !== range.length))) {
      void object.body.cancel().catch(() => {})
      throw new Error('snapshot-range')
    }
    return {
      size: object.size, etag: object.etag, body: object.body,
      async arrayBuffer() {
        const bytes = await boundedBytes(object.body, range?.length ?? bodyLimit, signal)
        if (bytes.byteLength !== (range?.length ?? object.size)) throw new Error('snapshot-size')
        return bytes.buffer
      },
    }
  } }, { streamTimingAliases: true })
}

function activeWindow(start, end, state, now) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start
    && now >= start * 1000 && now < start * 1000 + 12 * 60 * minute
    && (['in', 'post'].includes(state) || now < end * 1000 + 30 * minute)
}

async function targetsFrom(feed, allowOverlay, signal, now, metrics) {
  const reader = snapshotReader(feed, signal)
  const manifest = await reader.open()
  const { payloads } = await reader.read(['streams'])
  const listing = payloads.get('streams')?.payload.streams
  if (!listing) throw new Error('missing-listing')
  metrics.basis = manifest.commitId
  const listed = new Map()
  for (const category of listing) {
    for (const item of category.streams) {
      const path = feedDetailPath('streams', item.uri_name)
      if (!path) continue
      // A duplicate path cannot resolve to a unique fixture, including inactive duplicates.
      listed.set(path, listed.has(path) ? undefined : { ...item, always_live: item.always_live ?? category.always_live })
    }
  }
  const active = [...listed].filter(([, item]) => item?.tag === 'NBA' && [0, '0'].includes(item.always_live)
    && activeWindow(Number(item.starts_at ?? item.start_timestamp), Number(item.ends_at ?? item.end_timestamp),
      item.match?.state, now))
  metrics.eligible = active.length
  if (!active.length) return []

  // Rotate bounded detail reads if the listing has more fixtures than the tick can inspect.
  const offset = active.length > maxGames ? metrics.slot % active.length : 0
  const candidates = active.slice(offset, offset + maxGames)
  if (candidates.length < Math.min(active.length, maxGames)) {
    candidates.push(...active.slice(0, maxGames - candidates.length))
  }
  metrics.capped = active.length - candidates.length
  const { payloads: details } = await reader.read(['streams', ...candidates.map(([path]) => path)])
  let scores
  const readScores = allowOverlay ? () => scores ??= (async () => {
    try {
      const prior = await readStored(feed, 'scores/v1/live.json', SCORE_BYTES, signal)
      return prior ? validateScores(JSON.parse(prior.text), now) : emptyScores
    } catch {
      return emptyScores
    }
  })() : undefined

  const resolved = await Promise.all(candidates.map(async ([path, item]) => {
    const detail = details.get(path)?.payload.data
    const target = await resolveGameStatsFixture(path, item, detail, manifest, readScores, () => now)
    if (!target?.match || target.fixture.startsAt !== Number(item.starts_at ?? item.start_timestamp)
        || !activeWindow(target.fixture.startsAt, target.endsAt, target.match.state, now)) return
    const { fixture, match, endsAt } = target
    return {
      fixture, date: eastern.format(fixture.startsAt * 1000),
      item: { ...detail, uri_name: item.uri_name, id: fixture.id, starts_at: fixture.startsAt, ends_at: endsAt,
        always_live: 0, match: { ...match, ref: fixture.ref } },
    }
  }))
  return resolved.filter(Boolean)
}

function parseControl(object) {
  if (!object) return { schema: 1, slot: -1, until: 0, failures: 0, frozen: false }
  const control = JSON.parse(object.text)
  if (control?.schema !== 1 || !Number.isSafeInteger(control.slot) || control.slot < 0
      || !Number.isSafeInteger(control.until) || control.until < 0
      || !Number.isInteger(control.failures) || control.failures < 0 || control.failures > 5
      || typeof control.frozen !== 'boolean') throw new Error('invalid-control')
  return control
}

function providerCooldown(retryAfter, now, failures) {
  const requested = retryAfter == null ? NaN : /^\d+$/.test(retryAfter)
    ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now
  if (requested > maxRetryAfterMs) return { until: 0, frozen: true }
  const fallback = Math.min(maxBackoffMs, minute * 2 ** (failures - 1))
  return { until: now + Math.max(minute, requested > 0 ? requested : fallback), frozen: false }
}

async function readDate(date, key, fetcher, beforeFetch, signal, now, metric) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(providerMs)])
  let reason = 'transport'
  try {
    beforeFetch()
    const response = await fetcher(providerUrl + date, {
      headers: { accept: 'application/json', 'Ocp-Apim-Subscription-Key': key },
      redirect: 'manual', signal: requestSignal,
    })
    metric.http = response.status
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {})
      metric.result = response.status === 429 ? 'rate-limit' :
        [401, 403].includes(response.status) ? 'auth' : 'http'
      return { retryAfter: response.headers.get('retry-after') }
    }
    reason = 'invalid-body'
    const bytes = await boundedBytes(response.body, bodyLimit, requestSignal)
    metric.bytes = bytes.byteLength
    const batch = JSON.parse(decode(bytes))
    metric.result = 'received'
    return { batch, observedAt: now() }
  } catch {
    metric.result = requestSignal.aborted ? 'provider-deadline' : reason
    return {}
  }
}

async function collect({ feed, stats, env, fetcher, now, slotEnd, useRequest, signal, metrics }) {
  metrics.status = 'listing'
  const targets = await targetsFrom(feed, env.STATS_PREVIEW_LIVE_SCORES === 'true', signal, now(), metrics)
  metrics.targets = targets.length
  if (!targets.length) return 'idle'

  metrics.status = 'control'
  const stored = await readStored(stats, controlKey, 512, signal)
  const control = parseControl(stored)
  if (control.frozen) return 'provider-frozen'
  if (control.slot >= metrics.slot) return 'duplicate-or-delayed'
  if (control.until > now()) {
    metrics.retryAt = control.until
    return 'backoff'
  }

  metrics.status = 'storage'
  const dates = new Map()
  // Treat multiple claims on the same ESPN event, even across dates, as ambiguous.
  const eventCounts = new Map()
  const idCounts = new Map()
  for (const { fixture } of targets) {
    const event = fixture.ref.split(':')[2]
    eventCounts.set(event, (eventCounts.get(event) ?? 0) + 1)
    idCounts.set(fixture.id, (idCounts.get(fixture.id) ?? 0) + 1)
  }
  for (const target of targets) {
    const { fixture, date } = target
    if (eventCounts.get(fixture.ref.split(':')[2]) > 1 || idCounts.get(fixture.id) > 1) {
      metrics.ambiguous++
      continue
    }
    const key = await gameStatsObjectKey(fixture)
    let prior
    try {
      prior = await readObservation(stats, key, fixture, now(), signal, metrics.slot)
    } catch {
      signal.throwIfAborted()
      metrics.invalidStored++
      continue
    }
    if (prior?.slot >= metrics.slot) {
      metrics.retained++
      continue
    }
    const complete = prior?.snapshot.state === 'post'
    if (complete) metrics.completed++
    // An old final is eligible only to finish a previously observed live game.
    if (!prior && target.item.match.state === 'post' && now() >= target.item.ends_at * 1000 + 30 * minute) continue
    if (!dates.has(date)) dates.set(date, [])
    dates.get(date).push({ ...target, key, prior, complete, previous: prior?.previous })
  }
  const dueDates = [...dates].filter(([, games]) => games.some(game => !game.complete))
  if (!dueDates.length) return 'idle'
  metrics.datesCapped = Math.max(0, dueDates.length - maxDates)

  metrics.status = 'control'
  // Reserve the whole slot before any request. If the tick dies before recording its
  // outcome, the reservation also holds the next slot while its attempt is uncertain.
  const reserved = { ...control, slot: metrics.slot, until: slotEnd + minute }
  const reservation = await conditionalPut(stats, controlKey, JSON.stringify(reserved), stored?.etag)
  if (!reservation) return 'reservation-race'

  const publications = []
  let next = { ...reserved, until: 0, failures: 0 }
  for (const [date, games] of dueDates.slice(0, maxDates)) {
    const began = performance.now()
    const metric = { date, http: null, bytes: 0, durationMs: 0, matched: 0, result: 'pending' }
    metrics.provider.push(metric)
    const result = await readDate(date, env.SPORTSDATAIO_API_KEY, fetcher, () => useRequest('providerCalls'), signal, now, metric)
    metric.durationMs = Math.round(performance.now() - began)
    if (metric.result === 'received') {
      const snapshots = matchSportsDataIoNbaBatch(result.batch, games, { date, observedAt: result.observedAt })
      if (snapshots) {
        const due = games.filter(game => !game.complete)
        const matched = due.flatMap(game => {
          const candidate = snapshots.get(game.fixture.path)
          return candidate ? [{ game, candidate }] : []
        })
        publications.push(...matched)
        metric.matched = matched.length
        metrics.retained += due.length - matched.length
        metric.result = matched.length ? 'matched' : 'unmatched'
        continue
      }
      metric.result = 'invalid-batch'
    }
    const failures = Math.min(5, control.failures + 1)
    const cooldown = metric.result === 'auth' ? { until: 0, frozen: true }
      : providerCooldown(result.retryAfter, now(), failures)
    next = { ...reserved, failures, ...cooldown }
    metrics.retryAt = next.until || null
    break
  }

  if (!await conditionalPut(stats, controlKey, JSON.stringify(next), reservation.etag)) return 'control-race'
  metrics.status = 'storage'
  for (const { game, candidate } of publications) {
    const outcome = await publishObservation(stats, game, candidate, metrics.slot, now, signal)
    if (outcome === 'published') {
      metrics.published++
      if (candidate.status === 'final') metrics.finals++
    } else {
      metrics.retained++
      if (outcome === 'write-race') metrics.writeRaces++
      if (outcome === 'invalid-wire' || outcome === 'order-limit') metrics.invalidWrites++
    }
  }
  return next.frozen ? 'provider-frozen' : next.failures ? 'provider-backoff' :
    metrics.published ? 'published' : 'no-update'
}

export async function tick({ env, scheduledTime, fetcher = fetch, now = Date.now, log = console.log }) {
  const startedAt = now()
  const slot = Math.floor(scheduledTime / minute)
  const slotEnd = (slot + 1) * minute
  const metrics = {
    type: 'stats-tick', slot, scheduledTime, startedAt, status: 'off', basis: null,
    eligible: 0, targets: 0, capped: 0, datesCapped: 0, ambiguous: 0, completed: 0,
    retryAt: null, published: 0, finals: 0, retained: 0, invalidStored: 0, writeRaces: 0, invalidWrites: 0, provider: [],
    feedReads: 0, statsReads: 0, statsWrites: 0, providerCalls: 0, subrequests: 0,
  }

  if (env.STATS_PREVIEW_ENABLED === 'true' && env.STATS_PREVIEW_FREEZE === 'false') {
    const budget = Math.min(maxWallMs, slotEnd - startedAt)
    if (typeof env.SPORTSDATAIO_API_KEY !== 'string' || !env.SPORTSDATAIO_API_KEY.trim()) {
      metrics.status = 'missing-credentials'
    } else if (!env.FEED_SNAPSHOTS || !env.GAME_STATS) {
      metrics.status = 'missing-bindings'
    } else if (!Number.isSafeInteger(scheduledTime) || slot < 0 || startedAt < scheduledTime || budget <= 0) {
      metrics.status = 'duplicate-or-delayed'
    } else {
      const controller = new AbortController()
      const { signal } = controller
      const deadline = performance.now() + budget
      const expired = () => performance.now() >= deadline || now() >= slotEnd
      const useRequest = counter => {
        signal.throwIfAborted()
        if (expired() || metrics.subrequests >= maxSubrequests) throw new Error('tick-budget')
        metrics[counter]++
        metrics.subrequests++
      }
      const feed = { get(...args) {
        useRequest('feedReads')
        return env.FEED_SNAPSHOTS.get(...args)
      } }
      const stats = {
        get(...args) {
          useRequest('statsReads')
          return env.GAME_STATS.get(...args)
        },
        put(...args) {
          useRequest('statsWrites')
          return env.GAME_STATS.put(...args)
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
          timeout, collect({ feed, stats, env, fetcher, now, slotEnd, useRequest, signal, metrics }),
        ])
      } catch {
        metrics.status = expired() ? 'deadline' : metrics.subrequests >= maxSubrequests ? 'subrequest-limit'
          : metrics.status + '-error'
      } finally {
        clearTimeout(timer)
        controller.abort()
      }
    }
  }
  metrics.durationMs = now() - startedAt
  log(JSON.stringify(metrics))
  return metrics
}

export default {
  async scheduled(controller, env) {
    await tick({ env, scheduledTime: controller.scheduledTime })
  },
}
