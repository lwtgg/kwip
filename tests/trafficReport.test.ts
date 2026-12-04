import assert from 'node:assert/strict'
import test from 'node:test'

test('every traffic report request stays below 9,000 SQL characters', async (t) => {
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    assert.equal(typeof request.body, 'string')
    bodies.push(request.body as string)
    return Response.json({ data: [] })
  })
  t.mock.method(console, 'log', () => {})

  const originalToken = process.env.CLOUDFLARE_API_TOKEN
  process.env.CLOUDFLARE_API_TOKEN = 'test-token'
  process.argv.push('90')
  try {
    await import('../scripts/traffic.mjs')
  } finally {
    process.argv.pop()
    if (originalToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN
    else process.env.CLOUDFLARE_API_TOKEN = originalToken
  }

  const SQL_LIMIT = 10_000
  const safetyMargin = 1_000 // Leave room for future predicates and parameter values.
  const queryBudget = SQL_LIMIT - safetyMargin
  assert.equal(bodies.length, 6)
  for (const [index, body] of bodies.entries()) {
    assert.ok(body.length < queryBudget, `Traffic report query ${index + 1} is ${body.length} characters (expected < ${queryBudget})`)
  }
})
