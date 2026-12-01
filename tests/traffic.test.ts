import assert from 'node:assert/strict'
import test from 'node:test'
import { isBot, shouldCount } from '../server/utils/traffic.ts'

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

test('crawlers and previewers are classed apart from readers', () => {
  assert.equal(isBot('Mozilla/5.0 (compatible; Googlebot/2.1)'), true)
  assert.equal(isBot('facebookexternalhit/1.1'), true)
  assert.equal(isBot('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15'), false)
})

test('scanner paths are excluded even with a browser Accept header', () => {
  for (const path of [
    '/wp-admin/install.php', '/wp-login.php', '/wp-content/uploads', '/wp-includes/',
    '/.env', '/.env.production', '/.git/HEAD', '/phpmyadmin/', '/xmlrpc.php',
    '/vendor/phpunit/', '/.terraform/state', '/docker-compose.yml', '/config.json', '/site/',
  ]) {
    assert.equal(shouldCount(path, html), false, path)
  }
  assert.equal(shouldCount('/live/football/site-derby', html), true)
})
