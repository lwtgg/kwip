import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare')
const configFile = fileURLToPath(new URL('./wrangler.jsonc', import.meta.url))
const { compatibility_date: compatibilityDate } = JSON.parse(readFileSync(configFile, 'utf8'))
const commitId = '20261124T200000Z-00112233'
const kickoff = Date.parse('2026-11-24T20:00:00Z')
const scheduledTime = kickoff + 58_000
const date = new Date(kickoff).toISOString()
const provider = 'https://site.api.espn.com/apis/site/v2/sports'
const basketball = provider + '/basketball/nba/scoreboard'
const football = provider + '/football/nfl/scoreboard'
const redirect = 'https://redirect.invalid/should-not-be-fetched'

test('Workerd claims a :58 slot once across rollover and does not follow scoreboard redirects', { timeout: 30_000 }, async (t) => {
  const output = mkdtempSync(join(tmpdir(), 'kwip-score-workerd-'))
  t.after(() => rmSync(output, { recursive: true, force: true }))
  const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))
  execFileSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--config', configFile, '--env=', '--outdir', output], { stdio: 'inherit' })

  const seen = []
  const logs = new EventEmitter()
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    compatibilityDate,
    r2Buckets: ['FEED_SNAPSHOTS'],
    // Model a :58 slot starting just after the UTC minute rolls over.
    // The bundled tick still calls Workerd's own fetch and the native R2 binding.
    modules: [
      { type: 'ESModule', path: join(output, 'test.mjs'), contents: `
        import { tick } from './index.js'
        export default { async scheduled({ scheduledTime }, env) {
          await tick({ bucket: env.FEED_SNAPSHOTS, scheduledTime, now: () => scheduledTime + 4000 })
        } }
      ` },
      { type: 'ESModule', path: join(output, 'index.js'), contents: readFileSync(join(output, 'index.js'), 'utf8') },
    ],
    modulesRoot: output,
    handleStructuredLogs({ message }) {
      if (message.includes('score-tick')) logs.emit('tick', message)
    },
    outboundService(request) {
      seen.push(request.url)
      if (request.url === football) return new Response(null, { status: 302, headers: { Location: redirect } })
      if (request.url !== basketball) return new Response(null, { status: 500 })
      return Response.json({ events: [{ id: '401', competitions: [{
        id: '403', date, status: { type: { state: 'in', description: 'In Progress' }, period: 3, displayClock: '7:42' },
        competitors: [
          { homeAway: 'away', score: '67', team: { displayName: 'Toronto Raptors' } },
          { homeAway: 'home', score: '72', team: { displayName: 'Oklahoma City Thunder' } },
        ],
      }] }] })
    },
  }))
  t.after(() => mf.dispose())
  const bucket = await mf.getR2Bucket('FEED_SNAPSHOTS')
  const fixtures = [
    { id: 1, uri_name: 'nba/tor-okc', name: 'Toronto Raptors vs Oklahoma City Thunder', tag: 'NBA' },
    { id: 2, uri_name: 'nfl/lac-lv', name: 'Los Angeles Chargers vs Las Vegas Raiders', tag: 'NFL' },
  ].map(item => ({ ...item, always_live: 0, starts_at: kickoff / 1000, ends_at: kickoff / 1000 + 7200 }))
  const listing = JSON.stringify({ success: true, streams: [{ category: 'Sports', streams: fixtures }] })
  const vods = '{"success":true,"vods":[]}'
  const payloadKey = `snapshots/${commitId}.bin`
  await bucket.put(payloadKey, vods + listing)
  await bucket.put('current.json', JSON.stringify({
    schema: 1, commitId, payloadKey, size: vods.length + listing.length,
    publishedAt: date, listsVerifiedAt: date, detailsVerifiedAt: date,
    endpoints: [
      { path: 'vods', offset: 0, length: vods.length },
      { path: 'streams', offset: vods.length, length: listing.length },
    ],
  }))
  const worker = await mf.getWorker()
  async function invoke() {
    const logged = once(logs, 'tick', { signal: AbortSignal.timeout(5000) })
    assert.equal((await worker.scheduled({ scheduledTime: new Date(scheduledTime), cron: '* * * * *' })).outcome, 'ok')
    const [line] = await logged
    return line
  }
  const line = await invoke()
  assert.deepEqual(seen.sort(), [basketball, football], line)
  assert.doesNotMatch(line, /redirect\.invalid|should-not-be-fetched/)
  const metrics = JSON.parse(line)
  assert.equal(metrics.status, 'published')
  assert.deepEqual(metrics.leagues.map(({ tag, status }) => [tag, status]), [['NBA', 200], ['NFL', 302]])
  assert.equal(metrics.leagues[0].ok, true)
  assert.equal(metrics.leagues[1].failure, 'http')
  const live = await (await bucket.get('scores/v1/live.json')).json()
  assert.equal(live.basis, commitId)
  assert.equal(live.seq, kickoff / 60_000)
  assert.deepEqual(Object.keys(live.events), ['streams/nba/tor-okc'])
  const observation = live.events['streams/nba/tor-okc']
  assert.equal(observation.id, 1)
  assert.equal(observation.startsAt, kickoff / 1000)
  assert.equal(observation.observedAt, scheduledTime + 4000)
  assert.equal(observation.ref, 'espn:nba:401:403')
  assert.equal(observation.match.state, 'in')
  assert.equal(observation.match.detail, 'Q3 7:42')
  assert.equal(observation.match.away.score, 67)
  assert.equal(observation.match.home.score, 72)
  const duplicate = JSON.parse(await invoke())
  assert.equal(duplicate.status, 'duplicate-or-delayed')
  assert.equal(duplicate.r2Writes, 0)
  assert.deepEqual(seen, [basketball, football])
})
