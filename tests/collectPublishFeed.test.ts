import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/feed-endpoint-collision.json', import.meta.url), 'utf8'))
const publisher = fileURLToPath(new URL('../scripts/collect-publish-feed.mjs', import.meta.url))

const mock = String.raw`
  import assert from 'node:assert/strict'
  import { registerHooks } from 'node:module'
  const mode = process.env.PUBLISH_TEST_MODE
  const nearbyPitSport = ['pitsport-nearby', 'pitsport-probe'].includes(mode)
  const verifyPitSport = mode === 'pitsport-probe'
  const signer = 'data:text/javascript,export class AwsClient { sign(url, options) { return new Request(url, options) } }'
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'aws4fetch') return { url: signer, shortCircuit: true }
      if (nearbyPitSport && context.parentURL?.endsWith('/publish-supplements.mjs') && specifier.endsWith('/strmfree.ts')) {
        // Simulate the same URL becoming eligible through two providers.
        const { url } = nextResolve(specifier, context)
        const wrapper = "export * from " + JSON.stringify(url) + "; import { supplementSources as read } from " +
          JSON.stringify(url) + "; export const supplementSources = (...args) => read(...args).map(source => " +
          "source.data.endsWith('/shared-720p') ? { ...source, data: 'https://pitsport.st/programs/101/play?strmfree' } : source)"
        return { url: 'data:text/javascript,' + encodeURIComponent(wrapper), shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  const fixture = ${JSON.stringify(fixture)}
  const current = JSON.parse(process.env.PUBLISH_TEST_CURRENT)
  const zliveMode = mode.startsWith('zlive-')
  const zliveAvailable = mode === 'zlive-up' || mode === 'zlive-no-primary'
  const zliveUrl = id => 'https://zlive.st/embed/' + id
  const startsAt = Number(process.env.PUBLISH_TEST_STARTS_AT ?? Math.floor(Date.now() / 1000))
  const primary = { name: 'Primary', type: 'iframe', default: true, data: 'https://strmfree.st/embed/soccer/away-home?primary' }
  const alternate = 'https://streamfree.top/embed/soccer/away-home-' + (mode === 'capacity' ? 'x'.repeat(4000) : '') + '720p'
  const disagreement = ['detail-baseline', 'detail-match', 'list-only-match'].includes(mode)
  const shortcut = disagreement || ['shortcut-baseline', 'unmatched', 'out-of-window', 'plausible'].includes(mode)
  const split = ['split', 'deadline'].includes(mode)
  const start = shortcut ? 2_000_000_000 : startsAt + (split || nearbyPitSport || ['capacity', 'fixture'].includes(mode) ? 0 : 4 * 3600)
  const splitAlternates = Array.from({ length: 26 }, (_, index) =>
    'https://strmfree.st/embed/soccer/supplement-' + index + '-720p')
  const deadline = new AbortController()
  if (mode === 'deadline') {
    const originalTimeout = AbortSignal.timeout
    AbortSignal.timeout = ms => ms > 25_000 && ms <= 30_000 ? deadline.signal : originalTimeout(ms)
  }
  const acceptedAlternate = 'https://streamfree.top/embed/soccer/east-west-720p'
  if (shortcut) Object.assign(fixture.streams.streams[0].streams[0], {
    name: disagreement ? 'Other FC vs. Away FC' : 'Home FC vs. Away FC',
    starts_at: disagreement ? start + 4 * 3600 : start,
  })
  if (mode !== 'baseline') {
    Object.assign(fixture['streams/foo'].data, {
      name: 'Home FC vs. Away FC', starts_at: start, sources: [primary],
    })
  }
  if (zliveMode) {
    Object.assign(fixture['streams/foo'].data, { name: 'Sky Sports F1 UK', always_live: 1 })
    Object.assign(fixture['streams/foo.json/bar'].data, {
      name: mode === 'zlive-no-primary' ? 'Sky Sports F1 UK' : 'Unmatched Sports', always_live: 1,
    })
  }
  if (mode.startsWith('scores')) {
    for (const item of [fixture.streams.streams[0].streams[0], fixture['streams/foo'].data]) {
      Object.assign(item, { name: 'Home FC vs. Away FC', tag: 'Premier League', always_live: 0, starts_at: start })
    }
  }
  if (mode === 'scores-shed' || mode === 'scores-empty') {
    const payload = fixture['streams/foo']
    payload.data.padding = ''
    payload.data.padding = 'x'.repeat(2 * 1024 ** 2 - Buffer.byteLength(JSON.stringify(payload, null, 2) + '\n') - 10)
  }
  const pitSportModes = ['pitsport', 'pitsport-down']
  const pitSportAvailable = mode === 'pitsport' || nearbyPitSport
  const pitSportUrl = id => 'https://pitsport.st/programs/' + id + '/play'
  if (pitSportModes.includes(mode)) {
    fixture['streams/foo'].data.sources.push({ ...primary, data: pitSportUrl(100) + '?original=1' })
  }
  const primarySources = [primary]
  if (split || mode === 'capacity') {
    const count = split ? 42 : 39
    for (let i = 1; i < count; i++) primarySources.push({ ...primary, data: primary.data.replace('?primary', '-' + i) })
    fixture['streams/foo'].data.sources = primarySources
  }
  if (mode === 'provider-hero') {
    fixture.streams.streams[0].streams[0].hero_embed = 'javascript:alert(1)'
    fixture.streams.streams[0].streams[1].hero_embed = 'https://zlive.st/embed/untrusted'
    fixture['streams/foo'].data.hero_embed = 'javascript:alert(2)'
  }
  const wire = payload => ['capacity', 'scores-capacity', 'scores-shrink'].includes(mode) ? JSON.stringify(payload) : JSON.stringify(payload, null, 2) + '\n'
  if (['capacity', 'scores-capacity', 'scores-shrink'].includes(mode)) {
    Object.assign(fixture['streams/foo.json/bar'].data, { name: 'East vs. West', starts_at: start })
    if (mode === 'scores-shrink') Object.assign(fixture['streams/foo.json/bar'].data, {
      tag: 'Premier League', always_live: 0, match: { stale: 'x'.repeat(1000) },
    })
    const primaryHealth = Object.fromEntries(primarySources.map(({ data }) => [data.split('?')[0].slice(8), {
      embedOk: false, manifestOk: false, sequence: 'unknown', checkedAt: new Date().toISOString(), error: 'embed-503',
    }]))
    const rows = fixture.vods.vods[0].vods
    let size = Object.values(fixture).reduce((sum, payload) => sum + Buffer.byteLength(wire(payload)), 0)
    const fileLimit = 2 * 1024 ** 2
    const target = ['scores-capacity', 'scores-shrink'].includes(mode) ? 40 * 1024 ** 2 - 100
      : 40 * 1024 ** 2 - Buffer.byteLength(wire(primaryHealth)) - 3600
    for (let id = 4; size < target; id++) {
      const row = { id, slug: 'pad-' + id }
      const payload = { success: true, data: { id, pad: '' } }
      const rowSize = Buffer.byteLength(JSON.stringify(row)) + 1
      const detailSize = Buffer.byteLength(wire(payload))
      const length = Math.min(fileLimit - detailSize, target - size - rowSize - detailSize)
      assert.ok(length > 0)
      payload.data.pad = 'x'.repeat(length)
      fixture['vods/' + row.slug] = payload
      rows.push(row)
      size += detailSize + length + rowSize
    }
    assert.equal(Object.values(fixture).reduce((sum, payload) => sum + Buffer.byteLength(wire(payload)), 0), target)
  }
  if (verifyPitSport) {
    const { probeHosts } = await import(new URL('./probe-source-health.mjs', new URL(process.argv[1], 'file:')))
    probeHosts.set('pitsport.st', { path: /^\/programs\/\d+\/play$/, markers: [/player-ready/], concurrency: 2 })
  }
  let listingRequests = 0
  let pitSportRequests = 0
  let zliveRequests = 0
  let packed
  const probeRequests = []
  const expectedProbes = zliveAvailable ? [zliveUrl('sky-fhd'), zliveUrl('sky-backup')] : nearbyPitSport ? [
    primary.data, alternate, ...(verifyPitSport ? [pitSportUrl(100), pitSportUrl(101) + '?strmfree', pitSportUrl(102), pitSportUrl(103)] : []),
  ] : mode === 'capacity' ? [...primarySources.map(source => source.data), acceptedAlternate]
    : split ? [...primarySources.slice(0, 40).map(source => source.data), ...splitAlternates.slice(0, 24)] : []
  let active = 0
  process.on('exit', () => {
    assert.equal(listingRequests, mode === 'fixture' ? 0 : 1)
    assert.equal(pitSportRequests, mode === 'fixture' ? 0 : 1)
    assert.equal(zliveRequests, mode === 'fixture' ? 0 : 1)
    if (mode === 'deadline') assert.deepEqual(probeRequests, [primary.data, splitAlternates[0]])
    else assert.deepEqual(probeRequests.sort(), expectedProbes.sort())
  })
  globalThis.fetch = async (request, options) => {
    if (typeof request === 'string') {
      const url = new URL(request)
      if (url.hostname === 'site.api.espn.com') {
        assert.ok(mode.startsWith('scores'))
        if (mode === 'scores-empty') return Response.json({ events: [] })
        return Response.json({ events: [{ id: 'score1', competitions: [{
          date: new Date(start * 1000).toISOString(), status: { type: { state: 'in', description: 'Halftime' } },
          competitors: ['home', 'away'].map(homeAway => ({ homeAway, score: '2', team: {
            displayName: homeAway === 'home' ? 'Home FC' : 'Away FC', abbreviation: homeAway === 'home' ? 'HOM' : 'AWY',
          } })),
        }] }] })
      }
      if (url.href === 'https://zlive.st/embed/manifest.json') {
        zliveRequests++
        assert.equal(options.redirect, 'manual')
        assert.ok(options.signal instanceof AbortSignal)
        if (mode === 'zlive-down') throw new TypeError('network error')
        const channel = (id, name, quality, extra = {}) => ({
          id, name, quality, sport: 'F1', live: true, url: zliveUrl(id), ...extra,
        })
        const channels = zliveAvailable ? [
          channel('sky-hd', 'Sky Sports F1 USA HD', 'HD'),
          channel('sky-fhd', 'Sky Sports F1 (FHD)', 'FHD'),
          channel('sky-backup', 'Sky Sports F1 FHD Backup 2', 'FHD', { tagline: 'Alternate feed' }),
          channel('sky-backup', 'Sky Sports F1 Backup 3', 'HD'),
          channel('sky-offline', 'Sky Sports F1 HD Backup 3', 'HD', { live: false }),
          channel('sky-kids', 'Sky Sports F1 HD Backup 4', 'HD', { sport: 'Kids' }),
        ] : []
        return Response.json({ count: channels.length, channels })
      }
      if (url.href === 'https://pitsport.st/api/v1/home') {
        pitSportRequests++
        assert.equal(options.redirect, 'manual')
        assert.ok(options.signal instanceof AbortSignal)
        if (!pitSportAvailable) return new Response(null, { status: 503 })
        const program = (programId, slug, subtitle, sessionStart = start) => ({
          programId, slug, subtitle, sessionStart, footer: 'Serie A', hasVideo: true,
          playHref: '/programs/' + programId + '/play',
        })
        const portuguese = program(102, 'away-vs-home-portuguese', '   ')
        return Response.json({ ok: true, data: {
          live: [
            program(100, 'away-vs-home', 'HD | English'),
            program(101, 'away-vs-home-hd-spanish', 'HD'),
            portuguese,
            { ...program(104, 'away-vs-home-fhd-invalid', 'FHD'), playHref: '/programs/999/play' },
            program(106, 'away-vs-home-hd-italian', 'HD | Italian'),
            program(107, 'away-vs-home-hd-italian', 'HD | Italian'),
            program(105, 'away-vs-home', 'FHD', start + 10_801),
          ],
          upcoming: [portuguese, program(103, 'away-vs-home-hd-multiview', 'HD | ')],
        } })
      }
      if (url.href === 'https://strmfree.pk/api/v1/streams') {
        listingRequests++
        if (!split && !nearbyPitSport && !['duplicates', 'capacity', 'unmatched', 'out-of-window', 'plausible', 'detail-match', 'list-only-match'].includes(mode)) {
          return new Response(null, { status: 503 })
        }
        const streams = [{
          name: ['unmatched', 'list-only-match'].includes(mode) ? 'Away at Other' : 'Away at Home', category: 'soccer',
          match_timestamp: mode === 'list-only-match' ? start + 4 * 3600
            : mode === 'out-of-window' ? start + 3 * 3600 + 1 : start,
          additional_sources: [
            { url: 'https://strmfree.st/embed/soccer/AWAY-HOME/?supplement', quality: 'FHD' },
            { url: alternate, quality: 'HD' },
          ],
        }]
        if (nearbyPitSport) streams[0].additional_sources.push({ url: 'https://streamfree.top/embed/soccer/shared-720p', quality: 'HD' })
        if (split) streams[0].additional_sources = splitAlternates.map(url => ({ url, quality: 'HD' }))
        if (mode === 'capacity') streams.push({
          name: 'West at East', category: 'soccer', match_timestamp: start,
          additional_sources: [{ url: acceptedAlternate, quality: 'HD' }],
        })
        return Response.json({ streams })
      }
      assert.equal(url.hostname, 'provider.example')
      const endpoint = decodeURIComponent(url.pathname.replace(/^\/(?:fixtures\/)?/, ''))
      assert.ok(Object.hasOwn(fixture, endpoint))
      return new Response(wire(fixture[endpoint]))
    }
    if (request instanceof URL) {
      probeRequests.push(request.href)
      if (split) {
        active++
        assert.ok(active <= 2)
        if (mode === 'deadline') {
          return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
            if (active === 2) deadline.abort()
          })
        }
        await new Promise(resolve => setImmediate(resolve))
        active--
      }
      if (request.href === zliveUrl('sky-fhd')) return new Response('<div id="root"></div>')
      if (request.href === zliveUrl('sky-backup')) return new Response('<title>Missing</title>')
      if (verifyPitSport && request.hostname === 'pitsport.st') return new Response('player-ready')
      return new Response(null, { status: 503 })
    }
    const path = new URL(request.url).pathname
    assert.ok(path.startsWith('/kwip-feed-preview/'))
    if (request.method === 'GET') {
      if (current && path.endsWith('/current.json')) {
        return Response.json(current, { headers: { etag: '"original"' } })
      }
      return new Response('<Code>NoSuchKey</Code>', { status: 404 })
    }
    assert.equal(request.method, 'PUT')
    if (path.includes('/snapshots/')) {
      assert.equal(request.headers.get('if-none-match'), '*')
      packed = Buffer.from(await request.arrayBuffer())
    } else if (path.endsWith('/current.json')) {
      assert.equal(request.headers.get(current ? 'if-match' : 'if-none-match'), current ? '"original"' : '*')
      const manifest = await request.json()
      assert.equal(manifest.payloadKey, 'snapshots/' + manifest.payloadId + '.bin')
      assert.notEqual(manifest.commitId, current?.commitId)
      if (packed) assert.equal(manifest.payloadId, manifest.commitId)
      else {
        assert.equal(manifest.payloadId, current.payloadKey.slice(10, -4))
        assert.equal(manifest.publishedAt, current.publishedAt)
        assert.deepEqual(manifest.scoreObservedAt, current.scoreObservedAt)
      }
      if (mode === 'scores') {
        const observedAt = manifest.scoreObservedAt['Premier League']
        assert.ok(observedAt > startsAt * 1000 - 5000 && observedAt <= Date.parse(manifest.publishedAt))
        assert.deepEqual(Object.keys(manifest.scoreObservedAt), ['Premier League'])
      }
      const paths = ['streams', 'vods', ...Object.keys(fixture).filter(path => path.includes('/')).sort()]
      if (split || nearbyPitSport || zliveAvailable || mode === 'capacity') paths.push('health.json')
      assert.deepEqual(manifest.endpoints.map(({ path }) => path), paths)
      if (packed) {
        if (mode === 'provider-hero') {
          assert.equal(packed.includes('javascript:'), false)
          assert.equal(packed.includes('/embed/untrusted'), false)
          assert.equal(packed.toString().match(/"hero_embed"/g)?.length, 1)
        }
        let end = 0
        for (const { path, offset, length } of manifest.endpoints) {
          assert.equal(offset, end)
          end += length
          const bytes = packed.subarray(offset, end)
          if (mode.startsWith('scores') && ['streams', 'streams/foo'].includes(path)) {
            const payload = JSON.parse(bytes)
            const item = path === 'streams' ? payload.streams[0].streams[0] : payload.data
            if (['scores-shed', 'scores-empty', 'scores-capacity'].includes(mode)) {
              assert.equal(item.match, undefined)
              continue
            }
            assert.equal(item.match.away.name, 'Away FC')
            assert.equal(item.match.home.name, 'Home FC')
            assert.equal(item.match.detail, 'Halftime')
            assert.equal(item.match.ref, 'espn:eng.1:score1:@0')
            assert.equal('observedAt' in item.match, false)
            assert.equal(item.match.home.score, 2)
          } else if (path === 'streams' && mode !== 'baseline') {
            const expected = structuredClone(fixture.streams)
            expected.streams[0].streams[0].hero_embed = zliveAvailable ? zliveUrl('sky-fhd') : primary.data
            if (mode === 'provider-hero') delete expected.streams[0].streams[1].hero_embed
            if (mode === 'capacity') expected.streams[0].streams[1].hero_embed = acceptedAlternate
            assert.deepEqual(JSON.parse(bytes), expected)
          } else if (mode === 'scores-shrink' && path === 'streams/foo.json/bar') {
            assert.equal(JSON.parse(bytes).data.match, undefined)
          } else if (path === 'health.json') {
            const health = JSON.parse(bytes)
            assert.deepEqual(Object.keys(health).sort(), mode === 'deadline' ? []
              : expectedProbes.map(url => url.split('?')[0].slice(8)).sort())
            if (verifyPitSport) {
              assert.equal(health['pitsport.st/programs/101/play'].embedOk, true)
              assert.equal(health['pitsport.st/programs/102/play'].error, 'manifest-unverified')
            }
            if (zliveAvailable) {
              assert.equal(health['zlive.st/embed/sky-fhd'].error, 'manifest-unverified')
              assert.equal(health['zlive.st/embed/sky-fhd'].sequence, 'unknown')
              assert.equal(health['zlive.st/embed/sky-backup'].error, 'embed-markers')
            } else if (mode !== 'deadline') assert.equal(health['strmfree.st/embed/soccer/away-home'].error, 'embed-503')
          } else if (zliveAvailable && path === 'streams/foo') {
            const { sources } = JSON.parse(bytes).data
            assert.deepEqual(sources, [
              primary,
              { name: 'zlive', sourceTag: 'FHD', origin: 'zlive', type: 'iframe', default: false, data: zliveUrl('sky-fhd') },
              { name: 'zlive · Alternate feed', sourceTag: 'FHD', origin: 'zlive', type: 'iframe', default: false, data: zliveUrl('sky-backup') },
            ])
          } else if (split && path === 'streams/foo') {
            const { sources } = JSON.parse(bytes).data
            assert.deepEqual(sources.slice(0, primarySources.length), primarySources)
            assert.deepEqual(sources.slice(primarySources.length).map(source => source.data), splitAlternates)
          } else if (mode === 'capacity' && path === 'streams/foo.json/bar') {
            const { sources } = JSON.parse(bytes).data
            assert.deepEqual(sources.map(source => source.data), [acceptedAlternate])
          } else if (pitSportAvailable && path === 'streams/foo') {
            const { sources } = JSON.parse(bytes).data
            const originals = fixture[path].data.sources.length
            assert.deepEqual(sources.slice(0, originals), fixture[path].data.sources)
            if (nearbyPitSport) {
              assert.deepEqual(sources.slice(originals, originals + 2).map(source => [source.origin, source.data]), [
                ['supplement', alternate], ['supplement', pitSportUrl(101) + '?strmfree'],
              ])
            }
            assert.deepEqual(sources.slice(originals + (nearbyPitSport ? 2 : 0)), [
              ...(nearbyPitSport ? [[100, 'English', 'HD']] : [[101, 'Spanish', 'HD']]),
              [102, 'Portuguese', undefined], [103, 'Multiview', 'HD'],
            ].map(([id, variant, sourceTag]) => ({
              name: 'PitSport · ' + variant, ...(sourceTag ? { sourceTag } : {}), origin: 'pitsport', type: 'iframe',
              default: false, data: pitSportUrl(id),
            })))
          } else if (['duplicates', 'plausible', 'detail-match'].includes(mode) && path === 'streams/foo') {
            const { sources } = JSON.parse(bytes).data
            assert.equal(sources.length, 2)
            assert.deepEqual(sources[0], primary)
            assert.equal(sources[1].data, alternate)
            assert.equal(sources[1].origin, 'supplement')
          } else if (mode === 'provider-hero' && path === 'streams/foo') {
            const expected = structuredClone(fixture[path])
            delete expected.data.hero_embed
            assert.deepEqual(JSON.parse(bytes), expected)
          } else {
            assert.deepEqual(bytes, Buffer.from(wire(fixture[path])))
          }
        }
        assert.equal(end, manifest.size)
        assert.equal(end, packed.length)
      }
    } else {
      assert.ok(path.endsWith('/collector-state.json'))
    }
    return new Response()
  }
`

async function publish(args: string[], current: object | null = null, mode = 'baseline', fixtureStartsAt?: number) {
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(mock), publisher, ...args,
  ], {
    timeout: ['capacity', 'scores-capacity', 'scores-shrink'].includes(mode) ? 20_000 : 10_000,
    env: {
      ...process.env,
      NUXT_PUBLIC_FEED_BASE: mode === 'fixture' ? 'http://provider.example/fixtures/' : 'https://provider.example',
      PUBLISH_TEST_MODE: mode,
      PUBLISH_TEST_STARTS_AT: fixtureStartsAt?.toString(),
      R2_BUCKET: 'kwip-feed-preview',
      R2_ACCOUNT_ID: '00000000000000000000000000000000',
      R2_ACCESS_KEY_ID: 'local',
      R2_SECRET_ACCESS_KEY: 'local',
      R2_ENDPOINT: 'https://00000000000000000000000000000000.r2.cloudflarestorage.com',
      PUBLISH_TEST_CURRENT: JSON.stringify(current),
      ...(args.includes('--dry-run') ? { TMPDIR: publisher, TEMP: publisher } : {}),
    },
  })
  return JSON.parse(stdout)
}

test('republishes matching list hashes with incomplete or incorrect endpoint coverage', async () => {
  const dryRun = await publish(['--dry-run'])
  assert.equal(dryRun.requests, 2)
  assert.equal(dryRun.providerRequests, 5)
  assert.deepEqual(dryRun.manifest.endpoints.map(({ path }: { path: string }) => path), Object.keys(fixture))

  const endpoints = dryRun.manifest.endpoints
  const missing = { ...dryRun.manifest, endpoints: endpoints.slice(0, -1), size: endpoints.at(-1).offset }
  const wrong = {
    ...dryRun.manifest,
    endpoints: [...endpoints.slice(0, -1), { ...endpoints.at(-1), path: 'vods/unlisted' }],
  }

  const [missingResult, wrongResult, completeResult] = await Promise.all([
    publish([], missing),
    publish([], wrong),
    publish([], { ...dryRun.manifest, payloadId: undefined,
      scoreObservedAt: { NBA: Date.parse(dryRun.manifest.publishedAt) - 30_000 },
    }),
  ])
  for (const result of [missingResult, wrongResult]) {
    assert.equal(result.outcome, 'published')
    assert.equal(result.providerRequests, 5)
    assert.equal(result.requests, 5)
    assert.deepEqual(result.bytes, { ...dryRun.bytes, payloadPut: dryRun.bytes.snapshot })
  }
  assert.equal(completeResult.outcome, 'unchanged')
  assert.equal(completeResult.scores.shed, 0)
  assert.equal(completeResult.providerRequests, 2)
  assert.equal(completeResult.requests, 4)
  assert.equal(completeResult.bytes.payloadPut, 0)
})


test('publisher dedupes supplement URLs sharing a primary sourceKey', async () => {
  assert.equal((await publish([], null, 'duplicates')).outcome, 'published')
})

test('a supplement 503 preserves every byte from the primary feed', async () => {
  assert.equal((await publish([], null, 'unavailable')).outcome, 'published')
})

test('fixture dry runs stay offline even with R2 credentials configured', async () => {
  const result = await publish(['--dry-run'], null, 'fixture')
  assert.equal(result.outcome, 'published')
  assert.equal(result.requests, 0)
})

test('publisher keeps primary health and probes accepted supplements at the cap', async () => {
  assert.equal((await publish([], null, 'capacity')).outcome, 'published')
})

test('unchanged listings crawl only for a plausible supplement match', async () => {
  const { manifest } = await publish(['--dry-run'], null, 'shortcut-baseline')
  const cases = await Promise.all(['unmatched', 'out-of-window', 'plausible'].map(mode => publish([], manifest, mode)))
  assert.deepEqual(cases.map(({ outcome, providerRequests }) => [outcome, providerRequests]), [
    ['unchanged', 2],
    ['unchanged', 2],
    ['published', 5],
  ])
})

test('unchanged lists use the same detail name and kickoff as a fresh supplement merge', async () => {
  const { manifest } = await publish(['--dry-run'], null, 'detail-baseline')
  const [fresh, refreshed, listedOnly] = await Promise.all([
    publish([], null, 'detail-match'),
    publish([], manifest, 'detail-match'),
    publish([], manifest, 'list-only-match'),
  ])
  assert.equal(fresh.outcome, 'published')
  assert.equal(refreshed.outcome, 'published')
  assert.equal(refreshed.providerRequests, 5)
  assert.deepEqual(refreshed.bytes, fresh.bytes)
  assert.equal(listedOnly.outcome, 'unchanged')
  assert.equal(listedOnly.providerRequests, 2)
})

test('publisher packs 40 primary records and 24 supplement records under separate caps', async () => {
  const result = await publish([], null, 'split')
  assert.equal(result.outcome, 'published')
  assert.deepEqual(result.probes, {
    primary: { queued: 40, deadlineDropped: 0 },
    supplement: { queued: 24, capExcluded: 2, deadlineDropped: 0 },
  })
})

test('publisher reports probe deadline drops by side and still publishes', async () => {
  const result = await publish([], null, 'deadline')
  assert.equal(result.outcome, 'published')
  assert.deepEqual(result.probes, {
    primary: { queued: 40, deadlineDropped: 40 },
    supplement: { queued: 24, capExcluded: 2, deadlineDropped: 24 },
  })
})

test('PitSport appends validated catalogue variants and a 503 leaves baseline bytes intact', async () => {
  const [available, unavailable] = await Promise.all([
    publish([], null, 'pitsport'),
    publish([], null, 'pitsport-down'),
  ])
  assert.equal(available.outcome, 'published')
  assert.equal(unavailable.outcome, 'published')
  assert.equal(available.providerRequests, unavailable.providerRequests)
})

test('nearby PitSport dedupes against the admitted Strmfree payload and shares the probe gate', async () => {
  const [unverified, verified] = await Promise.all([
    publish([], null, 'pitsport-nearby'),
    publish([], null, 'pitsport-probe'),
  ])
  assert.equal(unverified.outcome, 'published')
  assert.equal(verified.outcome, 'published')
  assert.equal(unverified.probes.supplement.queued, 1)
  assert.equal(verified.probes.supplement.queued, 5)
})
test('zlive supplements 24/7 channels and a manifest network error publishes the same generation as an empty listing', async () => {
  const fixtureStartsAt = Math.floor(Date.now() / 1000)
  const [available, noPrimary, failed, empty, failedDryRun, emptyDryRun] = await Promise.all([
    publish([], null, 'zlive-up', fixtureStartsAt),
    publish([], null, 'zlive-no-primary', fixtureStartsAt),
    publish([], null, 'zlive-down', fixtureStartsAt),
    publish([], null, 'zlive-empty', fixtureStartsAt),
    publish(['--dry-run'], null, 'zlive-down', fixtureStartsAt),
    publish(['--dry-run'], null, 'zlive-empty', fixtureStartsAt),
  ])
  assert.equal(available.outcome, 'published')
  assert.deepEqual(available.zlive, { matched: 1, unmatched: 1, admittedEvents: 1, admittedSources: 2 })
  assert.equal(noPrimary.outcome, 'published')
  assert.deepEqual(noPrimary.zlive, { matched: 2, unmatched: 0, admittedEvents: 1, admittedSources: 2 })
  assert.equal(failed.outcome, 'published')
  assert.equal(empty.outcome, 'published')
  assert.deepEqual(failed.bytes, empty.bytes)
  assert.deepEqual(failedDryRun.manifest.hashes, emptyDryRun.manifest.hashes)
})

test('publisher packs scoreboard enrichment in lists and details and counts the request', async () => {
  const result = await publish([], null, 'scores')
  assert.equal(result.outcome, 'published')
  assert.equal(result.providerRequests, 6)
  assert.deepEqual(result.scores, { leagues: 1, requests: 1, matched: 1, unmatched: 0, shed: 0 })
})

for (const mode of ['scores-shed', 'scores-empty', 'scores-capacity']) {
  test('publisher keeps a near-limit detail publishable: ' + mode, async () => {
    const result = await publish([], null, mode)
    assert.equal(result.outcome, 'published')
    assert.equal(result.scores.shed, mode === 'scores-empty' ? 0 : 1)
  })
}

test('publisher measures final size before applying growth followed by stale-match removal', async () => {
  const result = await publish([], null, 'scores-shrink')
  assert.equal(result.outcome, 'published')
  assert.equal(result.scores.shed, 0)
})

test('publisher discards provider-supplied hero embeds and writes only its own projection', async () => {
  assert.equal((await publish([], null, 'provider-hero')).outcome, 'published')
})
