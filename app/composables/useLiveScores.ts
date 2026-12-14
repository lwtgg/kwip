import { onScopeDispose, shallowRef, watch, type Ref } from 'vue'
import type { NuxtApp } from '#app'
import { validateScores, type ScorePayload } from '../utils/liveScoreWire.ts'
import {
  newestScorePayload, scorePollClosesAt, selectScores, type ScoreFixture, type ScoreSelections,
} from '../utils/liveScoreOverlay.ts'

const apps = new WeakMap<NuxtApp, ReturnType<typeof createPoller>>()
const emptySelections: ScoreSelections = new Map()
const POLL_MS = 30_000

function createPoller() {
  const selected = shallowRef<ScoreSelections>(emptySelections)
  const consumers = new Map<Ref<ScoreFixture[]>, ScoreFixture[]>()
  let latest: ScorePayload | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: AbortController | undefined
  let nextPoll = 0

  function schedule() {
    clearTimeout(timer)
    if (!consumers.size) return
    const now = Date.now()
    const fixtures = new Map<string, ScoreFixture>()
    for (const items of consumers.values()) {
      for (const fixture of items) {
        const previous = fixtures.get(fixture.path)
        if (!previous || (fixture.snapshotAt ?? 0) >= (previous.snapshotAt ?? 0)) fixtures.set(fixture.path, fixture)
      }
    }
    const next = selectScores(fixtures.values(), selected.value, document.hidden ? undefined : latest, now)
    if (next.size !== selected.value.size || [...next].some(([key, value]) => selected.value.get(key) !== value)) {
      selected.value = next
    }
    if (document.hidden) return

    let active = false
    let boundary = Infinity
    for (const fixture of fixtures.values()) {
      if (fixture.closesAt <= now) continue
      const closesAt = scorePollClosesAt(fixture, next)
      if (fixture.opensAt > now && fixture.opensAt < closesAt) boundary = Math.min(boundary, fixture.opensAt)
      if (fixture.opensAt <= now && closesAt > now) {
        active = true
        boundary = Math.min(boundary, closesAt)
      }
      if (next.has(fixture.path)) boundary = Math.min(boundary, fixture.closesAt)
    }
    if (!active) nextPoll = 0
    if (active && !pending) {
      if (now >= nextPoll) {
        void poll(now)
        return
      }
      boundary = Math.min(boundary, nextPoll)
    }
    if (Number.isFinite(boundary)) timer = setTimeout(schedule, Math.min(boundary - now, 2_147_483_647))
  }

  async function poll(now: number) {
    const controller = new AbortController()
    pending = controller
    nextPoll = now + POLL_MS + (Math.random() - 0.5) * 6000
    const timeout = setTimeout(() => controller.abort(), 3000)
    try {
      const value = await $fetch<unknown>('/api/scores', { signal: controller.signal, retry: 0, cache: 'no-store' })
      if (!controller.signal.aborted) {
        latest = newestScorePayload(latest, validateScores(value, Date.now()))
      }
    } catch {
      // The selected score remains visible until another observation wins or its fixture leaves.
    } finally {
      clearTimeout(timeout)
      pending = undefined
      schedule()
    }
  }

  function onVisibility() {
    nextPoll = 0
    if (document.hidden) pending?.abort()
    schedule()
  }

  return {
    selected,
    subscribe(fixtures: Ref<ScoreFixture[]>) {
      if (!consumers.size) document.addEventListener('visibilitychange', onVisibility)
      const stop = watch(fixtures, items => {
        consumers.set(fixtures, items)
        schedule()
      }, { immediate: true })
      return () => {
        stop()
        consumers.delete(fixtures)
        if (!consumers.size) {
          document.removeEventListener('visibilitychange', onVisibility)
          pending?.abort()
          nextPoll = 0
          selected.value = emptySelections
        }
        schedule()
      }
    },
  }
}

export function useLiveScores(fixtures: Ref<ScoreFixture[]>) {
  const app = useNuxtApp()
  let poller = apps.get(app)
  if (!poller) {
    poller = createPoller()
    apps.set(app, poller)
  }
  const current = poller
  const ready = shallowRef(false)
  let unsubscribe: (() => void) | undefined
  let disposed = false
  onNuxtReady(() => {
    if (disposed) return
    unsubscribe = current.subscribe(fixtures)
    ready.value = true
  })
  onScopeDispose(() => {
    disposed = true
    unsubscribe?.()
  })
  return computed(() => ready.value ? current.selected.value : emptySelections)
}
