"""Run against a built Worker with Python Playwright and Chromium installed.

    python tests/density_browser.py .output
    python tests/density_browser.py /path/to/baseline/output --baseline
"""
import argparse
import json
from pathlib import Path
import re
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from banner_browser import EXTERNAL_DESTINATION, IMAGE, PAGES
from click_under_browser import EVENT, worker

VOD = '/vods/hou-mia-full-replay'
ROUTES = (
    ('Home', '/', None, 0.01),
    ('Live event', EVENT, 'Event player', 0.10),
    ('Populated replay', VOD, 'Replay player', 0.10),
)
CATEGORY = ('Basketball category', '/c/basketball', None, 0.05)
SHORT_REPLAY = ('Short replay', VOD, 'Replay player', 0.10)


def assert_header_geometry(header, width, text_scale, theme, compact):
    label = (width, text_scale, theme, compact)
    client, scroll = header.evaluate('el => [el.clientWidth, el.scrollWidth]')
    assert client == scroll == width, (label, client, scroll)

    logo = header.get_by_role('link', name='kwip', exact=True)
    mirror = header.get_by_role('link', name='Mirror domains')
    opposite = 'light' if theme == 'dark' else 'dark'
    theme_button = header.get_by_role('button', name=f'Switch to {opposite} theme')
    density = header.get_by_role('button', name='Compact layout' if compact else 'Comfortable layout', exact=True)
    nav = header.get_by_role('navigation', name='Category jump bar')
    expect(logo.get_by_role('img')).to_be_visible()
    for item in (logo, mirror, theme_button, density, nav):
        box = item.bounding_box()
        assert box and 0 <= box['x'] and box['x'] + box['width'] <= width, (label, box)
        if item is not nav:
            assert box['width'] >= 44 and box['height'] >= 44, (label, box)

    def center_y(item):
        box = item.bounding_box()
        return box['y'] + box['height'] / 2

    if text_scale == 100:
        assert abs(center_y(logo) - center_y(mirror)) <= 1, label
        if width == 1024:
            assert abs(center_y(logo) - center_y(nav)) <= 1, label
        else:
            assert center_y(nav) > center_y(mirror), label
    return logo, mirror, theme_button, density, nav


def assert_reverse_card_focus(page, header, tab_key):
    cards = page.locator('main a.event-card')
    expect(cards).to_have_count(2)
    cards.nth(1).focus()
    page.evaluate('scrollTo(0, document.documentElement.scrollHeight)')
    assert page.evaluate('scrollY') > 0 and header.bounding_box()['y'] == 0
    first = cards.first
    assert first.bounding_box()['y'] < 0
    page.keyboard.press(f'Shift+{tab_key}')
    expect(first).to_be_focused()
    expect(first).to_be_in_viewport()
    card_top = first.bounding_box()['y']
    box = header.bounding_box()
    header_bottom = box['y'] + box['height']
    assert card_top >= header_bottom, (card_top, header_bottom)
    print(f'Reverse tab reveals the card at y={card_top:.1f}px below the {header_bottom:.1f}px header')


def check_header(browser, origin, width, text_scale, *, tab_key='Tab'):
    zoomed = text_scale == 200
    height = 900 if zoomed else 700
    with browser.new_context(viewport={'width': width, 'height': height}) as context:
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/')
                      else route.abort())
        page = context.new_page()
        path = CATEGORY[1] if zoomed else '/'
        assert page.goto(origin + path, wait_until='networkidle').ok
        root = page.locator('html')
        expect(root).to_have_attribute('data-hydrated', '')
        if zoomed:
            root.evaluate("el => { el.style.fontSize = '200%'; }")
            expect(root).to_have_css('font-size', '32px')
        header = page.get_by_role('banner')
        expect(header).to_have_css('position', 'sticky')
        logo, mirror, theme_button, density, nav = assert_header_geometry(header, width, text_scale, 'dark', False)
        expect(mirror).to_have_attribute('href', '/mirrors')
        if zoomed:
            cue = header.locator('nav + svg')
            expect(cue).to_be_visible()
            for target in (page.get_by_role('link', name='Skip to content'), logo, mirror, theme_button, density):
                page.keyboard.press(tab_key)
                expect(target).to_be_focused()
            for link in nav.get_by_role('link').all():
                page.keyboard.press(tab_key)
                expect(link).to_be_focused()
                expect(link).to_be_in_viewport(ratio=0.99)
            assert nav.evaluate('el => el.scrollLeft') > 0
            expect(cue).to_have_count(0)

            assert_reverse_card_focus(page, header, tab_key)
            page.set_viewport_size({'width': width, 'height': 400})
            expect(header).to_have_css('position', 'static')
            header.evaluate('el => scrollTo(0, el.offsetHeight + 1)')
            expect(header).not_to_be_in_viewport()
            page.set_viewport_size({'width': width, 'height': height})
            expect(header).to_have_css('position', 'sticky')
            assert page.evaluate('scrollY') > 0 and header.bounding_box()['y'] == 0

            page.evaluate('scrollTo(0, 0)')
            theme_button.click()
            density.click()
            expect(root).to_have_attribute('data-theme', 'light')
            assert_mode(page, True)
            assert_header_geometry(header, width, text_scale, 'light', True)
        print(f'Header at {width}px and {text_scale}% root text')


def snapshot(page, player):
    return page.evaluate("""player => {
      const selectors = ['[data-ad-format]'];
      if (player) selectors.push(`section[aria-label="${player}"] .aspect-video`);
      return {
        // The root scrollHeight is clamped to the viewport. The body reports the full laid-out document.
        documentHeight: document.body.scrollHeight,
        boxes: Object.fromEntries(selectors.map(selector => [
          selector, Array.from(document.querySelectorAll(selector), el => {
            const {width, height} = el.getBoundingClientRect();
            return [width, height];
          })
        ]))
      };
    }""", player)


def assert_mode(page, compact, baseline=False):
    label = 'Compact layout' if compact or baseline else 'Comfortable layout'
    button = page.get_by_role('button', name=label, exact=True)
    expect(button).to_have_attribute('aria-pressed', str(compact).lower())
    action = 'comfortable' if compact else 'compact'
    expect(button).to_have_attribute('title', f'Switch to {action} layout')
    expect(page.locator('html')).to_have_attribute('data-density', 'compact' if compact else 'comfortable')
    if page.viewport_size['width'] == 390:
        box = button.bounding_box()
        assert box['width'] >= 44 and box['height'] >= 44, box
    return button


def check_page(browser, origin, width, route, baseline=False, banners=False):
    name, path, player, floor = route
    with browser.new_context(viewport={'width': width, 'height': 700}) as context:
        context.add_init_script("""(() => {
          window.densityModes = [];
          new MutationObserver(changes => {
            for (const change of changes) {
              if (change.oldValue) window.densityModes.push(change.oldValue);
            }
            const mode = document.documentElement?.dataset.density;
            if (mode) window.densityModes.push(mode);
          }).observe(document, {
            subtree: true, attributes: true, attributeFilter: ['data-density'], attributeOldValue: true
          });
        })()""")

        def intercept(route):
            if route.request.url in (f'{origin}/fixtures/one', f'{origin}/fixtures/two'):
                route.fulfill(body='<h1>Playable fixture</h1>', content_type='text/html')
            elif route.request.url.startswith(origin + '/'):
                route.continue_()
            else:
                route.abort()

        context.route('**/*', intercept)
        page = context.new_page()
        response = page.goto(origin + path, wait_until='networkidle')
        assert response.ok, (path, response.status)
        button = assert_mode(page, False, baseline)
        comfortable = snapshot(page, player)
        button.click()
        button = assert_mode(page, True, baseline)
        compact = snapshot(page, player)

        assert comfortable['boxes'] == compact['boxes'], (path, width, comfortable, compact)
        assert bool(compact['boxes']['[data-ad-format]']) == banners
        if player:
            assert len(compact['boxes'][f'section[aria-label="{player}"] .aspect-video']) == 1
        if width == 390 and path == EVENT:
            for control in page.get_by_role('group', name='Playback source').get_by_role('button').all():
                assert control.bounding_box()['height'] >= 44
        if not banners:
            before, after = comfortable['documentHeight'], compact['documentHeight']
            reduction = (before - after) / before
            print(f'{width}px {name} ({path}): {before} → {after} px ({reduction:.1%})')
            if not baseline:
                assert reduction >= floor, (path, width, reduction, floor)

        assert any(cookie['name'] == 'density' and cookie['value'] == 'compact'
                   for cookie in context.cookies(origin))
        response = page.reload(wait_until='networkidle')
        assert re.search(r'<html\b[^>]*\bdata-density="compact"', response.text())
        button = assert_mode(page, True, baseline)
        assert set(page.evaluate('window.densityModes')) == {'compact'}

        navigation = page.get_by_role('navigation', name='Category jump bar')
        label, destination = ('Basketball', '/c/basketball') if path == '/' else ('All', '/')
        page.evaluate('window.densityNavigation = true')
        navigation.get_by_role('link', name=label, exact=True).click()
        page.wait_for_url(origin + destination)
        assert page.evaluate('window.densityNavigation') is True
        assert set(page.evaluate('window.densityModes')) == {'compact'}
        button = assert_mode(page, True, baseline)
        button.click()
        assert_mode(page, False, baseline)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--baseline', action='store_true')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        directory = Path(temp)
        output = directory / 'output'
        shutil.copytree(args.output, output)
        vod_path = output / 'public/fixtures/vod.json'
        original_replay = vod_path.read_text()
        replay = json.loads(original_replay)['data']
        replay['source'] = {'type': 'link', 'data': '/fixtures/away.html'}
        replay['recommended_vods'] = [
            dict(replay, id=9002, uri_name='another-replay', name='Another replay', recommended_vods=[]),
        ]
        vod_path.write_text(json.dumps({'success': True, 'data': replay}))
        browser = pw.chromium.launch()
        with worker(directory, 'density', output, EXTERNAL_DESTINATION, False, player='/fixtures') as origin:
            if not args.baseline:
                for width, text_scale in ((320, 200), (320, 100), (390, 100), (1024, 100)):
                    check_header(browser, origin, width, text_scale)
            for width in (390, 1280):
                for route in ROUTES:
                    check_page(browser, origin, width, route, args.baseline)

        if not args.baseline:
            def variables(origin):
                return {'NUXT_PUBLIC_BANNER_CREATIVES': json.dumps({
                    placement: {'image': IMAGE, 'alt': 'House banner', 'destination': f'{origin}/fixtures/away.html'}
                    for placement in PAGES
                })}

            with worker(directory, 'density-banners', output, EXTERNAL_DESTINATION, True, player='/fixtures',
                        variables=variables, banner_fixture=output / 'public/og-default.jpg') as origin:
                for width in (390, 1280):
                    check_page(browser, origin, width, ROUTES[0], banners=True)
                    check_page(browser, origin, width, ROUTES[1], banners=True)
                    check_page(browser, origin, width, ('Archive', '/vods', None, 0), banners=True)
            print('Player and banner dimensions match in both modes at both widths')
        vod_path.write_text(original_replay)
        with worker(directory, 'density-short', output, EXTERNAL_DESTINATION, False, player='/fixtures') as origin:
            for width in (390, 1280):
                check_page(browser, origin, width, CATEGORY, args.baseline)
                check_page(browser, origin, width, SHORT_REPLAY, args.baseline)
        browser.close()


if __name__ == '__main__':
    main()
