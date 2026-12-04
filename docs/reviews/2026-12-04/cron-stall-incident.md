# Freshness incident, 2026-12-04: stalled dispatch reservation never recovered

**Impact.** `kwip.fyi` served a 5.7-hour-old listing generation from `00:30:53Z` until `06:12Z`.
Visitors saw stale availability and scores with the stale notice; nothing 5xx'd and no data was lost.

**Detected.** During the post-deploy production check of `b746fc3a`, `/api/feed/streams` returned
`age 340 min`.

## Timeline (UTC)

- `00:20:57` last successful `Feed refresh` run (`47235493720`).
- `00:30:53` the cron claims a reservation (`attemptAt` `1796344253`) and gets a dispatch accepted, but
  no workflow run is ever created for that `attemptId`.
- `00:30`–`06:10` every tick logs `decision:"stalled", stage:"reconcile-run",
  reason:"run-not-visible", unresolvedTicks:6` and returns before the dispatch branch.
- `06:10` `cron-dispatch-cooldown.json` deleted by hand.
- `06:10:57` next tick dispatches (`204`), run `Feed refresh (cron a30292a6…)` succeeds.
- `06:12` feed age back under 3 minutes.

## Cause

`runTick` treats a reservation as unresolved for as long as `attemptAt` is in the past. Reconciliation
increments `unresolvedTicks`, caps it at `stalledAfterTicks` (6), and reports `stalled` — but nothing
releases or replaces the record. The search window advances each tick until it exhausts, then restarts
at the origin, looking forever for a run that does not exist. Recovery was manual only.

## Why the tests missed it

`worker-cron/index.test.mjs` asserted that `unresolvedTicks` pins at 6 and that the decision is
`stalled`. No test asked what the *next* tick does.

## Fix

PR #23: on hitting the cap, release the stalled record under its ETag guard and claim a fresh one in the
same tick, with the 412 race returning `cooldown` and no dispatch. New tests cover release-then-claim,
the lost race, and the seventh tick after six timeouts.

## Notes

- The reservation is the only state that can wedge publishing; it is worth an explicit production
  assertion (feed age) in every post-deploy check.
- Deploying the cron refreshed the trigger while the wedged record persisted, which is why the deploy
  alone did not restore freshness.

## Verification after merge

Merged `1a316e2`, cron deployed `46687ee1`. A normal stale tick dispatched (`204`) and the feed
returned to 2.2 minutes old. To prove the recovery path itself, a planted record with an `attemptAt` one
minute old, a non-existent `attemptId` and `unresolvedTicks: 6` was written: the next stale tick logged
`decision:"stalled-recovery", stalled:true, dispatch:"accepted", status:204` and started run
`3713c6b3-91a6-49ba-b850-d156393ebec1`, which succeeded; the reservation then held that new attempt.
No manual deletion was needed.

Gate on `main`: cron 139/139, root 231/231, worker 9/9, typecheck, lint (0 errors), build, both dry runs.
