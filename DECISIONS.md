# Decisions

Numbered and settled. Change one only by adding a new entry that supersedes it.

1. **Nuxt 3 with `ssr: true`.** Server rendering is the distribution strategy; do not "simplify" to an SPA.
2. **Tailwind v4** with tokens in `app/assets/css/theme.css`. No CSS-in-JS, no component library at all.
3. **No backend, no database, no scraper in v1.** Data comes only from the feed in `API.md`. If something seems to need a server, write it under Deferred and continue.
4. **Playback is an external iframe** from the `sources[]` array, with a fallback chain. Never attempt to proxy or re-encode media in v1.
5. **No auth in v1.** Account UI goes through `useAccount()`, which returns `null` until v2.
6. **No ads in v1, but slots are reserved** with fixed dimensions via `AdSlot.vue` so v2 does not reflow. Superseded by 22.
7. **Deploy target is Cloudflare Workers.** Keep Nitro `node-server` working as the escape hatch. Host-specific code only in `nuxt.config.ts` and `wrangler.toml`.
8. **Poster images are hotlinked** from the feed's CDN. `loading="lazy"`, explicit `width`/`height`, `decoding="async"`. No image proxy in v1.
9. **No new dependency** without listing it in the task reply first; one that lands must be justified in a commit message.
10. **All copy is neutral**: "live event", "directory", "source", "player". Never "restream".
11. **HTML is edge-cached per generation**, never across one: the key carries the served generation, the host and the render-affecting query only. Only `200` HTML/XML without `Set-Cookie` or `Vary` is stored, and an entry dies at the next kickoff or final whistle, capped at 15 minutes. `/api/*` of our own is uncached.
12. **Dark is the default theme**, light must not be broken.
13. **`kwip.fyi` is canonical.** Mirrors (`kwip.lol` now, any later) serve identical pages but every page emits `<link rel="canonical">` and absolute `og:url` pointing at `https://kwip.fyi<path>`, and every mirror request 301s when `host !== kwip.fyi` (apex and `www` alike, path and query preserved). Canonical host lives in `runtimeConfig.public.canonicalHost`; no literal in components. Mirrors are never linked internally.
14. **The build target is the fixture feed**, `public/fixtures/`, base `/fixtures`. The live provider feed is an adapter chosen by `NUXT_PUBLIC_FEED_BASE` / `NUXT_PUBLIC_FEED_MIRROR_BASE`, and nothing in v1 may depend on who serves it.
15. **`sources[]` is type-agnostic and both types ship.** `type: "link"` renders as an outbound link, `type: "iframe"` as the embed. The fixtures use `link` because they point at rights holders; the live provider feed uses `iframe` because it embeds third-party players. Which one a source is, is the feed's business, not ours — `usePlayerSources()` orders the chain either way. We make no licensed-status claim for the embed feed.
16. **Mirrors are not only SEO.** They also keep the site reachable when a domain is blocked; the 301 in rule 13 still applies, so a blocked primary means a recorded host change, not a rebuild.
17. **Design borrows patterns, not code.** `DESIGN.md` is the reference set and its ranking is the order of work. Tokens only, dark first, nothing that needs a dependency without rule 9 sign-off.

18. **Workers Paid is required.** Free gives 10 ms CPU per request; SSR here costs 65–240 ms and dies with `error code: 1102`. Paid is $5/month and holds 30 M CPU-ms. Cold renders are still worth keeping cheap, and a route that can be served without rendering should be.
19. **Freshness does not depend on a deploy.** A GitHub Actions workflow publishes a packed, validated generation to private R2 on the pinger's four-minute beat; the Worker reads ranges of the newest one and falls back to the bundled seed only when the generation is unreadable. The publisher lives in `scripts/` with its own lockfile, so nothing runner-only reaches the Worker bundle.
20. **A missing path in a valid generation is authoritative.** Never back-fill one hole from the seed; render the normal unavailable state. Retry the seed only for the whole response, and only when the generation itself cannot be read.
21. **The refresh is triggered from outside GitHub.** GitHub's scheduler has never fired a `schedule` event for this repository, so `kwip-feed-cron` (a scheduled-only Worker on a five-minute trigger) dispatches the workflow when the manifest is missing or older than four minutes, skipping while a run is queued. The GitHub `schedule:` trigger stays in place so both converge if it recovers; duplicate dispatches queue behind the workflow's concurrency group rather than publishing twice. The pinger is a trigger, not a monitor. Superseded in part by rule 23: alerting moves into the pinger;
thresholds stay where the manifest age is already known.
22. **Money is our own click-under plus reserved banner slots.** The first qualifying source click per session opens an advertiser in a new tab through our own `/go/<placement>` redirect while the stream still loads in ours; 24/7 channels are excluded. Banners sit in fixed-dimension slots so nothing reflows, and never above the player. A homepage redirect is never taken — the event page is the product. Both sit behind `runtimeConfig.public.ads` and everything must still work with an ad blocker on. Ads are the only third-party runtime allowed on the page, which means v1 is no longer anonymous-by-default, and copy must stop claiming ad-free once the flag is on. Supersedes rule 6.
23. **The refresh alarm lives in the pinger, not in the thing it reports on.** `kwip-feed-cron` already reads
the manifest age every five minutes, so it is the only place that can tell a stopped refresh from a slow one
without another scheduler. It pages on sustained failure only — a 45-minute age across consecutive ticks,
`stalled`, a dispatch rejected twice, dead or expired credentials, a paused workflow — stays silent for the
first fifteen minutes, for a single provider failure and while `collector-state.json` carries `paused: true`.
One labelled issue is the state: comment at most every 30 minutes, close on the first healthy tick. It
authenticates on its own `GITHUB_ALERT_TOKEN` so the alarm survives the credential it reports on. Alerting is
best-effort and must never change a tick's refresh outcome, and it is bounded to five extra subrequests, six
on a cleanup tick. Supersedes the alerting clause of rule 21.
24. **The artwork is ours.** Every event's visual is built in CSS from its own team colours plus the two team
logos from the score match (rule 25) — a two-team gradient, the logos, and `vs`. A crest is painted in its own
team's colour, so on that end of the gradient the mark can vanish (measured at 1.04 contrast); every logo carries a
halo of the opposite polarity, mixed to `--banner-logo-halo-contrast` (4) against the field it sits on, so the
silhouette always has a ring to read against. Provider thumbnails are no
longer the default art and are not fetched. Home/away decides the sides: away on the left, home on the right. The provider's order is not the display
order; away-first is the convention we follow for listings and the fixture name itself, the same way
Google and ESPN list a match, while soccer scoreboards such as BBC, Sky and FotMob read home-first —
so the banner, the card title and the `<h1>` all read the same way round rather than the home side
jumping sides between sports.
No match, no logos, a missing colour or a failed logo all degrade to the gradient and the existing
`PosterFallback` monogram — never to a hole. Logos are hotlinked from the score provider's CDN with an
explicit box, `loading="lazy"` and `decoding="async"`, and no image proxy. Supersedes rule 8.
25. **Live scores are best-effort enrichment, never asserted.** The collector reads one public scoreboard per
league per tick and matches it to our fixtures by league, team and date; the result is published in the
generation as away/home `{ name, abbreviation, color, logo, score }` plus a state and a detail line (`Live`,
`Q3 7:42`, `Halftime`, `Final`). Which side is away comes from the provider, never from our fixture name
order. A fixture with no match renders exactly as today, with no partial score. The generation is the trust
boundary: the page renders what it carries and never fetches scores itself. Scores keep the same refresh
clock as everything else — a stopped refresh shows an older score and the existing stale notice, not a
guessed one.
26. **The first home slot is the top event.** It is the highest-viewed live event that also carries a source
which can play itself muted, falling back to the highest-viewed live event, then to the soonest kickoff when
nothing is live. Only zlive accepts a mute parameter (`?muted=1`); taifood ignores every one, so its frames
load paused (probe: `docs/top-event-probe.md`). Live and playable, the slot mounts the player muted, so the
front page shows a stream without a click; the frame mounts only when it intersects the viewport and the tab
is visible, and unmounts when it leaves either, because the stream runs at about 1.3 MB/s. Sound is opt-in on
tap and only on zlive, which remounts without `muted` inside the gesture. The card link covers the identity
column only; the player is a sibling, never inside the link. An auto-mounted top event does not itself count
as the money click of rule 22 — that stays the first source click inside the event page. Where the source
cannot play itself, the frame loads paused and nothing else about the slot changes.
27. **There is no longer an identity column, so the hero link is the plate.** Rule 26 said the card link
covers the identity column only; task 58 removed that column and a matched card is only the banner. On the
hero the banner becomes the plate at the top of the card, carrying state, scores, detail, viewers and
abbreviations as on any other card, and the link covers that plate. The player is the card's art directly
under it at a reserved 16:9 box, full-bleed, a sibling of the link and never inside it. The sound opt-in is
a real control in the plate, outside the link and the frame, so it never lands on the provider's own
controls; no provider control is ever overlaid. The card's height may grow by the reserved box when the
hero mounts, but nothing moves after that: the box is reserved whether or not a frame is present, so the
plate and the player never resize against each other. The box exists only when the event carries some embed; a
matched hero with none is banner-only like any other card, not a grey hole. Under `saveData` a zlive hero does
not mount by itself, because 16 MB of buffer is the user's choice to make: the plate button says "Play" and the
first tap mounts the frame, muted. Everything else in rule 26 stands.

28. **The hero player sits beside the plate, not under it.** Rule 27 put the box under the banner and the owner
found it too tall: at 1280 it was 693 px inside an 850 px viewport, so the fold was mostly player and the card
read as a picture with a caption. From the `md` breakpoint the hero card is two columns — the player on the
left, the plate on the right at its natural height, each roughly half the card — and the card's height is the
taller of the two, so the box no longer sets it. The player stays a sibling of the link with a reserved 16:9
box and the link stays the plate; the plate is no longer full-bleed, it is the right-hand column with the card's
own radius on its right corners. Below `md` the card is one column again, the plate is full width and the box
goes under it as rule 27 had it; the reserved box is 16:9 at every width, so a reflow between the two never
re-measures it. Sound control stays in the plate. Nothing else in rule 27 changes.

29. **A live score is allowed to be at most a minute old, and the page moves by itself.** The owner reported wrong
scores in the wild. They are not mapped wrong — every rendered digit matched the snapshot on 201 banners — they are
frozen: the snapshot only changes when a publish run lands, and the page's cache boundary was derived from the
event clock, so a live page could be served for a quarter of an hour while the card still said "Live". A selected
stream with `match.state === 'in'` therefore clamps its own cache boundary to 60 s, the same-origin
`/api/feed/streams` is refetched in an open tab on the same 60 s beat, and the freshness notice appears at fifteen
minutes, not twenty. Fifteen and not two, because the notice *replaces* the listing: the pinger ticks
every five minutes and a publish takes about two, so a healthy generation is seven to eleven minutes old and ten
fired on healthy publishes. Fifteen is the watchdog's own alert grace, so the notice now means what the alarm means.
The event clock still governs non-live pages.

The client poll, not the clamp, is what moves a score: the edge key already carries the generation, so a re-render
of the same generation yields the same digits and only the clock-derived text changes. The clamp is kept for that
text and for machines without JS, at a cost of up to five renders per live page per publish. Publish cadence
remains the floor: the page can never be fresher than the last generation, and a stalled publisher is the
remaining gap.

30. **The detail page shows its own match, and the state is not guessed from the clock.** The item's `match` is in
the payload and was unused, so a final event page showed "Live" and no score. The hero renders the item's own
`MatchBanner`, and that hero keeps moving: the item is polled while its match is `in`, and also while it is `pre`
and the window has opened, so a page opened a minute before kickoff cannot stay frozen on "Upcoming". The pill
maps `match.state` — `post` to Final, `in` to Live, `pre` to Upcoming while the window is open — instead of
comparing `now` to `endsAt`. A `pre` match more than fifteen minutes past its kickoff says **Delayed** instead, on
the pill and in the banner state, while it keeps polling: the provider lag is real and "Upcoming" beside a kickoff
that has gone is the contradiction. The page title and `<h1>` take the same away-first order as the banner, in the
heading fallback and the seed document too, so the title and the digits can never read the result opposite ways.
A hidden tab skips its beats; on becoming visible it refreshes once so the first thing seen is current.

31. **Live score observations can advance independently of the feed.** This supersedes the publication cadence
and client trust-boundary clauses in rules 25 and 29. A scheduled score collector reads the validated listing and
shares one scoreboard request per eligible league per scheduled minute. It writes a separate bounded score object
and leaves the feed manifest and packed listing untouched. The full publisher records a stable provider match
reference and the observation time of each league in the immutable score provenance of each packed generation.
Re-verifying an unchanged payload does not advance its score provenance.

With the live-score flag enabled, a visible browser fetches that object through a read-only same-origin API after
hydration, then checks about every thirty seconds while an eligible fixture is present. The feed remains authoritative
for which events exist and supplies the server-rendered and fallback scores. An update must belong to the same
fixture and be newer than the selected score, accounting for the upstream cache interval. Newer corrections can
lower a score. An empty or failed score read leaves the selected observation in place while its fixture is eligible.
The existing stale-feed notice, server cache boundary, and source refresh schedule remain in effect. The flag is off
by default, and a production rollout requires evidence that the collector and browser meet the intended refresh
timing on real games.


32. **Monitor live score freshness from the feed pinger.** A separate minute trigger in
`kwip-feed-cron` checks a fresh, validated listing for eligible live fixtures and matches
them to the score collector's observations by fixture identity. An unchanged score is
healthy when its observation time advances. A missing or stale observation gets six
minutes of grace and requires confirmation in a distinct scheduled slot at least
50 seconds later. Quiet listings and invalid or stale listing evidence suppress new
alerts. Close an existing issue only with positive recovery evidence.

The score watchdog uses `cron-score-alert.json` in the existing watchdog bucket and
one `score-stale` issue with comments at most every 30 minutes. Only
`GITHUB_ALERT_TOKEN` authorizes score issue requests. The mode defaults to `off`.
The `shadow` mode logs intended actions without issue requests, and `on` enables
delivery with a separate observation history. Each score tick uses at most eight
subrequests. The five-minute refresh and its rule 23 budget are independent.

33. **Viewers can delay the game-page scoreboard.** The default follows rule 31. On an
eligible game page, the viewer can choose an approximate offset of 30 seconds or one,
two or five minutes. The page keeps a bounded history of accepted observations for
this fixture in memory. It displays the newest observation at or before the delayed
time, or a waiting message until such an observation is available. The offset and
history reset on reload or a different fixture.

The offset uses score receipt timestamps. Playback position, buffering and source
latency are controlled by the third-party embed, so the viewer sets the offset.
The score collector, freshness warning, polling cadence and other pages follow
rules 31 and 32.

34. **NBA box scores are optional game-page data.** The Stats panel and same-origin
read route default to off. The route reads normalized snapshots from a separate
private R2 binding and verifies the current listing path, ID, kickoff and trusted
score reference. Each snapshot is bounded to 32 KiB and carries its own receipt.
The panel requests data only while it is open and visible. Choosing a score delay
pauses stats and withholds current values. The score collector, feed publisher and
player continue to run independently.

Use synthetic fixtures for the initial integration. Enable public Stats only after
the data source is approved for production display and preview confirms live and
final box scores across multiple games. Provider calls belong to the collector.
The read route serves only the normalized object for the current game.

## Deferred (do not build, just note)

- Accounts, watchlist, notifications
- Own player with multi-source health checks
- Search
- Native apps
