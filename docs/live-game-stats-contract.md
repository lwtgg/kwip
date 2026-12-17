# Live game stats: wire schema and read contract

Status: the Stats panel and GET route share the opt-in flag `runtimeConfig.public.liveGameStats` (`NUXT_PUBLIC_LIVE_GAME_STATS`), which defaults to off. A hand-authored SportsDataIO batch exercises the adapter, normalized R2 object, route and panel in local preview. An authorized live sample and a preview collector are separate work.

The source of truth is `app/utils/liveGameStatsWire.ts`. If this page and that file disagree, the file is right.

## Read route

```
GET /api/game-stats/<listing uri segments>
```

- The path is the listing's `uri_name` with each segment passed through `encodeURIComponent`, built by `gameStatsUrl('streams/<uri>')`. For example, `streams/basketball/hou-mia` is requested as `/api/game-stats/basketball/hou-mia`.
- No query string. The request sends `cache: 'no-store'` and `accept: application/json`. Under rule 11 the route must stay uncached, and the existing `/api/**` route rule already sends `no-store`.
- `200` carries one `GameStatsSnapshot`, with a body of at most **32 KiB (32,768 UTF-8 bytes)**. The client rejects a larger body without parsing it.
- Disabled, invalid, missing, stale or unreadable data returns the same no-store `404`. In-progress and pregame receipts expire after 15 minutes. Final snapshots remain readable while the reader can establish the same fixture identity and the receipt passes schema validation.
- The route reads the current validated packed listing and its matching detail. It takes the trusted NBA ref from that detail. When the ref is absent and live scores are enabled on the generation feed, it uses the same score selection and fixture window as the UI for any validated, fresh overlay entry. It revalidates the stored stats for the exact tuple before serving.

### Binding and object key

- Set `NUXT_GAME_STATS_BINDING` to the runtime name of the private stats R2 binding. It defaults to `GAME_STATS`. Local preview binds it to the simulated `kwip-test-stats` bucket. The existing feed binding supplies listing and score identity.
- Store one normalized JSON object at `stats/v1/nba/by-fixture/<sha256>.json`. The digest is lowercase hex SHA-256 of the UTF-8 encoding of `JSON.stringify([path, id, startsAt, ref])`. Each identity change yields a different key.
- The stats reader performs one bounded GET with a one-second deadline covering the R2 lookup and body. Invalid UTF-8, truncated and oversized bodies fail before wire validation.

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
  period: number | null   // 1–10 (5+ overtime), null when the period number is unknown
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

For the same fixture, a snapshot with an older `observedAt` than the one shown is ignored, even if its `providerGameId` is different. A snapshot with an equal or newer `observedAt` replaces it, which is how a correction lands. A snapshot for a different fixture starts over.

## Browser behaviour that the data lane can rely on

- There are no requests while the flag is off, on non-NBA pages, on pages without a trusted `espn:nba:` ref, or before the viewer opens Stats.
- The browser fetches once when the panel opens, then every 45 s while the panel is open, the tab is visible and score timing is Live.
- A hidden tab skips its beats and refreshes once when it becomes visible again. Closing the panel, navigating to another game, or choosing a score delay cancels the in-flight request and stops polling. A response to a cancelled request is discarded.
- Polling stops after a `post` snapshot is accepted and resumes only when the panel is opened again.
- The panel shows "delayed" once `observedAt` is at least 3 minutes old and the game is not `post`. The collector must therefore never move `observedAt` forward without a new provider receipt.
- Each open panel adds one request every 45 s. A viewer with the panel open all game, about 2.5 h, makes about 200 requests.

## SportsDataIO fixture mapping

- The adapter matches ordered NBA sides and kickoff before capturing the listing tuple, trusted score names, canonical NBA abbreviations and original receipt. Team and player IDs are decimal strings of the corresponding SportsDataIO IDs. The wire game ID uses `sportsdataio-nba-<GameID>`.
- Team counts come from the documented team-game fields. Player minutes use the provider's whole-minute value, and position uses a documented position code. The wire flags require affirmative evidence. `Started === 1` marks a starter and a confirmed final `Games === 0` marks DNP. DNP rows have null stats.
- Regulation uses quarter 1–4. `Half` and `OT` identify a phase without a numbered period. An unnumbered overtime clock displays “OT” and any reported time remaining. Source update hints and provider records stay outside the wire schema. [SportsDataIO NBA data dictionary](https://sportsdata.io/developers/data-dictionary/nba)

## Local fixture checks

```sh
pnpm build
node --test stats-cron/sportsdataio-nba.test.mjs tests/gameStatsSnapshot.test.ts tests/game-stats-reader.worker.mjs
uv run --with playwright python tests/live_game_stats_browser.py .output --browser chromium
uv run --with playwright python tests/live_game_stats_browser.py .output --browser webkit
```
