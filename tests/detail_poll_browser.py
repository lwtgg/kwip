"""The detail hero keeps moving across kickoff and stops at the whistle (rules 29 and 30).

Run from the repo root against a finished build:
    uv run --with playwright python tests/detail_poll_browser.py .output

The page clock is Playwright's fake clock, advanced a second at a time with a short real pause so
each 1.5 s fetch deadline never outruns its own response; a 60 s tick costs about 1.6 s of wall
time. Fixture times are fixed against one base instant; only the match state and score move.
"""
import argparse
from collections import Counter
import copy
import json
import re
from pathlib import Path
import sys
import tempfile
import time

from playwright.sync_api import TimeoutError as PlaywrightTimeout, expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from click_under_browser import worker  # noqa: E402

URI = 'basketball/hou-mia'
ITEM = '/fixtures/stream.json'
LIST = '/fixtures/streams.json'


def side(name, abbreviation, score):
    return dict(name=name, abbreviation=abbreviation, color=None, logo=None, score=score)


def match(state, away, home, detail):
    return dict(state=state, detail=detail, away=side('Miami Heat', 'MIA', away), home=side('Houston Rockets', 'HOU', home))


class Fixtures:
    def __init__(self, assets, base):
        self.assets = assets / 'fixtures'
        self.base = base
        self.detail = json.loads((self.assets / 'stream.json').read_text())
        self.listing = json.loads((self.assets / 'streams.json').read_text())

    def write(self, state, away, home, detail, starts_at, ends_at, timestamp=None):
        item = copy.deepcopy(self.detail)
        item['timestamp'] = timestamp if timestamp is not None else self.base
        item['data'].update(starts_at=starts_at, ends_at=ends_at, match=match(state, away, home, detail))
        (self.assets / 'stream.json').write_text(json.dumps(item))
        listing = copy.deepcopy(self.listing)
        listing['timestamp'] = item['timestamp']
        for category in listing['streams']:
            for event in category['streams']:
                if event['uri_name'] == URI:
                    event.update(starts_at=starts_at, ends_at=ends_at, match=match(state, away, home, detail))
        (self.assets / 'streams.json').write_text(json.dumps(listing))


class DetailPage:
    def __init__(self, browser, origin, base, assets):
        self.context = browser.new_context(viewport={'width': 1280, 'height': 900})
        # The fixture worker serves these as static assets with max-age=30; a fake clock moves
        # minutes of page time in a second of wall time, so read the file on every request.
        self.context.route(f'{origin}/fixtures/stream*.json', lambda route: route.fulfill(
            body=(assets / route.request.url.split('?')[0].rsplit('/', 1)[-1]).read_bytes(),
            content_type='application/json',
            headers={'cache-control': 'no-store'},
        ))
        self.page = self.context.new_page()
        self.requests = Counter()
        self.page.on('request', self._count)
        # The Python binding passes the instant in seconds; Playwright fakes `Date` from it.
        self.page.clock.install(time=base)
        self._load(origin)
        self.hero = self.page.locator('.match-banner[data-scale=hero]')
        self.pill = self.page.locator('h1 + div > span').first
        # The zero-delay arm fires during load, so it is already spent by the time goto returns;
        # keep that count or the assertion after it only ever proves the interval.
        self.loaded = self.requests[ITEM]
        self.requests.clear()

    def _load(self, origin):
        """`wrangler dev` occasionally drops a JS chunk (`ERR_INCOMPLETE_CHUNKED_ENCODING`); the SSR
        markup then looks correct while nothing polls, so wait for the client and reload once."""
        for attempt in range(3):
            self.page.goto(f'{origin}/live/{URI}', wait_until='networkidle')
            try:
                self.page.wait_for_selector('html[data-hydrated]', timeout=8000)
                return
            except PlaywrightTimeout:
                if attempt == 2:
                    raise

    def _count(self, request):
        path = request.url.split('?')[0]
        for name in (ITEM, LIST):
            if path.endswith(name):
                self.requests[name] += 1

    def tick(self, seconds):
        """Advance the page clock in steps so a started fetch beats its 1.5 s fake deadline.

        A single `run_for` would fire the poll timer and the feed's abort timer in the same
        jump, aborting every fetch; a short real pause per step lets the response land.
        """
        for _ in range(seconds):
            self.page.clock.run_for(1000)
            self.page.wait_for_timeout(25)
        self.page.wait_for_load_state('networkidle')
        self.page.wait_for_timeout(100)

    def tick_until(self, predicate, seconds):
        """Advance in sub-second steps so a change is seen mid-animation, not after it settled."""
        for _ in range(seconds * 4):
            self.page.clock.run_for(250)
            self.page.wait_for_timeout(25)
            if predicate():
                return True
        return False

    def state_ratio(self):
        """The state line's centre as a share of the banner's height, which is what the fit targets."""
        return self.hero.evaluate("""b => {
          const line = b.querySelector('.banner-status-tier:first-child .banner-status-line');
          const box = b.getBoundingClientRect(), lb = line.getBoundingClientRect();
          return (lb.top + lb.height / 2 - (box.top + box.height / 2)) / box.height;
        }""")

    def scores(self):
        return self.hero.locator('.banner-score').all_inner_texts()

    def tiers(self):
        return self.hero.locator('.banner-status-line').all_inner_texts()

    def close(self):
        self.context.close()


def check(failures, label, condition, detail):
    status = 'ok' if condition else 'FAIL'
    print(f'  {status}: {label} ({detail})', flush=True)
    if not condition:
        failures.append(f'{label}: {detail}')


def kickoff_and_whistle(browser, origin, fixtures, failures, evidence):
    """Loaded at pre outside the margin; the window opens, kickoff lands, then the final."""
    t0 = fixtures.base
    starts, ends = t0 + 200, t0 + 7200
    fixtures.write('pre', None, None, '', starts, ends)
    page = DetailPage(browser, origin, t0, fixtures.assets)
    try:
        expect(page.hero).to_be_visible()
        expect(page.hero.locator('[role=progressbar]')).to_have_count(0)
        check(failures, 'pre: hero reads Upcoming', 'Upcoming' in page.tiers(), page.tiers())
        check(failures, 'pre: pill reads Upcoming', page.pill.inner_text().startswith('Upcoming'), page.pill.inner_text())
        check(failures, 'pre, outside the margin: item not fetched on load', page.loaded == 0, page.loaded)

        page.tick(61)  # t0+61: the 120 s margin opens at t0+80
        check(failures, 'pre, before the margin: item not polled', page.requests[ITEM] == 0, dict(page.requests))
        evidence['pre, before margin (61 s)'] = dict(page.requests)
        page.requests.clear()

        page.tick(29)  # t0+90: margin open, the item poll is armed
        page.tick(55)  # t0+145: first item tick at t0+140, still pre
        fixtures.write('in', 1, 0, "2'", starts, ends)
        page.tick(60)  # t0+205: tick at t0+200 reads the kickoff
        expect(page.hero.locator('.banner-score')).to_have_count(2, timeout=5000)
        check(failures, 'pre -> in: hero shows its own score', page.scores() == ['1', '0'], page.scores())
        check(failures, 'pre -> in: hero reads Live', 'Live' in page.tiers(), page.tiers())
        check(failures, 'pre -> in: pill reads Live', page.pill.inner_text() == 'Live', page.pill.inner_text())
        evidence['pre -> in (t0+61 .. t0+205)'] = dict(page.requests)
        # One fetch when the 120 s margin opens (t0+80), then one per 60 s beat (t0+140, t0+200).
        check(failures, 'pre -> in: item polled from the margin', page.requests[ITEM] == 3, dict(page.requests))
        page.requests.clear()

        page.page.wait_for_timeout(400)
        placed = page.state_ratio()
        fixtures.write('post', 2, 1, 'Final', starts, ends)
        # t0+265: tick at t0+260 reads the final; stop as soon as the digits swap so the band is
        # sampled while the entrance is still running.
        assert page.tick_until(lambda: page.scores() == ['2', '1'], 70), page.scores()
        raised = page.state_ratio()
        page.tick(2)
        page.page.wait_for_timeout(600)
        check(failures, 'in -> post: hero reads Final', 'Final' in page.tiers(), page.tiers())
        check(failures, 'in -> post: hero score moved', page.scores() == ['2', '1'], page.scores())
        check(failures, 'in -> post: pill reads Final', page.pill.inner_text() == 'Final', page.pill.inner_text())
        # The score's entrance is a translate, so the fit that ran on the change saw a raised digit;
        # the band has to come back to where it was once the animation settles.
        check(failures, 'in -> post: the score entrance moves the band', raised != placed,
              (round(placed, 3), round(raised, 3)))
        # The state lands 0.28 of the banner above the centre; a raised digit must not keep it elsewhere.
        check(failures, 'in -> post: state band settles after the score animation',
              abs(page.state_ratio() + 0.28) <= 0.02,
              (round(placed, 3), round(raised, 3), round(page.state_ratio(), 3)))
        evidence['in -> post, the final tick (60 s)'] = dict(page.requests)
        page.requests.clear()

        expect(page.page.get_by_text('This event has ended.', exact=False)).to_be_visible()
        expect(page.hero.locator('[role=progressbar]')).to_have_count(0)
        fixtures.write('post', 3, 1, 'Final', starts, ends)
        for _ in range(3):
            page.tick(61)
        assert page.scores() == ['3', '1'], page.scores()

        check(failures, 'post: item polls once more', page.requests[ITEM] == 1, dict(page.requests))
        check(failures, 'post: list keeps polling', page.requests[LIST] == 3, dict(page.requests))
        evidence['post, after the final (183 s)'] = dict(page.requests)

    finally:
        page.close()


def pill_contradictions(browser, origin, fixtures, failures, evidence):
    t0 = fixtures.base
    fixtures.write('pre', None, None, '', t0 - 30, t0 + 7200)
    page = DetailPage(browser, origin, t0, fixtures.assets)
    try:
        expect(page.hero).to_be_visible()
        expect(page.hero.locator('[role=progressbar]')).to_have_count(0)
        check(failures, 'pre past kickoff: hero reads Upcoming', 'Upcoming' in page.tiers(), page.tiers())
        check(failures, 'pre past kickoff: pill reads Upcoming, not Live', page.pill.inner_text() == 'Upcoming', page.pill.inner_text())
        # Well under the 60 s cadence, so this is the zero-delay arm and not a beat. Wait for it
        # rather than sampling once: the arm is set after hydration, which races `networkidle`.
        page.page.wait_for_timeout(500)
        for _ in range(20):
            if page.loaded + page.requests[ITEM]:
                break
            page.page.wait_for_timeout(100)
        check(failures, 'pre past kickoff: item fetched at once', page.loaded + page.requests[ITEM] >= 1,
              page.loaded + page.requests[ITEM])
        page.tick(61)
        check(failures, 'pre past kickoff: item keeps polling', page.requests[ITEM] >= 1, dict(page.requests))
        evidence['pre past kickoff (61 s)'] = dict(page.requests)
    finally:
        page.close()

    fixtures.write('pre', None, None, '', t0 - 1200, t0 + 7200)
    page = DetailPage(browser, origin, t0, fixtures.assets)
    try:
        expect(page.hero).to_be_visible()
        expect(page.hero.locator('[role=progressbar]')).to_have_count(0)
        check(failures, 'pre long past kickoff: hero reads Delayed', 'Delayed' in page.tiers(), page.tiers())
        check(failures, 'pre long past kickoff: pill reads Delayed', page.pill.inner_text() == 'Delayed', page.pill.inner_text())
        # Well under the 60 s cadence, so this is the zero-delay arm and not a beat. Wait for it
        # rather than sampling once: the arm is set after hydration, which races `networkidle`.
        page.page.wait_for_timeout(500)
        for _ in range(20):
            if page.loaded + page.requests[ITEM]:
                break
            page.page.wait_for_timeout(100)
        check(failures, 'pre long past kickoff: item fetched at once', page.loaded + page.requests[ITEM] >= 1,
              page.loaded + page.requests[ITEM])
        page.tick(61)
        check(failures, 'pre long past kickoff: item keeps polling', page.requests[ITEM] >= 1, dict(page.requests))
        evidence['pre long past kickoff (61 s)'] = dict(page.requests)
    finally:
        page.close()

    fixtures.write('in', 3, 3, 'OT', t0 - 9000, t0 - 60)
    page = DetailPage(browser, origin, t0, fixtures.assets)
    try:
        expect(page.hero).to_be_visible()
        check(failures, 'in past the window: hero reads Live', 'Live' in page.tiers(), page.tiers())
        check(failures, 'in past the window: pill reads Live, not Ended', page.pill.inner_text() == 'Live', page.pill.inner_text())
        expect(page.page.get_by_text('This event has ended.', exact=False)).to_have_count(0)
        # Already live: polling starts on mount and the first beat is the cadence, not a zero-delay arm.
        page.tick(61)
        check(failures, 'in past the window: item polls on the cadence', page.requests[ITEM] == 1, dict(page.requests))
        evidence['in past the window (61 s)'] = dict(page.requests)
    finally:
        page.close()


def toggle_visibility(page, visible):
    page.evaluate("""visible => {
      Object.defineProperty(document, 'hidden', {value: !visible, configurable: true});
      document.dispatchEvent(new Event('visibilitychange'));
    }""", visible)


def visibility_refresh(browser, origin, fixtures, state):
    base = fixtures.base
    fixtures.write(state, 3, 1, 'Live' if state == 'in' else 'FT', base - 3600, base + 3600)
    page = DetailPage(browser, origin, base, fixtures.assets)
    try:
        # Let the first live beat run or the final page spend its one extra item beat.
        page.tick(61)
        if state == 'in':
            assert page.requests == {ITEM: 1, LIST: 1}, page.requests
        page.requests.clear()

        # Each return has time to complete before the next toggle, so request deduplication
        # alone cannot hide a missing visibility throttle.
        toggles = 5 if state == 'in' else 1
        for _ in range(toggles):
            toggle_visibility(page.page, False)
            page.page.wait_for_timeout(100)
            toggle_visibility(page.page, True)
            page.page.wait_for_timeout(300)

        counts = dict(page.requests)
        print(f'{state}: {toggles} visibility returns -> {counts}', flush=True)
        assert counts == {ITEM: 1, LIST: 1}, (state, counts)
    finally:
        page.close()


def listing_kickoff(browser, origin, fixtures):
    base = fixtures.base
    fixtures.write('pre', None, None, 'Scheduled', base + 30, base + 7200, timestamp=base - 960)
    with browser.new_context() as context:
        page = context.new_page()
        page.clock.install(time=base)
        page.route(f'{origin}{LIST}', lambda route: route.fulfill(
            body=(fixtures.assets / 'streams.json').read_bytes(), content_type='application/json',
            headers={'cache-control': 'no-store'},
        ))
        page.goto(origin, wait_until='networkidle')
        page.wait_for_selector('html[data-hydrated]')
        notice = page.get_by_role('status').filter(has_text='The last update was at least 15 minutes ago.')
        expect(notice).to_be_visible()
        fixtures.write('in', 0, 0, "2'", base + 30, base + 7200, timestamp=base)
        page.clock.fast_forward(61_000)
        expect(notice).to_have_count(0)
        expect(page.get_by_role('region', name='Featured event').get_by_role('link')).to_have_accessible_name(
            re.compile("Live\\. 3'"))


def stale_minute(browser, origin, fixtures):
    base = fixtures.base
    fixtures.write('in', 1, 0, "58'", base - 3600, base + 7200, timestamp=base - 180)
    page = DetailPage(browser, origin, base, fixtures.assets)
    try:
        assert "61'" in page.tiers(), page.tiers()
        toggle_visibility(page.page, False)
        page.page.clock.fast_forward(120 * 60_000)
        expect(page.hero.get_by_text("58'", exact=True)).to_be_visible()
        assert 'Listed live · Unconfirmed' in page.tiers(), page.tiers()
        expect(page.pill).to_have_text('Listed live· Unconfirmed')
        expect(page.hero.locator('xpath=../span')).to_contain_text("Listed live · Unconfirmed. 58'")
        assert not page.requests, page.requests
    finally:
        page.close()


def check_stale_refresh(browser, origin, fixtures):
    base = fixtures.base
    fixtures.write('post', 80, 79, 'Final', base - 3600, base - 60)
    path = fixtures.assets / 'streams.json'
    stale = dict(json.loads(path.read_text()), timestamp=base - 960)
    path.write_text(json.dumps(stale))
    with browser.new_context() as context:
        page = context.new_page()
        page.goto(origin, wait_until='networkidle')
        page.wait_for_selector('html[data-hydrated]')
        notice = page.get_by_role('status').filter(has_text='The last update was at least 15 minutes ago.')
        refresh = notice.get_by_role('button')
        calls = []
        page.route(f'{origin}{LIST}', lambda route: calls.append(route))

        refresh.focus()
        page.keyboard.press('Enter')
        expect(refresh).to_be_focused()
        expect(refresh).to_have_attribute('aria-disabled', 'true')
        expect(refresh).to_have_attribute('aria-busy', 'true')
        expect(refresh).to_have_text('Checking…')
        assert len(calls) == 1, len(calls)
        page.keyboard.press('Enter')
        expect(refresh).to_be_focused()
        assert len(calls) == 1, len(calls)
        calls.pop().fulfill(json=dict(stale, fromCache=True, fromSnapshot=True))
        expect(notice).to_contain_text('Checked just now — no newer listing')
        expect(refresh).to_be_enabled()
        expect(refresh).to_be_focused()
        expect(refresh).to_have_attribute('aria-busy', 'false')

        refresh.click()
        expect(refresh).to_be_disabled()
        assert len(calls) == 1, len(calls)
        calls.pop().fulfill(json=dict(stale, timestamp=base, fromCache=True, fromSnapshot=True))
        expect(notice).to_have_count(0)

def structured_data(browser, origin, fixtures):
    item = copy.deepcopy(fixtures.detail)
    listing = copy.deepcopy(fixtures.listing)
    listing['timestamp'] = fixtures.base
    name = 'Basketball at the Arena'
    fields = dict(name=name, starts_at=fixtures.base - 60, ends_at=fixtures.base + 3600)
    item['data'].update(fields)
    item['data'].pop('match', None)
    for category in listing['streams']:
        for event in category['streams']:
            if event['uri_name'] == URI:
                event.update(fields)
                event.pop('match', None)
    (fixtures.assets / 'stream.json').write_text(json.dumps(item))
    (fixtures.assets / 'streams.json').write_text(json.dumps(listing))

    page = browser.new_page()
    try:
        assert page.goto(origin + '/c/basketball', wait_until='domcontentloaded').ok
        assert name in page.locator('main').inner_text()
        payloads = page.locator('script[type="application/ld+json"]').all_text_contents()
        assert all(json.loads(payload).get('@type') != 'SportsEvent' for payload in payloads)

        item['data']['name'] = 'Basketball showcase'
        (fixtures.assets / 'stream.json').write_text(json.dumps(item))
        assert page.goto(f'{origin}/live/{URI}', wait_until='domcontentloaded').ok
        payloads = page.locator('script[type="application/ld+json"]').all_text_contents()
        event = next(data for payload in payloads if (data := json.loads(payload)).get('@type') == 'SportsEvent')
        assert event['name'] == item['data']['name']
        assert all(field not in event for field in ('competitor', 'awayTeam', 'homeTeam'))
        print('Category and no-matchup detail structured data passed', flush=True)
    finally:
        page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    failures, evidence = [], {}
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        directory = Path(tmp)
        with worker(directory, 'poll', args.output.resolve(), '', False) as origin:
            fixtures = Fixtures(directory / 'poll-assets', int(time.time()))
            browser = pw.chromium.launch()
            try:
                structured_data(browser, origin, fixtures)
                print('kickoff and whistle:', flush=True)
                kickoff_and_whistle(browser, origin, fixtures, failures, evidence)
                print('pill contradictions:', flush=True)
                pill_contradictions(browser, origin, fixtures, failures, evidence)
                visibility_refresh(browser, origin, fixtures, 'post')
                visibility_refresh(browser, origin, fixtures, 'in')
                print('stale refresh feedback:', flush=True)
                check_stale_refresh(browser, origin, fixtures)
                listing_kickoff(browser, origin, fixtures)
                stale_minute(browser, origin, fixtures)
            finally:
                browser.close()
    print('requests:', json.dumps(evidence, indent=2))
    if failures:
        print(f'{len(failures)} failed', file=sys.stderr)
        sys.exit(1)
    print('all passed')


if __name__ == '__main__':
    main()
