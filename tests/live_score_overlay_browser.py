"""Run against the Cloudflare fixture build with either Chromium or WebKit."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import tempfile
import time

from playwright.sync_api import expect, sync_playwright

from click_under_browser import PLAYER, worker
from detail_poll_browser import URI, match
from live_score_browser import SCORE_ANIMATIONS


PATH = f'streams/{URI}'
REF = 'espn:nba:100:101'
SCORES = '/api/scores'


def in_utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc)


def overlay(when, starts, away, home, clock, state='in'):
    return dict(schema=1, seq=when // 60, generatedAt=when * 1000, events={
        PATH: dict(id=32235, startsAt=starts, ref=REF, observedAt=when * 1000,
                   match=match(state, away, home, clock)),
    })


def snapshot_objects(output, now, *, early):
    fixture = output / 'public' / 'fixtures'
    listing = json.loads((fixture / 'streams.json').read_text())
    detail = json.loads((fixture / 'stream.json').read_text())
    starts = now + 180 if early else now - 600
    old_match = match('pre', None, None, '') if early else match('in', 12, 10, 'Q1 8:00')
    old_match['ref'] = REF
    featured = listing['streams'][0]['streams'][1]
    featured.update(starts_at=now - 600, ends_at=now + 7200, viewers='9000')
    item = listing['streams'][0]['streams'][0]
    for event in (item, detail['data']):
        event.update(starts_at=starts, ends_at=now + 7200, match=old_match)
    detail['data']['sources'] = [dict(name='Fixture embed', default=True, type='iframe', data=f'{PLAYER}/one')]
    listing['timestamp'] = now - 100
    payload_id = in_utc(now - 100).strftime('%Y%m%dT%H%M%SZ') + '-abcdef00'
    stamp = in_utc(now - 90).isoformat()
    payload_key = f'snapshots/{payload_id}.bin'
    binary = b''
    endpoints = []
    for path, content in [('streams', listing), (PATH, detail)]:
        encoded = json.dumps(content).encode()
        endpoints.append(dict(path=path, offset=len(binary), length=len(encoded)))
        binary += encoded
    manifest = dict(schema=1, commitId=payload_id, payloadId=payload_id, payloadKey=payload_key, size=len(binary),
                    publishedAt=stamp, listsVerifiedAt=stamp, detailsVerifiedAt=stamp, endpoints=endpoints,
                    scoreObservedAt={'NBA': (now - 100) * 1000})
    return starts, {
        'current.json': json.dumps(manifest).encode(),
        payload_key: binary,
        'scores/v1/live.json': json.dumps(overlay(now, starts, 14, 10, 'Q1 7:00')).encode(),
    }


def projection(browser, origin, now, starts, surface, *, early=False):
    with browser.new_context(viewport={'width': 1280, 'height': 900}) as context:
        context.add_init_script("""
            Math.random = () => 0.5;
            window.scoreHidden = false;
            Object.defineProperty(document, 'hidden', { get: () => window.scoreHidden });
        """)
        context.route(f'{PLAYER}/**', lambda route: route.fulfill(body='', content_type='text/html'))
        page = context.new_page()
        page.clock.install(time=now)
        requests = []
        page.on('request', lambda request: requests.append(request.url) if request.url == origin + SCORES else None)
        target = f'{origin}{surface}'
        html = context.request.get(target).text()
        assert 'Q1 7:00' not in html
        if not early:
            assert 'Q1 8:00' in html
            assert re.search(r'class="banner-fit-text banner-score[^"]*"[^>]*>12</', html)
        with page.expect_response(lambda response: response.url == origin + SCORES and response.ok) as response:
            page.goto(target, wait_until='networkidle')
        assert response.value.headers['cache-control'] == 'no-store'
        assert response.value.json()['events'][PATH]['match']['away']['score'] == 14
        page.wait_for_selector('html[data-hydrated]')

        if surface.startswith('/live/'):
            banner = page.locator('.match-banner[data-scale=hero]')
        elif surface == '/':
            rail = page.locator('section').filter(has=page.get_by_role('heading', name='Live now', exact=True))
            banner = rail.locator(f'a[href="/live/{URI}"] .match-banner[data-scale=listing]')
        else:
            banner = page.locator(f'a[href="/live/{URI}"] .match-banner')
        scores = banner.locator('.banner-score-slot .banner-score')
        expect(scores).to_have_text(['14', '10'])
        assert len(requests) == 1
        page.evaluate('window.scoreDocument = true')
        banner.evaluate(SCORE_ANIMATIONS)

        # Hide for a whole beat, then resume immediately and apply a downward correction.
        page.evaluate("window.scoreHidden = true; document.dispatchEvent(new Event('visibilitychange'))")
        page.clock.fast_forward(60_000)
        assert len(requests) == 1
        current = overlay(now + 60, starts, 13, 10, "71'")
        page.route(origin + SCORES, lambda route: route.fulfill(json=current))
        with page.expect_response(lambda response: response.url == origin + SCORES):
            page.evaluate("window.scoreHidden = false; document.dispatchEvent(new Event('visibilitychange'))")
        expect(scores).to_have_text(['13', '10'])
        expect(banner.get_by_text("71'", exact=True)).to_be_visible()
        away, home = banner.evaluate(SCORE_ANIMATIONS)
        assert [animation['name'] for animation in away] == ['banner-score-in'] and home == [], (away, home)

        # Advance through an empty observation then a new clock with the same score.
        current = dict(schema=1, seq=None, generatedAt=None, events={})
        with page.expect_response(lambda response: response.url == origin + SCORES):
            page.clock.fast_forward(60_000)
        expect(scores).to_have_text(['13', '10'])
        current = overlay(now + 180, starts, 13, 10, 'Q1 5:00')
        with page.expect_response(lambda response: response.url == origin + SCORES):
            page.clock.fast_forward(60_000)
        expect(banner.get_by_text('Q1 5:00', exact=True)).to_be_visible()
        assert banner.evaluate(SCORE_ANIMATIONS) == [[], []]
        if surface.startswith('/live/'):
            current = overlay(now + 240, starts, 13, 10, 'Final', state='post')
            with page.expect_response(lambda response: response.url == origin + SCORES):
                page.clock.fast_forward(60_000)
            expect(banner.get_by_text('Final', exact=True).first).to_be_visible()
            expect(scores).to_have_text(['13', '10'])
        assert page.evaluate('window.scoreDocument === true')
        print(f'{surface}: snapshot SSR, shared score hydration, hidden/resumed correction and retained digits', flush=True)


def flag_off(browser, origin, now):
    with browser.new_context() as context:
        page = context.new_page()
        requests = []
        page.on('request', lambda request: requests.append(request.url))
        page.clock.install(time=now)
        page.goto(origin + f'/live/{URI}', wait_until='networkidle')
        page.wait_for_selector('html[data-hydrated]')
        page.clock.fast_forward(65_000)
        expect(page.locator('.match-banner[data-scale=hero] .banner-score-slot .banner-score')).to_have_text(['12', '10'])
        assert origin + SCORES not in requests
        response = context.request.get(origin + SCORES)
        assert response.status == 404
        assert response.headers['cache-control'] == 'no-store'
        print('Flag off: snapshot digits, no browser requests and no-store 404', flush=True)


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
            config = lambda _: {'NUXT_PUBLIC_FEED_BASE': '/api/feed', 'NUXT_PUBLIC_LIVE_SCORES': 'true'}
            now = int(time.time())
            starts, objects = snapshot_objects(output, now, early=False)
            with worker(directory, 'live-overlay', output, '', False, variables=config, snapshot_objects=objects) as origin:
                for surface in ('/', '/c/basketball', f'/live/{URI}'):
                    projection(browser, origin, now, starts, surface)
            now = int(time.time())
            starts, early = snapshot_objects(output, now, early=True)
            with worker(directory, 'early-overlay', output, '', False, variables=config, snapshot_objects=early) as origin:
                projection(browser, origin, now, starts, '/', early=True)
            now = int(time.time())
            _, objects = snapshot_objects(output, now, early=False)
            with worker(directory, 'disabled-overlay', output, '', False,
                        variables=lambda _: {'NUXT_PUBLIC_FEED_BASE': '/api/feed'}, snapshot_objects=objects) as origin:
                flag_off(browser, origin, now)
        finally:
            browser.close()


if __name__ == '__main__':
    main()
