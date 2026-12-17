# Live game stats: wire schema and read contract

Status: the browser side is built and turned off by default (`runtimeConfig.public.liveGameStats`, env `NUXT_PUBLIC_LIVE_GAME_STATS`). There is no route, collector or provider in this repo yet. That work is the data lane's. The browser test answers every request with synthetic data, and no deployable fixture contains stats.

The source of truth is `app/utils/liveGameStatsWire.ts`. If this page and that file disagree, the file is right.

## Read route

```
GET /api/game-stats/<listing uri segments>
```

- The path is the listing's `uri_name` with each segment passed through `encodeURIComponent`, built by `gameStatsUrl('streams/<uri>')`. For example, `streams/basketball/hou-mia` is requested as `/api/game-stats/basketball/hou-mia`.
- No query string. The request sends `cache: 'no-store'` and `accept: application/json`. Under rule 11 the route must stay uncached, and the existing `/api/**` route rule already sends `no-store`.
- `200` carries one `GameStatsSnapshot`, with a body of at most **32 KiB (32,768 UTF-8 bytes)**. The client rejects a larger body without parsing it.
- Any other status means there is no data. The client treats it the same way as a failed read.
- The route must serve only the stored, normalized snapshot for that listing path. It must not fan out to the provider and must never return the provider's raw payload.

## Schema 1

```ts
interface GameStatsSnapshot {
  schema: 1
  path: string            // 'streams/<uri>', must equal feedDetailPath('streams', uri)
  id: number              // listing id from the feed, positive safe integer
  startsAt: number        // kickoff, Unix seconds, equal to the feed's starts_at
  ref: string             // trusted score ref from the feed, validScoreRef() and 'espn:nba:' prefix
  providerGameId: string  // /^[\w-]{1,64}$/
  observedAt: number      // provider receipt, Unix ms, positive integer
  state: 'pre' | 'in' | 'post'
  period: number | null   // 1–10 (5+ overtime), null before tip-off
  clock: string           // display text, 1–24 chars, no control or bidi characters
  away: GameStatsTeam
  home: GameStatsTeam
}
interface GameStatsTeam {
  id: string              // /^[\w-]{1,64}$/, away.id !== home.id
  name: string            // 1–60 chars
  abbreviation: string    // 1–5 chars
  totals: {
    points, fieldGoalsMade, fieldGoalsAttempted, threePointersMade, threePointersAttempted,
    freeThrowsMade, freeThrowsAttempted, rebounds, offensiveRebounds, assists, turnovers:
      number | null       // integer 0–999; made <= attempted and offensive <= total when both are known
  }
  players: GameStatsPlayer[]  // 0–20 rows per team
}
interface GameStatsPlayer {
  id: string              // /^[\w-]{1,64}$/, unique across both teams
  name: string            // 1–60 chars
  position: string | null // 1–4 chars
  starter: boolean
  dnp: boolean            // when true, minutes, points, rebounds and assists must all be null
  minutes: number | null  // integer 0–99
  points: number | null   // integer 0–199
  rebounds: number | null // integer 0–99
  assists: number | null  // integer 0–99
}
```

Every key is required. Write `null` for a stat that is not known. Do not leave it out, and do not write `0`, because the panel shows null as "—" and `0` as zero. The client keeps only the fields listed above, so any extra field is dropped.

## Client acceptance rules

The snapshot is rejected whole, and the last trusted one stays on screen, when any of the following happens:

- the body is over 32 KiB or is not JSON
- any field fails the types and bounds above
- `path`, `id`, `startsAt` or `ref` differs from the page's fixture. The fixture is the listing's own path, its id, its `starts_at`, and the feed's `match.ref` (or the score overlay's fixture ref). There is no global score timestamp, and a snapshot of another game is never displayed.
- `observedAt` is more than 10 s ahead of the browser clock, or more than 6 h before kickoff

For the same fixture and `providerGameId`, a snapshot with an older `observedAt` than the one shown is ignored. An equal or newer one replaces it.

## Browser behaviour that the data lane can rely on

- There are no requests while the flag is off, on non-NBA pages, on pages without a trusted `espn:nba:` ref, or before the viewer opens Stats.
- The browser fetches once when the panel opens, then every 45 s while the panel is open, the tab is visible and score timing is Live.
- A hidden tab skips its beats and refreshes once when it becomes visible again. Closing the panel, navigating to another game, or choosing a score delay cancels the in-flight request and stops polling. A response to a cancelled request is discarded.
- Polling stops after a `post` snapshot is accepted and resumes only when the panel is opened again.
- The panel shows "delayed" once `observedAt` is at least 3 minutes old and the game is not `post`. The collector must therefore never move `observedAt` forward without a new provider receipt.
- Each open panel adds one request every 45 s. A viewer with the panel open all game, about 2.5 h, makes about 200 requests.

## Left for the data lane

- `server/routes/api/game-stats/[...uri].get.ts` (or a Nitro handler entry like `/api/scores`), behind its own server flag, with a `404` and `no-store` when off.
- The collector, its R2 prefix, provider selection, request budget and backoff, as set out in plan Task 2.
- Contract tests that send real normalized provider samples through `validateGameStatsSnapshot`.
