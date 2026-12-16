#!/usr/bin/env python3
"""Load the built screen from the mock hub in headless Chromium, take screenshots,
and fail on any console error, page error or CSP violation.

    node dev/mock-hub.mjs &            # serves dist/ on :8790
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers python3 dev/shoot.py [outdir]

Writes <scenario>-<width>.png for each scenario and width, plus a few states
(offline, hover link, reduced motion) to outdir (default /tmp/bridge-ui-shots).
"""
import json
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = 'http://localhost:8790'
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else '/tmp/bridge-ui-shots')
SCENARIOS = ['rich', 'allclear', 'noregistry', 'empty', 'many', 'regerror']
SIZES = [(1600, 1000), (1280, 800), (400, 900)]

problems = []


def post(path):
    req = urllib.request.Request(BASE + path, method='POST')
    urllib.request.urlopen(req).read()


def watch(page, tag):
    def on_console(msg):
        if msg.type in ('error', 'warning'):
            problems.append(f'[{tag}] console {msg.type}: {msg.text}')
    page.on('console', on_console)
    page.on('pageerror', lambda e: problems.append(f'[{tag}] pageerror: {e}'))
    page.on('requestfailed', lambda r: problems.append(f'[{tag}] request failed: {r.url} {r.failure}')
            if '/api/events' not in r.url else None)
    page.on('request', lambda r: problems.append(f'[{tag}] external request: {r.url}')
            if not r.url.startswith(BASE) else None)
    # Init scripts run outside the page's CSP; this records violations the page triggers.
    page.add_init_script("""
      window.__csp = [];
      document.addEventListener('securitypolicyviolation', e => {
        window.__csp.push(e.violatedDirective + ' ' + (e.blockedURI || '') + ' ' + (e.sourceFile || '') + ':' + e.lineNumber);
      });
    """)


def settle(page):
    page.wait_for_selector('.map-svg', timeout=10000)
    page.wait_for_function('document.fonts.status === "loaded"')
    page.wait_for_timeout(700)


def check_csp(page, tag):
    v = page.evaluate('window.__csp')
    for x in v:
        problems.append(f'[{tag}] CSP violation: {x}')


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    post('/__dev/offline?on=0')
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for sc in SCENARIOS:
            for (w, h) in SIZES:
                tag = f'{sc}-{w}'
                ctx = browser.new_context(viewport={'width': w, 'height': h}, device_scale_factor=1)
                page = ctx.new_page()
                watch(page, tag)
                page.goto(f'{BASE}/?scenario={sc}&freeze=1&reset=1' if (w, h) == SIZES[0] else f'{BASE}/?scenario={sc}&freeze=1')
                settle(page)
                page.screenshot(path=str(OUT / f'{tag}.png'), full_page=(w < 1100))
                check_csp(page, tag)
                ctx.close()

        # Hover link: hover the first blocking node, its card lights up.
        ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
        page = ctx.new_page()
        watch(page, 'hover')
        page.goto(f'{BASE}/?scenario=rich&freeze=1')
        settle(page)
        page.hover('a.node[data-sid="tintean-lead"]')
        page.wait_for_timeout(300)
        assert page.eval_on_selector('#s-tintean-lead', 'e => e.classList.contains("linked")'), 'card not linked on node hover'
        page.screenshot(path=str(OUT / 'state-hover-1600.png'))
        # Reverse: hovering a card highlights its node.
        page.hover('#s-lattice-lead')
        page.wait_for_timeout(200)
        assert page.eval_on_selector('a.node[data-sid="lattice-lead"]', 'e => e.classList.contains("hot")'), 'node not hot on card hover'
        # Click a node scrolls/focuses its card.
        page.click('a.node[data-sid="sparks-producer"]')
        page.wait_for_timeout(400)
        assert page.evaluate('document.activeElement && document.activeElement.id') == 's-sparks-producer', 'click did not focus card'
        # j/k move focus.
        page.keyboard.press('j')
        assert page.evaluate('document.activeElement.getAttribute("data-sid")'), 'j did not move focus'
        # Two-click dismiss of the stale session.
        n0 = page.eval_on_selector_all('a.node', 'els => els.length')
        btn = page.locator('#s-ifec-reviewer button.dismiss')
        btn.click()
        assert btn.inner_text().lower().startswith('dismiss?'), 'dismiss not armed'
        btn.click()
        page.wait_for_timeout(600)
        n1 = page.eval_on_selector_all('a.node', 'els => els.length')
        assert n1 == n0 - 1, f'dismiss did not remove the node ({n0} -> {n1})'
        check_csp(page, 'hover')
        ctx.close()

        # Disconnected.
        ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
        page = ctx.new_page()
        watch(page, 'offline')
        page.goto(f'{BASE}/?scenario=rich&freeze=1&reset=1')
        settle(page)
        post('/__dev/offline?on=1')
        page.wait_for_selector('.banner', timeout=8000)
        page.wait_for_timeout(600)
        page.screenshot(path=str(OUT / 'state-offline-1600.png'))
        post('/__dev/offline?on=0')
        page.wait_for_selector('.banner', state='detached', timeout=20000)
        check_csp(page, 'offline')
        ctx.close()

        # Reduced motion: no running animations at all.
        ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, reduced_motion='reduce')
        page = ctx.new_page()
        watch(page, 'reduced')
        page.goto(f'{BASE}/?scenario=rich&freeze=1')
        settle(page)
        running = page.evaluate("document.getAnimations().filter(a => a.playState === 'running').length")
        if running:
            problems.append(f'[reduced] {running} animations running with prefers-reduced-motion')
        ctx.close()

        # Live transitions (not frozen): wait for one scripted change to arrive.
        ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
        page = ctx.new_page()
        watch(page, 'live')
        page.goto(f'{BASE}/?scenario=allclear&freeze=0&reset=1')
        settle(page)
        page.wait_for_selector('.card.blocking', timeout=20000)
        page.wait_for_timeout(500)
        page.screenshot(path=str(OUT / 'state-live-transition-1600.png'))
        check_csp(page, 'live')
        ctx.close()
        browser.close()

    # 503 on /api/events while offline is expected to log a console error in Chromium.
    real = [x for x in problems if not ('[offline]' in x and ('503' in x or 'EventSource' in x or 'event-stream' in x or 'ERR_INCOMPLETE_CHUNKED_ENCODING' in x))]
    print(json.dumps({'shots': sorted(f.name for f in OUT.glob('*.png')), 'problems': real, 'ignored_offline': len(problems) - len(real)}, indent=1))
    if real:
        sys.exit(1)


if __name__ == '__main__':
    main()
