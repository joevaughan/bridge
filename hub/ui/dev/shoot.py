#!/usr/bin/env python3
"""Load the built screen from the mock hub in headless Chromium, take screenshots,
and fail on any console error, page error or CSP violation.

    node dev/mock-hub.mjs &            # serves dist/ on :8790
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers python3 dev/shoot.py [outdir]

Also checks sign-in (docs/PHASE1.md 1.2) against the mock hub's fake auth: signed-in header
at 1600/1280/400, the redirect to /auth/login when refused, the "Sign-in did not hold"
state, sign out, and the same redirect on the plain /list/ page. Those screenshots go to
/tmp/bridge-ui-shots-12/ (override with env SHOTS_AUTH).

Writes <scenario>-<width>.png for each scenario and width, plus a few states
(offline, hover link, reduced motion) to outdir (default /tmp/bridge-ui-shots).
"""
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = 'http://localhost:8790'
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else '/tmp/bridge-ui-shots')
OUT_AUTH = Path(os.environ.get('SHOTS_AUTH', '/tmp/bridge-ui-shots-12'))
SCENARIOS = ['rich', 'allclear', 'noregistry', 'empty', 'many', 'regerror']
SIZES = [(1600, 1000), (1280, 800), (400, 900)]

problems = []


def post(path):
    req = urllib.request.Request(BASE + path, method='POST')
    urllib.request.urlopen(req).read()


def watch(page, tag, auth=False):
    """auth=True: 401 answers and requests cut off by the redirect are expected."""
    def on_console(msg):
        if auth and '401' in msg.text:
            return
        if msg.type in ('error', 'warning'):
            problems.append(f'[{tag}] console {msg.type}: {msg.text}')
    page.on('console', on_console)
    page.on('pageerror', lambda e: problems.append(f'[{tag}] pageerror: {e}'))
    page.on('requestfailed', lambda r: problems.append(f'[{tag}] request failed: {r.url} {r.failure}')
            if '/api/events' not in r.url and not (auth and 'ERR_ABORTED' in str(r.failure)) else None)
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


def logins(page):
    """Collect every request to /auth/login the page makes (including redirect targets)."""
    seen = []
    page.on('request', lambda r: seen.append(r.url[len(BASE):]) if '/auth/login' in r.url else None)
    return seen


def auth_checks(browser):
    OUT_AUTH.mkdir(parents=True, exist_ok=True)

    # 1. Signed in: name and Sign out in the header, at three widths.
    for (w, h) in SIZES:
        tag = f'signedin-{w}'
        ctx = browser.new_context(viewport={'width': w, 'height': h})
        page = ctx.new_page()
        watch(page, tag)
        page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedin')
        settle(page)
        page.wait_for_selector('.me .mename')
        assert page.inner_text('.me .mename') == 'Joe Vaughan', 'name not shown'
        assert page.inner_text('.me .signout') == 'Sign out'
        order = page.evaluate("[...document.querySelectorAll('.top > *')].map(e => e.className)")
        assert order.index('me') == order.index('listlink') - 1, f'chip not just before Plain list: {order}'
        over = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
        assert over <= 0, f'{tag}: horizontal overflow {over}px'
        top_h = page.eval_on_selector('header.top', 'e => e.getBoundingClientRect().height')
        label = page.eval_on_selector('.hosts li:has(.hn:text-is("feng"))', 'e => e.getAttribute("aria-label") + "|" + e.title')
        assert label.count('shared token') == 2, f'shared token note missing: {label}'
        assert 'shared' not in page.eval_on_selector('.hosts li:has(.hn:text-is("fyre"))', 'e => e.title'), 'own-token host marked shared'
        print(f'{tag}: header {top_h:.0f}px high')
        page.screenshot(path=str(OUT_AUTH / f'{tag}.png'), full_page=(w < 1100), clip=None if w < 1100 else {'x': 0, 'y': 0, 'width': w, 'height': h})
        check_csp(page, tag)
        ctx.close()

    # 2. Older hub / sign-in off: nothing new in the header.
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'auth-off')
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=off')
    settle(page)
    page.wait_for_timeout(300)
    assert page.locator('.me').count() == 0, 'user chip shown with auth none'
    check_csp(page, 'auth-off')
    ctx.close()

    # 3. Refused: redirected to /auth/login?return=<path and query>, comes back signed in.
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'refused', auth=True)
    seen = logins(page)
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedout')
    page.wait_for_selector('.me .mename', timeout=10000)
    settle(page)
    want = re.compile(r'^/auth/login\?return=%2F%3Fscenario%3Drich%26freeze%3D1%26auth%3Dsignedout$')
    assert any(want.match(u) for u in seen), f'no redirect to /auth/login with the return path: {seen}'
    assert len([u for u in seen if u.startswith('/auth/login')]) == 1, f'more than one redirect: {seen}'
    assert '/auth/login' not in page.url and page.inner_text('.me .mename') == 'Joe Vaughan'
    page.screenshot(path=str(OUT_AUTH / 'refused-then-signed-in-1600.png'))
    # 3b. Sign out: POST with the header, then lands on /auth/signed-out.
    page.click('.me .signout')
    page.wait_for_url('**/auth/signed-out', timeout=5000)
    ctx.close()

    # 4. Sign-in does not hold: one redirect, then the calm message instead of a loop.
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'nohold', auth=True)
    seen = logins(page)
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=nohold')
    page.wait_for_selector('.sf-card', timeout=10000)
    page.wait_for_timeout(800)
    assert page.inner_text('.sf-card h1') == 'Sign-in did not hold'
    assert page.get_attribute('.sf-card a', 'href') == '/auth/login?return=/', 'retry link wrong'
    assert len([u for u in seen if u.startswith('/auth/login')]) == 1, f'redirect loop: {seen}'
    assert page.locator('header.top').count() == 0
    page.screenshot(path=str(OUT_AUTH / 'signin-did-not-hold-1600.png'))
    check_csp(page, 'nohold')
    ctx.close()

    # 5. The plain page: same redirect, same guard.
    ctx = browser.new_context(viewport={'width': 1280, 'height': 800})
    page = ctx.new_page()
    watch(page, 'list-refused', auth=True)
    seen = logins(page)
    page.goto(f'{BASE}/list/?auth=signedout')
    page.wait_for_selector('#conn[data-state="live"]', timeout=10000)
    assert any(u.startswith('/auth/login?return=%2Flist%2F%3Fauth%3Dsignedout') for u in seen), f'/list/ did not redirect: {seen}'
    check_csp(page, 'list-refused')
    ctx.close()
    ctx = browser.new_context(viewport={'width': 1280, 'height': 800})
    page = ctx.new_page()
    watch(page, 'list-nohold', auth=True)
    seen = logins(page)
    page.goto(f'{BASE}/list/?auth=nohold')
    page.wait_for_function('document.getElementById("banner") && /did not hold/.test(document.getElementById("banner").textContent)', timeout=10000)
    page.wait_for_timeout(500)
    assert len([u for u in seen if u.startswith('/auth/login')]) == 1, f'/list/ redirect loop: {seen}'
    page.screenshot(path=str(OUT_AUTH / 'list-did-not-hold-1280.png'))
    check_csp(page, 'list-nohold')
    ctx.close()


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
        auth_checks(browser)
        browser.close()

    # 503 on /api/events while offline is expected to log a console error in Chromium.
    real = [x for x in problems if not ('[offline]' in x and ('503' in x or 'EventSource' in x or 'event-stream' in x or 'ERR_INCOMPLETE_CHUNKED_ENCODING' in x))]
    print(json.dumps({'shots': sorted(f.name for f in OUT.glob('*.png')), 'auth_shots': sorted(f.name for f in OUT_AUTH.glob('*.png')), 'problems': real, 'ignored_offline': len(problems) - len(real)}, indent=1))
    if real:
        sys.exit(1)


if __name__ == '__main__':
    main()
