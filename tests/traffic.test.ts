import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp, eventHandler, setResponseHeader, setResponseStatus, toWebHandler } from 'h3'
import { capturePageVisit, isBot, recordPageResponse, shouldCount } from '../server/utils/traffic.ts'

const html = 'text/html,application/xhtml+xml'

test('page loads count, subresources and machine paths do not', () => {
  assert.equal(shouldCount('/', html), true)
  assert.equal(shouldCount('/live/cfb/2026-11-28/mich-osu', html), true)
  assert.equal(shouldCount('/c/football', html), true)
  assert.equal(shouldCount('/_nuxt/entry.js', html), false)
  assert.equal(shouldCount('/api/feed/streams', html), false)
  assert.equal(shouldCount('/go/play', html), false)
  assert.equal(shouldCount('/live/x/_payload.json', html), false)
  assert.equal(shouldCount('/sitemap.xml', html), false)
  assert.equal(shouldCount('/logo.png', html), false)
  assert.equal(shouldCount('/c/football', '*/*'), false)
})

test('category traffic permits real slugs with an optional trailing slash and rejects non-slug characters', () => {
  assert.equal(shouldCount('/c/basketball', html), true)
  assert.equal(shouldCount('/c/formula-1/', html), true)
  assert.equal(shouldCount('/c/Basketball', html), true)
  assert.equal(shouldCount('/c/%2eenv', html), false)
  assert.equal(shouldCount('/c/ice_hockey', html), false)
  assert.equal(shouldCount('/c/.env', html), false)
  assert.equal(shouldCount('/c/wp-login.php', html), false)
  assert.equal(shouldCount('/c/wp-login.php/', html), false)
})

test('crawlers and previewers are classed apart from readers', () => {
  assert.equal(isBot('Mozilla/5.0 (compatible; Googlebot/2.1)'), true)
  assert.equal(isBot('facebookexternalhit/1.1'), true)
  assert.equal(isBot('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15'), false)
})

test('scanner paths are excluded even with a browser Accept header', () => {
  for (const path of [
    '/wp-admin/install.php', '/wp-login.php', '/wp-content/uploads', '/wp-includes/',
    '/root/.npmrc', '/.aws/credentials', '/admin', '/search', '/live', '/c', '/c/football/extra',
    '/vods/replay/extra', '/live//event', '/vods/archive.JSON/', '/.env', '/.env.production', '/.git/HEAD', '/phpmyadmin/', '/xmlrpc.php',
    '/vendor/phpunit/', '/.terraform/state', '/docker-compose.yml', '/config.json', '/site/',
  ]) {
    assert.equal(shouldCount(path, html), false, path)
  }
  for (const path of ['/about', '/mirrors/', '/vods', '/vods/replay', '/c/site', '/live/football/site-derby']) {
    assert.equal(shouldCount(path, html), true, path)
  }
})

test('page counters record successful HTML for GET and HEAD after the renderer sets the status', async () => {
  const points: string[][] = []
  const app = createApp({
    onBeforeResponse: (event, { body }) => recordPageResponse(event, body),
  })
  app.use(eventHandler(event => {
    const url = new URL(event.path, 'https://kwip.fyi')
    event.context.cloudflare = { env: { TRACKING: { writeDataPoint: ({ blobs }: { blobs: string[] }) => points.push(blobs) } } }
    capturePageVisit(event, url.pathname)
    // Simulate the edge cache key rewrite, which drops internal query flags.
    event.node.req.url = event._path = url.pathname
    if (url.pathname === '/live/missing') setResponseStatus(event, 404)
    if (url.pathname === '/live/cached') return new Response('<h1>Cached</h1>', { headers: { 'content-type': 'text/html' } })
    setResponseHeader(event, 'content-type', 'text/html')
    return '<h1>Event</h1>'
  }))
  const handle = toWebHandler(app)
  for (const [method, path, status] of [
    ['GET', '/live/missing', 404],
    ['GET', '/admin', 200],
    ['POST', '/live/event', 200],
    ['GET', '/live/event?internal=1', 200],
    ['HEAD', '/live/cached', 200],
  ] as const) {
    const response = await handle(new Request('https://kwip.fyi' + path, { method, headers: { accept: html } }))
    assert.equal(response.status, status)
  }
  assert.deepEqual(points.map(point => point.slice(0, 4)), [
    ['page', '/live/event', 'ok', 'internal'],
    ['page', '/live/cached', 'ok', 'public'],
  ])
})
