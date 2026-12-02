import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computed, ref, toValue } from 'vue'
import { useFeedFreshness } from '../app/composables/useFeedFreshness.ts'

Object.assign(globalThis, {
  computed,
  ref,
  toValue,
  useState: (_key: string, init: () => number) => ref(init()),
  onMounted: () => {},
  onBeforeUnmount: () => {},
})

const publishedAt = 1_800_000_000

for (const [age, stale] of [[899, false], [900, true]] as const) {
  test(`a snapshot aged ${age} seconds is ${stale ? 'stale' : 'fresh'}`, (context) => {
    context.mock.method(Date, 'now', () => (publishedAt + age) * 1_000)

    const { isStale } = useFeedFreshness(publishedAt, ref(null), ref(null))

    assert.equal(isStale.value, stale)
  })
}

test('retry reports an unchanged snapshot and keeps the stale notice', async (context) => {
  const completedAt = publishedAt + 901
  context.mock.method(Date, 'now', () => completedAt * 1_000)
  const freshAt = ref<number | null>(null)
  const { isStale, retry, retrying, retryMessage } = useFeedFreshness(publishedAt, freshAt, ref(null))

  assert.equal(isStale.value, true)
  let finish!: () => void
  const response = new Promise<void>(resolve => { finish = resolve })
  const attempt = retry(() => response, () => [{ fromCache: true, fromSnapshot: true }])
  assert.equal(retrying.value, true)
  assert.equal(retryMessage.value, '')
  const secondRefresh = context.mock.fn(async () => {})
  await retry(secondRefresh, () => [])
  assert.equal(secondRefresh.mock.callCount(), 0)
  assert.equal(retrying.value, true)
  finish()
  await attempt
  assert.equal(retrying.value, false)
  assert.equal(retryMessage.value, 'Checked just now — no newer listing')
  assert.equal(isStale.value, true)
  assert.equal(freshAt.value, null)
})

test('a retry answer with a newer timestamp clears the notice even from cache', async (context) => {
  const completedAt = publishedAt + 901
  context.mock.method(Date, 'now', () => completedAt * 1_000)
  const origin = ref<number | null>(publishedAt)
  const { isStale, retry, retrying, retryMessage } = useFeedFreshness(origin, ref(null), ref(null))

  assert.equal(isStale.value, true)
  // Production /api/feed/streams always answers fromCache: true; only the timestamp moves.
  const newer = publishedAt + 300
  await retry(async () => { origin.value = newer }, () => [{ fromCache: true, fromSnapshot: true }])
  assert.equal(isStale.value, false)
  assert.equal(retrying.value, false)
  assert.equal(retryMessage.value, 'Newer listings loaded.')
})

test('retry distinguishes a failed request and a local fallback from a checked snapshot', async () => {
  const { retry, retrying, retryMessage } = useFeedFreshness(publishedAt, ref(null), ref(null))
  await retry(async () => { throw new Error('offline') }, () => [])
  assert.equal(retrying.value, false)
  assert.equal(retryMessage.value, 'Unable to check for new listings. Try again.')

  await retry(async () => {}, () => [{ fromCache: true }])
  assert.equal(retryMessage.value, 'Unable to check for new listings. Try again.')

  await retry(async () => {}, () => [{ fromCache: true, fromSnapshot: true, fromPrevious: true }])
  assert.equal(retryMessage.value, 'Unable to check for new listings. Try again.')
})

test('a quiet publish clears the stale notice without changing the captured timestamp', (context) => {
  const now = publishedAt + 901
  context.mock.method(Date, 'now', () => now * 1_000)
  const verifiedAt = ref(publishedAt)
  const { isStale } = useFeedFreshness(publishedAt, ref(null), ref(null), verifiedAt)

  assert.equal(isStale.value, true)
  verifiedAt.value = now
  assert.equal(isStale.value, false)
})
