import type { MaybeRefOrGetter, Ref } from 'vue'

// Two dispatch runs plus two runs' execution. The pinger ticks every five minutes and a publish takes
// about two, so a healthy generation reaches eleven minutes old; ten fired on healthy publishes.
const staleAfterSeconds = 15 * 60
const retryMessageSeconds = 60
const currentSeconds = () => Math.floor(Date.now() / 1000)

type RefreshPayload = { fromCache?: boolean; fromSnapshot?: boolean; fromPrevious?: boolean } | null | undefined

export function useFeedFreshness(
  origin: MaybeRefOrGetter<number | null | undefined>,
  freshAt: Ref<number | null>,
  receivedAt: Ref<number | null>,
  verifiedAt?: MaybeRefOrGetter<number | null | undefined>,
) {
  const initialNow = useState('feed-initial-now', currentSeconds)
  const clientNow = ref<number | null>(null)
  const retrying = ref(false)
  const retryFeedback = ref<{ message: string; at: number } | null>(null)
  const nowSeconds = computed(() => clientNow.value ?? initialNow.value)
  const retryMessage = computed(() => {
    const feedback = retryFeedback.value
    return feedback && nowSeconds.value - feedback.at < retryMessageSeconds ? feedback.message : ''
  })
  let clockTimer: ReturnType<typeof setInterval> | undefined

  onMounted(() => {
    clientNow.value = currentSeconds()
    clockTimer = setInterval(() => {
      clientNow.value = currentSeconds()
    }, 1_000)
  })

  onBeforeUnmount(() => clearInterval(clockTimer))

  const verifiedOrigin = () => toValue(verifiedAt) ?? toValue(origin)
  const isStale = computed(() => {
    const anchor = verifiedOrigin() ?? freshAt.value ?? receivedAt.value
    return anchor != null && nowSeconds.value - anchor >= staleAfterSeconds
  })

  async function retry(
    refresh: () => Promise<unknown>,
    getPayloads: () => RefreshPayload[],
  ) {
    if (retrying.value) return
    const previous = verifiedOrigin()
    retrying.value = true
    retryFeedback.value = null
    let message = ''
    try {
      await refresh()
      const payloads = getPayloads()
      const current = verifiedOrigin()
      if (payloads.some(payload => !payload || payload.fromPrevious || (payload.fromCache && !payload.fromSnapshot))) {
        message = 'Unable to check for new listings. Try again.'
      } else if (current != null && (previous == null || current > previous)) {
        message = 'Newer listings loaded.'
      } else if (current == null && payloads.every(payload => !payload?.fromCache)) {
        freshAt.value = currentSeconds()
      } else {
        message = 'Checked just now — no newer listing'
      }
    } catch {
      message = 'Unable to check for new listings. Try again.'
    } finally {
      const completedAt = currentSeconds()
      clientNow.value = completedAt
      retryFeedback.value = message ? { message, at: completedAt } : null
      retrying.value = false
    }
  }

  return { isStale, nowSeconds, retry, retrying, retryMessage }
}
