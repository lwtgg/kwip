// Run pnpm test:node-preset. It rebuilds .output with the underscore preset spelling, so run it last.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'

const output = resolve(process.env.KWIP_TEST_OUTPUT || '.output')
let server
let origin

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })
}

before(async () => {
  const port = await freePort()
  origin = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, [join(output, 'server/index.mjs')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NITRO_PRESET: '', NUXT_PUBLIC_LIVE_SCORES: 'true' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await (await fetch(origin + '/robots.txt')).body?.cancel()
      return
    } catch {
      await new Promise(done => setTimeout(done, 100))
    }
  }
  throw new Error('node server did not start')
})
after(() => server?.kill())

test('the build under test is the node-server preset', async () => {
  const meta = JSON.parse(await readFile(join(output, 'nitro.json'), 'utf8'))
  assert.equal(meta.preset, 'node-server')
})

test('node_server build serves immutable chunks and a short-lived build manifest', async () => {
  const chunk = (await readdir(join(output, 'public/_nuxt'))).find(name => name.endsWith('.js'))
  assert.ok(chunk, 'no built chunk to request')
  for (const [path, cache] of [
    ['/_nuxt/' + chunk, 'public, max-age=31536000, immutable'],
    ['/_nuxt/builds/latest.json', 'public, max-age=1'],
  ]) {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('cache-control'), cache, path)
    await response.body?.cancel()
  }
})

test('enabled score endpoint falls back to an empty no-store payload on Node', async () => {
  const response = await fetch(origin + '/api/scores')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { schema: 1, seq: null, generatedAt: null, events: {} })
})
