"""The game stats panel on an NBA detail page, against the Cloudflare fixture build.

Run from the repo root against a finished build:
    uv run --with playwright python tests/live_game_stats_browser.py .output --browser chromium
    uv run --with playwright python tests/live_game_stats_browser.py .output --browser webkit

Polling scenarios use intercepted snapshots. The R2 integration case requests
the actual API with an object produced from the hand-authored provider batch.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from click_under_browser import PLAYER, worker  # noqa: E402
from detail_poll_browser import URI  # noqa: E402
from live_score_overlay_browser import OTHER_URI, PATH, REF, snapshot_objects  # noqa: E402

OTHER_REF = 'espn:nba:102:103'
STATS = '/api/game-stats/'
POLL_S = 45
PAUSED = 'Stats are paused while score timing is delayed.'
DELAYED = 'Stats updates are delayed.'
UNAVAILABLE = 'Stats are not available for this game right now.'


def totals(points):
    return dict(points=points, fieldGoalsMade=10, fieldGoalsAttempted=21, threePointersMade=3, threePointersAttempted=9,
                freeThrowsMade=4, freeThrowsAttempted=5, rebounds=12, offensiveRebounds=3, assists=7, turnovers=4)


def row(pid, name, points, *, dnp=False, minutes=12, rebounds=3, assists=2, starter=True):
    if dnp:
        return dict(id=pid, name=name, position=None, starter=False, dnp=True, minutes=None, points=None, rebounds=None, assists=None)
    return dict(id=pid, name=name, position='G', starter=starter, dnp=False, minutes=minutes, points=points, rebounds=rebounds, assists=assists)


def snapshot(game, observed_ms, *, lead=10, order=None, state='in', clock='Q1 7:00'):
    uri, fixture_id, starts, ref = game
    away = [row('a1', 'Avery Lead', lead), row('a2', 'Bench Rest', None, dnp=True),
            row('a3', 'Casey Unknown', None, minutes=None, rebounds=None, assists=None, starter=False)]
    if order:
        away = [next(item for item in away if item['id'] == pid) for pid in order]
    return dict(
        schema=1, path=f'streams/{uri}', id=fixture_id, startsAt=starts, ref=ref, providerGameId=ref.split(':')[2],
        observedAt=observed_ms, state=state, period=1, clock=clock,
        away=dict(id='14', name='Miami Heat', abbreviation='MIA', totals=totals(lead + 2), players=away),
        home=dict(id='10', name='Houston Rockets', abbreviation='HOU', totals=totals(8),
                  players=[row('h1', 'Harper Home', 8), row('h2', 'Hollis Zero', 0)]),
    )


class StatsPage:
    """One context with the player stubbed and the stats route answered from `self.reply`."""

    def __init__(self, browser, origin, now, *, width, height=900, intercept=True):
        self.context = browser.new_context(viewport={'width': width, 'height': height})
        self.context.add_init_script('Math.random = () => 0.5')
        self.context.route(f'{PLAYER}/**', lambda route: route.fulfill(
            # A routed cross-origin frame has no resource timing, so the stub announces itself
            # the way PlayerFrame accepts; otherwise its load deadline moves the chain on.
            body="<p>player</p><script>parent.postMessage('ready', '*')</script>", content_type='text/html'))
        self.origin = origin
        self.clock_ms = now * 1000
        self.requests = []
        self.held = []
        self.reply = lambda path: (404, None)
        if intercept:
            self.context.route(f'{origin}{STATS}**', self._answer)
        self.page = self.context.new_page()
        self.frame_loads = 0
        self.page.on('framenavigated', self._frame)
        self.page.clock.install(time=now)

    def _frame(self, frame):
        if frame.url.startswith(PLAYER):
            self.frame_loads += 1

    def _answer(self, route):
        path = route.request.url.split('?')[0][len(self.origin):]
        self.requests.append(path)
        status, body = self.reply(path)
        if status == 'hold':
            self.held.append(route)
            return
        route.fulfill(status=status, body=json.dumps(body) if body is not None else 'missing',
                      content_type='application/json', headers={'cache-control': 'no-store'})

    def open(self, uri=URI):
        self.page.goto(f'{self.origin}/live/{uri}', wait_until='networkidle')
        self.page.wait_for_selector('html[data-hydrated]')
        self.player = self.page.get_by_role('region', name='Event player')
        self.toggle = self.player.get_by_role('button', name='Stats', exact=True)
        self.panel = self.page.locator('#game-stats-panel')
        self.status = self.panel.locator('[data-stats-status]')

    def advance(self, seconds):
        self.clock_ms += seconds * 1000
        self.page.clock.fast_forward(seconds * 1000)
        self.page.wait_for_timeout(150)

    def poll(self):
        """Advance one stats beat and wait for its request to settle."""
        before = len(self.requests)
        self.advance(POLL_S)
        deadline = time.monotonic() + 5
        while len(self.requests) == before and time.monotonic() < deadline:
            self.page.wait_for_timeout(50)
        assert len(self.requests) == before + 1, (before, self.requests)
        self.page.wait_for_timeout(150)

    def mark_frame(self):
        self.page.evaluate("window.statsFrame = document.querySelector('section[aria-label=\"Event player\"] iframe')")
        assert self.page.evaluate('!!window.statsFrame'), 'No player frame'

    def same_frame(self):
        return self.page.evaluate("document.querySelector('section[aria-label=\"Event player\"] iframe') === window.statsFrame")

    def focused_toggle(self):
        return self.page.evaluate("document.activeElement?.matches('[data-stats-toggle]') === true")

    def cell(self, pid, column):
        return self.panel.locator(f'tr[data-player-id="{pid}"] td').nth(column)

    def close(self):
        self.context.close()


def report(label):
    print(f'  ok: {label}', flush=True)


def opening_refresh_and_outage(browser, origin, now, game):
    stats = StatsPage(browser, origin, now, width=1280)
    try:
        state = {'lead': 10, 'order': None, 'fail': False, 'observed': None}
        stats.reply = lambda path: (500, {'error': 'unavailable'}) if state['fail'] else (
            200, snapshot(game, state['observed'] or stats.clock_ms, lead=state['lead'], order=state['order']))
        stats.open()
        expect(stats.toggle).to_have_attribute('aria-expanded', 'false')
        stats.advance(120)
        assert stats.requests == [], stats.requests
        report('no stats request before the panel opens')
        stats.mark_frame()
        loads = stats.frame_loads

        stats.toggle.focus()
        stats.page.keyboard.press('Enter')
        expect(stats.panel).to_be_visible()
        expect(stats.toggle).to_have_attribute('aria-expanded', 'true')
        expect(stats.cell('a1', 1)).to_have_text('10')
        assert stats.requests == [f'{STATS}{URI}'], stats.requests
        assert stats.focused_toggle(), 'Focus left the toggle on open'
        expect(stats.panel.locator('tr[data-player-id="a2"]')).to_contain_text('DNP')
        expect(stats.cell('a3', 0)).to_contain_text('—')
        expect(stats.cell('h2', 1)).to_have_text('0')
        for heading in ('Leaders', 'Players', 'Team stats'):
            expect(stats.panel.get_by_role('heading', name=heading, exact=True)).to_be_visible()
        frame = stats.page.locator('section[aria-label="Event player"] iframe').bounding_box()
        panel = stats.panel.bounding_box()
        assert frame and panel and panel['x'] >= frame['x'] + frame['width'] - 1, (frame, panel)
        assert abs(panel['y'] - stats.player.bounding_box()['y']) < 2, (panel, stats.player.bounding_box())
        assert frame['width'] >= 560, frame
        assert stats.page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        stats.page.screenshot(path=str(Path(tempfile.gettempdir()) / f'stats-wide-{browser.browser_type.name}.png'))
        report('keyboard open shows the companion panel beside the player and keeps focus on Stats')

        state.update(lead=14, order=['a3', 'a1', 'a2'])
        stats.poll()
        expect(stats.cell('a1', 1)).to_have_text('14')
        order = stats.panel.locator('[data-stats-team=away] tbody tr').evaluate_all('rows => rows.map(r => r.dataset.playerId)')
        assert order == ['a1', 'a2', 'a3'], order
        assert stats.same_frame() and stats.frame_loads == loads, (stats.frame_loads, loads)
        report('a refresh updates totals in stable row order without remounting the player')

        state['fail'] = True
        stats.poll()
        expect(stats.cell('a1', 1)).to_have_text('14')
        expect(stats.status).not_to_contain_text(UNAVAILABLE)
        expect(stats.status).not_to_contain_text(DELAYED)
        for _ in range(3):
            stats.poll()
        expect(stats.status).to_contain_text(DELAYED)
        expect(stats.cell('a1', 1)).to_have_text('14')
        report('failed polls keep the last trusted stats and show delayed after three minutes')

        state.update(fail=False, lead=16)
        stats.poll()
        expect(stats.cell('a1', 1)).to_have_text('16')
        expect(stats.status).not_to_contain_text(DELAYED)
        # An older observation never replaces the shown one.
        state.update(lead=2, observed=stats.clock_ms - 30 * 60_000)
        stats.poll()
        expect(stats.cell('a1', 1)).to_have_text('16')
        state.update(observed=None, lead=16)
        report('recovery clears the delay and an older snapshot is ignored')

        stats.panel.get_by_role('button', name='Close game stats').focus()
        stats.page.keyboard.press('Escape')
        expect(stats.panel).to_have_count(0)
        expect(stats.toggle).to_have_attribute('aria-expanded', 'false')
        assert stats.focused_toggle(), 'Escape did not return focus to Stats'
        count = len(stats.requests)
        stats.advance(POLL_S * 3)
        assert len(stats.requests) == count, stats.requests[count:]
        report('Escape closes, returns focus and stops polling')

        state['lead'] = 17
        stats.page.keyboard.press('Enter')
        expect(stats.cell('a1', 1)).to_have_text('17')
        assert len(stats.requests) == count + 1
        stats.page.evaluate("""() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
          document.dispatchEvent(new Event('visibilitychange'))
        }""")
        stats.advance(POLL_S * 3)
        assert len(stats.requests) == count + 1, stats.requests[count:]
        state['lead'] = 18
        stats.page.evaluate("""() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
          document.dispatchEvent(new Event('visibilitychange'))
        }""")
        expect(stats.cell('a1', 1)).to_have_text('18')
        assert len(stats.requests) == count + 2
        report('a hidden tab skips its beats and refreshes once on return')

        stats.panel.get_by_role('button', name='Close game stats').click()
        expect(stats.panel).to_have_count(0)
        assert stats.focused_toggle(), 'Close did not return focus to Stats'
        assert stats.same_frame() and stats.frame_loads == loads, (stats.frame_loads, loads)
        report('closing returns focus and the player frame was never remounted')
    finally:
        stats.close()


def score_delay(browser, origin, now, game):
    stats = StatsPage(browser, origin, now, width=1280)
    try:
        state = {'hold': False, 'lead': 10}
        stats.reply = lambda path: ('hold', None) if state['hold'] else (200, snapshot(game, stats.clock_ms, lead=state['lead']))
        stats.open()
        timing = stats.page.get_by_role('combobox', name='Score timing')
        stats.toggle.click()
        expect(stats.cell('a1', 1)).to_have_text('10')

        state['hold'] = True
        stats.poll()
        assert len(stats.held) == 1
        timing.select_option(label='30 seconds behind')
        expect(stats.status).to_contain_text(PAUSED)
        expect(stats.panel.locator('table')).to_have_count(0)
        stats.held.pop().fulfill(status=200, body=json.dumps(snapshot(game, stats.clock_ms, lead=99)),
                                 content_type='application/json')
        stats.page.wait_for_timeout(500)
        expect(stats.panel.locator('table')).to_have_count(0)
        assert '99' not in stats.panel.inner_text() and 'Avery Lead' not in stats.panel.inner_text()
        count = len(stats.requests)
        stats.advance(POLL_S * 3)
        assert len(stats.requests) == count, stats.requests[count:]
        report('a score delay withholds stats, drops the in-flight response and stops polling')

        state.update(hold=False, lead=20)
        timing.select_option(label='Live')
        expect(stats.cell('a1', 1)).to_have_text('20')
        assert len(stats.requests) == count + 1
        expect(stats.status).not_to_contain_text(PAUSED)
        report('returning score timing to Live fetches current stats again')
    finally:
        stats.close()


def cross_game_and_final(browser, origin, now, game, other):
    stats = StatsPage(browser, origin, now, width=1280)
    try:
        state = {'mode': 'own', 'held': False}

        def reply(path):
            if state['held'] and path.endswith(URI):
                return ('hold', None)
            if path.endswith(OTHER_URI):
                if state['mode'] == 'leak':
                    return (200, snapshot(game, stats.clock_ms, lead=77))
                if state['mode'] == 'final':
                    return (200, snapshot(other, stats.clock_ms, lead=31, state='post', clock='Final'))
                return (200, snapshot(other, stats.clock_ms, lead=25))
            return (200, snapshot(game, stats.clock_ms, lead=10))

        stats.reply = reply
        stats.open()
        stats.toggle.click()
        expect(stats.cell('a1', 1)).to_have_text('10')
        state['held'] = True
        stats.poll()
        assert len(stats.held) == 1

        state['mode'] = 'leak'
        stats.page.locator(f'a[href="/live/{OTHER_URI}"]').first.click()
        stats.page.wait_for_url(f'**/live/{OTHER_URI}')
        expect(stats.page.locator('link[rel=canonical]')).to_have_attribute('href', re.compile(f'/live/{OTHER_URI}$'))
        expect(stats.panel).to_have_count(0)
        stats.held.pop().fulfill(status=200, body=json.dumps(snapshot(game, stats.clock_ms, lead=55)),
                                 content_type='application/json')
        expect(stats.toggle).to_have_attribute('aria-expanded', 'false')
        stats.toggle.click()
        expect(stats.status).to_contain_text(UNAVAILABLE)
        assert stats.requests[-1] == f'{STATS}{OTHER_URI}', stats.requests
        assert '77' not in stats.panel.inner_text() and '55' not in stats.panel.inner_text()
        report("navigation closes the panel; the previous game's in-flight and mismatched snapshots never show")

        state['mode'] = 'own'
        stats.poll()
        expect(stats.cell('a1', 1)).to_have_text('25')
        state['mode'] = 'final'
        stats.poll()
        expect(stats.status).to_contain_text('Final stats.')
        expect(stats.cell('a1', 1)).to_have_text('31')
        count = len(stats.requests)
        stats.advance(POLL_S * 3)
        assert len(stats.requests) == count, stats.requests[count:]
        report('a confirmed final stops polling')
    finally:
        stats.close()


def narrow(browser, origin, now, game):
    stats = StatsPage(browser, origin, now, width=320, height=800)
    try:
        stats.reply = lambda path: (200, snapshot(game, stats.clock_ms))
        stats.open()
        stats.mark_frame()
        loads = stats.frame_loads
        box = stats.toggle.bounding_box()
        assert box and box['height'] >= 44, box
        stats.toggle.focus()
        stats.page.keyboard.press('Space')
        expect(stats.cell('a1', 1)).to_have_text('10')
        frame = stats.page.locator('section[aria-label="Event player"] iframe').bounding_box()
        panel = stats.panel.bounding_box()
        assert panel['y'] >= frame['y'] + frame['height'], (frame, panel)
        assert panel['x'] >= 0 and panel['x'] + panel['width'] <= 320, panel
        overflow = stats.page.evaluate('document.documentElement.scrollWidth')
        assert overflow <= 320, overflow
        for table in stats.panel.locator('table').all():
            table_box = table.bounding_box()
            assert table_box['x'] + table_box['width'] <= 320 + 0.5, table_box
        assert stats.same_frame() and stats.frame_loads == loads
        assert stats.panel.get_attribute('tabindex') is None
        assert stats.panel.evaluate('el => getComputedStyle(el).overflowY') == 'visible'
        expect(stats.page.get_by_role('region', name='Game stats', exact=True)).to_have_count(1)
        stats.panel.scroll_into_view_if_needed()
        stats.page.screenshot(path=str(Path(tempfile.gettempdir()) / f'stats-320-{browser.browser_type.name}.png'), full_page=True)
        stats.toggle.press('Enter')
        expect(stats.panel).to_have_count(0)
        assert stats.focused_toggle()
        report('320 px: inline panel below the player tools, no overflow, 44 px toggle, no remount')
    finally:
        stats.close()


def companion_scroll(browser, origin, now, game):
    stats = StatsPage(browser, origin, now, width=1280)
    try:
        stats.reply = lambda path: (200, snapshot(game, stats.clock_ms))
        stats.open()
        stats.toggle.focus()
        stats.page.keyboard.press('Enter')
        expect(stats.cell('a1', 1)).to_have_text('10')
        region = stats.page.get_by_role('region', name='Game stats', exact=True)
        expect(region).to_have_count(1)
        size = stats.panel.evaluate('el => [el.scrollHeight, el.clientHeight, el.scrollTop]')
        assert size[0] > size[1] and size[2] == 0, size
        stats.panel.get_by_role('button', name='Close game stats').focus()
        stats.page.keyboard.press('Shift+Tab')
        expect(region).to_be_focused()
        assert stats.panel.evaluate('el => getComputedStyle(el).outlineStyle') != 'none'
        page_y = stats.page.evaluate('scrollY')
        for _ in range(3):
            stats.page.keyboard.press('ArrowDown')
        stats.page.keyboard.press('PageDown')
        stats.page.wait_for_timeout(300)
        top, left = stats.panel.evaluate('el => [el.scrollTop, el.scrollLeft]')
        assert top > 0 and left == 0, (top, left)
        assert stats.page.evaluate('scrollY') == page_y, 'The page scrolled instead of the panel'
        stats.page.keyboard.press('Escape')
        expect(stats.panel).to_have_count(0)
        assert stats.focused_toggle(), 'Escape from the scroll region did not return focus to Stats'
        report('wide: the companion scroll region is one labelled region, keyboard-focusable and scrolls vertically')
    finally:
        stats.close()


def eligibility_loss(browser, origin, now, game):
    stats = StatsPage(browser, origin, now, width=1280)
    try:
        state = {'drop': False, 'hold': False}

        def feed(route):
            response = route.fetch()
            body = response.json()
            if state['drop'] and isinstance(body.get('data'), dict):
                # The same listing stops being an eligible NBA fixture.
                body['data']['tag'] = 'Exhibition'
            route.fulfill(response=response, json=body, headers={**response.headers, 'cache-control': 'no-store'})

        stats.context.route(f'{origin}/api/feed/streams/{URI}*', feed)
        stats.reply = lambda path: ('hold', None) if state['hold'] else (200, snapshot(game, stats.clock_ms))
        stats.open()
        heading = stats.page.get_by_role('heading', level=1)

        def until(condition):
            for _ in range(12):
                if condition():
                    return
                stats.advance(15)
            assert condition()

        stats.toggle.click()
        expect(stats.cell('a1', 1)).to_have_text('10')
        state['hold'] = True
        stats.poll()
        assert len(stats.held) == 1
        stats.panel.get_by_role('button', name='Close game stats').focus()
        state['drop'] = True
        until(lambda: stats.toggle.count() == 0)
        expect(stats.panel).to_have_count(0)
        expect(heading).to_be_focused()
        stats.held.pop().fulfill(status=200, body=json.dumps(snapshot(game, stats.clock_ms, lead=99)),
                                 content_type='application/json')
        count = len(stats.requests)
        stats.advance(POLL_S * 3)
        assert len(stats.requests) == count, stats.requests[count:]
        report('lost eligibility closes the panel, stops polling and moves focus from the panel to the heading')

        state['drop'] = False
        until(lambda: stats.toggle.count() == 1)
        expect(stats.toggle).to_have_attribute('aria-expanded', 'false')
        expect(stats.panel).to_have_count(0)
        stats.advance(POLL_S * 2)
        assert len(stats.requests) == count, stats.requests[count:]
        report('eligibility returning shows the toggle closed and does not resume polling')

        state['hold'] = False
        stats.toggle.click()
        expect(stats.cell('a1', 1)).to_have_text('10')
        helper = stats.player.get_by_role('button', name='Player help')
        helper.focus()
        state['drop'] = True
        until(lambda: stats.toggle.count() == 0)
        expect(stats.panel).to_have_count(0)
        expect(helper).to_be_focused()
        report('lost eligibility leaves focus that was elsewhere in place')
    finally:
        stats.close()


def flag_off(browser, origin, now):
    stats = StatsPage(browser, origin, now, width=1280)
    try:
        stats.open()
        expect(stats.player.get_by_role('button', name='Player help')).to_be_visible()
        expect(stats.toggle).to_have_count(0)
        stats.advance(POLL_S * 3)
        assert stats.requests == [], stats.requests
        report('flag off: no Stats control and no stats requests')
    finally:
        stats.close()


def actual_reader(browser, origin, now, starts):
    stats = StatsPage(browser, origin, now, width=1280, intercept=False)
    try:
        requests = []
        url = f'{origin}{STATS}{URI}'
        stats.page.on('request', lambda request: requests.append(request.url) if request.url == url else None)
        stats.open()
        expect(stats.toggle).to_be_visible()
        assert requests == [], requests
        with stats.page.expect_response(lambda response: response.url == url and response.ok) as received:
            stats.toggle.click()
        response = received.value
        assert response.headers['cache-control'] == 'no-store'
        body = response.json()
        assert [body['path'], body['id'], body['startsAt'], body['ref']] == [PATH, 32235, starts, REF]
        assert body['observedAt'] == now * 1000
        expect(stats.cell('74001', 1)).to_have_text('31')
        expect(stats.panel.locator('tr[data-player-id="74002"]')).to_contain_text('DNP')
        expect(stats.cell('74003', 1)).to_have_text('0')
        expect(stats.cell('74003', 3)).to_contain_text('—')
        expect(stats.panel.get_by_role('cell', name='No data').first).to_be_visible()
        assert requests == [url], requests
        report('provider batch through local stats R2 and actual GET renders on an overlay-matched fixture')
    finally:
        stats.close()


def adapter_object(output, now, starts, objects):
    item = json.loads((output / 'public/fixtures/stream.json').read_text())['data']
    item.update(starts_at=starts, ends_at=now + 7200, always_live=0)
    item.pop('match', None)
    score = json.loads(objects['scores/v1/live.json'])['events'][PATH]
    payload = json.dumps(dict(target=dict(item=item, score=dict(path=PATH, **score)), observedAt=now * 1000))
    result = subprocess.run(['node', str(Path(__file__).parent / 'fixtures/nba-game-stats.mjs')],
                            input=payload, text=True, capture_output=True, check=True)
    obj = json.loads(result.stdout)
    return {obj['key']: obj['body'].encode()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--browser', choices=('chromium', 'webkit'), default='chromium')
    args = parser.parse_args()
    output = args.output.resolve()
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        directory = Path(tmp)
        browser = getattr(pw, args.browser).launch()
        try:
            base = {'NUXT_PUBLIC_FEED_BASE': '/api/feed', 'NUXT_PUBLIC_LIVE_SCORES': 'true'}
            now = int(time.time())
            starts, objects = snapshot_objects(output, now, early=False)
            game = (URI, 32235, starts, REF)
            other = (OTHER_URI, 32236, now - 600, OTHER_REF)
            print(f'{args.browser}: flag on', flush=True)
            with worker(directory, 'stats-on', output, '', False, snapshot_objects=objects,
                        variables=lambda _: {**base, 'NUXT_PUBLIC_LIVE_GAME_STATS': 'true'}) as origin:
                opening_refresh_and_outage(browser, origin, now, game)
                score_delay(browser, origin, now, game)
                cross_game_and_final(browser, origin, now, game, other)
                narrow(browser, origin, now, game)
                companion_scroll(browser, origin, now, game)
                eligibility_loss(browser, origin, now, game)
            now = int(time.time())
            starts, overlay_objects = snapshot_objects(output, now, early=False, packed_ref=False)
            with worker(directory, 'stats-r2', output, '', False, snapshot_objects=overlay_objects,
                        stats_objects=adapter_object(output, now, starts, overlay_objects),
                        variables=lambda _: {**base, 'NUXT_PUBLIC_LIVE_GAME_STATS': 'true'}) as origin:
                actual_reader(browser, origin, now, starts)
            print(f'{args.browser}: flag off', flush=True)
            with worker(directory, 'stats-off', output, '', False, snapshot_objects=objects,
                        variables=lambda _: base) as origin:
                flag_off(browser, origin, now)
        finally:
            browser.close()


if __name__ == '__main__':
    main()
