# NBA stats scheduler preview

The preview Worker handles scheduled events. The checked-in configuration is disabled and frozen.
The local workerd tests seed simulated feed and stats buckets and intercept all outbound traffic.
The site retains its independent Stats flag.

```sh
node --test stats-cron/workerd.test.mjs stats-cron/sportsdataio-nba.test.mjs tests/gameStatsSnapshot.test.ts
pnpm exec wrangler deploy --dry-run --config stats-cron/wrangler.jsonc
```

The Worker requires `STATS_PREVIEW_ENABLED=true`, `STATS_PREVIEW_FREEZE=false` and a non-empty
`SPORTSDATAIO_API_KEY`. `FEED_SNAPSHOTS` supplies validated listings, details and the optional
score overlay, selected with `STATS_PREVIEW_LIVE_SCORES`. All reads and writes for collection
state and game snapshots use the separate `GAME_STATS` binding.

The worker batches eligible games into at most two US Eastern kickoff dates per UTC minute.
Each batch uses SportsDataIO's NBA Live & Final Box Scores by Date endpoint with
`Ocp-Apim-Subscription-Key` in the request headers. There is a four-second deadline through
the end of the response stream and a 2 MiB decoded body limit. The tick rotates through at most
eight fixture details, caps all subrequests at 50, and ends after 25 seconds or at the slot boundary,
whichever comes first. [SportsDataIO NBA API](https://sportsdata.io/developers/api-documentation/nba)

The conditional control object is `stats/v1/control/nba-sportsdataio.json`. It reserves a minute
before any provider request and carries the cooldown across invocations. Failed requests back off
from one minute to at most 15 minutes unless the provider supplies a longer `Retry-After`.
The preview freezes after an auth failure or a cooldown request longer than 24 hours.
An interrupted reservation holds the following slot. The Worker makes one attempt per date.

Each game uses the site's fixture key and wire format, with the slot and provider ordering hints
in R2 object metadata. Conditional snapshot writes keep the last accepted receipt through failures
and races. A published Final ends collection for that fixture. Corrections after Final and validation
against an authorized SportsDataIO sample are deferred.
