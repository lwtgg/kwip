import {
  GAME_STATS_DELAYED_MS, GAME_STATS_POLL_MS, gameStatsUrl, newerGameStats, parseGameStatsSnapshot, stablePlayerOrder,
  type GameStatsFixture, type GameStatsPlayer, type GameStatsSnapshot,
} from '~/utils/liveGameStatsWire'

export type LiveGameStatsStatus = 'idle' | 'paused' | 'loading' | 'ready' | 'unavailable'

export interface LiveGameStatsView {
  snapshot: GameStatsSnapshot
  away: GameStatsPlayer[]
  home: GameStatsPlayer[]
}

const requestTimeoutMs = 10_000
const clockTickMs = 15_000

/**
 * Box score retrieval for one game page. Nothing is requested until the panel is open, the tab
 * is visible, score timing is live and the fixture is eligible. Fetches once on open and about
 * every 45 seconds after, keeps the last trusted snapshot through failed reads, and stops after
 * a confirmed final. A delayed score timing clears the numbers and discards any response that
 * was already in flight.
 */
export function useLiveGameStats(options: {
  fixture: Ref<GameStatsFixture | undefined>
  open: Ref<boolean>
  paused: Ref<boolean>
}) {
  const { fixture, open, paused } = options
  const snapshot = shallowRef<GameStatsSnapshot>()
  const orders = shallowRef<Record<'away' | 'home', string[]>>()
  const failed = ref(false)
  const visible = ref(false)
  const now = ref(0)
  const fixtureKey = computed(() => {
    const value = fixture.value
    return value ? JSON.stringify([value.path, value.id, value.startsAt, value.ref]) : undefined
  })

  function clear() {
    snapshot.value = undefined
    orders.value = undefined
    failed.value = false
  }

  watch(fixtureKey, clear, { flush: 'sync' })
  watch(paused, (isPaused) => {
    if (isPaused) clear()
  }, { flush: 'sync' })

  function accept(incoming: GameStatsSnapshot) {
    const next = newerGameStats(snapshot.value, incoming)
    if (next === snapshot.value) return
    const previous = snapshot.value && snapshot.value.providerGameId === next.providerGameId ? orders.value : undefined
    snapshot.value = next
    orders.value = {
      away: stablePlayerOrder(previous?.away, next.away.players),
      home: stablePlayerOrder(previous?.home, next.home.players),
    }
  }

  onMounted(() => {
    const onVisibility = () => { visible.value = document.visibilityState === 'visible' }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisibility))

    const active = computed(() => !!fixtureKey.value && open.value && !paused.value && visible.value)

    watch([active, fixtureKey], ([isActive, key], _, onCleanup) => {
      if (!isActive || !key) return
      const target = fixture.value
      const url = target && gameStatsUrl(target.path)
      if (!target || !url) return
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let controller: AbortController | undefined
      // Checked again after every await: a pause or a fixture change may land before this
      // watcher's cleanup runs, and its response must not reach the page.
      const current = () => !stopped && !paused.value && open.value && fixtureKey.value === key

      async function poll() {
        controller = new AbortController()
        const deadline = setTimeout(() => controller?.abort(), requestTimeoutMs)
        let parsed: GameStatsSnapshot | undefined
        try {
          const response = await fetch(url!, {
            signal: controller.signal,
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          const body = response.ok ? await response.text() : ''
          if (response.ok) parsed = parseGameStatsSnapshot(body, target!, Date.now())
        } catch {
          // A failed read keeps the previous snapshot.
        } finally {
          clearTimeout(deadline)
        }
        if (!current()) return
        if (parsed) accept(parsed)
        failed.value = !parsed
        if (snapshot.value?.state === 'post') return
        timer = setTimeout(poll, GAME_STATS_POLL_MS)
      }

      void poll()
      onCleanup(() => {
        stopped = true
        clearTimeout(timer)
        controller?.abort()
      })
    }, { immediate: true, flush: 'sync' })

    watch(open, (isOpen, _, onCleanup) => {
      if (!isOpen) return
      now.value = Date.now()
      const tick = setInterval(() => { now.value = Date.now() }, clockTickMs)
      onCleanup(() => clearInterval(tick))
    }, { immediate: true })
  })

  const status = computed<LiveGameStatsStatus>(() => {
    if (!fixtureKey.value || !open.value) return 'idle'
    if (paused.value) return 'paused'
    if (snapshot.value) return 'ready'
    return failed.value ? 'unavailable' : 'loading'
  })

  const view = computed<LiveGameStatsView | undefined>(() => {
    const value = snapshot.value
    const order = orders.value
    if (!value || !order || paused.value) return
    const sorted = (players: GameStatsPlayer[], ids: string[]) => {
      const byId = new Map(players.map(row => [row.id, row]))
      return ids.flatMap(id => byId.get(id) ?? [])
    }
    return { snapshot: value, away: sorted(value.away.players, order.away), home: sorted(value.home.players, order.home) }
  })

  const delayed = computed(() => {
    const value = snapshot.value
    return !!value && value.state !== 'post' && now.value - value.observedAt >= GAME_STATS_DELAYED_MS
  })

  return { status, view, delayed, failed, now }
}
