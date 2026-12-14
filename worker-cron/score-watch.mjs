import { positiveInteger, SCORE_BYTES, scoreRecord, validateScores, validScoreRef } from '../app/utils/liveScoreWire.ts'
import { leaguePaths, scoreboardEligible } from '../scripts/scoreboard.mjs'
import { feedDetailPath } from '../server/utils/feed-path.ts'
import { InvalidBody, listingReader, readJson, readStored, stateLimit } from './score-storage.mjs'
import { decideIssue, definitiveCreateRejection, issueRequest, issueSearchUrl, repo, validateIssueSearch } from './watchdog.mjs'

export const scoreAlertKey = 'cron-score-alert.json'
const liveKey = 'scores/v1/live.json'
const label = 'score-stale'
const title = 'Live scores stalled'
const minute = 60_000
const staleAfter = 6 * minute
const confirmAfter = 50_000
const githubLimit = 256 * 1024
const tags = Object.keys(leaguePaths)
const commitPattern = /^\d{8}T\d{6}Z-[a-f0-9]{8}$/

function expectedFixtures(listing, now) {
  const fixtures = new Map()
  for (const category of listing.streams) {
    for (const item of category.streams) {
      const path = feedDetailPath('streams', item.uri_name)
      const id = /^[1-9]\d{0,15}$/.test(String(item.id)) ? Number(item.id) : NaN
      const startsAt = Number(item.starts_at ?? item.start_timestamp)
      const endsAt = Number(item.ends_at ?? item.end_timestamp)
      const alwaysLive = item.always_live ?? category.always_live
      const normalized = { ...item, starts_at: startsAt,
        always_live: alwaysLive !== null && typeof alwaysLive === 'object' ? NaN : Number(alwaysLive) }
      const ref = item.match?.ref
      if (!path || !positiveInteger(id) || !positiveInteger(startsAt) || !positiveInteger(endsAt) || endsAt < startsAt ||
          !scoreboardEligible(normalized) || item.match?.state !== 'in' || !validScoreRef(ref) ||
          now / 1000 > startsAt + 12 * 60 * 60 || now / 1000 < startsAt - 30 * 60) continue
      if (!ref.startsWith(`espn:${leaguePaths[item.tag].split('/')[1]}:`)) continue
      if (!fixtures.has(path)) fixtures.set(path, { id, startsAt, path, tag: item.tag, ref })
    }
  }
  return fixtures
}

function sameFixture(record, { id, startsAt }) {
  return record?.id === id && record.startsAt === startsAt
}

function inspectLeagues(fixtures, scores, raw, now) {
  const leagues = new Map()
  for (const fixture of fixtures.values()) {
    const { path, tag, ref } = fixture
    const entry = scores.events[path]
    const completed = scores.generatedAt !== null && raw?.completed?.[path]
    const matched = sameFixture(entry, fixture) && entry.ref === ref &&
      entry.observedAt <= now && entry.match.state !== 'pre'
    if ((sameFixture(completed, fixture) && completed.tag === tag) ||
        (matched && entry.match.state === 'post')) continue
    let league = leagues.get(tag)
    if (!league) {
      league = { observedAt: null, fixtures: 0, examples: [] }
      leagues.set(tag, league)
    }
    league.fixtures++
    if (matched) league.observedAt = Math.max(league.observedAt ?? 0, entry.observedAt)
    if (league.examples.length < 2) league.examples.push({
      path, ref, storedRef: validScoreRef(raw?.events?.[path]?.ref) ? raw.events[path].ref : 'missing',
    })
  }
  return leagues
}

function observe(previous, fixtures, leagues, scores, scoreError, slot, now) {
  const state = { ...previous }
  delete state.stale
  delete state.missingSince
  delete state.firstFailureAt
  const issuePending = previous.issue || previous.pendingCreate || previous.shadowNotifiedAt
  const collectorAgeMs = scores.generatedAt === null ? null : Math.max(0, now - scores.generatedAt)
  const collectorStale = collectorAgeMs === null || collectorAgeMs >= staleAfter
  const lagByLeague = {}
  let staleLeagues = 0
  let allFresh = !collectorStale
  let reason
  if (fixtures.size === 0) {
    const cleared = collectorAgeMs !== null && collectorAgeMs <= 3 * minute && scores.seq > previous.seqAtNotify
    return { action: issuePending && cleared ? 'close' : 'none', state: issuePending ? state : {}, lagByLeague, collectorAgeMs }
  }

  if (scoreError) {
    allFresh = false
    state.firstFailureAt = previous.firstFailureAt ?? now
    if (now - state.firstFailureAt >= staleAfter) reason = 'score-state-unavailable'
  } else {
    // The fixed league order keeps the two modes' state below 1 KiB.
    const missingSince = []
    for (const [index, tag] of tags.entries()) {
      const league = leagues.get(tag)
      if (!league) continue
      const lag = league.observedAt === null ? null : Math.max(0, now - league.observedAt)
      lagByLeague[tag] = lag
      if (lag === null) missingSince[index] = previous.missingSince?.[index] ?? now
      const stale = lag === null ? now - missingSince[index] >= staleAfter : lag >= staleAfter
      if (stale) staleLeagues |= 1 << index
      if (lag === null || stale) allFresh = false
    }
    if (missingSince.length) state.missingSince = missingSince
    if (staleLeagues) reason = collectorStale ? 'collector-stalled' : 'league-stalled'
  }

  const result = { state, action: 'none', reason, staleLeagues, lagByLeague, collectorAgeMs }
  if (allFresh) return { ...result, state: issuePending ? state : {}, action: issuePending ? 'close' : 'none' }
  if (!reason) return result
  const prior = previous.stale
  // A stale league must persist across checks. A different league alone
  // cannot confirm the prior observation.
  if (prior?.reason !== reason || (staleLeagues && !(prior.leagues & staleLeagues))) {
    state.stale = { reason, at: now, slot, leagues: staleLeagues }
  } else {
    state.stale = staleLeagues ? { ...prior, leagues: prior.leagues & staleLeagues } : prior
    if (slot > prior.slot && now - prior.at >= confirmAfter) result.action = 'notify'
  }
  return result
}

function issueBody(observation, generation, scores, basis, leagues) {
  const { reason, collectorAgeMs, staleLeagues, lagByLeague } = observation
  const lines = [
    `Reason: ${reason}`,
    `Collector age: ${collectorAgeMs === null ? 'unknown' : `${Math.floor(collectorAgeMs / 1000)}s`}`,
    `Collector seq: ${scores.seq ?? 'unknown'}`,
    `Score basis: ${typeof basis === 'string' && commitPattern.test(basis) ? basis : 'unknown'}`,
    `Feed commit: ${generation.commitId}`,
  ]
  for (const [index, tag] of tags.entries()) {
    if (!(staleLeagues & (1 << index))) continue
    const league = leagues.get(tag)
    const lag = lagByLeague[tag]
    lines.push(`${tag}: ${lag === null ? 'missing' : `${Math.floor(lag / 1000)}s lag`}, ${league.fixtures} fixtures`)
    for (const { path, ref, storedRef } of league.examples) {
      const samplePath = path.slice(0, 110).replace(/[^a-zA-Z0-9/_.-]/g, '?')
      lines.push(`  ${samplePath} | expected ${ref} | stored ${storedRef}`)
    }
  }
  return lines.join('\n')
}

function decideShadow(observation, previous, seq, now) {
  const { action, state } = observation
  if (action === 'close') return { state: {}, wouldAction: 'close' }
  if (action === 'notify' && now - (previous.shadowNotifiedAt ?? 0) >= 30 * minute) {
    return { state: { ...state, shadowNotifiedAt: now, seqAtNotify: previous.seqAtNotify ?? seq },
      wouldAction: 'notify' }
  }
  return { state, wouldAction: 'none' }
}

async function deliver({ observation, previous, save, github, now, slot, seq, body, recovery }) {
  const { state, action } = observation
  let issues
  // A confirmed issue number is authoritative, including before search
  // indexes a create or when the issue was created without its label.
  if (previous.issue) {
    const response = await github('issue-read', `${repo}/issues/${previous.issue}`)
    const known = await readJson(response, githubLimit)
    if (known?.number !== previous.issue || !['open', 'closed'].includes(known.state) || known.pull_request) {
      return { action: 'error', reason: 'invalid-known-issue' }
    }
    if (known.state === 'closed') {
      return { action: await save(action === 'close' ? {} : {
        stale: state.stale, missingSince: state.missingSince, firstFailureAt: state.firstFailureAt,
      }) ? 'reset' : 'conflict' }
    }
    issues = [known]
  } else {
    const response = await github('search', issueSearchUrl(label))
    const found = await readJson(response, githubLimit)
    validateIssueSearch(found)
    issues = found.items
  }
  if (previous.pendingCreate && !issues.length) return { action: 'unconfirmed', reason: 'alert-create-unconfirmed' }

  const selected = decideIssue(action, previous, issues, now)
  const issue = selected.issue?.number
  if (issue) {
    state.issue = issue
    state.seqAtNotify ??= seq
    state.notifiedAt = Math.max(state.notifiedAt ?? 0, Math.min(now, Date.parse(selected.issue.updated_at) || 0))
    delete state.pendingCreate
  }
  if (selected.action === 'none') {
    return { action: await save(state) ? 'none' : 'conflict', ...(issue ? { issue } : {}) }
  }

  // A claim excludes simultaneous mutations and survives a lost response.
  state.attemptAt = now
  state.attemptSlot = slot
  state.notifiedAt = now
  state.seqAtNotify ??= seq
  if (selected.action === 'create') state.pendingCreate = true
  if (!await save(state)) return { action: 'conflict' }
  if (selected.action === 'create') {
    try {
      const response = await github('create', `${repo}/issues`, {
        method: 'POST', body: JSON.stringify({ title, labels: [label], body }),
      })
      const created = await readJson(response, githubLimit)
      if (response.status !== 201 || !positiveInteger(created?.number)) return { action: 'unconfirmed' }
      state.issue = created.number
      delete state.pendingCreate
      try {
        const saved = await save(state)
        return { action: 'create', issue: created.number, ...(!saved && { reason: 'alert-state-conflict' }) }
      } catch {
        return { action: 'create', issue: created.number, reason: 'alert-state-write-failed' }
      }
    } catch (error) {
      if (!definitiveCreateRejection(error.status)) throw error
      delete state.pendingCreate
      delete state.notifiedAt
      delete state.seqAtNotify
      const failure = { action: 'error', reason: error.status === 403 ? 'missing-issues-scope' : 'alert-create-failed' }
      try {
        if (!await save(state)) return { ...failure, intentResetError: 'alert-state-conflict' }
      } catch {
        return { ...failure, intentResetError: 'alert-state-write-failed' }
      }
      return failure
    }
  }
  if (selected.action === 'comment') {
    const response = await github('comment', `${repo}/issues/${issue}/comments`, {
      method: 'POST', body: JSON.stringify({ body }),
    })
    await response.body?.cancel().catch(() => {})
  } else {
    const response = await github('close', `${repo}/issues/${issue}`, {
      method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed',
        body: `${typeof selected.issue.body === 'string' ? selected.issue.body.slice(0, 20_000) : ''}\n\n${recovery}` }),
    })
    await response.body?.cancel().catch(() => {})
    if (!await save({})) return { action: 'close', issue, reason: 'alert-state-conflict' }
  }
  return { action: selected.action, issue }
}

export async function runScoreWatch(env, scheduledTime, now, request = fetch) {
  const mode = ['on', 'shadow'].includes(env.SCORE_ALERT) ? env.SCORE_ALERT : 'off'
  const slot = Number.isSafeInteger(scheduledTime) && scheduledTime >= 0 ? Math.floor(scheduledTime / minute) : null
  const metrics = { mode, slot, r2Reads: 0, r2Writes: 0, githubRequests: 0, subrequests: 0 }
  if (mode === 'off') return { ...metrics, action: 'none' }
  if (slot === null) return { ...metrics, action: 'error', reason: 'invalid-schedule' }
  const bucket = env.WATCHDOG_STATE
  if (!bucket) return { ...metrics, action: 'error', reason: 'score-storage-unavailable' }
  const read = (...args) => {
    metrics.r2Reads++
    metrics.subrequests++
    return bucket.get(...args)
  }
  let generation
  let fixtures
  try {
    const reader = listingReader(read)
    generation = await reader.open()
    if (now - generation.listsVerifiedAt > 15 * minute || generation.listsVerifiedAt > now + minute) {
      return { ...metrics, action: 'suppressed', reason: 'feed-watchdog' }
    }
    const { payloads } = await reader.read(['streams'])
    fixtures = expectedFixtures(payloads.get('streams').payload, now)
  } catch {
    return { ...metrics, action: 'suppressed', reason: 'feed-watchdog' }
  }

  let raw
  let scoreError = false
  let scoreStatus = 'missing'
  try {
    raw = (await readStored(read, liveKey, SCORE_BYTES))?.value
    if (raw !== undefined) scoreStatus = 'invalid'
  } catch (error) {
    scoreError = !(error instanceof InvalidBody)
    scoreStatus = scoreError ? 'error' : 'invalid'
  }
  const scores = validateScores(raw, now)
  if (scores.generatedAt !== null) scoreStatus = 'readable'
  const leagues = inspectLeagues(fixtures, scores, raw, now)
  Object.assign(metrics, { expected: fixtures.size, scoreStatus, scoreSeq: scores.seq, commitId: generation.commitId })

  let stage = 'state-read'
  try {
    const stored = await readStored(read, scoreAlertKey, stateLimit)
    const envelope = stored ? scoreRecord(stored.value) : { v: 1 }
    if (envelope?.v !== 1 || (stored && !stored.etag) ||
        ['on', 'shadow'].some(key => envelope[key] !== undefined && !scoreRecord(envelope[key])) ||
        (envelope.on?.issue !== undefined && !positiveInteger(envelope.on.issue)) ||
        (envelope.on?.pendingCreate !== undefined && envelope.on.pendingCreate !== true)) {
      return { ...metrics, action: 'error', reason: 'invalid-alert-state' }
    }
    const previous = envelope[mode] ?? {}
    const observation = observe(previous, fixtures, leagues, scores, scoreError, slot, now)
    Object.assign(metrics, { collectorAgeMs: observation.collectorAgeMs, leagues: observation.lagByLeague,
      ...(observation.reason && { stallReason: observation.reason }) })

    // Avoid writing over a claim while its response may still provide an issue
    // number, including when a shadow invocation overlaps a rollout.
    if ((envelope.on?.attemptAt && now - envelope.on.attemptAt < confirmAfter) ||
        previous.slot > slot || (mode === 'on' && previous.attemptSlot >= slot)) {
      return { ...metrics, action: 'duplicate' }
    }

    let etag = stored?.etag
    let persisted = JSON.stringify(envelope)
    async function save(state) {
      const next = { ...envelope }
      const { slot: priorSlot, ...observations } = state
      if (Object.values(observations).some(value => value !== undefined)) {
        next[mode] = { ...observations, slot: priorSlot ?? slot }
      } else delete next[mode]
      if (JSON.stringify(next) === persisted) return true
      if (next[mode]) next[mode].slot = slot
      const body = JSON.stringify(next)
      stage = 'state-write'
      if (new TextEncoder().encode(body).byteLength > stateLimit) throw new InvalidBody('oversized alert state')
      metrics.r2Writes++
      metrics.subrequests++
      const saved = await bucket.put(scoreAlertKey, body, {
        onlyIf: etag ? { etagMatches: etag } : new Headers({ 'If-None-Match': '*' }),
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
      })
      if (!saved) return false
      etag = saved.etag
      persisted = body
      return true
    }
    const seq = scores.seq ?? slot
    if (mode === 'shadow') {
      const { state, wouldAction } = decideShadow(observation, previous, seq, now)
      const saved = await save(state)
      return { ...metrics, action: saved ? 'shadow' : 'conflict', wouldAction }
    }
    if (observation.action === 'none' || (observation.action === 'notify' && previous.issue &&
        now - previous.notifiedAt < 30 * minute)) {
      const saved = await save(observation.state)
      return { ...metrics, action: saved ? 'none' : 'conflict' }
    }
    const github = (step, url, options) => {
      stage = step
      if (env.GITHUB_ALERT_TOKEN) {
        metrics.githubRequests++
        metrics.subrequests++
      }
      return issueRequest(request, env.GITHUB_ALERT_TOKEN, url, options, stage)
    }
    const body = issueBody(observation, generation, scores, raw?.basis, leagues)
    const maxLag = Math.max(0, ...Object.values(observation.lagByLeague))
    const recovery = `Recovered: collector seq ${scores.seq}, max league lag ${Math.floor(maxLag / 1000)}s.`
    const delivery = await deliver({ observation, previous, save, github, now, slot, seq, body, recovery })
    return { ...metrics, ...delivery }
  } catch (error) {
    const reasons = ['missing-github-token', 'missing-issues-scope', 'invalid-issue-search']
    return { ...metrics, action: 'error', stage,
      reason: reasons.includes(error.message) ? error.message : `alert-${stage}-failed` }
  }
}
