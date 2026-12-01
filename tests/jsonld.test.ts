import assert from 'node:assert/strict'
import test from 'node:test'
import type { FeedStreamItem } from '../app/composables/useFeed.ts'
import { sportsEventLd } from '../server/utils/jsonld.ts'

const event = (name: string) => ({
  name, starts_at: 1764000000, ends_at: 1764003600, category_name: 'Football',
} as FeedStreamItem)

test('an away-first fixture name maps to away then home, and names both sides', () => {
  for (const name of ['Away FC @ Home FC', 'Away FC vs Home FC', 'Away FC vs. Home FC', 'Away FC v Home FC', 'Away FC v. Home FC', 'Away FC at Home FC']) {
    const ld = sportsEventLd(event(name), 'https://kwip.fyi/live/football/x')
    assert.deepEqual(ld.competitor.map(team => team.name), ['Away FC', 'Home FC'], name)
    assert.equal(ld.awayTeam?.name, 'Away FC', name)
    assert.equal(ld.homeTeam?.name, 'Home FC', name)
  }
})

test('a name with no match-up carries no competitors and no sides', () => {
  const ld = sportsEventLd(event('Some 24/7 channel'), 'https://kwip.fyi/live/x')
  assert.deepEqual(ld.competitor, [])
  assert.equal(ld.awayTeam, undefined)
  assert.equal(ld.homeTeam, undefined)
})
