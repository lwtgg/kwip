// Verified against ESPN's public scoreboards; only leagues carried by our feed.
export const leaguePaths = Object.freeze({
  NFL: 'football/nfl', 'College Football': 'football/college-football',
  NBA: 'basketball/nba', 'College Basketball': 'basketball/mens-college-basketball',
  'Champions League': 'soccer/uefa.champions', 'Europa League': 'soccer/uefa.europa',
  'Conference League': 'soccer/uefa.europa.conf', 'Premier League': 'soccer/eng.1',
  LaLiga: 'soccer/esp.1', 'Serie A': 'soccer/ita.1', Bundesliga: 'soccer/ger.1',
  'Ligue 1': 'soccer/fra.1', Eredivisie: 'soccer/ned.1', MLS: 'soccer/usa.1',
  Allsvenskan: 'soccer/swe.1', NHL: 'hockey/nhl',
})

export function normalizeTeam(name, soccer = false) {
  let value = String(name ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (soccer) value = value.replace(/^(?:fc|afc|cf) /, '').replace(/ fc$/, '').trim()
  return value
}

export function scoreboardEligible(item) {
  return item.always_live === 0 && Object.hasOwn(leaguePaths, item.tag)
    && typeof item.name === 'string' && item.name.split(/ vs\. | vs | at /).length === 2
}

function eventTime(item) {
  return Number(item.starts_at) > 0 ? Number(item.starts_at) * 1000 : Date.parse(item.date ?? item.event_date)
}

function side(competitor, fallback, state) {
  const team = competitor.team ?? {}
  const color = typeof team.color === 'string' && /^#?[0-9a-f]{6}$/i.test(team.color)
    ? '#' + team.color.replace(/^#/, '').toLowerCase() : null
  const logo = typeof team.logo === 'string' && URL.parse(team.logo)?.protocol === 'https:' ? team.logo : null
  const score = typeof competitor.score === 'string' && /^\d+$/.test(competitor.score)
    ? Number(competitor.score) : competitor.score
  return {
    name: typeof team.displayName === 'string' && team.displayName ? team.displayName : fallback,
    abbreviation: typeof team.abbreviation === 'string' ? team.abbreviation.slice(0, 5) : '',
    color, logo, score: state !== 'pre' && Number.isInteger(score) && score >= 0 && score <= 999 ? score : null,
  }
}

function matchValue(competition, away, home, names) {
  const status = competition.status
  const state = status?.type?.state
  if (!['pre', 'in', 'post'].includes(state)) return
  const description = typeof status.type.description === 'object' ? '' : status.type.description ?? ''
  const clock = typeof status.displayClock === 'object' ? '' : status.displayClock
  const phase = typeof status.period === 'object' ? 0 : status.period
  const regulation = competition.periodLabel === 'H' ? 2 : competition.periodLabel === 'P' ? 3 : 4
  const overtime = Number(phase) - regulation
  const period = overtime > 0 ? (overtime > 1 ? overtime : '') + 'OT' : competition.periodLabel + phase
  const detail = state === 'post' ? 'Final' : state === 'pre' ? ''
    : /halftime/i.test(description) ? 'Halftime'
      : phase && clock && !['0:00', '0'].includes(clock)
        ? `${competition.periodLabel ? period + ' ' : ''}${clock}` : description
  const result = { state, detail: String(detail).slice(0, 24),
    away: side(away, names[0], state), home: side(home, names[1], state) }
  if (result.away.name.length > 60 || result.home.name.length > 60) return
  return result
}

// Index aliases once per league payload; repeat appearances of one team count once.
function aliasIndex(payload, soccer) {
  const counts = new Map()
  const aliases = new Map()
  for (const event of payload.events) {
    if (!Array.isArray(event?.competitions)) continue
    for (const competition of event.competitions) {
      if (!Array.isArray(competition?.competitors)) continue
      for (const competitor of competition.competitors) {
        const team = competitor?.team
        if (!team) continue
        const names = [team.name, team.shortDisplayName, team.displayName]
          .flatMap((name, index) => typeof name === 'string' && name.trim()
            ? [[normalizeTeam(name, soccer), index + 1]] : [])
        aliases.set(competitor, names)
        const identity = typeof team.id === 'string' || typeof team.id === 'number' ? `id:${team.id}`
          : typeof team.displayName === 'string' && team.displayName ? `name:${normalizeTeam(team.displayName, soccer)}` : team
        for (const [name] of names) {
          if (!counts.has(name)) counts.set(name, new Set())
          counts.get(name).add(identity)
        }
      }
    }
  }
  return (competitor, name) => Math.max(0, ...(aliases.get(competitor) ?? [])
    .filter(([alias]) => alias === name)
    .map(([alias, tier]) => tier === 2 && counts.get(alias).size > 1 ? 1 : tier))
}

function providerId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return
  const id = String(value)
  if (/^[a-z\d_-]{1,64}$/i.test(id)) return id
}

function competitionRef(tag, event, competition, index) {
  const eventId = providerId(event.id)
  const competitionId = competition.id == null && index < 256 ? `@${index}` : providerId(competition.id)
  if (eventId && competitionId) return `espn:${leaguePaths[tag].split('/')[1]}:${eventId}:${competitionId}`
}

// Mutates eligible items only. A failed league is deliberately indistinguishable from no match.
export async function enrichScoreboards(items, { deadline = performance.now() + 8000, fetcher = fetch,
  maxRequests = Infinity, onRequest = () => {}, onMatch, now = Date.now } = {}) {
  const groups = new Map()
  for (const item of items) {
    if (!scoreboardEligible(item)) continue
    delete item.match
    if (!groups.has(item.tag)) groups.set(item.tag, [])
    groups.get(item.tag).push(item)
  }
  const summary = { leagues: groups.size, requests: 0, matched: 0, unmatched: 0 }
  const queue = [...groups]
  async function worker() {
    while (queue.length && performance.now() < deadline && summary.requests < maxRequests) {
      const [tag, events] = queue.shift()
      const soccer = leaguePaths[tag].startsWith('soccer/')
      let payload, observedAt
      try {
        summary.requests++
        onRequest()
        const response = await fetcher(`https://site.api.espn.com/apis/site/v2/sports/${leaguePaths[tag]}/scoreboard`, {
          signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))), redirect: 'error',
        })
        if (response.status !== 200) { await response.body?.cancel(); continue }
        payload = await response.json()
        if (onMatch) observedAt = now()
      } catch { continue }
      if (!Array.isArray(payload?.events) || performance.now() >= deadline) continue
      const strength = aliasIndex(payload, soccer)
      const candidates = []
      const fixtures = events.map(event => {
        const names = event.name.split(/ vs\. | vs | at /)
        return { event, names, normalized: names.map(name => normalizeTeam(name, soccer)), startsAt: eventTime(event) }
      })
      for (const providerEvent of payload.events) {
        if (!providerEvent || !Array.isArray(providerEvent.competitions)) continue
        const eventId = typeof providerEvent.id === 'string' || typeof providerEvent.id === 'number' ? providerEvent.id : undefined
        for (const [index, raw] of providerEvent.competitions.entries()) {
          if (!raw || typeof raw !== 'object') continue
          const competitors = raw.competitors
          if (!Array.isArray(competitors) || competitors.length !== 2) continue
          const away = competitors.find(side => side?.homeAway === 'away')
          const home = competitors.find(side => side?.homeAway === 'home')
          if (!away || !home) continue
          const providerDate = raw.date ?? providerEvent.date
          if (typeof providerDate !== 'string' && typeof providerDate !== 'number') continue
          const date = Date.parse(providerDate)
          for (const { event, names, normalized, startsAt } of fixtures) {
            const direct = Math.min(strength(away, normalized[0]), strength(home, normalized[1]))
            const reverse = Math.min(strength(home, normalized[0]), strength(away, normalized[1]))
            const tier = Math.max(direct, reverse)
            const distance = Math.abs(startsAt - date)
            if (tier < 2 || distance > 36 * 3600_000 || !Number.isFinite(distance)) continue
            const match = matchValue({ ...raw, status: raw.status ?? providerEvent.status,
              periodLabel: soccer ? '' : tag === 'NHL' ? 'P' : tag === 'College Basketball' ? 'H' : 'Q' }, away, home,
              reverse > direct ? [names[1], names[0]] : names)
            if (match) candidates.push({ event, key: `${eventId ?? date}:${index}`, distance, tier, match,
              providerEvent, competition: raw, index })
          }
        }
      }
      const used = new Set()
      for (const candidate of candidates.sort((a, b) => b.tier - a.tier || a.distance - b.distance)) {
        if (candidate.event.match || used.has(candidate.key)) continue
        candidate.event.match = candidate.match
        used.add(candidate.key)
        summary.matched++
        if (onMatch) {
          const { event, match, providerEvent, competition, index } = candidate
          const ref = competitionRef(tag, providerEvent, competition, index)
          onMatch({ item: event, match, providerEvent, competition, ref, observedAt })
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
  summary.unmatched = [...groups.values()].reduce((sum, events) => sum + events.length, 0) - summary.matched
  return summary
}
