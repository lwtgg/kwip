import { test } from 'node:test'
import assert from 'node:assert/strict'
import { enrichScoreboards, normalizeTeam, leaguePaths } from '../scripts/scoreboard.mjs'

const date = '2026-11-24T20:00:00Z'
const start = Date.parse(date) / 1000
const item = (extra: any = {}): any => ({ name: 'Away FC vs. Home FC', tag: 'Premier League', always_live: 0, starts_at: start, ...extra })
const competitor = (homeAway: any, name: any, extra: any = {}) => ({ homeAway, score: '12', team: {
  displayName: name, abbreviation: name?.slice(0, 3) ?? '', color: 'ABC123', logo: 'https://a.espncdn.com/logo.png', ...extra,
} })
const competition = (extra: any = {}): any => ({ date, competitors: [competitor('home', 'Home FC'), competitor('away', 'Away FC')],
  status: { type: { state: 'in', description: 'In Progress' }, period: 3, displayClock: '7:42' }, ...extra })
const response = (competitions = [competition()]) => new Response(JSON.stringify({ events: [{ id: '1', competitions }] }))
const run = (items: any[], fetcher: any = async () => response(), extra: any = {}) => enrichScoreboards(items, { fetcher, ...extra })

test('normalization strips diacritics, punctuation, spaces and soccer club affixes only', () => {
  assert.equal(normalizeTeam('  AFC São-Paulo FC ', true), 'sao paulo')
  assert.equal(normalizeTeam('CF Barcelona', true), 'barcelona')
  assert.equal(normalizeTeam('FC Zürich', true), 'zurich')
  assert.equal(normalizeTeam('FC Zürich'), 'fc zurich')
})

test('provider homeAway controls order for both away-first and home-first fixtures', async () => {
  for (const name of ['Away FC vs. Home FC', 'Home FC vs Away FC', 'Home FC at Away FC']) {
    const event = item({ name })
    assert.equal((await run([event])).matched, 1)
    assert.equal(event.match.away.name, 'Away FC')
    assert.equal(event.match.home.name, 'Home FC')
    assert.equal(event.match.away.color, '#abc123')
    assert.equal(event.match.away.score, 12)
  }
})

test('requires both teams and a date within 36 hours, including own-date fallback', async () => {
  const events = [item({ name: 'Away FC vs Stranger' }), item({ starts_at: start + 3 * 86400 }), item({ starts_at: 0, date })]
  assert.deepEqual(await run(events), { leagues: 1, requests: 1, matched: 1, unmatched: 2 })
  assert.equal(events[0].match, undefined)
  assert.equal(events[1].match, undefined)
  assert.ok(events[2].match)
})

test('closest date disambiguates competitions and a competition is used once', async () => {
  const events = [item({ starts_at: start + 3600 }), item(), item({ starts_at: start + 20 * 3600 })]
  const comps = [competition(), competition({ date: new Date((start + 20 * 3600) * 1000).toISOString() })]
  const summary = await run(events, async () => response(comps))
  assert.equal(summary.matched, 2)
  assert.equal(events[0].match, undefined)
  assert.ok(events[1].match)
  assert.ok(events[2].match)
})

test('bad optional fields become null; provider display names stay verbatim', async () => {
  const event = item()
  const comp = competition({ competitors: [competitor('home', 'Home FC'), {
    ...competitor('away', 'Away FC', { color: 'oops', logo: 'http://example.com/logo' }), score: '1.5',
  }] })
  await run([event], async () => response([comp]))
  assert.deepEqual(event.match.away, { name: 'Away FC', abbreviation: 'Awa', color: null, logo: null, score: null })
})

test('pre scores are null, halftime and final details are bounded', async () => {
  for (const [state, description, detail] of [['pre', 'Scheduled', ''], ['in', 'Halftime', 'Halftime'], ['post', 'Final', 'Final']]) {
    const event = item()
    await run([event], async () => response([competition({ status: { type: { state, description } } })]))
    assert.equal(event.match.detail, detail)
    if (state === 'pre') assert.equal(event.match.home.score, null)
  }
})

test('404, malformed JSON and network errors leave items untouched and continue other leagues', async () => {
  for (const failure of [() => new Response('', { status: 404 }), () => new Response('{'), () => { throw Error('offline') }]) {
    const events = [item(), item({ tag: 'NBA' })]
    const before = structuredClone(events[0])
    const summary = await run(events, async (url: string) => url.includes('/soccer/') ? failure() : response())
    assert.deepEqual(events[0], before)
    assert.equal(summary.requests, 2)
    assert.equal(summary.matched, 1)
  }
})

test('one request per eligible league, no channels or unsupported sports; at most three in flight', async () => {
  const events = Object.keys(leaguePaths).flatMap(tag => [item({ tag }), item({ tag })])
  events.push(item({ always_live: 1 }), item({ tag: 'Cricket' }), item({ name: 'Channel' }))
  let active = 0, peak = 0
  const urls: string[] = []
  const summary = await run(events, async (url: string) => {
    urls.push(url); active++; peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 2))
    active--; return response([])
  })
  assert.equal(summary.requests, 16)
  assert.equal(new Set(urls).size, 16)
  assert.equal(peak, 3)
})

test('expired budget makes no requests; slow league aborts without failing enrichment', async () => {
  assert.equal((await run([item()], () => { throw Error('must not fetch') }, { deadline: performance.now() - 1 })).requests, 0)
  const summary = await run([item()], async (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(Error('test guard')), 100)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) })
  }), { deadline: performance.now() + 10 })
  assert.equal(summary.unmatched, 1)
})


test('period details follow NHL periods and college basketball halves', async () => {
  for (const [tag, detail] of [['NHL', 'P3 7:42'], ['College Basketball', 'OT 7:42'], ['NBA', 'Q3 7:42']]) {
    const event = item({ tag })
    await run([event])
    assert.equal(event.match.detail, detail)
  }
})

test('college basketball regulation details use halves', async () => {
  const event = item({ tag: 'College Basketball' })
  await run([event], async () => response([competition({ status: { ...competition().status, period: 2 } })]))
  assert.equal(event.match.detail, 'H2 7:42')
})

test('missing provider display name falls back to the correct fixture side', async () => {
  const event = item({ name: 'Home FC vs. Away FC' })
  await run([event], async () => response([competition({ competitors: [competitor('home', 'Home FC'),
    competitor('away', undefined, { shortDisplayName: 'Away FC' })] })]))
  assert.equal(event.match.away.name, 'Away FC')
})

test('malformed event structures are skipped without losing valid competitions', async () => {
  const event = item()
  await run([event], async () => Response.json({ events: [null, { competitions: {} }, { competitions: [null] },
    { id: 'valid', competitions: [competition()] }] }))
  assert.ok(event.match)
})

const collegeCompetition = () => competition({ competitors: [
  competitor('away', 'Arizona Wildcats', { id: '12', shortDisplayName: 'Arizona', name: 'Wildcats' }),
  competitor('home', 'Colorado State Rams', { id: '36', shortDisplayName: 'Colorado State', name: 'Rams' }),
] })

test('mascot-only fixtures stay unmatched in either order while full names match the same competition', async () => {
  for (const reverse of [false, true]) {
    const names = ['Wildcats', 'Rams']
    const full = ['Arizona Wildcats', 'Colorado State Rams']
    if (reverse) { names.reverse(); full.reverse() }
    const events = [item({ tag: 'College Basketball', name: names.join(' vs. ') }),
      item({ tag: 'College Basketball', name: full.join(' vs. ') })]
    assert.deepEqual(await run(events, async () => response([collegeCompetition()])),
      { leagues: 1, requests: 1, matched: 1, unmatched: 1 })
    assert.equal(events[0].match, undefined)
    assert.equal(events[1].match.away.name, 'Arizona Wildcats')
    assert.equal(events[1].match.home.name, 'Colorado State Rams')
  }
})

test('duplicate normalized short aliases across distinct teams cannot identify a side', async () => {
  const comp = collegeCompetition()
  comp.competitors[0].team.shortDisplayName = 'State'
  const other = collegeCompetition()
  other.competitors[0].team = { id: '99', displayName: 'Other Wildcats', shortDisplayName: ' STATE ', name: 'Wildcats' }
  const event = item({ tag: 'College Basketball', name: 'State vs. Colorado State' })
  await run([event], async () => response([comp, other]))
  assert.equal(event.match, undefined)
})

test('repeated appearances of the same team do not make a short alias ambiguous', async () => {
  const event = item({ tag: 'College Basketball', name: 'Arizona vs. Colorado State' })
  await run([event], async () => response([collegeCompetition(), collegeCompetition()]))
  assert.ok(event.match)
})

test('full-name strength beats a nearer short-name fixture for one competition', async () => {
  const events = [item({ tag: 'College Basketball', name: 'Arizona vs. Colorado State' }),
    item({ tag: 'College Basketball', name: 'Arizona Wildcats vs. Colorado State Rams', starts_at: start + 3600 })]
  await run(events, async () => response([collegeCompetition()]))
  assert.equal(events[0].match, undefined)
  assert.ok(events[1].match)
})

test('optional match callback reports the selected provider IDs and league receipt time without stamping matches', async () => {
  const event = item()
  const skipped = competition({ id: 'other', date: '2026-11-25T20:00:00Z' })
  const selected = competition({ id: 'stable' })
  for (const board of [[skipped, selected], [selected, skipped], [competition()]]) {
    const matches: any[] = []
    const summary = await run([event], async () => response(board), {
      now: () => 123_456, onMatch: (value: any) => matches.push(value),
    })
    assert.equal(summary.matched, 1)
    assert.equal(matches.length, 1)
    assert.equal(matches[0].item, event)
    assert.equal(matches[0].match, event.match)
    assert.equal(matches[0].providerEvent.id, '1')
    assert.equal(matches[0].competition.id, board.length > 1 ? 'stable' : undefined)
    assert.equal(matches[0].ref, 'espn:eng.1:1:' + (board.length > 1 ? 'stable' : '@0'))
    assert.equal(matches[0].observedAt, 123_456)
    assert.deepEqual(Object.keys(event.match), ['state', 'detail', 'away', 'home'])
  }
})
