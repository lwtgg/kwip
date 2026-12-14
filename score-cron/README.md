# Preview live-score collector

The scheduled Worker reads the current preview listing and writes two objects in `kwip-feed-preview`. Its R2 lease and publication use the scheduled UTC minute (`floor(scheduledTime / 60000)`) as their sequence. `live.json` reports the manifest commit as `basis` and uses the successful league receipt time on every new event observation. A failed or incomplete league read can hold a prior score for up to 15 minutes with its original receipt time. A final stays eligible for corrections for 15 minutes. The `completed` map is collector bookkeeping for finals that have aged out, keyed by listing path and tied to the same fixture identity. Readers use `events`.

Each invocation can run for up to 25 seconds from start, ending by the next nominal slot (`scheduledTime + 60 seconds`). A tick starting at or after that slot is skipped. Crossing a UTC minute boundary keeps the same lease sequence and upstream request allowance.

## Preview measurement

Run from the repository root after the preview owner approves the 48-hour matchday window. The preview publisher must keep the preview listing populated and current during the run. Confirm the manifest and the deploy target first.

```sh
pnpm exec wrangler r2 object get kwip-feed-preview/current.json --remote --pipe |
  jq '{commitId, listsVerifiedAt, payloadKey, streams: [.endpoints[] | select(.path == "streams")]}'
pnpm exec wrangler deploy --dry-run --config score-cron/wrangler.jsonc
```

The coordinator can start the preview-only deployment and open a live tail with these commands.

```sh
pnpm exec wrangler deploy --config score-cron/wrangler.jsonc
pnpm exec wrangler tail kwip-score-cron-preview --config score-cron/wrangler.jsonc --format json |
  tee /tmp/kwip-score-preview-tail.json
```

Allow up to 15 minutes for the cron to propagate. Use the Worker’s persisted Logs and traces for the full 48 hours, including periods without an attached tail. Filter to Worker `kwip-score-cron-preview` and message type `score-tick`. Use the Workers invocation data for CPU time.

- **Egress and request rate.** Count entries in `leagues` by `seq`, `tag` and HTTP `status`. On a matchday, require at least 99% HTTP 200, zero 403/429, at most one request per league per scheduled slot, and no more than 16 provider calls per scheduled slot or 25 total subrequests per tick. Compare `eligible` listing fixtures with `targets` after window and final-state filtering. Use `failure` to distinguish `http` rejections, `transport` errors, `invalid-body` responses and `deadline` cancellations. A transport failure has a fixed `errorType` such as `TypeError`. Stop the preview if Worker egress is blocked.
- **Cron and CPU.** Use unique `seq` values from all `score-tick` logs including idle ticks. Count absent scheduled minutes after propagation, and compute p95 on `startDelayMs`. The thresholds are fewer than 1% missed, p95 start delay at most 10 seconds and p99 CPU at most 50 ms.
- **Default scoreboard day.** Track `leagues[].day` and UTC `startedAt` for daily boards with fixtures active over the provider’s day change. Record the last old-day sample and the first new-day sample as a UTC interval. The NFL scoreboard is weekly and omits `day`. For a fixture missing before rollover on a daily board, compare a single read of the same scoreboard with and without `?dates=YYYYMMDD` for its kickoff date. The preview collector uses the default provider query throughout.
- **R2 output.** Read the preview object with `pnpm exec wrangler r2 object get kwip-feed-preview/scores/v1/live.json --remote --pipe`. Confirm `schema: 1`, rising minute sequences on writes, the current listing commit in `basis`, and `id`, `startsAt`, `ref` and millisecond `observedAt` for the fixture. After a failed league call, a held match must keep its earlier `observedAt`.

### Thirty-minute freshness probe

Pick one active preview fixture and set its ESPN event ID, competition ID, league path and listing path from its live object and scoreboard. The example uses a LaLiga fixture. Run during play so the sample can catch score changes.

```sh
export ESPN_LEAGUE_PATH=soccer/esp.1
export ESPN_EVENT_ID=401882769
export ESPN_COMPETITION_ID=401882769
export KWIP_FIXTURE_PATH=streams/replace-with-active-fixture

# Bash or Zsh, with Node, jq and authenticated Wrangler.
# Each line carries the probe time and the board and collector values.
score_probe_end=$((SECONDS + 1800))
while (( SECONDS < score_probe_end )); do
  score_probe_start=$SECONDS
  provider_json=$(curl -fsS --max-time 4 \
    "https://site.api.espn.com/apis/site/v2/sports/$ESPN_LEAGUE_PATH/scoreboard" |
    jq -c --arg event "$ESPN_EVENT_ID" --arg comp "$ESPN_COMPETITION_ID" '
      .events[]? | select((.id | tostring) == $event) |
      .competitions[]? | select((.id | tostring) == $comp) |
      {state: .status.type.state,
       away: ([.competitors[] | select(.homeAway == "away") | .score] | first),
       home: ([.competitors[] | select(.homeAway == "home") | .score] | first)}')
  provider_at=$(node -p 'Date.now()')
  collector_json=$(pnpm exec wrangler r2 object get kwip-feed-preview/scores/v1/live.json --remote --pipe |
    jq -c --arg path "$KWIP_FIXTURE_PATH" '{seq, generatedAt, event: .events[$path]}')
  jq -cn --argjson providerAt "$provider_at" --argjson readAt "$(node -p 'Date.now()')" \
    --argjson provider "${provider_json:-null}" --argjson collector "${collector_json:-null}" \
    '{providerAt: $providerAt, readAt: $readAt, provider: $provider, collector: $collector}'
  score_probe_wait=$((10 - (SECONDS - score_probe_start)))
  if (( score_probe_wait > 0 )); then sleep "$score_probe_wait"; fi
done | tee /tmp/kwip-score-freshness.ndjson
```

For each new state or score on the independent board, find the first preview record carrying that value under the same ref. Subtract the first provider `providerAt` from that record’s `generatedAt` to measure collector lag. If the collector sees the value first, record that lead and the 10-second probe resolution. Report p50, p95, max, sample count and any changes never seen in R2. The stage-0 p95 threshold is 70 seconds. With zero usable changes, repeat on another fixture. Use `observedAt` to distinguish a new receipt from a carried observation.

## Recover a corrupt score object

Repeated `storage-error` ticks can indicate that the collector cannot read or validate `scores/v1/lease.json` or `scores/v1/live.json`. Preserve the tick logs and download both preview objects as evidence before any repair.

```sh
score_evidence=$(mktemp -d)
pnpm exec wrangler r2 object get kwip-feed-preview/scores/v1/lease.json --remote --file "$score_evidence/lease.json"
pnpm exec wrangler r2 object get kwip-feed-preview/scores/v1/live.json --remote --file "$score_evidence/live.json"
```

Set the preview config’s cron list to `[]` and redeploy that Worker. Allow time for the change to propagate and confirm scheduled invocations and in-flight ticks have stopped before the preview owner intervenes. With the evidence saved, the owner can repair or remove only the confirmed corrupt score-owned object in `kwip-feed-preview`. Leave `current.json`, snapshot keys and the other score object in place, then restore the preview schedule and verify a fresh tick.

[Cloudflare R2 conditional operations](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#conditional-operations) · [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
