<script setup lang="ts">
import type { LiveGameStatsStatus, LiveGameStatsView } from '~/composables/useLiveGameStats'
import { statLeader, type GameStatsTeam, type GameStatsTotals, type LeaderStat, type StatValue } from '~/utils/liveGameStatsWire'

const props = defineProps<{
  status: LiveGameStatsStatus
  view?: LiveGameStatsView
  delayed: boolean
  now: number
}>()

const emit = defineEmits<{ close: [] }>()

const sides = ['away', 'home'] as const
const leaderStats: { key: LeaderStat; label: string; short: string }[] = [
  { key: 'points', label: 'Points', short: 'PTS' },
  { key: 'rebounds', label: 'Rebounds', short: 'REB' },
  { key: 'assists', label: 'Assists', short: 'AST' },
]
const playerColumns = [
  { key: 'minutes', short: 'MIN', label: 'Minutes' },
  { key: 'points', short: 'PTS', label: 'Points' },
  { key: 'rebounds', short: 'REB', label: 'Rebounds' },
  { key: 'assists', short: 'AST', label: 'Assists' },
] as const

type TeamRow = { label: string; value: (totals: GameStatsTotals) => string }

function shooting(made: StatValue, attempted: StatValue) {
  if (made === null || attempted === null) return '—'
  const percent = attempted > 0 ? ` (${Math.round((made / attempted) * 100)}%)` : ''
  return `${made}-${attempted}${percent}`
}
function plain(value: StatValue) {
  return value === null ? '—' : String(value)
}
const teamRows: TeamRow[] = [
  { label: 'Field goals', value: totals => shooting(totals.fieldGoalsMade, totals.fieldGoalsAttempted) },
  { label: '3-pointers', value: totals => shooting(totals.threePointersMade, totals.threePointersAttempted) },
  { label: 'Free throws', value: totals => shooting(totals.freeThrowsMade, totals.freeThrowsAttempted) },
  { label: 'Rebounds', value: totals => plain(totals.rebounds) },
  { label: 'Offensive rebounds', value: totals => plain(totals.offensiveRebounds) },
  { label: 'Assists', value: totals => plain(totals.assists) },
  { label: 'Turnovers', value: totals => plain(totals.turnovers) },
]

const snapshot = computed(() => props.view?.snapshot)
const isFinal = computed(() => snapshot.value?.state === 'post')

const updatedText = computed(() => {
  const value = snapshot.value
  if (!value || !props.now) return ''
  const minutes = Math.max(0, Math.floor((props.now - value.observedAt) / 60_000))
  return minutes < 1 ? 'Updated just now' : `Updated ${minutes} min ago`
})

// Only state changes are announced. Numbers and the age line stay out of the live region.
const statusMessage = computed(() => {
  switch (props.status) {
    case 'paused': return 'Stats are paused while score timing is delayed. Set score timing to Live to see current stats.'
    case 'loading': return 'Loading stats.'
    case 'unavailable': return 'Stats are not available for this game right now. We will keep checking while this panel is open.'
    case 'ready':
      if (isFinal.value) return 'Final stats.'
      return props.delayed ? 'Stats updates are delayed. Showing the last stats received.' : ''
    default: return ''
  }
})

function team(side: 'away' | 'home'): GameStatsTeam | undefined {
  return snapshot.value?.[side]
}

function leaderText(side: 'away' | 'home', key: LeaderStat) {
  const value = team(side)
  const leader = value && statLeader(value, key)
  return leader ? { name: leader.name, value: leader[key] } : undefined
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.stopPropagation()
  emit('close')
}
</script>

<template>
  <section
    id="game-stats-panel"
    aria-labelledby="game-stats-title"
    class="flex flex-col gap-(--stack-gap) p-4 text-sm text-fg"
    @keydown="onKeydown"
  >
    <header class="flex items-start gap-2">
      <div class="min-w-0 flex-1">
        <h2 id="game-stats-title" class="text-base font-semibold">Game stats</h2>
        <p v-if="snapshot" class="text-metadata text-muted" data-allow-mismatch>
          <span class="listing-numeric">{{ snapshot.clock }}</span>
          <template v-if="!isFinal"> · {{ updatedText }}</template>
        </p>
      </div>
      <button
        type="button"
        class="inline-flex min-h-target min-w-target shrink-0 items-center justify-center rounded-control border border-control-surface px-3 text-metadata font-medium hover:border-control hover:bg-surface-2"
        @click="emit('close')"
      >
        Close<span class="sr-only"> game stats</span>
      </button>
    </header>

    <p role="status" class="text-metadata text-muted empty:hidden" data-stats-status>{{ statusMessage }}</p>

    <div v-if="status === 'loading'" aria-hidden="true" class="space-y-2">
      <div v-for="row in 4" :key="row" class="h-6 rounded-plate bg-surface-2" />
    </div>

    <template v-if="status === 'ready' && view && snapshot">
      <section aria-labelledby="game-stats-leaders" class="space-y-2">
        <h3 id="game-stats-leaders" class="text-metadata font-semibold uppercase text-muted">Leaders</h3>
        <table class="w-full table-fixed border-collapse text-left">
          <caption class="sr-only">Team leaders, {{ snapshot.away.name }} and {{ snapshot.home.name }}</caption>
          <thead>
            <tr class="border-b border-border text-metadata text-muted">
              <th scope="col" class="w-12 py-1 font-medium"><span class="sr-only">Stat</span></th>
              <th v-for="side in sides" :key="side" scope="col" class="py-1 font-medium">
                <abbr :title="snapshot[side].name" class="no-underline">{{ snapshot[side].abbreviation }}</abbr>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="stat in leaderStats" :key="stat.key" class="border-b border-border last:border-0">
              <th scope="row" class="py-2 text-metadata font-medium text-muted">
                <abbr :title="stat.label" class="no-underline">{{ stat.short }}</abbr>
              </th>
              <td v-for="side in sides" :key="side" class="py-2 pr-2 align-top">
                <template v-if="leaderText(side, stat.key)">
                  <span class="listing-numeric block text-base font-semibold">{{ leaderText(side, stat.key)!.value }}</span>
                  <span class="block truncate text-metadata text-muted">{{ leaderText(side, stat.key)!.name }}</span>
                </template>
                <span v-else class="text-muted"><span aria-hidden="true">—</span><span class="sr-only">No leader yet</span></span>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section aria-labelledby="game-stats-players" class="space-y-3">
        <h3 id="game-stats-players" class="text-metadata font-semibold uppercase text-muted">Players</h3>
        <table
          v-for="side in sides"
          :key="side"
          class="w-full border-collapse text-left"
          :data-stats-team="side"
        >
          <caption class="pb-1 text-left text-metadata font-semibold text-fg">{{ snapshot[side].name }}</caption>
          <thead>
            <tr class="border-b border-border text-metadata text-muted">
              <th scope="col" class="py-1 font-medium">Player</th>
              <th v-for="column in playerColumns" :key="column.key" scope="col" class="w-10 py-1 text-right font-medium">
                <abbr :title="column.label" class="no-underline">{{ column.short }}</abbr>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!view[side].length">
              <td :colspan="playerColumns.length + 1" class="py-2 text-metadata text-muted">No player stats yet.</td>
            </tr>
            <tr
              v-for="player in view[side]"
              :key="player.id"
              class="border-b border-border last:border-0"
              :data-player-id="player.id"
            >
              <th scope="row" class="max-w-0 truncate py-1.5 pr-2 font-normal">
                {{ player.name }}<span v-if="player.position" class="ml-1 text-metadata text-muted">{{ player.position }}</span>
              </th>
              <td v-if="player.dnp" :colspan="playerColumns.length" class="py-1.5 text-right text-metadata text-muted">
                <abbr title="Did not play" class="no-underline">DNP</abbr>
              </td>
              <template v-else>
                <td v-for="column in playerColumns" :key="column.key" class="listing-numeric py-1.5 text-right">
                  <template v-if="player[column.key] !== null">{{ player[column.key] }}</template>
                  <span v-else class="text-muted"><span aria-hidden="true">—</span><span class="sr-only">No data</span></span>
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </section>

      <section aria-labelledby="game-stats-team" class="space-y-2">
        <h3 id="game-stats-team" class="text-metadata font-semibold uppercase text-muted">Team stats</h3>
        <table class="w-full border-collapse text-left">
          <caption class="sr-only">Team stats, {{ snapshot.away.name }} and {{ snapshot.home.name }}</caption>
          <thead>
            <tr class="border-b border-border text-metadata text-muted">
              <th scope="col" class="py-1 font-medium"><span class="sr-only">Stat</span></th>
              <th v-for="side in sides" :key="side" scope="col" class="py-1 text-right font-medium">
                <abbr :title="snapshot[side].name" class="no-underline">{{ snapshot[side].abbreviation }}</abbr>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in teamRows" :key="row.label" class="border-b border-border last:border-0">
              <th scope="row" class="py-1.5 pr-2 font-normal text-muted">{{ row.label }}</th>
              <td v-for="side in sides" :key="side" class="listing-numeric whitespace-nowrap py-1.5 pl-2 text-right">
                {{ row.value(team(side)!.totals) }}
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </section>
</template>
