<script setup lang="ts">
import { canonicalPath } from '~~/shared/utils/canonical-path'

const error = useError()
const route = useRoute()
const { canonicalHost } = useRuntimeConfig().public
const isNotFound = computed(() => error.value?.statusCode === 404)
const title = computed(() => isNotFound.value ? 'Page not found' : 'Something went wrong')

const canonicalUrl = computed(() => `https://${canonicalHost}${canonicalPath(route.path)}`)
useSeoMeta({ title, robots: 'noindex', ogUrl: canonicalUrl })

// Rule 13 still applies: the canonical host, even on a dead URL.
useHead({ link: [{ rel: 'canonical', href: canonicalUrl }] })

function retry() {
  return clearError({ redirect: '/' })
}
</script>

<template>
  <NuxtLayout name="default">
    <main id="main" class="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <h1 class="mb-4 text-2xl font-semibold">{{ title }}</h1>
      <StateBlock
        class="[&_button]:min-h-11"
        :variant="isNotFound ? 'not-found' : 'error'"
        @retry="retry"
      />
    </main>
  </NuxtLayout>
</template>
