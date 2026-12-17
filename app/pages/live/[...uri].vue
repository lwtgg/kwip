<script setup lang="ts">
import { isFreshSnapshotHealth, SNAPSHOT_HEALTH_MAX_AGE_MS, type SnapshotHealth } from '~/utils/snapshotHealth'
import { NuxtLink } from '#components'
import { parseMatchup } from '~~/server/utils/jsonld'
import { validFeedPath } from '~~/server/utils/feed-path'
import { isSnapshotUnavailable, isSupplementSource, useStream, useVods, type FeedStreamItem } from '~/composables/useFeed'
import { usePlayerSources, type SourceOption } from '~/composables/usePlayerSources'
import { sourceHealth, type SourceHealthEntry } from '~/utils/sourceHealth'
import { playerShieldSandbox, sourceHost, sourceKey, sourceLabel } from '~/utils/sourceIdentity'
import type { SelectableSourceOption } from '~/components/SourceSelect.vue'
import { isCachedSupplement, isSupplementHost, loadSupplementSources, type SupplementSource } from '~/utils/strmfree'
import { matchBannerContent, matchClockTick } from '~/composables/matchBanner'
import { kickoffDelayed } from '~/composables/useEventWindow'
import { slugifyCategory } from '~/utils/supplementMatch'
import { formatViewersExact } from '~/utils/viewers'
import { canClickUnder, isClickUnderEligible, openClickUnder } from '~/utils/clickUnder'
import type { ScoreObservation } from '~/utils/liveScoreOverlay'
import { validScoreRef } from '~/utils/liveScoreWire'
import { GAME_STATS_REF_PREFIX, type GameStatsFixture } from '~/utils/liveGameStatsWire'
import { useLiveGameStats } from '~/composables/useLiveGameStats'
import { feedDetailPath } from '~~/server/utils/feed-path'

const route = useRoute()
const router = useRouter()
const { siteName, canonicalHost, feedBase, ads, liveGameStats } = useRuntimeConfig().public

const uriName = computed(() => {
  const raw = route.params.uri
  return (Array.isArray(raw) ? raw.join('/') : String(raw || '')).replace(/^\/+|\/+$/g, '')
})

const { feed, list, detail, matchingListItem, publishedDetail, isScoreDelayed, scoreTiming } = useStream(uriName)

const {
  data: streamResp,
  status: streamStatus,
  error: streamError,
  refresh: refreshStream,
} = feed

const {
  data: listResp,
  refresh: refreshList,
} = list

const freshAt = ref<number | null>(null)
const receivedAt = ref<number | null>(null)
watch([streamResp, listResp], (payloads, previous) => {
  if (!payloads.some(Boolean)) return

  const arrivedAt = Math.floor(Date.now() / 1000)
  receivedAt.value ??= arrivedAt
  if (payloads.some((payload, index) => payload && !payload.fromCache && payload !== previous[index])) {
    freshAt.value = arrivedAt
  }
}, { immediate: true, flush: 'sync' })

const listCapture = computed(() => listResp.value?.capturedAt ?? listResp.value?.timestamp)
const { isStale, nowSeconds, retry, retrying, retryMessage } = useFeedFreshness(
  () => listResp.value?.timestamp,
  freshAt,
  receivedAt,
  () => listResp.value?.listsVerifiedAt,
)

const hasEnded = computed(() => {
  const event = detail.value
  if (event?.match) return event.match.state === 'post'
  return event?.always_live === 0 && event.ends_at > 0 && nowSeconds.value >= event.ends_at
})
const replayFallback = 'Replays usually appear shortly after the final whistle.'
const ReplayLink = defineComponent({
  setup() {
    const { data } = useVods()
    const hasReplay = computed(() => data.value?.vods.some(category =>
      category.vods.some(vod => vod.uri_name === uriName.value),
    ))
    return () => hasReplay.value
      ? h(NuxtLink, { to: `/vods/${encodeURIComponent(uriName.value)}`, class: replayLinkClass }, () => 'Watch the replay')
      : replayFallback
  },
})
const replayLinkClass = 'text-fg underline hover:decoration-muted inline-flex min-h-11 items-center'

function humanizeUri(uri: string): string {
  const last = uri.split('/').filter(Boolean).pop() || ''
  if (!last) return 'Live event'
  return last
    .replace(/[-_]+/g, ' ')
    .replace(/^\w/, (ch) => ch.toUpperCase())
}

// Review #11: every state (loading, error, empty, content) renders the page `h1`.
const pageHeading = computed(() => {
  const match = detail.value?.match ?? matchingListItem.value?.match
  return match
    ? `${match.away.name} vs. ${match.home.name}`
    : detail.value?.name || matchingListItem.value?.name || humanizeUri(uriName.value)
})

// One tick a minute is all the banner needs from the clock; the player's own beats stay per second.
const detailCapture = computed(() => streamResp.value?.capturedAt ?? streamResp.value?.timestamp ?? listCapture.value)
const minute = computed(() => matchClockTick(nowSeconds.value, detailCapture.value))
const showScoreDelay = computed(() => !isStale.value && isScoreDelayed?.(nowSeconds.value * 1000))

const scoreOffset = ref(0)
const usedScoreOffset = ref(false)
const scoreHistory = shallowRef<ScoreObservation[]>([])
const scoreFixtureIdentity = computed(() => {
  const event = detail.value
  if (event) return JSON.stringify([String(event.id), event.starts_at])
})
let previousScoreFixture: string | undefined
function resetScoreTiming() {
  scoreOffset.value = 0
  usedScoreOffset.value = false
  scoreHistory.value = []
}
watch(scoreOffset, (offset) => {
  if (offset > 0) usedScoreOffset.value = true
})
watch(uriName, () => {
  resetScoreTiming()
  previousScoreFixture = undefined
})
watch([scoreFixtureIdentity, () => scoreTiming?.value], ([identity, timing]) => {
  if (identity && previousScoreFixture && identity !== previousScoreFixture) {
    resetScoreTiming()
  }
  previousScoreFixture = identity ?? previousScoreFixture
  const observation = timing?.observation
  const providerRef = observation?.ref ?? timing?.ref
  if (providerRef && scoreHistory.value[0]?.ref !== providerRef) scoreHistory.value = []
  if (!observation) return
  // Keep enough observations for five minutes of polling, including a baseline across feed gaps.
  scoreHistory.value = [observation, ...scoreHistory.value.filter(item => item.observedAt !== observation.observedAt)]
    .sort((a, b) => b.observedAt - a.observedAt)
    .slice(0, 32)
}, { immediate: true })

const scoreboardNow = computed(() => nowSeconds.value - scoreOffset.value)
const delayedScore = computed(() => scoreOffset.value
  ? scoreHistory.value.find(item => item.observedAt <= scoreboardNow.value * 1000) : undefined)
const waitingForScore = computed(() => scoreOffset.value > 0 && !delayedScore.value)
const showEndedNotice = computed(() => scoreOffset.value
  ? delayedScore.value?.match.state === 'post'
  : hasEnded.value)
const showScoreTiming = computed(() => {
  if (usedScoreOffset.value) return true
  const timing = scoreTiming?.value
  const now = nowSeconds.value * 1000
  return timing && now >= timing.opensAt && now < timing.closesAt && !hasEnded.value
})
const scoreboard = computed(() => {
  const event = detail.value
  if (!event || waitingForScore.value) return
  const observation = delayedScore.value
  return observation ? { ...event, match: { ...observation.match, observedAt: observation.observedAt } } : event
})
const heroMatchContent = computed(() => {
  const event = scoreboard.value
  if (!event?.match) return
  return matchBannerContent(event.match, event.viewers, 'viewers', isStale.value,
    kickoffDelayed(event.match.state, event.starts_at, scoreboardNow.value),
    { capturedAt: detailCapture.value, now: scoreOffset.value ? scoreboardNow.value : minute.value })
})

// Stats belong to the exact listing the feed matched to a trusted NBA score reference.
const statsFixture = computed<GameStatsFixture | undefined>(() => {
  const event = detail.value
  if (liveGameStats !== true || !event || event.tag !== 'NBA' || event.always_live === 1) return
  const path = feedDetailPath('streams', uriName.value)
  const id = Number(event.id)
  const ref = event.match?.ref ?? scoreTiming?.value?.ref
  if (!path || event.uri_name !== uriName.value || !/^[1-9]\d{0,15}$/.test(String(event.id)) || !Number.isSafeInteger(id)
    || !Number.isSafeInteger(event.starts_at) || event.starts_at <= 0
    || !validScoreRef(ref) || !ref.startsWith(GAME_STATS_REF_PREFIX)) return
  return { path, id, startsAt: event.starts_at, ref }
})
const statsOpen = ref(false)
const statsPaused = computed(() => scoreOffset.value > 0)
const statsToggle = ref<HTMLButtonElement | null>(null)
const statsPanelOpen = computed(() => statsOpen.value && !!statsFixture.value)
const gameStats = useLiveGameStats({ fixture: statsFixture, open: statsPanelOpen, paused: statsPaused })
const pageHeadingElement = ref<HTMLHeadingElement | null>(null)
watch(uriName, () => { statsOpen.value = false })
// Losing eligibility on the same game closes the panel for good: the composable aborts its
// work, and a ref that comes back later shows the toggle again without reopening anything.
// Runs before the toggle and panel unmount, so it can tell whether they held focus.
watch(() => !!statsFixture.value, (eligible) => {
  if (eligible) return
  statsOpen.value = false
  if (!import.meta.client) return
  const focused = document.activeElement
  const owned = focused instanceof Element
    && (focused === statsToggle.value || !!focused.closest('#game-stats-panel'))
  if (owned) void nextTick(() => pageHeadingElement.value?.focus({ preventScroll: true }))
})
function closeStats() {
  statsOpen.value = false
  statsToggle.value?.focus()
}
// The desktop companion scrolls inside the player row; only there does it need a tab stop.
const statsScrollable = ref(false)
onMounted(() => {
  const wide = window.matchMedia('(min-width: 64rem)')
  const update = () => { statsScrollable.value = wide.matches }
  update()
  wide.addEventListener('change', update)
  onBeforeUnmount(() => wide.removeEventListener('change', update))
})

type SupplementState =
  | { status: 'idle' | 'loading' | 'none' | 'error' }
  | { status: 'merged'; fetchedAt: number; sources: SupplementSource[] }

const supplement = shallowRef<SupplementState>({ status: 'idle' })
onBeforeUnmount(() => { supplement.value = { status: 'idle' } })

const snapshotHealth = shallowRef<SnapshotHealth>()
const hasPublishedStrmfree = computed(() => publishedDetail.value?.sources.some(source => source.origin === 'supplement') ?? false)
const playerInput = computed(() => ({
  hasPublishedSupplement: hasPublishedStrmfree.value,
  locale: detail.value?.locale,
  source_tag: detail.value?.source_tag,
  sources: [
    ...(detail.value?.sources ?? []),
    ...(!hasPublishedStrmfree.value && supplement.value.status === 'merged' ? supplement.value.sources : []),
  ],
}))
const attemptSources = computed(() => usePlayerSources(playerInput.value))
const sources = computed(() => snapshotHealth.value
  ? usePlayerSources(playerInput.value, snapshotHealth.value)
  : attemptSources.value)

onMounted(() => {
  watch([
    () => detail.value?.uri_name,
    () => publishedDetail.value?.healthGeneration,
  ], ([uri, generation], _, onCleanup) => {
    snapshotHealth.value = undefined
    if (!uri || !generation) return
    const controller = new AbortController()
    let expiry: ReturnType<typeof setTimeout> | undefined
    onCleanup(() => {
      controller.abort()
      clearTimeout(expiry)
    })
    function apply(health: SnapshotHealth) {
      if (controller.signal.aborted) return
      const now = Date.now()
      const fresh = Object.entries(health).filter(([, entry]) => isFreshSnapshotHealth(entry, now))
      if (!fresh.length) {
        snapshotHealth.value = undefined
        return
      }
      const entries = Object.fromEntries(fresh)
      snapshotHealth.value = entries
      const nextExpiry = Math.min(...fresh.map(([, entry]) => Date.parse(entry.checkedAt) + SNAPSHOT_HEALTH_MAX_AGE_MS))
      expiry = setTimeout(() => apply(entries), nextExpiry - now)
    }
    void $fetch<SnapshotHealth>('/api/source-health', {
      query: { generation },
      signal: controller.signal,
    }).then(apply).catch(() => {})
  }, { immediate: true, flush: 'sync' })
})

async function loadSupplement(skipCache = false) {
  const event = detail.value
  const now = Date.now()
  if (hasPublishedStrmfree.value || supplement.value.status !== 'idle'
    || !event || event.always_live === 1
    || !(event.starts_at > 0 && event.starts_at <= now / 1000 && event.ends_at > now / 1000)) return

  // Older entries may record failed status requests as offline.
  const storageKey = `supplement:v6:${uriName.value}`
  try {
    const cached = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
    if (!skipCache && isCachedSupplement(cached, now) && (cached.eventId === undefined || cached.eventId === String(event.id))) {
      supplement.value = cached
      return
    }
  } catch {
    // Storage may be unavailable in this browser.
  }

  const loading = { status: 'loading' } as const
  const slug = categorySlug.value
  supplement.value = loading
  function stillNeeded() {
    if (supplement.value !== loading) return false
    if (!hasPublishedStrmfree.value) return true
    supplement.value = { status: 'idle' }
    return false
  }
  try {
    const fixtures = /(?:^|\/)fixtures\/?$/.test(feedBase)
    const api = 'https://strmfree.pk/api/v1'
    const endpoint = fixtures ? '/fixtures/strmfree.json' : `${api}/streams`
    const response = await fetch(endpoint)
    if (!response.ok) throw new Error('Second provider request failed')
    const payload = await response.json()
    if (!stillNeeded()) return
    const matched = await loadSupplementSources(event, slug, payload, fixtures ? undefined
      : key => fetch(`${api}/sources/${encodeURIComponent(key)}`))
    if (!stillNeeded()) return
    if (matched === null) {
      supplement.value = { status: 'none' }
      return
    }

    const merged = { status: 'merged', fetchedAt: Date.now(), eventId: String(event.id), sources: matched } as const
    supplement.value = merged
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(merged))
    } catch {
      // The current page can still use the match.
    }
  } catch {
    if (supplement.value === loading) supplement.value = { status: 'error' }
  }
}

const feedSources = computed(() => (detail.value?.sources ?? [])
  .filter(source => source.data && !isSupplementSource(source)))

const defaultSourceKey = computed(() => {
  const preferred = feedSources.value.find((source) => source.default)
  const first = preferred ?? feedSources.value[0]
  return first ? sourceKey(first.data) : null
})

function findRequestedSource(options: SourceOption[], query: unknown) {
  const direct = options.find(source => source.key === query)
  if (direct || typeof query !== 'string' || !/^\d+$/.test(query)) return direct
  const entry = feedSources.value[Number(query)]
  return entry ? options.find(source => source.key === sourceKey(entry.data)) : undefined
}

const renderNoscriptPlayer = import.meta.server
const initialFeedSource = computed(() =>
  findRequestedSource(sources.value, route.query.source)
    ?? sources.value.find(source => source.key === defaultSourceKey.value),
)

function isSupplementQuery(query: unknown) {
  return typeof query === 'string'
    && !feedSources.value.some(source => sourceKey(source.data) === query)
    && isSupplementHost(sourceHost('https://' + query))
}

const pickedSupplementKeys = new Set<string>()
const selectedSourceKey = ref<string | null>(null)
let chainExhausted = false
const requestedSourceKey = ref<string | null>(null)
const anchorKey = ref<string | null>(null)
const attemptFailures = reactive(new Set<string>())
const rememberedHealth = shallowRef<SourceHealthEntry | null>(null)
const rememberedFailures = computed(() => rememberedHealth.value?.keys ?? [])
const failedKeys = computed(() => new Set([...attemptFailures, ...rememberedFailures.value]))
let healthSession: Storage | null = null

function eventHealth() {
  return sourceHealth(healthSession, uriName.value)
}

function expireRememberedHealth() {
  if (rememberedHealth.value && rememberedHealth.value.expiresAt <= Date.now()) {
    rememberedHealth.value = null
  }
}

watch(rememberedHealth, (entry, _, onCleanup) => {
  if (!entry) return
  const timeout = setTimeout(expireRememberedHealth, Math.max(0, entry.expiresAt - Date.now()))
  onCleanup(() => clearTimeout(timeout))
})

function forgetFailure(key: string, remount = true) {
  expireRememberedHealth()
  if (!rememberedFailures.value.includes(key)) return
  rememberedHealth.value = eventHealth().forget(key, rememberedHealth.value)
  if (remount) retryGeneration.value += 1
}

function clearFailures() {
  eventHealth().clear()
  rememberedHealth.value = null
}
const seenKeys = new Set<string>()
const beforeKeys = new Set<string>()
let sourceWriteId = 0
let pendingTargetKey: string | null = null
const mounted = ref(false)
const retryGeneration = ref(0)
const playerWrapper = ref<HTMLElement | null>(null)
const playerHelpOpen = ref(false)
const posterLoaded = ref(false)
const posterError = ref(false)

watch(uriName, () => {
  supplement.value = { status: 'idle' }
  pickedSupplementKeys.clear()
  rememberedHealth.value = eventHealth().readEntry()
  resetAttempt(null)
  retryGeneration.value = 0
  playerHelpOpen.value = false
  posterLoaded.value = false
  posterError.value = false
})

watch(
  () => detail.value?.poster,
  () => {
    posterLoaded.value = false
    posterError.value = false
  },
)

const currentSource = computed(() =>
  sources.value.find((source) => source.key === selectedSourceKey.value) ?? null,
)

let clickSession: Storage | null = null
let openAdvertiser: Window['open'] | undefined
const adAvailable = ref(false)
const announceAd = computed(() =>
  adAvailable.value && isClickUnderEligible(detail.value, nowSeconds.value),
)

function handleAdvertiserClick(event: MouseEvent, placement: 'source' | 'play', alreadySelected = false) {
  if (!event.isTrusted || !clickSession || !openAdvertiser ||
    !canClickUnder(ads === true, clickSession,
      isClickUnderEligible(detail.value, Date.now() / 1000), alreadySelected)) return false
  const opened = openClickUnder(clickSession, placement, openAdvertiser)
  adAvailable.value = !opened && canClickUnder(true, clickSession, true)
  return opened
}

function handlePrimaryPlay(event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  if (!handleAdvertiserClick(event, 'play')) return
  // Reserve the new tab for the advertiser and let the link open in this tab.
  const link = event.currentTarget as HTMLAnchorElement
  link.target = '_self'
  setTimeout(() => { link.target = '_blank' }, 0)
}

function isAutomaticSource(uri: string, key: unknown) {
  return typeof key === 'string'
    && router.options.history.state.automaticSource === JSON.stringify([uri, key])
}

async function writeSourceQuery(key: string, replace = false) {
  const target = sources.value.find(source => source.key === key)
  if (target?.origin && !pickedSupplementKeys.has(key)) return

  const clearAutomaticSelection = !replace && route.query.source === key && isAutomaticSource(uriName.value, key)
  const writeId = ++sourceWriteId
  pendingTargetKey = key

  try {
    await router.push({
      query: { ...route.query, source: key },
      replace: replace || clearAutomaticSelection,
      force: clearAutomaticSelection,
      state: { automaticSource: replace ? JSON.stringify([uriName.value, key]) : null },
    })
    await nextTick()
  } finally {
    if (writeId === sourceWriteId) pendingTargetKey = null
  }
}

onMounted(() => {
  try {
    healthSession = window.sessionStorage
  } catch {
    // Session storage may be unavailable.
  }
  rememberedHealth.value = eventHealth().readEntry()
  if (ads === true && healthSession) {
    try {
      clickSession = healthSession
      openAdvertiser = window.open.bind(window)
      adAvailable.value = canClickUnder(true, clickSession, true)
    } catch {
      // A session without storage cannot be capped reliably.
    }
  }
  void loadSupplement()
  mounted.value = true
})

const activeSourceKey = computed({
  get: () => currentSource.value?.key ?? null,
  set: (key: string | null) => {
    if (key === null) return
    if (sources.value.some(source => source.key === key && source.origin)) {
      pickedSupplementKeys.add(key)
    }
    forgetFailure(key)
    resetAttempt(key)
    requestedSourceKey.value = key
    selectedSourceKey.value = key
    void writeSourceQuery(key)
  },
})

const { isShielded, toggleShield, reconcile } = usePlayerShield()
const shieldSources = computed(() => {
  const identities = new Map<string, { group: string; member: string }>()
  for (const entry of playerInput.value.sources) {
    const key = sourceKey(entry.data)
    if (!key || identities.has(key) || entry.type !== 'iframe') continue

    const substreamName = 'substreamName' in entry && typeof entry.substreamName === 'string'
      ? entry.substreamName
      : undefined
    const name = sourceLabel({ data: entry.data, name: entry.name, substreamName }, 0).toLowerCase()
    const variant = 'sourceTag' in entry && typeof entry.sourceTag === 'string'
      ? entry.sourceTag.trim().toLowerCase()
      : ''
    const group = `name:${JSON.stringify([name, sourceHost(entry.data), variant])}`
    identities.set(key, { group, member: `source:${key}` })
  }
  return identities
})
const shieldIdentity = computed(() => {
  const source = currentSource.value
  if (source?.kind !== 'iframe') return null
  return shieldSources.value.get(source.key) ?? null
})
const shieldRoster = computed(() => {
  const group = shieldIdentity.value?.group
  return [...shieldSources.value.values()].filter(source => source.group === group).map(source => source.member)
})
const shieldEnabled = computed(() => {
  const identity = shieldIdentity.value
  return identity !== null && isShielded(uriName.value, identity.group, identity.member)
})

watchEffect(() => {
  const source = currentSource.value
  const identity = shieldIdentity.value
  if (!source || !identity) return

  const scope = uriName.value
  const feedIndex = feedSources.value.findIndex(candidate => candidate.data === source.url)
  const feedSource = feedSources.value[feedIndex]
  // Only the legacy format that included the event URI can be attributed safely.
  const legacyAlias = feedSource
    ? JSON.stringify([scope, feedSource.name.trim().toLowerCase(), feedIndex])
    : undefined
  reconcile(scope, identity.group, identity.member, shieldRoster.value, legacyAlias)
})

function toggleCurrentShield() {
  const identity = shieldIdentity.value
  if (identity) toggleShield(uriName.value, identity.group, identity.member, shieldRoster.value)
}

const playerControlClass = 'inline-flex min-h-target min-w-target items-center justify-center rounded-control border text-metadata font-medium hover:border-control hover:bg-surface-2'

async function enterFullscreen() {
  const wrapper = playerWrapper.value
  if (!wrapper || !currentSource.value?.url) return

  try {
    if (wrapper.requestFullscreen) {
      await wrapper.requestFullscreen()
      return
    }
  } catch {
    // Some in-app browsers expose fullscreen but reject requests.
  }
  const url = currentSource.value?.url
  if (!url) return

  const tab = window.open(url, '_blank')
  if (tab === null) {
    playerHelpOpen.value = true
  } else {
    tab.opener = null
  }
}

const firstRemainingLink = computed<SelectableSourceOption | null>(() =>
  sources.value.find((source) => source.kind === 'link') ?? null,
)

function setAttemptAnchor(key: string | null) {
  anchorKey.value = key
  beforeKeys.clear()
  const anchorAt = attemptSources.value.findIndex((source) => source.key === anchorKey.value)
  if (anchorAt < 0) return

  for (const source of attemptSources.value.slice(0, anchorAt)) beforeKeys.add(source.key)
}

function resetAttempt(key: string | null) {
  chainExhausted = false
  setAttemptAnchor(key)
  attemptFailures.clear()
  seenKeys.clear()
  for (const source of sources.value) seenKeys.add(source.key)
}

function nextPlayableKey(activeKey: string | null): string | null {
  const options = attemptSources.value
  expireRememberedHealth()
  const activeAt = options.findIndex((source) => source.key === activeKey)
  return options.find((source, index) =>
    index > activeAt && (activeKey !== null || source.origin !== 'zlive') && !failedKeys.value.has(source.key)
    && (!seenKeys.has(source.key) || !beforeKeys.has(source.key)),
  )?.key ?? null
}

function handleFrameError() {
  const key = currentSource.value?.key
  if (!mounted.value || key === undefined) return

  expireRememberedHealth()
  rememberedHealth.value = eventHealth().record(key, rememberedHealth.value)
  attemptFailures.add(key)
  selectedSourceKey.value = nextPlayableKey(key)
  chainExhausted = selectedSourceKey.value === null
  if (selectedSourceKey.value !== null) void writeSourceQuery(selectedSourceKey.value, true)
}

function handleReloadPlayer() {
  if (currentSource.value?.origin === 'pitsport' || currentSource.value?.origin === 'zlive' ||
    (hasPublishedStrmfree.value && currentSource.value?.origin === 'supplement')) {
    retryGeneration.value += 1
    return
  }
  if (currentSource.value?.origin === 'supplement') {
    const key = defaultSourceKey.value
    requestedSourceKey.value = key
    selectedSourceKey.value = key
    resetAttempt(key)
    if (key !== null && findRequestedSource(sources.value, route.query.source)?.origin === 'supplement') {
      void writeSourceQuery(key, true)
    }
  }
  supplement.value = { status: 'idle' }
  retryGeneration.value += 1
}

function handleRetryChain() {
  clearFailures()
  if (sources.value.length === 0) {
    refreshStream()
  }
  const key = sources.value.find((source) => source.key === requestedSourceKey.value)?.key
    ?? defaultSourceKey.value
  resetAttempt(key)
  selectedSourceKey.value = key
  if (key !== null) void writeSourceQuery(key, true)
  retryGeneration.value += 1
}

function handleRetryFeed() {
  clearFailures()
  return retry(
    () => Promise.all([refreshStream(), refreshList()]),
    () => [streamResp.value, listResp.value],
  )
}

const categoryLabel = computed(
  () => detail.value?.category_name || matchingListItem.value?.category_name || '',
)

const categorySlug = computed(() =>
  categoryLabel.value ? slugifyCategory(categoryLabel.value) : '',
)

const relatedStreams = computed<FeedStreamItem[]>(() => {
  const d = detail.value
  if (!d) return []
  const targetSlug = slugifyCategory(d.category_name)
  const out: FeedStreamItem[] = []
  for (const cat of listResp.value?.streams ?? []) {
    if (slugifyCategory(cat.category) === targetSlug) {
      for (const item of cat.streams) {
        if (item.uri_name !== d.uri_name) {
          out.push({
            ...item,
            always_live: item.always_live ?? cat.always_live,
            category_name: item.category_name || cat.category,
          })
        }
      }
    }
  }
  return out
})

const canonicalPageUrl = computed(() => `https://${canonicalHost}/live/${uriName.value}`)

const seoTitle = computed(() => pageHeading.value)
const seoDescription = computed(() =>
  detail.value
    ? `Watch ${pageHeading.value} (${detail.value.category_name}) via available player sources on ${siteName}.`
    : `Live sports event player page on ${siteName}.`,
)

useSeoMeta({
  title: seoTitle,
  description: seoDescription,
  ogTitle: () => `${seoTitle.value} · ${siteName}`,
  ogDescription: seoDescription,
  ogType: 'video.other',
})
useOgImage(() => detail.value?.poster, pageHeading)

// Review #12: omit `startDate` / `endDate` for 24/7 channels (`starts_at === 0`), and omit `competitor` when there is no matchup.
const sportsEventJsonLd = computed(() => {
  const d = detail.value
  if (!d) return null
  const is24x7 = d.always_live === 1
  const ld: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'SportsEvent',
    name: pageHeading.value,
    url: canonicalPageUrl.value,
    eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
    eventStatus: 'https://schema.org/EventScheduled',
    location: {
      '@type': 'VirtualLocation',
      url: canonicalPageUrl.value,
    },
  }
  if (d.category_name) {
    ld.sport = d.category_name
  }
  if (!is24x7 && d.starts_at > 0) {
    ld.startDate = new Date(d.starts_at * 1000).toISOString()
  }
  if (!is24x7 && d.ends_at > 0) {
    ld.endDate = new Date(d.ends_at * 1000).toISOString()
  }
  const sides = d.match
    ? [d.match.away.name, d.match.home.name] as const
    : parseMatchup(d.name, d.category_name)
  if (sides) {
    const [away, home] = sides
    ld.competitor = [
      { '@type': 'SportsTeam', name: away },
      { '@type': 'SportsTeam', name: home },
    ]
    // Home and away are explicit rather than implied by `competitor` order.
    ld.awayTeam = { '@type': 'SportsTeam', name: away }
    ld.homeTeam = { '@type': 'SportsTeam', name: home }
  }
  return ld
})

useHead({
  script: () =>
    sportsEventJsonLd.value
      ? [
          {
            key: 'ld-sports-event',
            type: 'application/ld+json',
            innerHTML: JSON.stringify(sportsEventJsonLd.value),
          },
        ]
      : [],
})
await Promise.all([feed, list])
if (!detail.value && !(validFeedPath('streams', uriName.value) && isSnapshotUnavailable(streamError.value))) {
  throw createError({ statusCode: 404, fatal: true })
}

let pendingSourceQuery = true
let observedEvent: { uri: string; id: string } | undefined
watch([uriName, () => detail.value?.id, hasPublishedStrmfree], ([uri, id, published], previous) => {
  if (observedEvent?.uri !== uri) observedEvent = undefined
  if (id === undefined) return
  const changed = !!observedEvent && observedEvent.id !== String(id)
  observedEvent = { uri, id: String(id) }
  if (changed) supplement.value = { status: 'idle' }
  if (mounted.value && !published && (changed || previous?.[2])) {
    if (changed || !sources.value.some(source => source.key === selectedSourceKey.value)) pendingSourceQuery = true
    void loadSupplement(changed)
  }
}, { immediate: true })
watch([uriName, () => route.query.source, sources, mounted, supplement], ([uri, query, options, ready], [previousUri, previousQuery, , wasReady]) => {
  if (!ready) {
    selectedSourceKey.value = initialFeedSource.value?.key ?? null
    return
  }
  if (uri !== previousUri || query !== previousQuery) {
    const internal = uri === previousUri && pendingTargetKey !== null && pendingTargetKey === query
    if (!internal) {
      sourceWriteId += 1
      pendingTargetKey = null
      pendingSourceQuery = true
    }
  }

  if (pendingSourceQuery) {
    if (options.length === 0) {
      requestedSourceKey.value = null
      selectedSourceKey.value = null
      return
    }

    const automaticSource = isAutomaticSource(uri, query)
    const requested = automaticSource ? undefined : findRequestedSource(options, query)
    if (!requested && !automaticSource && isSupplementQuery(query)) {
      if (supplement.value.status === 'idle') void loadSupplement()
      if (supplement.value.status === 'loading') return
    }
    if (requested?.origin) pickedSupplementKeys.add(requested.key)
    if (requested) forgetFailure(requested.key, wasReady === true)
    requestedSourceKey.value = requested?.key ?? null
    resetAttempt(null)
    expireRememberedHealth()
    const preferred = defaultSourceKey.value
    selectedSourceKey.value = requestedSourceKey.value
      ?? (preferred !== null && !failedKeys.value.has(preferred) ? preferred : nextPlayableKey(null))
    setAttemptAnchor(selectedSourceKey.value)
    chainExhausted = selectedSourceKey.value === null
    pendingSourceQuery = false
    if (!automaticSource && query !== undefined && !requested && selectedSourceKey.value !== null) {
      void writeSourceQuery(selectedSourceKey.value, true)
    }
  } else if (chainExhausted) {
    expireRememberedHealth()
    const nextKey = options.find(source =>
      source.origin && (anchorKey.value !== null || source.origin !== 'zlive')
      && !seenKeys.has(source.key) && !failedKeys.value.has(source.key),
    )?.key
    if (nextKey) {
      selectedSourceKey.value = nextKey
      chainExhausted = false
    }
  } else if (!chainExhausted && !options.some((source) => source.key === selectedSourceKey.value)) {
    const nextKey = nextPlayableKey(selectedSourceKey.value)
    selectedSourceKey.value = nextKey
    if (anchorKey.value === null) setAttemptAnchor(nextKey)
    if (nextKey !== null) void writeSourceQuery(nextKey, true)
  }

  // Compare against earlier snapshots before recording the refreshed keys.
  for (const source of options) seenKeys.add(source.key)
}, { immediate: true })
</script>

<template>
  <div class="mx-auto max-w-7xl space-y-(--section-gap) px-4 py-(--page-padding) sm:px-6">
    <StateBlock
      v-if="isStale && detail"
      variant="stale"
      :retrying="retrying"
      :retry-message="retryMessage"
      @retry="handleRetryFeed"
    />

    <!-- Header rendered in every state so loading, error, and empty still expose the page h1 -->
    <div class="space-y-(--stack-gap)">
      <nav aria-label="Breadcrumb" class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <NuxtLink to="/" class="inline-flex min-h-target min-w-target items-center hover:text-fg">Home</NuxtLink>
        <span>/</span>
        <NuxtLink
          v-if="categorySlug"
          :to="`/c/${categorySlug}`"
          class="inline-flex min-h-target min-w-target items-center hover:text-fg"
        >
          {{ categoryLabel }}
        </NuxtLink>
        <span v-if="categorySlug">/</span>
        <span class="truncate text-fg">{{ pageHeading }}</span>
      </nav>

      <div class="space-y-2">
        <h1 ref="pageHeadingElement" tabindex="-1" class="listing-display wrap-anywhere text-2xl text-fg sm:text-3xl">
          {{ pageHeading }}
        </h1>
        <div v-if="detail" class="flex flex-wrap items-center gap-2.5 text-xs text-muted">
          <StatusPill
            v-if="!waitingForScore"
            :starts-at="detail.starts_at || 0"
            :ends-at="detail.ends_at || 0"
            :always-live="detail.always_live"
            :now="scoreboardNow"
            :stale="isStale"
            :match-state="scoreboard?.match?.state"
          />
          <NuxtLink
            v-if="categorySlug"
            :to="`/c/${categorySlug}`"
            class="inline-flex min-h-target min-w-target items-center rounded-control bg-surface-2 px-2.5 py-0.5 font-medium text-fg hover:underline"
          >
            {{ detail.category_name }}
          </NuxtLink>
          <span v-if="detail.tag">· {{ detail.tag }}</span>
          <span v-if="!heroMatchContent" class="listing-numeric">· {{ formatViewersExact(detail.viewers) }} viewers</span>
        </div>
        <div v-if="scoreboard && heroMatchContent" class="rounded-row">
          <span class="sr-only">{{ heroMatchContent.label }}</span>
          <MatchBanner :stream="scoreboard" :now="scoreboardNow" :stale="isStale" scale="hero" :content="heroMatchContent" />
        </div>
        <LiveProgress
          v-else-if="detail && !isStale && !waitingForScore"
          :starts-at="detail.starts_at"
          :ends-at="detail.ends_at"
          :always-live="detail.always_live"
          :now="nowSeconds"
          show-label
        />
        <p v-if="showScoreDelay" class="mt-(--card-gap) text-center text-xs text-muted" data-allow-mismatch>
          Score updates delayed
        </p>
        <div role="status" class="text-sm text-muted">
          <span v-if="waitingForScore">Waiting for a score at this delay.</span>
        </div>
      </div>
    </div>

    <StateBlock
      v-if="streamStatus === 'pending' && !detail"
      variant="skeleton"
      :rows="2"
    />

    <StateBlock
      v-else-if="streamError && !detail"
      variant="error"
      @retry="handleRetryFeed"
    />

    <StateBlock
      v-else-if="!detail"
      variant="empty"
      show-current-events
      message="This event is no longer listed."
    />

    <template v-else>
      <!-- Player frame (iframe) or outbound link block or exhausted-chain fallback -->
      <section
        aria-label="Event player"
        class="rounded-panel bg-surface"
        :class="statsPanelOpen ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_var(--spacing-stats-panel)]' : undefined"
      >
        <div class="min-w-0">
        <p v-if="hasEnded || showEndedNotice" v-show="showEndedNotice" class="w-full px-4 text-metadata text-muted">
          This event has ended.
          <NuxtLink
            v-if="streamResp?.fromSnapshot && streamResp.hasSnapshotReplay"
            :to="`/vods/${encodeURIComponent(uriName)}`"
            :class="replayLinkClass"
          >Watch the replay</NuxtLink>
          <ClientOnly
            v-else-if="hasEnded && !streamResp?.fromSnapshot && validFeedPath('vods', uriName)"
          >
            <ReplayLink />
            <template #fallback>{{ replayFallback }}</template>
          </ClientOnly>
          <template v-else>{{ replayFallback }}</template>
        </p>
        <div
          v-if="currentSource && currentSource.kind === 'link'"
          class="relative aspect-video w-full overflow-hidden rounded-card bg-surface"
        >
          <img
            v-if="detail.poster && !posterError"
            :src="detail.poster"
            :alt="detail.name"
            width="1280"
            height="720"
            loading="lazy"
            decoding="async"
            class="h-full w-full object-cover"
            :class="posterLoaded ? 'opacity-100' : 'opacity-0'"
            @load="posterLoaded = true"
            @error="posterError = true"
          >
          <div class="absolute inset-0 grid place-items-center p-3">
            <div class="flex max-w-full flex-col items-center gap-2 rounded-card bg-surface p-3 text-center">
              <p class="text-metadata font-medium text-fg">
                External player source
              </p>
              <a
                :href="currentSource.url"
                target="_blank"
                rel="noopener noreferrer"
                :aria-label="announceAd ? 'Open at source. Standard activation may open the source in this tab and an advertiser in a new tab' : undefined"
                class="inline-flex items-center min-h-target gap-2 rounded-control bg-accent px-4 py-2 wrap-anywhere text-sm font-semibold text-accent-fg hover:underline"
                @click="handlePrimaryPlay"
              >
                <span>Open at source</span>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  class="size-4 shrink-0"
                >
                  <path d="M7 17 17 7M7 7h10v10" />
                </svg>
              </a>
            </div>
          </div>
        </div>

        <div
          v-else-if="currentSource"
          ref="playerWrapper"
          class="[&:fullscreen>*]:h-full"
        >
          <PlayerFrame
            :key="`${retryGeneration}:${currentSource.origin === 'zlive'}:${currentSource.key}`"
            :src="mounted && !rememberedFailures.includes(currentSource.key) ? currentSource.url : undefined"
            :poster="detail.poster"
            :lazy="currentSource.origin === 'zlive'"
            :title="`${detail.name} — ${currentSource.label}`"
            :sandbox="shieldEnabled ? playerShieldSandbox : undefined"
            @error="handleFrameError"
          />
          <noscript v-once data-allow-mismatch="children">
            <iframe
              v-if="renderNoscriptPlayer"
              :src="currentSource.url"
              :title="`${detail.name} — ${currentSource.label}`"
              allow="autoplay; fullscreen; picture-in-picture"
              allowfullscreen
              class="aspect-video w-full rounded-card bg-surface"
            />
          </noscript>
        </div>

        <div
          v-else
          role="alert"
          class="flex aspect-video w-full flex-col items-center justify-center gap-4 rounded-card bg-surface p-6 text-center"
        >
          <div class="max-w-md space-y-1.5">
            <p class="text-base font-semibold text-fg">
              No working source available
            </p>
            <p class="text-sm text-muted">
              The available players did not load. Choose another source if one is listed, or try again.
            </p>
          </div>
          <div class="flex flex-wrap items-center justify-center gap-3">
            <a
              v-if="firstRemainingLink"
              :href="firstRemainingLink.url"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center min-h-target gap-2 rounded-control bg-accent px-4 py-2 wrap-anywhere text-sm font-semibold text-accent-fg hover:underline"
            >
              <span>Open at source · {{ firstRemainingLink.label }}</span>
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                class="size-4 shrink-0"
              >
                <path d="M7 17 17 7M7 7h10v10" />
              </svg>
            </a>
            <button
              type="button"
              class="min-h-target rounded-control px-4 text-sm font-semibold hover:underline"
              :class="firstRemainingLink ? 'border border-control-surface text-fg' : 'bg-accent text-accent-fg'"
              @click="handleRetryChain"
            >
              Retry sources
            </button>
          </div>
        </div>
        <div v-if="sources.length || currentSource?.kind === 'iframe'">
          <SourceSelect
            v-model="activeSourceKey"
            :sources="sources"
            :click-under="announceAd"
            :failed-keys="rememberedFailures"
            :noscript-source-key="initialFeedSource?.key"
            @source-click="(event, key) => handleAdvertiserClick(event, 'source', key === activeSourceKey)"
          />
          <div v-if="shieldIdentity !== null || currentSource?.kind === 'iframe' || statsFixture" class="flex flex-wrap items-center gap-2 border-t border-border px-4 py-(--player-tools-padding) [@media(scripting:none)]:hidden">
            <button
              v-if="shieldIdentity !== null"
              type="button"
              :aria-pressed="shieldEnabled"
              aria-describedby="player-shield-description"
              class="inline-flex min-h-target min-w-target items-center gap-2 rounded-control border px-3 text-metadata font-medium text-fg hover:border-control hover:bg-surface-2"
              :class="shieldEnabled ? 'border-control bg-surface-2 underline underline-offset-4' : 'border-control-surface'"
              @click="toggleCurrentShield"
            >
              <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                <path d="M12 22s7-3 7-10V5l-7-3-7 3v7c0 7 7 10 7 10Z" />
              </svg>
              Shield
            </button>
            <template v-if="currentSource?.kind === 'iframe'">
              <button
                type="button"
                aria-label="Fullscreen"
                title="Fullscreen"
                :class="[playerControlClass, 'border-control-surface text-fg']"
                @click="enterFullscreen"
              >
                <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6" />
                </svg>
              </button>
              <button
                type="button"
                aria-label="Player help"
                :aria-pressed="playerHelpOpen"
                title="Not playing?"
                :class="[playerControlClass, playerHelpOpen ? 'border-control bg-surface-2 text-fg' : 'border-control-surface text-fg']"
                @click="playerHelpOpen = !playerHelpOpen"
                class="px-3"
              >
                Player help
              </button>
            </template>
            <button
              v-if="statsFixture"
              ref="statsToggle"
              type="button"
              aria-controls="game-stats-panel"
              :aria-expanded="statsPanelOpen"
              class="inline-flex min-h-target min-w-target items-center gap-2 rounded-control border px-3 text-metadata font-medium text-fg hover:border-control hover:bg-surface-2"
              :class="statsPanelOpen ? 'border-control bg-surface-2' : 'border-control-surface'"
              data-stats-toggle
              @click="statsOpen = !statsOpen"
            >
              <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <path d="M4 20V10m6 10V4m6 16v-7m4 7H2" />
              </svg>
              Stats
            </button>
            <p v-if="shieldIdentity !== null" id="player-shield-description" class="basis-full text-xs text-muted">
              Shield reloads this player to block popups and page redirects.
            </p>
            <p v-if="playerHelpOpen && currentSource?.kind === 'iframe'" class="basis-full text-xs text-muted">
              If the picture stays black, reload the frame or open it in a new tab.
              <button
                type="button"
                class="inline-flex items-center text-fg underline min-h-target hover:decoration-muted"
                @click="handleReloadPlayer"
              >
                Reload player
              </button>
              <a
                :href="currentSource.url"
                target="_blank"
                rel="noreferrer"
                class="inline-flex items-center text-fg underline min-h-target hover:decoration-muted"
              >
                Open in new tab
              </a>
            </p>
          </div>
        </div>
        <div v-if="showScoreTiming" class="space-y-2 border-t border-border px-4 py-(--player-tools-padding)">
          <div class="flex flex-wrap items-center gap-2">
            <label for="score-timing" class="text-metadata font-medium text-muted">Score timing</label>
            <select
              id="score-timing"
              v-model="scoreOffset"
              :aria-describedby="scoreOffset ? 'score-timing-help' : undefined"
              class="h-target min-w-0 max-w-full rounded-control border border-control bg-surface-2 px-3 text-sm text-fg"
            >
              <option :value="0">Live</option>
              <option :value="30">30 seconds behind</option>
              <option :value="60">1 minute behind</option>
              <option :value="120">2 minutes behind</option>
              <option :value="300">5 minutes behind</option>
            </select>
          </div>
          <p v-if="scoreOffset" id="score-timing-help" class="text-xs text-muted">
            This delay is an estimate. Buffering can change the gap.
          </p>
        </div>
        </div>
        <div
          v-if="statsPanelOpen"
          class="border-t border-border lg:relative lg:border-t-0 lg:border-l"
        >
          <GameStatsPanel
            class="lg:absolute lg:inset-0 lg:overflow-y-auto lg:overscroll-contain lg:focus-visible:outline-offset-(--focus-ring-inset)"
            :tabindex="statsScrollable ? 0 : undefined"
            :status="gameStats.status.value"
            :view="gameStats.view.value"
            :delayed="gameStats.delayed.value"
            :now="gameStats.now.value"
            @close="closeStats"
          />
        </div>
      </section>

      <AdSlot format="leaderboard" placement="event-banner" />

      <!-- Related streams in same category -->
      <section class="space-y-(--related-heading-gap)">
        <GroupHeader :title="`Related in ${detail.category_name}`">
          <NuxtLink
            v-if="categorySlug"
            :to="`/c/${categorySlug}`"
            class="inline-flex min-h-11 items-center text-xs font-medium text-muted hover:underline"
          >
            More {{ detail.category_name }} →
          </NuxtLink>
        </GroupHeader>

        <div
          v-if="relatedStreams.length > 0"
          class="row-grid"
        >
          <StreamCard
            v-for="stream in relatedStreams"
            :key="stream.id"
            :stream="stream"
            :now="nowSeconds"
            :captured-at="listCapture"
            :stale="isStale"
          />
        </div>
        <StateBlock
          v-else
          variant="empty"
          :message="`No other ${detail.category_name} events are listed right now.`"
        />
      </section>
    </template>
  </div>
</template>
