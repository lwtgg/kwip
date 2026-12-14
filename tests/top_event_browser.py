"""Run against the default build: python tests/top_event_browser.py .output.

Use --score-layout-only to check desktop score placement in Chromium and WebKit.
Use --below-fold-only --engine webkit to run the Play cases in WebKit.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from threading import Thread
import tempfile
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from cards_browser import (
    assert_clean_banner, assert_scoreboard_layout, banner_geometry, collect_render_errors, goto_hydrated, settle_fit,
)
from click_under_browser import CLS_OBSERVER, CLS_SCORE, worker

ZLIVE = 'https://zlive.st/embed/TSN4?quality=high'
TAIFOOD = 'https://taifood-blog.asia/embed/247-fox-cricket'
SANDBOX = 'allow-scripts allow-same-origin allow-presentation'
PROVIDER_DOC = '<!doctype html><html><h1>Third-party fixture</h1></html>'
EVENT = 'basketball/top-event'


@contextmanager
def provider(listing):
    class Feed(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == '/streams':
                data = listing
            elif self.path.startswith('/streams/'):
                event = next((event for event in listing['streams'][0]['streams']
                              if self.path == f"/streams/{event['uri_name']}"), None)
                if event is None:
                    self.send_error(404)
                    return
                data = dict(success=True, data=dict(event, sources=[
                    dict(type='iframe', name='External fixture', default=True, data=TAIFOOD),
                ]))
            else:
                self.send_error(404)
                return
            payload = json.dumps(data).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(('127.0.0.1', 0), Feed) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


def fixtures(output, variant):
    listing = json.loads((output / 'public/fixtures/streams.json').read_text())
    template = listing['streams'][0]['streams'][0]
    now = int(time.time())
    match = dict(state='in', detail='延長👩🏽‍⚽🇹🇭',
                 away=dict(name='Colorado State Rams', abbreviation='CSU', color='#1e4d2b', logo=None, score=50),
                 home=dict(name='Arizona Wildcats', abbreviation='ARIZ', color='#cc0033', logo=None, score=97))
    top = dict(template, name='Featured fixture', uri_name=EVENT, id=8000, match=match, viewers='62',
               starts_at=now-60, ends_at=now+7200, iframe=TAIFOOD.replace('https:', 'http:'), always_live=0, poster='')
    popular = dict(top, name='Popular fixture', uri_name='basketball/popular', id=8001, viewers='1000')
    if variant.startswith('taifood') or variant.startswith('no-embed'):
        popular['viewers'] = '50'
    else:
        top['hero_embed'] = ZLIVE
        if variant == 'zlive-http':
            top['hero_embed'] = ZLIVE.replace('https:', 'http:')
        elif variant == 'zlive-443':
            top['hero_embed'] = ZLIVE.replace('https://zlive.st/embed/TSN4', 'http://user:secret@zlive.st:443/embed/TSN4/')
    if variant.startswith('no-embed'):
        top['iframe'] = ''
        if variant == 'no-embed-unmatched':
            top.pop('match')
    if variant.startswith('upcoming'):
        top.update(starts_at=now+60, match=dict(match, state='pre', detail='Scheduled',
                   away=dict(match['away'], score=None), home=dict(match['home'], score=None)))
        popular.update(starts_at=now+120, match=top['match'])
    fillers = [dict(popular, uri_name=f'basketball/filler-{i}', id=9000+i, starts_at=now+3600)
               for i in range(18)]
    for filler in fillers:
        filler.pop('match', None)
    return dict(listing, timestamp=now - 1800 if variant == 'stale' else now, streams=[
        dict(listing['streams'][0], always_live=0, streams=[popular, top, *fillers])
    ]), top


def refresh_feed(page):
    page.evaluate('''async () => {
      const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
      await app.callHook('app:data:refresh');
    }''')


def check_below_fold(page, box, frame, button, expected, *, keyboard):
    # Expose just the control, allowing for pixel rounding at the viewport edge.
    button.evaluate('''button => {
      const bottom = button.getBoundingClientRect().bottom;
      window.scrollBy(0, Math.max(0, Math.ceil(bottom - innerHeight) + 2));
    }''')
    expect(button).to_be_in_viewport(ratio=0.99)
    assert box.evaluate('box => box.getBoundingClientRect().top >= innerHeight')
    expect(frame).to_have_count(0)
    expect(button).to_have_accessible_name('Play')
    scroll_before = page.evaluate('scrollY')
    if keyboard:
        button.evaluate('button => button.focus({ preventScroll: true })')
        page.keyboard.press('Enter')
    else:
        button.click()
    expect(frame).to_have_attribute('src', expected, timeout=4000)
    expect(box).to_be_in_viewport()
    assert page.evaluate('scrollY') > scroll_before
    # WebKit on macOS does not give buttons focus on a pointer click.
    if keyboard or page.context.browser.browser_type.name == 'chromium':
        expect(button).to_be_focused()
    expect(button).to_have_accessible_name('Sound on')
    assert button.evaluate('''button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }'''), 'The Play tap left the sound control covered or outside the viewport'
    button.click()
    expect(button).to_have_accessible_name('Mute')
    expect(frame).to_have_attribute('src', ZLIVE)


def check(browser, oracle, origin, feed, listing, event, width, variant, root_text=False,
          height=850, below_fold=False):
    https_page = variant in ('taifood', 'zlive-http', 'zlive-443')
    worker_origin = origin
    if https_page:
        origin = origin.replace('http:', 'https:')
    with browser.new_context(viewport={'width': width, 'height': height}, reduced_motion='reduce') as context:
        context.add_init_script(CLS_OBSERVER)
        context.add_init_script('''(() => {
          window.heroHidden = !location.search.includes('natural=1');
          Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => window.heroHidden ? 'hidden' : 'visible'});
          Object.defineProperty(navigator, 'connection', {value: new EventTarget()});
          navigator.connection.saveData = SAVE_DATA;
        })();'''.replace('SAVE_DATA', str(variant.endswith('save-data')).lower()))
        if root_text and below_fold:
            # Start at the enlarged text size before the score banner fits its text.
            context.add_init_script('''(() => {
              const enlargeText = () => { document.documentElement.style.fontSize = '200%'; };
              if (document.documentElement) {
                enlargeText();
              } else {
                const observer = new MutationObserver(() => {
                  if (!document.documentElement) return;
                  observer.disconnect();
                  enlargeText();
                });
                observer.observe(document, {childList: true});
              }
            })();''')
        feed_requests = []
        player_requests = []
        ad_requests = []

        def intercept(route):
            url = route.request.url
            parts = urlsplit(url)
            if url == feed + '/streams':
                feed_requests.append(url)
                route.fulfill(json=listing, headers={'Access-Control-Allow-Origin': '*'})
            elif parts.hostname in ('zlive.st', 'taifood-blog.asia'):
                player_requests.append(url)
                route.fulfill(body=PROVIDER_DOC, content_type='text/html')
            elif url.startswith((origin + '/', feed + '/')):
                if parts.path.startswith('/go/'):
                    ad_requests.append(parts.path)
                if https_page and url.startswith(origin + '/'):
                    route.fulfill(response=route.fetch(url=worker_origin + url[len(origin):]))
                else:
                    route.continue_()
            else:
                route.abort()

        context.route('**/*', intercept)
        page = context.new_page()
        fixture_time = listing['timestamp'] if variant != 'stale' else int(time.time())
        page.clock.set_fixed_time(datetime.fromtimestamp(fixture_time, timezone.utc))
        errors = []
        collect_render_errors(page, errors)
        assert page.goto(origin, wait_until='domcontentloaded').ok
        page.wait_for_selector('html[data-hydrated]')
        # Exercise the browser's provider path with the same payload as the SSR provider.
        refresh_feed(page)
        assert feed_requests == [feed + '/streams'], feed_requests
        if root_text:
            root = page.locator('html')
            if not below_fold:
                root.evaluate("element => { element.style.fontSize = '200%'; }")
            expect(root).to_have_css('font-size', '32px')
        hero = page.get_by_role('region', name='Featured event')
        card = hero.locator('.hero-card')
        link = hero.get_by_role('link')
        box = hero.locator('.hero-player')
        frame = box.locator('iframe')
        button = hero.get_by_role('button')
        expect(link).to_have_attribute('href', f'/live/{EVENT}')
        if variant.startswith('no-embed'):
            expect(box).to_have_count(0)
            expect(card).to_have_count(0)
            expect(button).to_have_count(0)
            assert hero.bounding_box()['height'] == link.bounding_box()['height']
            if variant == 'no-embed-matched':
                assert_clean_banner(link, event, oracle, listing_row=False)
            else:
                expect(link.locator('.card-art')).to_be_visible()
            assert not player_requests and not errors, (player_requests, errors)
            print(f"{width}px {variant}: banner only", flush=True)
            return
        assert box.evaluate('(box) => box.previousElementSibling.classList.contains("hero-plate")')
        assert not link.locator('iframe, button').count()
        expect(frame).to_have_count(0)
        page.evaluate('document.fonts.ready')
        settle_fit(page)
        if root_text:
            # Measure from the settled 200% layout.
            page.evaluate('layoutShifts.length = 0')
        before = box.bounding_box()
        plate = hero.locator('.hero-plate')
        plate_before = plate.bounding_box()
        page.evaluate('window.heroHidden = false; document.dispatchEvent(new Event("visibilitychange"))')

        taifood = variant.startswith('taifood')
        held = variant.endswith('save-data') and not taifood
        change_save_data = '''enabled => {
          navigator.connection.saveData = enabled;
          navigator.connection.dispatchEvent(new Event('change'));
        }'''

        def refresh_listing():
            request_count = len(feed_requests)
            refresh_feed(page)
            assert feed_requests[request_count:] == [feed + '/streams']

        def assert_frame_kept(label):
            expect(frame.content_frame.get_by_role('heading', name='Third-party fixture')).to_be_visible()
            mounted = frame.element_handle()
            src = frame.get_attribute('src')
            requests = player_requests.copy()
            refresh_listing()
            expect(frame).to_have_count(1)
            expect(frame).to_have_attribute('src', src)
            expect(button).to_have_accessible_name(label)
            expect(button).to_be_focused()
            assert mounted.evaluate('el => el.isConnected')
            assert player_requests == requests

        if below_fold:
            if variant == 'stale':
                expect(hero.locator('.hero-footer').locator('[aria-hidden=true]')).to_have_count(0)
            check_below_fold(page, box, frame, button, ZLIVE + '&muted=1', keyboard=held)
            if not root_text:
                header = page.get_by_role('banner')
                expect(header).to_have_css('position', 'sticky')
                assert header.bounding_box()['y'] == 0
            assert not errors, errors
            print(f"{width}×{height} {variant} at {200 if root_text else 100}%: Play scrolled into view and mounted muted",
                  flush=True)
            return
        if held:
            page.wait_for_timeout(100)
            expect(frame).to_have_count(0)
            assert not player_requests
            expect(button).to_have_accessible_name('Play')
            expect(button).to_be_enabled()
            button.focus()
            page.evaluate('window.heroHidden = true; document.dispatchEvent(new Event("visibilitychange"))')
            expect(button).to_be_focused()
            page.evaluate('window.heroHidden = false; document.dispatchEvent(new Event("visibilitychange"))')
            expect(button).to_be_focused()
            held_target = button.bounding_box()
            scroll = page.evaluate("({ left: scrollX, top: scrollY })")
            button.click()
            expect(button).to_be_focused()
            expect(button).to_have_accessible_name('Sound on')
            # Play may scroll a partially visible box. Compare layout at the same scroll position.
            page.evaluate('scroll => window.scrollTo(scroll)', scroll)
            assert button.bounding_box() == held_target

        expected = TAIFOOD if taifood else ZLIVE + '&muted=1'
        if variant.startswith('upcoming'):
            expected += '&autoplay=0'
        expect(frame).to_have_attribute('src', expected, timeout=4000)
        if variant == 'save-data' and not root_text:
            original_listing = listing
            category = listing['streams'][0]
            updated_viewers = dict(event, viewers='63')
            for updated, visible_text in (
                (event, '62'),
                (updated_viewers, '63'),
                (dict(updated_viewers, match=dict(event['match'], detail='Halftime')), 'Halftime'),
            ):
                listing = dict(original_listing, streams=[dict(category, streams=[
                    updated if stream['uri_name'] == EVENT else stream for stream in category['streams']
                ])])
                assert_frame_kept('Sound on')
                expect(link).to_have_accessible_name(re.compile(rf'\b{visible_text}\b'))
            listing = original_listing
            assert_frame_kept('Sound on')
        if taifood:
            assert frame.get_attribute('sandbox') is None
        else:
            expect(frame).to_have_attribute('sandbox', SANDBOX)
        expect(frame).to_have_attribute('allow', 'autoplay; fullscreen; picture-in-picture')
        expect(frame.content_frame.get_by_role('heading', name='Third-party fixture')).to_be_visible()
        assert player_requests[0] == expected
        if https_page:
            assert urlsplit(page.url).scheme == 'https'
            assert urlsplit(frame.get_attribute('src')).scheme == 'https'
        if box.bounding_box() != before:
            print('player moved', box.bounding_box()['y'] - before['y'], width, variant, root_text)
        assert box.bounding_box() == before, (before, box.bounding_box())
        assert plate.bounding_box() == plate_before
        assert before['y'] == plate_before['y'] + plate_before['height']
        assert card.bounding_box()['width'] == plate_before['width'] == before['width']
        assert abs(before['height'] - before['width'] * 9 / 16) < .02
        assert frame.evaluate('el => getComputedStyle(el).borderRadius') == '0px'
        if root_text:
            assert card.evaluate('el => el.scrollWidth === el.clientWidth && el.getBoundingClientRect().right <= innerWidth')
        else:
            assert page.evaluate('document.documentElement.scrollWidth === innerWidth')
        assert_clean_banner(link, event, oracle, listing_row=False)
        if variant == 'zlive':
            ad = page.locator('[data-ad-format]')
            expect(ad).to_have_count(1)
            assert ad.bounding_box()['y'] >= before['y'] + before['height']
        page.keyboard.press('Tab')
        link.focus()
        expect(link).to_have_css('outline-offset', '-4px' if root_text else '-2px')

        audience = link.locator('.banner-status-tier').get_by_text('62 Viewers', exact=True)
        expect(audience).to_be_visible()
        expect(link).to_have_accessible_name(re.compile(r'62 Viewers'))
        footer = hero.locator('.hero-footer')
        if taifood:
            expect(footer).to_have_count(0)
            expect(button).to_have_count(0)
        else:
            expect(footer.locator(':scope > *')).to_have_count(1)
            expect(button).to_have_accessible_name('Sound on')
            expect(button).to_be_enabled()
            target = button.bounding_box()
            assert target['height'] >= 44 and target['width'] >= 44, target
            # The footer holds only the button, disjoint from the banner and from the audience it used to sit beside.
            geometry = hero.evaluate("""hero => {
              const button = hero.querySelector('.hero-footer button').getBoundingClientRect();
              const link = hero.querySelector('.hero-plate-link').getBoundingClientRect();
              const audience = hero.querySelector('.banner-status-tier:nth-child(3) .banner-status-line');
              const range = document.createRange();
              range.selectNodeContents(audience);
              const disjoint = rect => rect.right <= button.left || button.right <= rect.left
                || rect.bottom <= button.top || button.bottom <= rect.top;
              return {
                disjoint: disjoint(link) && disjoint(audience.getBoundingClientRect())
                  && [...range.getClientRects()].every(disjoint),
                below: link.bottom <= button.top,
              };
            }""")
            assert geometry['disjoint'] and geometry['below'], geometry
            assert target['y'] + target['height'] <= before['y'], (target, before)
            original = frame.element_handle()
            sound_url = ZLIVE + ('&autoplay=0' if variant.startswith('upcoming') else '')
            button.click()
            expect(button).to_have_accessible_name('Mute')
            expect(frame).to_have_attribute('src', sound_url)
            assert not original.evaluate('el => el.isConnected')
            expect(button).to_be_focused()
            if box.bounding_box() != before:
                print('player moved', box.bounding_box()['y'] - before['y'], width, variant, root_text)
            assert box.bounding_box() == before, (before, box.bounding_box())
            assert button.bounding_box() == target
            assert not ad_requests and page.evaluate("sessionStorage.getItem('ads:click-under') === null")
            button.click()
            expect(button).to_have_accessible_name('Sound on')
            expect(frame).to_have_attribute('src', expected)
            button.click()
            expect(frame).to_have_attribute('src', sound_url)

        page.evaluate('window.heroHidden = true; document.dispatchEvent(new Event("visibilitychange"))')
        expect(frame).to_have_count(0)
        if not taifood:
            expect(button).to_be_focused()
            expect(button).to_be_enabled()
            expect(button).to_have_accessible_name('Play')
        assert box.bounding_box() == before and plate.bounding_box() == plate_before
        page.evaluate('window.heroHidden = false; document.dispatchEvent(new Event("visibilitychange"))')
        expect(frame).to_have_attribute('src', expected)
        if not taifood:
            expect(button).to_be_focused()
            expect(button).to_have_accessible_name('Sound on')
        page.evaluate('window.heroHidden = true; document.dispatchEvent(new Event("visibilitychange"))')
        expect(frame).to_have_count(0)
        page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)')
        page.wait_for_function('document.querySelector(".hero-player").getBoundingClientRect().bottom < 0')
        page.evaluate('window.heroHidden = false; document.dispatchEvent(new Event("visibilitychange"))')
        page.wait_for_timeout(100)
        expect(frame).to_have_count(0)
        page.evaluate('window.scrollTo(0, 0)')
        expect(frame).to_have_attribute('src', expected)
        page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)')
        expect(frame).to_have_count(0)
        assert box.bounding_box()['height'] == before['height']
        page.evaluate('window.scrollTo(0, 0)')
        page.wait_for_function('scrollY === 0')
        expect(frame).to_have_attribute('src', expected, timeout=8000)
        if box.bounding_box() != before:
            print('player moved', box.bounding_box()['y'] - before['y'], width, variant, root_text)
        assert box.bounding_box() == before, (before, box.bounding_box())
        assert page.evaluate(CLS_SCORE) == 0, (width, variant, page.evaluate(CLS_SCORE))
        assert not errors, errors
        if variant == 'zlive' and not root_text:
            mounted_frame = frame.element_handle()
            button.focus()
            page.evaluate(change_save_data, True)
            expect(button).to_have_accessible_name('Sound on')
            assert mounted_frame.evaluate('el => el.isConnected')
            assert_frame_kept('Sound on')
            page.evaluate('window.heroHidden = true; document.dispatchEvent(new Event("visibilitychange"))')
            expect(frame).to_have_count(0)
            page.evaluate('window.heroHidden = false; document.dispatchEvent(new Event("visibilitychange"))')
            expect(button).to_have_accessible_name('Play')
            expect(frame).to_have_count(0)

            page.evaluate(change_save_data, False)
            expect(frame).to_have_attribute('src', expected)
            button.click()
            expect(button).to_have_accessible_name('Mute')
            audible_frame = frame.element_handle()
            page.evaluate(change_save_data, True)
            expect(frame).to_have_attribute('src', ZLIVE)
            expect(button).to_have_accessible_name('Mute')
            assert audible_frame.evaluate('el => el.isConnected')

            # Keep the same source so the URI change alone must reset playback permission.
            original_listing = listing
            category = listing['streams'][0]
            replacement = dict(event, uri_name='basketball/replacement')
            listing = dict(listing, streams=[dict(category, streams=[
                replacement if stream['uri_name'] == EVENT else stream for stream in category['streams']
            ])])
            refresh_feed(page)
            expect(link).to_have_attribute('href', '/live/basketball/replacement')
            expect(button).to_have_accessible_name('Play')
            expect(frame).to_have_count(0)
            button.click()
            expect(frame).to_have_attribute('src', expected)
            expect(button).to_have_accessible_name('Sound on')
            listing = original_listing
            refresh_feed(page)
            expect(link).to_have_attribute('href', f'/live/{EVENT}')
            expect(button).to_have_accessible_name('Play')
            expect(frame).to_have_count(0)

            # A Play tap while hidden survives a refresh before the tab returns.
            page.evaluate('window.heroHidden = true; document.dispatchEvent(new Event("visibilitychange"))')
            requests = player_requests.copy()
            button.click()
            expect(button).to_have_accessible_name('Play')
            refresh_listing()
            expect(frame).to_have_count(0)
            expect(button).to_be_focused()
            assert player_requests == requests
            page.evaluate('window.heroHidden = false; document.dispatchEvent(new Event("visibilitychange"))')
            expect(frame).to_have_attribute('src', expected)
            expect(button).to_have_accessible_name('Sound on')
            expect(button).to_be_focused()
        if variant in ('taifood-save-data', 'save-data') and not root_text:
            upgraded_embed = ZLIVE if taifood else ZLIVE.replace('/TSN4', '/TSN5')
            category = listing['streams'][0]
            listing = dict(listing, streams=[dict(category, streams=[
                dict(event, hero_embed=upgraded_embed) if stream['uri_name'] == EVENT else stream
                for stream in category['streams']
            ])])
            player_requests.clear()
            refresh_feed(page)
            expect(link).to_have_attribute('href', f'/live/{EVENT}')
            expect(button).to_have_accessible_name('Play')
            expect(frame).to_have_count(0)
            assert not player_requests, player_requests
            button.click()
            upgraded_muted = upgraded_embed + '&muted=1'
            expect(frame).to_have_attribute('src', upgraded_muted)
            expect(frame.content_frame.get_by_role('heading', name='Third-party fixture')).to_be_visible()
            assert player_requests == [upgraded_muted], player_requests
            expect(button).to_have_accessible_name('Sound on')
        link.click()
        page.wait_for_url(re.compile(f'/live/{EVENT}$'), wait_until='domcontentloaded')
        assert not ad_requests
        if variant == 'zlive' and not root_text:
            assert page.goto(origin + '/?natural=1', wait_until='domcontentloaded').ok
            expect(frame).to_have_attribute('src', expected)
        if https_page:
            # The fixture's HTTPS-to-HTTP proxy can still be fetching Nuxt metadata at teardown.
            context.unroute_all(behavior='wait')
        assert not errors, errors
        print(f"{width}px {variant} at {200 if root_text else 100}%: {plate_before['width']:.2f} × {plate_before['height']:.2f} plate, "
              f"{before['width']:.2f} × {before['height']:.2f} player, CLS 0", flush=True)


def check_match_states(browser, origin, listing, live, width):
    # The high-viewed, playable fixtures are still inside their scheduled windows.
    # Only the low-viewed match that already ran past its window is live.
    category = listing['streams'][0]
    now = listing['timestamp']
    final = dict(live, id=8100, uri_name='basketball/final', viewers='1000',
                 match=dict(live['match'], state='post', detail='FT'))
    delayed = dict(live, id=8101, uri_name='basketball/delayed', viewers='1000', starts_at=now-1200,
                   match=dict(live['match'], state='pre', detail='Scheduled'))
    overrun = dict(live, ends_at=now-60, starts_at=now-7200)
    other = dict(overrun, id=8102, uri_name='basketball/second-live', viewers='1')
    category['streams'] = [final, delayed, overrun, other]
    with browser.new_context(viewport={'width': width, 'height': 900}) as context:
        context.route('https://zlive.st/**', lambda route: route.fulfill(body=PROVIDER_DOC, content_type='text/html'))
        page = context.new_page()
        for path in ('/', '/?filter=live'):
            assert page.goto(origin + path, wait_until='domcontentloaded').ok
            hero = page.get_by_role('region', name='Featured event')
            expect(hero.get_by_role('link')).to_have_attribute('href', f'/live/{EVENT}')
            rail = page.get_by_role('heading', name='Live now').locator('xpath=../..')
            expect(rail.get_by_role('link')).to_have_attribute('href', '/live/basketball/second-live')
            if path.endswith('=live'):
                expect(page.locator('a.event-card[href="/live/basketball/final"]')).to_have_count(0)
                expect(page.locator('a.event-card[href="/live/basketball/delayed"]')).to_have_count(0)

        category['streams'] = [final]
        assert page.goto(origin, wait_until='domcontentloaded').ok
        page.wait_for_selector('html[data-hydrated]')
        expect(hero.get_by_role('link')).to_have_attribute('href', '/live/basketball/final')
        box = hero.locator('.hero-player')
        expect(box.locator('iframe')).to_have_attribute('src', ZLIVE + '&muted=1&autoplay=0')
        bounds = box.bounding_box()
        assert abs(bounds['height'] - bounds['width'] * 9 / 16) < .02

        # Keep the same fixture on the page while its feed state goes live, then final again.
        category['streams'] = [dict(final, match=live['match'])]
        refresh_feed(page)
        expect(box.locator('iframe')).to_have_attribute('src', ZLIVE + '&muted=1')
        category['streams'] = [final]
        refresh_feed(page)
        expect(hero.get_by_role('link')).to_have_accessible_name(re.compile(r'\bFinal\b'))
        expect(box.locator('iframe')).to_have_attribute('src', ZLIVE + '&muted=1&autoplay=0')
        assert box.bounding_box() == bounds
    category['streams'] = [final, delayed, overrun, other]


def assert_desktop_score_gutters(geometry, label):
    # Text ranges include the score transform and measure the digits inside their slots.
    away, home = (geometry['paint'][f'banner-{side}-score'] for side in ('away', 'home'))
    middle, gutter = geometry['middle'], geometry['gutter']
    gaps = middle['left'] - away['right'], home['left'] - middle['right']
    middle_share = middle['width'] / geometry['banner']['width']
    print(f'{label}: away/home gaps {gaps}, gutter {gutter:.2f}, middle {middle_share:.1%}', flush=True)
    assert not geometry['stacked'] and not geometry['wideScoreDetail'], label
    assert all(abs(gap - gutter) <= 1 for gap in gaps), (label, 'score gutters', gaps, gutter)
    assert .14 <= middle_share <= .17, (label, 'middle share', middle_share)


def check_score_layout(browser, origin, variant, event, screenshots):
    with browser.new_context(viewport={'width': 1280, 'height': 850}) as context:
        context.route(re.compile(r'^https://(zlive\.st|taifood-blog\.asia)/'),
                      lambda route: route.fulfill(body=PROVIDER_DOC, content_type='text/html'))
        page = context.new_page()
        oracle = context.new_page()
        goto_hydrated(page, origin)
        featured = page.get_by_role('region', name='Featured event')
        link = featured.get_by_role('link')
        player = featured.locator('.hero-player')
        has_player = variant == 'zlive'
        expect(player).to_have_count(int(has_player))
        columns = None
        if has_player:
            expect(player.locator('iframe')).to_be_visible()
            # This build mounts the player below the banner. Exercise the same
            # StreamCard in a half-width plate beside its player as well.
            columns = page.add_style_tag(content='''
              .hero-card { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: center; }
              .hero-player { order: -1; }
            ''')
            assert player.bounding_box()['x'] < link.bounding_box()['x'], variant
        page.evaluate('document.fonts.ready')
        settle_fit(page)
        if screenshots:
            featured.screenshot(path=screenshots / f'{browser.browser_type.name}-{variant}.png')
        assert_clean_banner(link, event, oracle, listing_row=False)
        wide = banner_geometry(link)

        if columns is not None:
            columns.evaluate('style => style.remove()')
        page.set_viewport_size({'width': 390, 'height': 850})
        settle_fit(page)
        if has_player:
            assert player.bounding_box()['y'] > link.bounding_box()['y'], variant
        assert_clean_banner(link, event, oracle, listing_row=False)
        narrow = banner_geometry(link)

        label = f'{browser.browser_type.name} {variant}'
        assert_desktop_score_gutters(wide, f'{label} featured desktop')
        assert narrow['middle']['width'] / narrow['banner']['width'] > .30

        page.set_viewport_size({'width': 1280, 'height': 850})
        goto_hydrated(page, f'{origin}/live/{EVENT}')
        banner = page.locator('.match-banner[data-scale="hero"]')
        detail = banner.locator('xpath=..')
        page.evaluate('document.fonts.ready')
        settle_fit(page)
        player = page.get_by_role('region', name='Event player')
        plate = banner.bounding_box()
        assert plate['y'] + plate['height'] <= player.bounding_box()['y']
        if screenshots:
            banner.screenshot(path=screenshots / f'{browser.browser_type.name}-{variant}-detail.png')
        assert_desktop_score_gutters(banner_geometry(detail), f'{label} detail desktop')

        for width, text_size in ((390, 100), (390, 200), (1280, 200)):
            page.set_viewport_size({'width': width, 'height': 850})
            page.locator('html').evaluate('(root, size) => { root.style.fontSize = size; }', f'{text_size}%')
            settle_fit(page)
            geometry = banner_geometry(detail)
            assert geometry['rootSize'] == 16 * text_size / 100
            assert_scoreboard_layout(geometry, f'{label} detail at {width}px/{text_size}%', has_detail=True)
            box = geometry['banner']
            for name, ink in geometry['paint'].items():
                assert box['left'] <= ink['left'] <= ink['right'] <= box['right'], (label, name, ink, box)
                assert box['top'] <= ink['top'] <= ink['bottom'] <= box['bottom'], (label, name, ink, box)
            if (width, text_size) == (390, 100):
                assert geometry['middle']['width'] / box['width'] > .30


def run_score_layout(pw, directory, output, screenshots):
    failures = []
    for variant in ('no-embed-matched', 'zlive'):
        listing, event = fixtures(output, variant)
        event['match']['detail'] = 'Q1 8:00'
        event['match']['away']['logo'] = '/icon-32.png'
        event['match']['home']['logo'] = '/icon-48.png'
        with provider(listing) as feed, worker(directory, f'score-layout-{variant}', output, '', False,
                variables=lambda _: {'NUXT_PUBLIC_FEED_BASE': feed}) as origin:
            for engine in ('chromium', 'webkit'):
                with getattr(pw, engine).launch() as browser:
                    try:
                        check_score_layout(browser, origin, variant, event, screenshots)
                    except AssertionError as error:
                        failures.append((engine, variant, str(error)))
    assert not failures, failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--below-fold-only', action='store_true', help='Run only the Play regression cases')
    modes.add_argument('--score-layout-only', action='store_true', help='Run featured and detail score geometry in Chromium and WebKit')
    parser.add_argument('--engine', choices=('chromium', 'webkit'), default='chromium',
                        help='Browser to use with --below-fold-only')
    parser.add_argument('--screenshots', type=Path, help='Save desktop featured and detail score screenshots')
    args = parser.parse_args()
    if args.engine != 'chromium' and not args.below_fold_only:
        parser.error('--engine webkit requires --below-fold-only')
    output = args.output.resolve()
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        if not args.below_fold_only:
            if args.screenshots:
                args.screenshots.mkdir(parents=True, exist_ok=True)
            run_score_layout(pw, Path(temp), output, args.screenshots)
        if args.score_layout_only:
            return
        with getattr(pw, args.engine).launch() as browser:
            oracle = browser.new_page()
            variants = ('zlive', 'taifood', 'upcoming', 'save-data', 'upcoming-save-data', 'taifood-save-data',
                        'no-embed-matched', 'no-embed-unmatched', 'zlive-http', 'zlive-443', 'stale')
            if args.below_fold_only:
                variants = ('zlive', 'save-data', 'stale')
            if not args.below_fold_only:
                for width in (390, 1280):
                    listing, event = fixtures(output, 'zlive')
                    with provider(listing) as feed, worker(Path(temp), f'match-state-{width}', output, '', False,
                            variables=lambda _: {'NUXT_PUBLIC_FEED_BASE': feed}) as origin:
                        check_match_states(browser, origin, listing, event, width)
            for variant in variants:
                listing, event = fixtures(output, variant)
                creative = {'home-banner': {'image': '/banners/house.jpg', 'alt': 'House banner',
                                            'destination': 'https://advertiser.example'}}
                with provider(listing) as feed, worker(Path(temp), variant, output, 'https://advertiser.example',
                        True, variables=lambda _: {'NUXT_PUBLIC_FEED_BASE': feed,
                            'NUXT_PUBLIC_BANNER_CREATIVES': json.dumps(creative) if variant == 'zlive' else '{}'},
                        banner_fixture=output / 'public/og-default.jpg' if variant == 'zlive' else None) as origin:
                    if not args.below_fold_only and variant != 'stale':
                        for width in (320, 390, 1024, 1280, 1440, 1920, 2560):
                            check(browser, oracle, origin, feed, listing, event, width, variant)
                        if variant in ('zlive', 'save-data'):
                            for width in (320, 390):
                                check(browser, oracle, origin, feed, listing, event, width, variant,
                                      root_text=True, height=1300)
                    if variant in ('zlive', 'save-data'):
                        for width, height in ((667, 375), (740, 360)):
                            check(browser, oracle, origin, feed, listing, event, width, variant,
                                  root_text=True, height=height, below_fold=True)
                    if variant in ('zlive', 'save-data', 'stale'):
                        widths = (1024, 1280) if variant == 'stale' else (320, 390)
                        for width in widths:
                            # Keep the player below the fold with the shorter centred score plate.
                            check(browser, oracle, origin, feed, listing, event, width, variant,
                                  root_text=True, below_fold=True, height=400)
                    if variant == 'zlive':
                        for width, height in ((844, 390), (667, 375), (932, 380), (1280, 400)):
                            check(browser, oracle, origin, feed, listing, event, width, variant,
                                  height=height, below_fold=True)


if __name__ == '__main__':
    main()
