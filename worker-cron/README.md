# Cron pinger

The five-minute trigger requests a feed refresh on `main` when
`current.json` has no `listsVerifiedAt` or the timestamp is more than four
minutes old. A publish run takes about two minutes. GitHub's workflow schedule
remains enabled.

Each dispatch first claims a conditional reservation in R2. A manifest
timestamp later than the reservation's attempt time resolves it. On a stale
tick, the Worker checks that GitHub is idle and conditionally replaces the
old reservation with the next attempt in the same tick. While a reservation
is unresolved, the Worker
checks GitHub every tick. It finds the dispatch by its unique workflow run
title and saves the GitHub run ID for subsequent lookups. A completed matching
run or explicit rejection clears the reservation. Empty results and lookup
errors keep it in place. The Worker searches five-minute slices starting one
minute before the attempt to allow for GitHub clock skew, reading one page of up to 100 runs per tick. It narrows a
slice that reaches GitHub's 1,000-result cap, searches the older half first,
then advances through the remaining time. It saves its position and returns
to that starting point after reaching the sweep’s original time horizon so
delayed results can appear. A confirmed active run resets the count. On the
sixth unresolved lookup, the Worker conditionally releases the reservation
and checks every active workflow status before claiming a fresh attempt. If
the sixth lookup fails, the Worker records `decision: "stalled"` and recovers
on the next stale tick. An accepted recovery dispatch logs
`decision: "stalled-recovery"` and `dispatch: "accepted"`. A failure after
release logs `decision: "error"` with `stalled: true` and the failing stage.
Match either decision `stalled` or `stalled-recovery`, or the field
`stalled: true`, to find stall handling in the logs. Recovery ticks still
trigger the stalled alert subject to the existing alert rules. An ETag
conflict defers dispatch.

The ceiling in `wrangler.jsonc` is 18 subrequests on a stall recovery tick,
with up to 12 for refresh and 6 for alerting. A routine healthy tick reads the
manifest and alert state. Reconciliation before recovery uses at most four
subrequests. A normal dispatch tick uses nine, with a tenth for the
conditional release if GitHub explicitly rejects the dispatch.

## Manually recover a reservation

Use this procedure for a rollout or when automatic recovery is unavailable.
For a legacy `{ "until": ... }` record, the attempt time is `until` minus
600,000 ms.
Merge the `cron_attempt` workflow input to `main` before deploying a pinger
that sends it.

1. Pause the pinger by removing `*/5 * * * *` from `triggers.crons` on the
   cron Worker version. Verify that the change has taken effect and all
   in-flight feed invocations have finished.
   Using the bucket-scoped R2 credentials with AWS CLI, set
   `R2_ENDPOINT` to the bucket's account S3 endpoint and capture the
   reservation body and its quoted ETag in the same GET. Use a private
   temporary directory for the local files.

   ```sh
   reservation_etag=$(aws s3api get-object --endpoint-url "$R2_ENDPOINT" \
     --bucket kwip-feed-prod --key cron-dispatch-cooldown.json \
     --query ETag --output text reservation.json)
   ```

2. Check `current.json` in R2 and inspect the `feed-refresh.yml` workflow on
   `main` in GitHub Actions. If the record has a `runId`, open that run directly.
   Otherwise, inspect dispatches around the attempt time across all relevant
   pages and look for the exact `Feed refresh (cron <attemptId>)` title. For
   a legacy record, inspect all plausible runs in that interval. Wait for
   any queued or running refresh to finish. If you cannot confirm the
   original run ended or was rejected, perform a supervised manual
   `feed-refresh.yml` dispatch on `main` with the default live inputs after
   verifying the workflow is idle. Wait for it to finish and verify in R2
   that `listsVerifiedAt` advanced past the reserved attempt. An empty
   search or a GitHub error alone is insufficient evidence for clearing.
3. Once verified, overwrite the reservation with a cleared record using
   the ETag of the reservation you inspected.

   ```sh
   jq -n '{clearedAt: (now * 1000 | floor)}' > cleared-reservation.json
   aws s3api put-object --endpoint-url "$R2_ENDPOINT" \
     --bucket kwip-feed-prod --key cron-dispatch-cooldown.json \
     --content-type application/json --body cleared-reservation.json \
     --if-match "$reservation_etag"
   ```

   If the conditional write returns HTTP 412, repeat the inspection using
   the new record and ETag. After clearing, restore the five-minute trigger
   and check the next `feed_refresh_tick` log.


## Watchdog

The cron logs one `feed_refresh_tick` record containing the unchanged refresh
outcome, a separate `alert` result, and `refreshSubrequests`, `alertSubrequests`
and total `subrequests`. Alert errors use fixed reason codes and never include
response bodies, exception text or credentials.

After manifest age exceeds 15 minutes, the publisher's authoritative
`collector-state.json` is read once and carried through the tick. `paused: true`
suppresses notifications, as does a future `retryNotBefore` without any pause
flag. Expired backoff does not suppress alerts. No separate operator hold is
needed: the watchdog uses the same state as `scripts/collect-publish-feed.mjs`.
A malformed or unreadable collector state fails closed; legacy `backoff.json`
is not read.

The watchdog pages on two consecutive observations past 45 minutes, a stalled
reservation, two consecutive explicit dispatch rejections, rejected or missing
credentials, or a paused/disabled workflow. Workflow metadata is checked on a
non-notifying stale tick; a disabled observation is saved for the following tick.
A missing manifest has no trustworthy age: use the existing dispatch reservation
as the first observation and wait until it is over 15 minutes old. Failures that
prevent reading the manifest or reservation instead persist an independent
`firstFailureAt` in alert state, and page after 15 minutes of continued failure.
This grace survives isolate restarts and missed ticks. During observation, three
extra calls read the hold, read alert state, and conditionally save the timestamp;
GitHub is not contacted before grace expires. A fresh manifest resets the failure
observation as a recovery tick, so a later failure receives its own grace. A missing or expired refresh token can still be reported through the independent
alert token. If no working alert credential is available, a fixed alert error
remains in Worker logs.
The `WATCHDOG_STATE` binding accesses the same bucket independently of the S3
secret so malformed or revoked S3 credentials do not disable alert storage.

`cron-feed-alert.json` is separate from the dispatch reservation. A single
labelled search (`repo:lwtgg/kwip is:issue is:open label:feed-stale`) finds an
existing issue, including after an isolate restart. Incomplete searches fail
closed. Notifications use title `Feed refresh stalled`, label `feed-stale`,
manifest age, generation, reservation key and known run URL. Existing issues
receive at most one comment in 30 minutes, with GitHub's `updated_at` used as
an additional throttle when state is lost.

Before create/comment/close, a conditional R2 write reserves the mutation.
Overlapping ticks cannot both create an issue or post a comment. A lost create
response leaves `pendingCreate`; later ticks search rather than creating again.
A definitive create rejection (4xx other than 408 or 499) conditionally clears
that intent with one cleanup write. This is a bounded sixth alert request; the
next tick can search and retry after the token or permissions are repaired.
A 403 is reported once that tick as `missing-issues-scope`, without a same-tick
POST retry. Timeouts, redirects, 408/499 and 5xx remain ambiguous and retain
intent to avoid duplicate issues. If an ambiguous create never becomes visible,
confirm that it did not succeed before manually clearing `cron-feed-alert.json`.
A failed cleanup logs `intentResetError` and keeps intent for reconciliation.

Tick state includes the alert lifecycle. A healthy tick has a fresh manifest
and no open, pending, or recovering alert; it spends its normal second read on
alert state instead of the reservation and performs no extra requests or writes.
The next stale tick can replace an advanced reservation and dispatch.
A fresh manifest with an unresolved alert or independent failure observation enters recovery and stays there until
the issue and its durable state are reconciled. Recovery searches and closes the
issue in one PATCH, appending a line with manifest age and what recovered, then
clears alert state. Recovery has a separate budget of at most five extra requests.
An empty search never discards uncertain creation intent: recovery keeps searching
without opening another issue. The next healthy tick again uses zero extras.

Budget (including failed calls): ordinary healthy = two total, zero extra;
13–15-minute stale with known age = refresh only; older stale = at most five extras.
Unknown-age failures use three observation calls during grace and at most five
notification calls afterwards; recovery of an unpaged observation uses one extra
state-clear call. The usual
older stale path is collector-state read + state read + optional workflow metadata probe
+ state write (four). Create/comment uses collector-state read + state read + search +
conditional state write + mutation (five). Recovery uses state read + search +
conditional state write + close + state clear: six total including manifest,
four extra beyond a normal healthy tick (five if a direct lookup is needed
when search temporarily omits a known issue). An explicit dispatch rejection can
still use ten refresh requests. A definitive issue-create rejection adds one
conditional cleanup write to the five-call alert path, bringing alerting to
six requests and the stall recovery tick to eighteen in total. Other alert
paths retain their five-extra ceiling.

Rollout uses two fine-grained credentials scoped to `lwtgg/kwip`, plus an existing
`feed-stale` label. `GITHUB_REFRESH_TOKEN` needs **Actions: Read and write** for
workflow metadata, run lookup and dispatch. `GITHUB_ALERT_TOKEN` needs **Issues:
Read and write** for issue search/read/create/comment/close, and needs no Actions
permission. Issue calls prefer the alert token so a missing, expired or forbidden
refresh token does not disable the alarm. Workflow calls always use the refresh
token. If the alert secret is absent, issue calls fall back to the refresh token,
which then also needs **Issues: Read and write**. A present but rejected alert
token is not retried with the refresh credential. The fallback alone cannot
report its own missing/expired token, so configure the independent alert secret
for production. Do not deploy the site. From the repository root:

```sh
pnpm exec wrangler secret put GITHUB_REFRESH_TOKEN --config worker-cron/wrangler.jsonc
pnpm exec wrangler secret put GITHUB_ALERT_TOKEN --config worker-cron/wrangler.jsonc
pnpm --dir worker-cron check
pnpm exec wrangler deploy --config worker-cron/wrangler.jsonc
```

The deployed secrets' scopes cannot be verified by reading local GitHub CLI
credentials. If either token's scope is unconfirmed, leave the cron
Worker undeployed and have the owner run the commands above after verification.

## Live-score watchdog

The `* * * * *` trigger checks scores independently of the five-minute feed
refresh. It uses `WATCHDOG_STATE` to read the authoritative packed listing and
`scores/v1/live.json`. A missing, unreadable or more than 15-minute-old listing
suppresses both score notifications and recovery while the feed watchdog
handles the listing. The score tick never contacts score providers.

Only supported leagues with a scored fixture marked live in that listing are
eligible. The watchdog checks path, ID, kickoff and the provider reference
against live observations. A matching final or collector completion marker
satisfies its fixture. Pregame observations are invalid for a live fixture.
League freshness uses the most recent accepted live receipt in each league,
even when the digits stay the same. That detects an independent scoreboard
stall while other leagues advance. It does not monitor an individual missing
fixture when another live fixture in its league has a fresh receipt.

Six minutes of stale receipts, missing data or score read errors must persist
through a distinct scheduled minute check at least 50 seconds later. When a
league first appears with no matching observation, its six-minute grace starts
on first sight, including when the collector file is missing or left over from
overnight. State changes are conditional and live in `cron-score-alert.json`
(up to 1 KiB). Quiet ticks never page. An open issue closes when the collector
and all expected leagues are fresh, or when a quiet listing is accompanied by
a newer collector sequence written within three minutes. An idle collector
can leave an issue open until the next live game provides evidence.

Set `SCORE_ALERT` on the cron Worker version:

- `off` is the default and uses no subrequests.
- `shadow` records observations and logs `wouldAction` without GitHub access.
  Shadow and on retain independent histories in the state object.
- `on` uses only `GITHUB_ALERT_TOKEN` to create one **Live scores stalled** issue
  labelled `score-stale`, comment at most once every 30 minutes and close on
  recovery. The label must already exist in `lwtgg/kwip` before enabling.
  A possibly accepted create retains its intent until GitHub confirms an issue.
  An empty search cannot authorize another create. If the intent never
  resolves, confirm absence in GitHub before conditionally clearing the on
  history with the ETag of the state that was inspected.

Filter Worker logs on `event: "score_watch_tick"`. Compare `slot`, `expected`,
`scoreStatus`, `scoreSeq`, `collectorAgeMs`, and `leagues` (receipt lag in
milliseconds or null for missing). Use `stallReason`, `action` and
`wouldAction` for detection, suppression, and delivery. The separate
`r2Reads`, `r2Writes`, `githubRequests` and `subrequests` counters include
failed calls.

Budget per minute invocation is four base reads, with at most 2 MiB each for
the manifest and validated streams range and 64 KiB for scores. A delivery
adds one issue search or direct lookup, one intent write and one mutation.
Saving a confirmed issue number, clearing a recovered alert or clearing a
definitive create rejection adds at most one more write. The worst case is
**eight subrequests** (including recovery and rejection), below the deployed
limit of 18. The feed tick retains its Rule 23 budget.

For a local fault drill, run `node --test worker-cron/score-watch.test.mjs`.
The fixtures cover an overnight file at first live sighting, a collector that
stops midgame, one stale league alongside another fresh league, duplicate
delivery and recovery. Run `pnpm test:cron` to exercise the Worker bundle with
a native R2 fixture under workerd. Observe a full matchday and quiet night in
shadow before enabling issue delivery. For rollback, set `SCORE_ALERT=off`
on the cron Worker version and keep the five-minute trigger configured.
