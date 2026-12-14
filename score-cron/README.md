# Live-score collector

The scheduled Worker reads the current listing. Its only writes are `scores/v1/lease.json` and `scores/v1/live.json`. The feed publisher owns `current.json` and the packed generations. The lease and publication use the scheduled UTC minute (`floor(scheduledTime / 60000)`) as their sequence. `live.json` reports the manifest commit as `basis` and uses the successful league receipt time on every new event observation. A failed or incomplete league read can hold a prior score for up to 15 minutes with its original receipt time. A final stays eligible for corrections for 15 minutes. The `completed` map is collector bookkeeping for finals that have aged out, keyed by listing path and tied to the same fixture identity. Readers use `events`.

Each invocation can run for up to 25 seconds from start, ending by the next nominal slot (`scheduledTime + 60 seconds`). A tick starting at or after that slot is skipped. Crossing a UTC minute boundary keeps the same lease sequence and upstream request allowance.

## Production rollout

Run from the repository root during live play. The top-level config is `kwip-score-cron-preview` on `kwip-feed-preview`. Use `--env production` to select `kwip-score-cron` on `kwip-feed-prod`. Wrangler 4.163.0 resolves the entry point, compatibility date, one-minute cron, disabled `workers_dev` and `preview_urls`, 1,000 ms CPU limit, 25-subrequest limit, and logs and traces from the top level. Production specifies its own name, the non-inherited R2 binding, and an empty routes list.

1. **Record the running site.** Use `pnpm exec wrangler deployments status --config wrangler.toml` and record the active `kwip` Worker version ID for rollback. Inspect that version's runtime settings in the Cloudflare dashboard. Record the complete active variable set and binding types privately, including `NUXT_AD_DESTINATION`, `NUXT_PUBLIC_BANNER_CREATIVES`, `NUXT_PUBLIC_ADS`, and feed overrides. For secret bindings, record names and types only. Confirm the site flag is off. Capture baseline responses for the home page, an active event, the feed API, the sitemap and configured ad routes. With the flag off, `/api/scores` returns 404 with `Cache-Control: no-store`.

2. **Deploy the scheduled writer with the site flag off.** Dry-run the explicitly selected environment and confirm the bucket in the output, then deploy it. Use Workers Logs for `kwip-score-cron`, filtering for `score-tick`, or attach a live tail.

   ```sh
   pnpm exec wrangler deploy --dry-run --config score-cron/wrangler.jsonc --env production
   pnpm exec wrangler deploy --config score-cron/wrangler.jsonc --env production
   pnpm exec wrangler tail --config score-cron/wrangler.jsonc --env production --format json --search score-tick
   ```

   Check that the one-minute trigger is listed on `kwip-score-cron`. Allow up to 15 minutes for [cron propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/). The isolated trial's first deploy uploaded the script but returned `10007` before attaching the trigger. If that happens, check the production Worker's trigger state and rerun the same explicitly selected deploy if the trigger is missing. Keep the site flag off until logs show multiple successful `published` ticks with active matches. Check that `seq` advances, `basis` names the listing generation read by the tick, and a real active fixture's path, `id`, `startsAt` and ESPN `ref` agree with the listing and scoreboard. Confirm `observedAt` advances with fresh receipts. An idle tick or a carried observation alone does not establish freshness.

   ```sh
   pnpm exec wrangler r2 object get kwip-feed-prod/scores/v1/live.json --remote --pipe |
     jq '{schema, seq, generatedAt, basis, events: [.events | to_entries[] |
       select(.value.match.state == "in") | {path: .key, id: .value.id,
       startsAt: .value.startsAt, ref: .value.ref, observedAt: .value.observedAt}]}'
   ```

3. **Release the site with the explicit flag.** Build the release commit with `pnpm build`. Follow the [temporary config pattern](../INFRA.md#deploy). In a private directory created with `mktemp -d`, copy `wrangler.toml` to a throwaway file such as `site.toml`. Set `main` and `[assets].directory` to absolute paths in the release worktree. Preserve the site bindings and merge all non-secret production runtime variables into its existing `[vars]` with their exact values and types. Preserve Cloudflare-managed secret bindings as secrets. Set `NUXT_PUBLIC_LIVE_SCORES = "true"` in that table. Check the destination and banner creative bindings explicitly. The previous release required restoring `NUXT_AD_DESTINATION`, and `--var KEY:VALUE` can split creative JSON on colons. Use the copied vars even if also passing `--keep-vars`.

   With shell tracing off, set `release_dir` to that private directory. Capture upload output and Wrangler debug logs there. Read the new version ID privately, then deploy that version to 100%. Keep the config and its output out of shared logs, artifacts and version control. Remove the temporary files after verification or rollback.

   ```sh
   WRANGLER_LOG_PATH="$release_dir" pnpm exec wrangler versions upload \
     --config "$release_dir/site.toml" --keep-vars > "$release_dir/upload.log" 2>&1
   # After a successful upload, set site_version to the new Worker version ID.
   pnpm exec wrangler versions deploy --config wrangler.toml "$site_version@100%"
   ```

4. **Verify the site.** Check that `https://kwip.fyi/api/scores` returns 200 with `Cache-Control: no-store`, an advancing `seq`, and fresh events with the expected identities. In a visible browser, open a listing and an active event. Confirm that the score advances after hydration without a reload and belongs to the fixture shown. Compare the baseline home and event routes, `/api/feed/streams`, `/sitemap.xml`, mirror redirects, banner creatives and `/go/` redirects. Compare ad destinations privately and record outcomes without their URLs.

### Rollback

Roll the site back to the recorded flag-off version with `pnpm exec wrangler rollback --config wrangler.toml "$previous_site_version"`. To keep the new site build, change only `NUXT_PUBLIC_LIVE_SCORES` to `"false"` in the same private config, then upload and deploy that flag-off version using the release commands above. Confirm `/api/scores` is back to a no-store 404 and the feed and ad checks still pass.

If the production writer also needs to stop, copy `score-cron/wrangler.jsonc` to a private temporary config with an absolute `main` path to `score-cron/index.mjs`. In the copy, set `env.production.triggers.crons` to `[]` and deploy that config with `--env production`. Confirm the trigger is removed, allow for propagation and in-flight work, then verify `score-tick` logs and object sequences stop advancing. Leave the stored objects and the feed publisher in place. To resume, redeploy the normal production collector config.

### Trial evidence

The isolated trial at `1ef108b` ran a hosted collector against three live basketball games. A local browser preview read its remote R2 output. From the 10-second ESPN sampler's first sight of a score to the browser DOM update, 31 paired changes measured p50 34.6 s, p95 65.3 s and max 83.5 s. The one-minute collector skipped 19 intermediate scores. All 28 captured hosted ticks published successfully. The trial cron is stopped.

This sample covers the hosted writer and local browser polling. It excludes on-field-to-ESPN delay and production `/api/scores` edge latency. First-sight timestamps have roughly 10 seconds of sampling uncertainty, and ESPN responses varied across edges. The small single-session sample gives an indicative tail for those games.

## Preview measurement

Run from the repository root after the preview owner approves the 48-hour matchday window. The preview publisher must keep the preview listing populated and current during the run. Confirm the manifest and the deploy target first.

```sh
pnpm exec wrangler r2 object get kwip-feed-preview/current.json --remote --pipe |
  jq '{commitId, listsVerifiedAt, payloadKey, streams: [.endpoints[] | select(.path == "streams")]}'
pnpm exec wrangler deploy --dry-run --config score-cron/wrangler.jsonc --env=
```

The coordinator can start the preview-only deployment and open a live tail with these commands.

```sh
pnpm exec wrangler deploy --config score-cron/wrangler.jsonc --env=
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
