"""Check live score entrances against a finished fixture build.

Run from the repo root:
    uv run --with playwright python tests/live_score_browser.py .output --browser chromium
    uv run --with playwright python tests/live_score_browser.py .output --browser webkit
"""
import argparse
from pathlib import Path
import tempfile
import time

from playwright.sync_api import expect, sync_playwright

from click_under_browser import PLAYER, worker
from detail_poll_browser import Fixtures, ITEM, LIST, URI


SCORE_ANIMATIONS = """async banner => {
  // CSS animations with fill retain their objects after finishing. Keep both their identity
  // and start time so a replay is observable even when no frame of motion was sampled.
  const seen = window.scoreAnimationStarts ??= new WeakMap();
  return Promise.all(['away', 'home'].map(async side => {
    const score = banner.querySelector(`.banner-${side}-score .banner-score`);
    const animations = score.getAnimations().filter(animation => animation instanceof CSSAnimation);
    const fresh = [];
    for (const animation of animations) {
      await animation.ready;
      if (seen.has(animation) && seen.get(animation) === animation.startTime) continue;
      seen.set(animation, animation.startTime);
      fresh.push({
        name: animation.animationName,
        duration: animation.effect.getComputedTiming().activeDuration,
        started: animation.startTime !== null,
      });
    }
    return fresh;
  }));
}"""


def score_entrances(browser, origin, fixtures, *, detail, reduced_motion):
    base = fixtures.base
    starts, ends = base - 600, base + 7200
    fixtures.write('in', 12, 10, 'Q1 8:00', starts, ends)
    event_path = f'/live/{URI}'
    endpoint = ITEM if detail else LIST

    with browser.new_context(viewport={'width': 1280, 'height': 900}, reduced_motion=reduced_motion) as context:
        # Playwright's fake clock advances faster than the fixture worker's asset cache expires.
        # Fulfill the same-origin feed from the temporary fixtures on every refresh.
        context.route(f'{origin}/fixtures/stream*.json', lambda route: route.fulfill(
            path=fixtures.assets / route.request.url.split('?')[0].rsplit('/', 1)[-1],
            content_type='application/json',
            headers={'cache-control': 'no-store'},
        ))
        context.route(f'{PLAYER}/**', lambda route: route.fulfill(body='', content_type='text/html'))
        page = context.new_page()
        page.clock.install(time=base)
        page.goto(f'{origin}{event_path if detail else "/"}', wait_until='networkidle')
        page.wait_for_selector('html[data-hydrated]')
        if detail:
            banner = page.locator('.match-banner[data-scale=hero]')
        else:
            rail = page.locator('section').filter(has=page.get_by_role('heading', name='Live now', exact=True))
            banner = rail.locator(f'a[href="{event_path}"] .match-banner[data-scale=listing]')
        expect(banner).to_be_visible()
        scores = banner.locator('.banner-score-slot .banner-score')
        expect(scores).to_have_text(['12', '10'])
        assert banner.evaluate(SCORE_ANIMATIONS) == [[], []], 'Initial scores animated'

        page.evaluate('window.scoreTestDocument = true')
        updates = [
            (14, 10, 'Q1 7:00', 'away'),
            (14, 10, 'Q1 6:00', None),
            (14, 13, 'Q1 5:00', 'home'),
            (14, 13, 'Q1 4:00', None),
        ]
        for away, home, status, changed in updates:
            fixtures.write('in', away, home, status, starts, ends)
            with page.expect_response(lambda response: response.url.split('?')[0] == origin + endpoint
                                      and response.ok):
                page.clock.fast_forward(60_000)
            # The detail line also changes when the score repeats. Wait for it so the no-replay
            # assertion tests an applied response, including the component update it triggers.
            expect(banner.get_by_text(status, exact=True)).to_be_visible()
            expect(scores).to_have_text([str(away), str(home)])
            animations = banner.evaluate(SCORE_ANIMATIONS)
            assert page.evaluate('window.scoreTestDocument === true'), 'The document reloaded during refresh'
            for side, actual in zip(('away', 'home'), animations, strict=True):
                observation = (status, side, actual)
                if side != changed:
                    assert actual == [], observation
                elif reduced_motion == 'reduce':
                    # The 0.01 ms override may still create a CSSAnimation.
                    assert all(animation['duration'] <= 0.02 for animation in actual), observation
                else:
                    assert len(actual) == 1, observation
                    assert actual[0]['name'] == 'banner-score-in', observation
                    assert actual[0]['started'] and actual[0]['duration'] >= 100, observation
            print(f'  {status} {away}–{home}: {animations}', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--browser', choices=('chromium', 'webkit'), default='chromium')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        directory = Path(tmp)
        with worker(directory, 'score', args.output.resolve(), '', False) as origin:
            fixtures = Fixtures(directory / 'score-assets', int(time.time()))
            # Keep the score fixture in the Live now rail, below a higher-viewed featured event.
            featured = fixtures.listing['streams'][0]['streams'][1]
            featured.update(starts_at=fixtures.base - 600, ends_at=fixtures.base + 7200, viewers='9000')
            browser = getattr(pw, args.browser).launch()
            try:
                for detail in (False, True):
                    for motion in ('no-preference', 'reduce'):
                        surface = 'detail' if detail else 'homepage listing'
                        print(f'{args.browser}: {surface}, {motion}', flush=True)
                        score_entrances(browser, origin, fixtures, detail=detail, reduced_motion=motion)
            finally:
                browser.close()


if __name__ == '__main__':
    main()
