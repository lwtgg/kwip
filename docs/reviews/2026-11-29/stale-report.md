# kwip stale-notice diagnosis — 2026-11-29 (task_c2d6b16ff9e5)

Diagnose only; nothing edited, committed or deployed. Prod = 8bf5f12.

## Verdict
The three symptoms are one cause, which shows up as two defects.

**Cause:** the deployed pinger `kwip-feed-cron` predates commit 4473b67 and still dispatches at `maxAgeMs = 12 min`.
That gives a fixed 20-minute publish cycle. The 15-minute client notice therefore fires for about 5 of every 20 minutes, which makes it truthful rather than stuck.
The notice hides the timelines (by design), and the Refresh button cannot clear it, because every R2-served payload is marked `fromCache`.

## Symptom 1: stale notice (truthful; root cause in pipeline config)
- Repo `worker-cron/index.mjs:4` has `maxAgeMs = 4 * 60_000`. Commit 4473b67 (2026-11-27) changed it from `12 * 60_000`.
  `wrangler deployments list --name kwip-feed-cron` shows the last code deploy on 2026-11-23T21:39Z (plus a secret change at 23:45Z). The pinger is deployed by hand (`worker-cron/README.md:174`); CI only tests it.
- Live tail (`cron-tail.jsonl`): `ageMs 240657 → fresh` and `ageMs 540606 → fresh`. A 9-minute age counted as fresh is only possible with the 12-minute code.
- `gh run list --workflow "Feed refresh"`: 299 of the last 300 runs succeeded and 274 of the gaps are exactly 20 min (`runs.txt`). The publisher is healthy; the trigger is slow.
- Cycle: dispatch at :x5:53 → publish ~:x6:53. The :x0 and :x5 ticks see the generation as fresh. The :x0 tick of the next cycle (age ≈ 14 min) releases the reservation without dispatching (`index.mjs:162`). The next :x5 tick dispatches. Peak age is therefore about 20.5 min.
- Client threshold: `app/composables/useFeedFreshness.ts:5` (`15*60`), anchored on `data.timestamp` (`:36-37`).
  The notice is rendered both server-side (SSR HTML contains it) and client-side (1 s clock, `:23`), from the generation's own timestamp. It is not stuck.
- Evidence at 19:35: the manifest's `listsVerifiedAt` was 19:16:53 and the feed `timestamp` was 19:16:20 (age 18.9 min). `source-health?current=1` returned commitId `20261129T191612Z-ea2e3f39`, which equals the manifest. A generation-pinned request returned 200 with the same body length.
  At 19:51:49 the feed timestamp was 19:36:20 (age 948 s) and the notice was present.
- Copy defect: `app/components/StateBlock.vue:42` and `app/pages/vods/index.vue:143` say "more than 20 minutes" but the threshold is 15 (rule 29). The text understates the real age band.
- **Fix (pipeline/config):** redeploy the pinger from main: `pnpm exec wrangler deploy --config worker-cron/wrangler.jsonc`. Expected cycle afterwards: about 10 min, peak age about 11 min, and the notice should stop appearing on healthy publishes.
  Separately, a site deploy should change the copy to "more than 15 minutes".

## Symptom 2: Refresh does nothing (code defect, needs a site deploy)
- The button exists, is enabled, is 44 px high, passes the hit-test and has one click listener at both widths.
  A click sends `GET /api/feed/streams`, with no failures. The notice and the 0 timelines stay unchanged.
  The button is never disabled: there is no `disabled` binding in `StateBlock.vue:43-49`.
- Why: `retry()` at `useFeedFreshness.ts:44-45` returns early when any payload has `fromCache`. Every R2 generation payload is stamped `fromCache: true, fromSnapshot: true` (`server/utils/feed.ts:463`, and the seed at `:601`), and the live API returns `fromCache: true`.
  The acknowledgement (`:49`) and `freshAt` (`:50`) are therefore never set. Even without the bail-out, the anchor `toValue(origin)` (`:36`) is the unchanged generation timestamp. Clicking Refresh fetches the same generation and cannot help.
- **Fix (deploy):** in `retry`, treat a payload as refreshed when it was served from a generation (`fromSnapshot`), not only when `!fromCache`.
  Better: compare `timestamp` before and after the refresh. If it advanced, the notice clears by itself. If not, set the acknowledgement or say "No newer listings yet" so the click visibly does something.
  The index page's `fromCache` check (`app/pages/index.vue:16`) has the same flaw.

## Symptom 3: timelines gone (no defect of its own; follows from symptom 1)
- The "timeline" is the `LiveProgress` track at `app/components/MatchBanner.vue:362`, `<div v-if="!stale" class="banner-progress">`, together with the audience at `app/composables/matchBanner.ts:52`.
  Hiding it when stale is intended, per tests/cards_browser.py:840 ("A stale feed drops the audience and the timeline") and commit ae0439b/f208208.
- Measured: fresh 57/57 banners have `.banner-progress`; stale 0/57 (both widths). It was never deleted. `git log -S timeline` shows it introduced in ae0439b (2026-11-25), and it is still present at HEAD.
- **Fix:** none on its own; it returns when the pinger fix keeps generations under 15 min.

## Other checks
- da2b3df (banner sides) and 4761333 (traffic counters; the "uncommitted" work is in fact committed at HEAD) do not touch freshness, retry or progress, and neither is deployed. They are not involved.
  The only untracked file is `worker-cron/cron-dispatch-cooldown.json`, a copy of the R2 reservation for run 0083910d. It is harmless and should not be committed.
- Console: "unsupported MIME type ('text/html')" and an empty pageerror come from the third-party hero embed frame (there is no service worker or script of ours). The headless hero frame shows the embed's "Remove sandbox attributes" message. Both are unrelated.

## Severity
- Symptom 1 (pinger not redeployed): high. Live scores are up to about 20 min old, against rule 29's 60 s target and 7–11 min healthy band. The 20 min delay is unchanged since at least 11-25.
- Symptom 2: medium. It is a dead control on the main listing.
- Symptom 3: low, since it follows from symptom 1.

## Evidence (/tmp/stale-hunt/)
`feed.h`/`feed.json`/`sh.json` (19:35), `manifest-1936.json`, `runs.txt`, `cron-tail.jsonl`, `fresh.json` and `stale.json` (probe output), and `{fresh,stale}-{1280,390}.png` plus `stale-*-after-click.png`.
Probe script: /private/tmp/claude-501/-Users-julian-orca-projects-money/82f1b62f-5b06-4af2-9451-7995a4dd5e73/scratchpad/probe.py

## Repro
1. Run `curl --resolve kwip.fyi:443:104.21.69.111 https://kwip.fyi/api/feed/streams` and wait until `now - timestamp >= 900`. That is the window from 15 min after each publish to the next publish, about :x1:20 to :x6:50 on the current cycle.
2. Load https://kwip.fyi/ in Chromium with `--host-resolver-rules=MAP kwip.fyi 104.21.69.111`. The notice is present and `.banner-progress` count is 0. Click Refresh: one `/api/feed/streams` fetch is sent and nothing changes.
