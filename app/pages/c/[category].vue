<script setup lang="ts">
import { useStreams, type FeedStreamItem } from '~/composables/useFeed'
import { slugifyCategory } from '~/utils/supplementMatch'

type FilterMode = 'all' | 'live' | 'upcoming'

const route = useRoute()
const { siteName } = useRuntimeConfig().public
const feed = useStreams()
const { data, status, error, refresh } = feed

const freshAt = ref<number | null>(null)
const receivedAt = ref<number | null>(null)
watch(data, (next) => {
  if (!next) return

  const arrivedAt = Math.floor(Date.now() / 1000)
  receivedAt.value ??= arrivedAt
  if (!next.fromCache) {
    freshAt.value = arrivedAt
  }
}, { immediate: true, flush: 'sync' })

const listCapture = computed(() => data.value?.capturedAt ?? data.value?.timestamp)
const { isStale, nowSeconds, retry, retrying, retryMessage } = useFeedFreshness(
  () => data.value?.timestamp,
  freshAt,
  receivedAt,
  () => data.value?.listsVerifiedAt,
)

function handleRefresh() {
  return retry(refresh, () => [data.value])
}

const categorySlug = computed(() => String(route.params.category || ''))

const activeFilter = computed<FilterMode>(() => {
  const raw = Array.isArray(route.query.filter) ? route.query.filter[0] : route.query.filter
  if (raw === 'live' || raw === 'upcoming') return raw
  return 'all'
})

const matchedCategory = computed(() =>
  (data.value?.streams ?? []).find((cat) => slugifyCategory(cat.category) === categorySlug.value) ??
  null,
)

const categoryTitle = computed(() => {
  if (matchedCategory.value) return matchedCategory.value.category
  const slug = categorySlug.value
  return slug ? slug.charAt(0).toUpperCase() + slug.slice(1).replace(/-/g, ' ') : 'Category'
})

const categoryStreams = computed<FeedStreamItem[]>(() => {
  const cat = matchedCategory.value
  if (!cat) return []
  return cat.streams.map((s) => ({
    ...s,
    always_live: s.always_live ?? cat.always_live,
    category_name: s.category_name || cat.category,
  }))
})

function isStreamLive(s: FeedStreamItem): boolean {
  if (s.always_live === 1) return true
  return s.starts_at <= nowSeconds.value && s.ends_at > nowSeconds.value
}

function isStreamUpcoming(s: FeedStreamItem): boolean {
  if (s.always_live === 1) return false
  return s.starts_at > nowSeconds.value
}

const filteredStreams = computed(() => {
  if (activeFilter.value === 'live') {
    return categoryStreams.value.filter(isStreamLive)
  }
  if (activeFilter.value === 'upcoming') {
    return categoryStreams.value.filter(isStreamUpcoming)
  }
  return categoryStreams.value
})

const filterOptions: { value: FilterMode; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'upcoming', label: 'Upcoming' },
]

const seoDescription = computed(
  () => `Live and upcoming ${categoryTitle.value} events in the ${siteName} directory.`,
)

useSeoMeta({
  title: () => `${categoryTitle.value} Events`,
  description: seoDescription,
  ogTitle: () => `${categoryTitle.value} Events · ${siteName}`,
  ogImageAlt: () => `${categoryTitle.value} Events`,
  ogDescription: seoDescription,
})
await feed
if (data.value && !matchedCategory.value) {
  throw createError({ statusCode: 404, fatal: true })
}
</script>

<template>
  <div class="mx-auto max-w-7xl space-y-(--category-section-gap) px-4 py-(--page-padding) sm:px-6">
    <div class="flex flex-col justify-between gap-x-4 gap-y-(--stack-gap) sm:flex-row sm:items-center">
      <div class="space-y-1">
        <nav aria-label="Breadcrumb" class="text-xs text-muted">
          <NuxtLink to="/" class="inline-flex min-h-target min-w-target items-center hover:text-fg">Home</NuxtLink>
          <span class="mx-1.5">/</span>
          <span class="text-fg">{{ categoryTitle }}</span>
        </nav>
        <h1 class="listing-display text-2xl text-fg sm:text-3xl">
          {{ categoryTitle }}
        </h1>
      </div>

      <nav aria-label="Event status filter" class="inline-flex max-w-full flex-wrap items-center gap-1 border-b border-border">
        <NuxtLink
          v-for="opt in filterOptions"
          :key="opt.value"
          :to="{ path: route.path, query: opt.value === 'all' ? {} : { filter: opt.value } }"
          :aria-current="activeFilter === opt.value ? 'page' : undefined"
          class="inline-flex min-h-target min-w-target items-center justify-center rounded-control px-3 py-1.5 text-xs font-medium"
          :class="
            activeFilter === opt.value
              ? 'bg-surface-2 text-fg underline underline-offset-4'
              : 'text-muted hover:text-fg'
          "
        >
          {{ opt.label }}
        </NuxtLink>
      </nav>
    </div>

    <StateBlock
      v-if="status === 'pending' && !data"
      variant="skeleton"
      :rows="4"
    />

    <StateBlock
      v-else-if="error && !data"
      variant="error"
      @retry="handleRefresh"
    />

    <template v-else>
      <StateBlock
        v-if="isStale"
        variant="stale"
        :retrying="retrying"
        :retry-message="retryMessage"
        @retry="handleRefresh"
      />

      <StateBlock
        v-if="filteredStreams.length === 0"
        variant="empty"
        show-current-events
        :message="
          activeFilter === 'all'
            ? `No ${categoryTitle} events are listed right now.`
            : `No ${activeFilter} ${categoryTitle} events right now.`
        "
      />

      <div v-else class="row-grid">
        <StreamCard
          v-for="stream in filteredStreams"
          :key="stream.id"
          :stream="stream"
          heading-level="h2"
          :now="nowSeconds"
          :captured-at="listCapture"
          :stale="isStale"
        />
      </div>
    </template>
  </div>
</template>
