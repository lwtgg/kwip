"""Run after pnpm build: python tests/listing_reflow_browser.py .output"""
import argparse
import json
from pathlib import Path
import re
import tempfile

from playwright.sync_api import expect, sync_playwright
from cards_browser import fixtures, goto_hydrated
from click_under_browser import worker


def check_scroller(scroller):
    assert scroller.evaluate("""el => {
      const scrollable = getComputedStyle(el).overflowX === 'auto' && el.scrollWidth > el.clientWidth;
      el.scrollLeft = el.scrollWidth;
      const moved = el.scrollLeft > 0;
      el.scrollLeft = 0;
      return scrollable && moved;
    }""")


def check_time(card):
    expect(card.locator('.card-time')).to_have_text(re.compile(r'^\d{2}:\d{2}$'))
    assert card.locator('.card-time').evaluate("""el => {
      const lane = el.closest('.card-lane').getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const [time, ...extraLines] = range.getClientRects();
      return !extraLines.length && time.left >= lane.left - 1 && time.right <= lane.right + 1;
    }"""), card.inner_text()


def check_stacked_card(card):
    check_time(card)
    assert card.evaluate("""el => {
      const name = el.querySelector('.card-name');
      const meta = el.querySelector('.card-meta').getBoundingClientRect();
      const lane = el.querySelector('.card-lane').getBoundingClientRect();
      return lane.top >= meta.bottom && lane.width >= name.clientWidth
        && name.scrollHeight <= name.clientHeight && el.getBoundingClientRect().height >= 44;
    }"""), card.inner_text()


def check_event_rail(rail, label, expected_width=None):
    widths = rail.evaluate("""el => ({
      scrollport: el.clientWidth,
      cards: [...new Set([...el.querySelectorAll('.event-card')].map(card => card.getBoundingClientRect().width))],
    })""")
    print(label, 'rail dimensions', widths, flush=True)
    assert widths['cards'] and max(widths['cards']) <= widths['scrollport'], (label, widths)
    if expected_width is not None:
        assert widths['cards'] == [expected_width], (label, widths)

    navigation = rail.evaluate("""el => {
      const left = el.getBoundingClientRect().left + el.clientLeft;
      const right = left + el.clientWidth;
      const cards = el.querySelectorAll('.event-card');
      const fits = card => {
        const rect = card.getBoundingClientRect();
        return rect.left >= left - 1 && rect.right <= right + 1;
      };
      el.scrollLeft = 0;
      const firstFits = fits(cards[0]);
      const lastWasHidden = !fits(cards[cards.length - 1]);
      el.scrollLeft = el.scrollWidth;
      const moved = getComputedStyle(el).overflowX === 'auto' && el.scrollLeft > 0;
      const lastFits = fits(cards[cards.length - 1]);
      el.scrollLeft = 0;
      return {firstFits, lastWasHidden, moved, lastFits};
    }""")
    assert all(navigation.values()), (label, navigation)


def check_tablet_hero(page, hero, label):
    art = hero.locator('.card-art')
    info = hero.locator('.card-info')
    assert art.bounding_box()['x'] < info.bounding_box()['x'], (label, 'normal hero columns')
    page.evaluate("document.documentElement.style.setProperty('font-size', '200%', 'important')")
    width = page.evaluate('document.documentElement.scrollWidth')
    assert width <= page.evaluate('document.documentElement.clientWidth'), (label, 'tablet overflow', width)
    assert art.bounding_box()['y'] < info.bounding_box()['y'], (label, 'enlarged hero stacks')
    check_time(hero)
    print(label, 'live hero has columns at 100% and stacks at 200%', flush=True)
    page.evaluate("document.documentElement.style.removeProperty('font-size')")


def check_hero_with_scrollbar_space(page, hero, engine):
    page.set_viewport_size({'width': 768, 'height': 850})
    scrollbar = page.add_style_tag(content='''
      html { overflow-y: scroll; }
      html::-webkit-scrollbar { width: 17px; }
    ''')
    # Give the viewport time to update after changing the root scrollbar.
    reserved = page.evaluate('''() => new Promise(resolve => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve(innerWidth - document.documentElement.clientWidth))))''')
    source = 'classic scrollbar (CSS width requested)'
    simulated = None
    if not reserved:
        # Overlay scrollbars leave the viewport width intact. Narrow the page content
        # without changing the viewport media query used by the hero.
        simulated = page.add_style_tag(content='body { margin-right: 17px; }')
        reserved = page.evaluate('document.documentElement.clientWidth - document.body.getBoundingClientRect().right')
        assert reserved == 17, (engine, 'simulated scrollbar space', reserved)
        source = 'simulated scrollbar space'
    check_tablet_hero(page, hero, f'{engine} 768px with {reserved}px {source}')
    if simulated is not None:
        simulated.evaluate('el => el.remove()')
    scrollbar.evaluate('el => el.remove()')


def check(browser, engine, origin):
    status_filters = {'': 'All', '?filter=live': 'Live', '?filter=upcoming': 'Upcoming'}
    home_paths = ['/' + query for query in status_filters]
    paths = home_paths + ['/c/basketball' + query for query in status_filters] + ['/vods']
    overflows = []
    for density in ('comfortable', 'compact'):
        with browser.new_context(viewport={'width': 320, 'height': 850}) as context:
            context.add_cookies([dict(name='density', value=density, url=origin)])
            context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
            page = context.new_page()
            for path in paths:
                goto_hydrated(page, origin + path)
                page.evaluate("document.documentElement.style.setProperty('font-size', '200%', 'important')")
                expect(page.locator('html')).to_have_css('font-size', '32px')
                expect(page.locator('.event-card').first).to_be_visible()
                fits = page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                width = page.evaluate('document.documentElement.scrollWidth')
                print(engine, density, path, width, 'PASS' if fits else 'OVERFLOW', flush=True)
                if not fits:
                    overflows.append((density, path, width))
                    continue

                if path == '/':
                    check_scroller(page.get_by_role('navigation', name='Category jump bar'))
                    expect(page.locator('.rail-track').first).to_have_css('overflow-x', 'visible')
                if path in home_paths:
                    check_stacked_card(page.locator('.card-hero'))
                if path == '/c/basketball':
                    long_name = page.locator('.event-card[href$="/long-name"]')
                    expect(long_name).to_have_accessible_name(re.compile('full venue description retained'))
                    check_stacked_card(long_name)
                if path == '/vods':
                    expect(page.locator('.event-card .card-state').first).to_have_text('Replay')
                else:
                    base, separator, query = path.partition('?')
                    nav = page.get_by_role('navigation', name='Event status filter')
                    expect(nav.locator('[aria-current="page"]')).to_have_text(status_filters[separator + query])
                    # Use keyboard modality for each programmatically focused link.
                    page.keyboard.press('Tab')
                    for suffix, label in status_filters.items():
                        link = nav.get_by_role('link', name=label)
                        expect(link).to_have_attribute('href', base + suffix)
                        box = link.bounding_box()
                        assert min(box['width'], box['height']) >= 44
                        link.focus()
                        expect(link).to_be_focused()
                        expect(link).to_have_css('outline-style', 'solid')

    with browser.new_context(viewport={'width': 1280, 'height': 850}) as context:
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
        page = context.new_page()
        goto_hydrated(page, origin + '/')
        rail = page.locator('.rail-track').filter(has=page.locator('[href$="/long-name"]'))
        check_event_rail(rail, f'{engine} 1280px at 100%', expected_width=480)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        hero = page.locator('.card-hero[href$="/live"]')
        check_hero_with_scrollbar_space(page, hero, engine)
        for width in (768, 1024):
            page.set_viewport_size({'width': width, 'height': 850})
            label = f'{engine} {width}px'
            check_tablet_hero(page, hero, label)
            check_event_rail(rail, f'{label} at 100%', expected_width=480)
            page.evaluate("document.documentElement.style.setProperty('font-size', '200%', 'important')")
            expect(page.locator('html')).to_have_css('font-size', '32px')
            check_event_rail(rail, f'{label} at 200%')
            page.evaluate("document.documentElement.style.removeProperty('font-size')")

    assert not overflows, (engine, 'document widths over 320 CSS px at 200% root text', overflows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        directory = Path(tmp)
        with worker(directory, 'listing-reflow', args.output.resolve(), '', False) as origin:
            assets = directory / 'listing-reflow-assets'
            fixtures(assets)
            asset = assets / 'fixtures/streams.json'
            listing = json.loads(asset.read_text())
            live = next(event for event in listing['streams'][0]['streams'] if event['uri_name'] == 'basketball/live')
            live['viewers'] = '1000'
            asset.write_text(json.dumps(listing))
            failures = []
            for engine in ('chromium', 'webkit'):
                options = {'ignore_default_args': ['--hide-scrollbars']} if engine == 'chromium' else {}
                with getattr(pw, engine).launch(**options) as browser:
                    try:
                        check(browser, engine, origin)
                    except AssertionError as error:
                        failures.append((engine, str(error)))
            assert not failures, failures


if __name__ == '__main__':
    main()
