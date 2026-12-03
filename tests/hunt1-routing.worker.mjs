// Run after pnpm build: node --test tests/hunt1-routing.worker.mjs
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'

const wrangler = createRequire(import.meta.resolve('wrangler'))
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare')
const output = resolve(process.env.KWIP_TEST_OUTPUT || '.output')
const assets = join(output, 'public')
const server = join(output, 'server')
const chunks = await readdir(join(server, 'chunks'), { recursive: true })
const modules = ['index.mjs', ...chunks.filter(path => path.endsWith('.mjs')).map(path => join('chunks', path))]
const worker = new Miniflare(convertV4MiniflareOptions({
  modules: modules.map(path => ({ type: 'ESModule', path: join(server, path) })),
  modulesRoot: server,
  compatibilityDate: '2025-07-15',
  compatibilityFlags: ['nodejs_compat'],
  assets: {
    directory: assets,
    binding: 'ASSETS',
    routerConfig: { has_user_worker: true },
    assetConfig: { not_found_handling: 'none' },
    run_worker_first: ['/banners/*'],
  },
  bindings: { NUXT_PUBLIC_FEED_BASE: '/api/feed' },
  r2Buckets: ['FEED_SNAPSHOTS', 'BANNER_ASSETS'],
}))

before(async () => {
  const buckets = await Promise.all(['FEED_SNAPSHOTS', 'BANNER_ASSETS'].map(name => worker.getR2Bucket(name)))
  const [feed, banners] = buckets
  const commitId = '20261202T000000Z-01234567'
  const publishedAt = new Date().toISOString()
  const payloadKey = 'snapshots/' + commitId + '.bin'
  const paths = ['streams', 'vods']
  const lists = await Promise.all(paths.map(path => readFile(join(assets, 'fixtures', path + '.json'))))
  const [streams, vods] = lists
  await Promise.all([
    feed.put('current.json', JSON.stringify({
      schema: 1, commitId, payloadId: commitId, payloadKey, publishedAt,
      listsVerifiedAt: publishedAt, detailsVerifiedAt: publishedAt,
      size: streams.length + vods.length,
      endpoints: [
        { path: 'streams', offset: 0, length: streams.length },
        { path: 'vods', offset: streams.length, length: vods.length },
      ],
    })),
    feed.put(payloadKey, Buffer.concat(lists)),
    banners.put('house.webp', 'banner fixture'),
  ])
})
after(() => worker.dispose())

function request(path, { method = 'GET', host = 'kwip.fyi', forwardedHost } = {}) {
  const headers = { accept: 'text/html', 'cf-ray': 'routing-regression' }
  if (forwardedHost) headers['x-forwarded-host'] = forwardedHost
  return worker.dispatchFetch('https://' + host + path, { method, headers, redirect: 'manual' })
}

test('D1 redirects path variants and emits matching canonical and Open Graph URLs', async () => {
  const query = '?x=%2f&x=//&space=%20+&malformed=%zz'
  for (const [path, canonical] of [
    ['/VODS//Replay//', '/vods/Replay'],
    ['/LIVE/league%2FDay%2fEvent', '/live/league/Day/Event'],
    ['/ABOUT/', '/about'],
    ['/c/Football', '/c/football'],
    ['/c/Football/', '/c/football'],
    ['/C//%2FFootball%2f//', '/c/football'],
    ['/live/Slug//', '/live/Slug'],
    ['/live//Slug', '/live/Slug'],
  ]) {
    const response = await request(path + query)
    assert.equal(response.status, 301, path)
    assert.equal(response.headers.get('location'), 'https://kwip.fyi' + canonical + query)
    await response.body?.cancel()
  }
  const response = await request('/about')
  assert.equal(response.status, 200)
  const html = await response.text()
  assert.match(html, /rel="canonical" href="https:\/\/kwip\.fyi\/about"/)
  assert.match(html, /property="og:url" content="https:\/\/kwip\.fyi\/about"/)
})

test('D2 known categories render and unknown categories never enter the edge cache', async () => {
  const known = await request('/c/football')
  assert.equal(known.status, 200)
  assert.match(await known.text(), /<title>Football Events/)
  for (let visit = 0; visit < 2; visit++) {
    const response = await request('/c/unknown')
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('x-kwip-cache'), 'miss')
    assert.match(await response.text(), /name="robots" content="noindex"/)
  }
})

test('D3 forwarded hosts cannot change the canonical or mirror behavior', async () => {
  const mirror = await request('/about', { host: 'kwip.lol', forwardedHost: 'kwip.fyi' })
  assert.equal(mirror.status, 301)
  assert.equal(mirror.headers.get('location'), 'https://kwip.fyi/about')
  for (const forwardedHost of ['kwip.lol', 'other.example']) {
    const canonical = await request('/about', { forwardedHost })
    assert.equal(canonical.status, 200)
    await canonical.body?.cancel()
  }
})

test('D4 built chunks and latest manifest have distinct cache headers and misses are no-store', async () => {
  const files = await readdir(join(assets, '_nuxt'))
  const chunk = files.find(file => file.endsWith('.js'))
  assert.ok(chunk)
  for (const [path, status, cache] of [
    ['/_nuxt/' + chunk, 200, 'public, max-age=31536000, immutable'],
    ['/_nuxt/builds/latest.json', 200, 'public, max-age=1'],
    ['/_nuxt/missing-chunk.js', 404, 'no-store'],
  ]) {
    const response = await request(path)
    assert.equal(response.status, status, path)
    assert.equal(response.headers.get('cache-control'), cache, path)
    await response.body?.cancel()
  }
})

test('D5 unmatched API requests use a no-store JSON 404 even with HTML Accept', async () => {
  for (const path of ['/api', '/api/', '/api/nope']) {
    const response = await request(path)
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.deepEqual(await response.json(), { success: false, error: 'Not found' })
  }
})

test('D6 HEAD matches a cached page and an existing or missing banner', async () => {
  const warmup = await request('/vods')
  assert.equal(warmup.headers.get('x-kwip-cache'), 'miss')
  await warmup.text()
  for (const path of ['/vods', '/banners/house.webp', '/banners/missing.webp']) {
    const get = await request(path)
    const head = await request(path, { method: 'HEAD' })
    const expected = path.includes('/missing') ? 404 : 200
    assert.equal(get.status, expected, path)
    assert.equal(head.status, get.status, path)
    if (path === '/vods') assert.equal(head.headers.get('x-kwip-cache'), 'hit')
    for (const header of ['content-type', 'cache-control']) {
      assert.equal(head.headers.get(header), get.headers.get(header), path + ' ' + header)
    }
    assert.equal(await head.text(), '')
    await get.body?.cancel()
  }
})

test('D8 error pages emit absolute Open Graph and canonical URLs', async () => {
  const response = await request('/nonexistent-page?tracking=1')
  assert.equal(response.status, 404)
  const html = await response.text()
  assert.match(html, /rel="canonical" href="https:\/\/kwip\.fyi\/nonexistent-page"/)
  assert.match(html, /property="og:url" content="https:\/\/kwip\.fyi\/nonexistent-page"/)
})

test('robots.txt advertises its cache lifetime', async () => {
  const response = await request('/robots.txt')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'public, max-age=30, stale-while-revalidate=300')
  await response.body?.cancel()
})

test('D9 sitemap variants converge and cache hits set and clear the internal cookie', async () => {
  const redirect = await request('/sitemap.xml/?internal=1')
  assert.equal(redirect.status, 301)
  assert.equal(redirect.headers.get('location'), 'https://kwip.fyi/sitemap.xml?internal=1')
  const warmup = await request('/sitemap.xml')
  assert.equal(warmup.headers.get('x-kwip-cache'), 'miss')
  assert.match(await warmup.text(), /<urlset/)
  for (const [flag, cookie] of [['1', /kwip_internal=1/], ['0', /kwip_internal=.*Max-Age=0/]]) {
    const response = await request('/sitemap.xml?internal=' + flag + '&filter=random')
    assert.equal(response.headers.get('x-kwip-cache'), 'hit')
    assert.match(response.headers.get('set-cookie'), cookie)
    assert.match(await response.text(), /<urlset/)
  }
})
