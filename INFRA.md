# Infrastructure

## Target

Cloudflare Workers via Nitro `cloudflare_module` preset. Free plan until 100k requests/day, then Workers Paid ($5/mo, 10M requests).

Escape hatch kept working: `nitro.preset = "node-server"` on a Hetzner CX22 behind Cloudflare proxy. Nothing host-specific outside `nuxt.config.ts` and `wrangler.toml`.

## Requirements

- `wrangler.toml` with `compatibility_date`, no secrets committed
- `[assets] binding = "ASSETS"` stays: a Worker fetch of its own custom domain times out, so same-origin feed reads go through the binding
- `NUXT_PUBLIC_SITE_NAME`, `NUXT_PUBLIC_FEED_BASE` from env; no literal feed URL in components
- Cache headers come from `nuxt.config.ts` `routeRules`, not dashboard rules: HTML 30s + `stale-while-revalidate=300`, immutable hashed assets, `no-store` on `/api/*`
- `/api/domains` returns our mirror list from the committed `public/domains.json`, sanitised against `NUXT_PUBLIC_CANONICAL_HOST` when set
- `pnpm build` must pass with both presets
- `pnpm-workspace.yaml` sets `nodeLinker: hoisted`. pnpm's isolated layout left `@nuxt/schema` without the `scule` it imports and `vue-router` without `vue-devtools-stub`, failing the build two ways; hoisting resolves both. Expect `pnpm approve-builds` for `workerd` after a fresh install — it is ignored, not fatal

## Domains

Registered at Porkbun. Nameservers delegated to Cloudflare; both zones on the Free plan, SSL/TLS **Full (strict)**, zone apex and `www` served by the same Worker deployment. Registrant email and Cloudflare account are on the same dedicated mailbox; 2FA on both.

| Role | Domain | Registered | Renewal | Auto-renew |
|---|---|---|---|---|
| Canonical | `kwip.fyi` | 2026-11-17 | $5.66 flat | on |
| Mirror | `kwip.lol` | 2026-11-17 | $26.26 | off |

Mirrors never diverge in content; see rule 13 in `DECISIONS.md` for the canonical/301 enforcement. Adding a mirror means: register, delegate NS to Cloudflare, add a Worker custom domain in `wrangler.toml`, add its host to `public/domains.json`. No `.com` until the brand earns one.

## Deploy

`wrangler deploy` from CI or locally; preview per branch. Rollback is a previous version id, not a rebuild.

Runtime vars go on a version, never in `wrangler.toml`. `wrangler versions upload --var KEY:VALUE` splits on every colon, so a JSON value (`NUXT_PUBLIC_BANNER_CREATIVES`) arrives under a mangled name: pass it as a `[vars]` entry in a throwaway config copy (absolute `main`/`assets` paths, since a config outside the repo resolves those against its own directory) and upload with `--config`. The flag is `NUXT_PUBLIC_ADS`. Both are live from `04f7be6d`.

## Source health

The snapshot publisher probes source URLs on registered hosts only, inside the detail window and excluding 24/7 channels, and writes the result into the generation as `health.json` alongside the feed payloads. A host is a row in `scripts/probe-source-health.mjs` (URL shape, body markers, concurrency); unknown hosts stay unprobed rather than assumed healthy. The probe is bounded: 3 s per hop, 2 in flight per host, 40 sources per run, and one failing source never fails the publish.

A second provider (`strmfree.pk`) is merged into the detail payloads at publish time, so a supplement is probed like a primary. Probe slots are capped per side (40 primaries, 24 supplements) so neither starves the other; the cap bounds probing only and never removes a source from the payload, and cap drops are counted apart from deadline drops.

The Worker serves it at `/api/source-health?generation=<commitId>`, `no-store`, and the page fetches it after render for the generation that supplied the detail. `?current=1` returns the live commit ID so a refreshed page can drop sources from a generation that is no longer current. A missing, unparsable or expired `health.json` is unknown health: no error, no 404, no `snapshotUnavailable`, and the picker order unchanged.

Health is a tiebreak only. It may reorder sources inside one quality and locale band, never across a band, and a failing source gets a `degraded` chip while staying selectable and linked. Nothing is removed because of health.

## Traffic counters

The Worker writes one Analytics Engine point per successful HTML GET or HEAD on a public page route and per `/go/` click to `TRACKING` (dataset `kwip_traffic`), tagged with the path, the redirect result, public/internal, country, referrer host and human/bot. Counting is best-effort and never fails the page it counts.

Our own browsing is marked once per browser with `?internal=1` (cleared with `?internal=0`); the cookie keeps it out of every headline. Quote `node scripts/traffic.mjs [days]` for public human pages and clicks — it also prints house clicks, stale clicks, and the internal and bot volume. Historical rows do not include the page status or click destination, so older in-route 404s and house clicks can remain until retention expires. Raw Cloudflare request analytics are mostly scanner noise (`/wp-admin/install.php`, `/.terraform/*`, `/root/.npmrc`) and should not be quoted as readers.

Cloudflare's Web Analytics beacon is edge auto-injected, so RUM still includes our sessions; the first-party number is the one to report. Page and click totals are sample-weighted estimates. Workers Paid includes 10 million data points per month, and Analytics Engine retains data for three months.

## Reading the logs

Page requests log `page_start` and each cache boundary with the ray, so a request that stalls is matchable to its lines. 5xx counts in raw analytics are **not** user-facing errors: every 504 in the day of 2026-11-21 was `requestSource: edgeWorkerCacheAPI`, Cloudflare's internal record of a `caches.default.match()` miss (its `PUT 204` partner is `cache.put`). Filter `requestSource: eyeball` for real requests; `cache.match` misses appear there as `originResponseStatus: 0`, which is normal and not evidence of a dead origin.

## Not yet

DDoS-Guard, image proxy, own player, R2.
