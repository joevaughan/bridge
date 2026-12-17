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

Increment 1.3 (docs/PHASE1.md 13): the Terminal / Transcript buttons, the terminal drawer
(watching, with the keys, refused, idle drop, exit and Reconnect, Esc rules, keystrokes sent
only with the keys, checked against what the mock hub received) and the transcript drawer
(paging, following, agent offline, untrusted text) go to /tmp/bridge-ui-shots-13/
(override with env SHOTS_13). Headless Chromium draws WebGL in software and logs
"GL Driver Message ... GPU stall due to ReadPixels" warnings: those are ignored.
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
OUT_13 = Path(os.environ.get('SHOTS_13', '/tmp/bridge-ui-shots-13'))
OUT_14 = Path(os.environ.get('SHOTS_14', '/tmp/bridge-ui-shots-14'))
OUT_21 = Path(os.environ.get('SHOTS_21', '/tmp/bridge-ui-shots-21'))
OUT_22 = Path(os.environ.get('SHOTS_22', '/tmp/bridge-ui-shots-22'))
OUT_23 = Path(os.environ.get('SHOTS_23', '/tmp/bridge-ui-shots-23'))
SCENARIOS = ['rich', 'allclear', 'noregistry', 'empty', 'many', 'regerror']
SIZES = [(1600, 1000), (1280, 800), (400, 900)]

problems = []


def post(path):
    req = urllib.request.Request(BASE + path, method='POST')
    urllib.request.urlopen(req).read()


def watch(page, tag, auth=False, allow=()):
    """auth=True: 401 answers and requests cut off by the redirect are expected.
    allow: substrings of console messages that are expected in this check."""
    def on_console(msg):
        if auth and '401' in msg.text:
            return
        if 'GL Driver Message' in msg.text:  # software WebGL in headless Chromium
            return
        if 'task queue exceeded allotted deadline' in msg.text:  # Chromium's own scheduler, under load
            return
        if any(a in msg.text for a in allow):
            return
        if msg.type in ('error', 'warning'):
            problems.append(f'[{tag}] console {msg.type}: {msg.text}')
    page.on('console', on_console)
    page.on('pageerror', lambda e: problems.append(f'[{tag}] pageerror: {e}'))
    # A transcript request still in flight when its drawer closes is aborted on purpose.
    page.on('requestfailed', lambda r: problems.append(f'[{tag}] request failed: {r.url} {r.failure}')
            if '/api/events' not in r.url and not ((auth or '/transcript' in r.url) and 'ERR_ABORTED' in str(r.failure)) else None)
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


# ---- increment 1.3: terminal and transcript drawers ----------------------------------

def get_json(path):
    return json.loads(urllib.request.urlopen(BASE + path).read())


def term_frames(kind=None):
    f = get_json('/__dev/term-log')['frames']
    return [x for x in f if kind is None or x['t'] == kind]


def open_page(browser, tag, w=1600, h=1000, allow=()):
    ctx = browser.new_context(viewport={'width': w, 'height': h}, device_scale_factor=1)
    page = ctx.new_page()
    watch(page, tag, allow=allow)
    chunks = []
    page.on('request', lambda r: chunks.append(r.url) if '/assets/xtermView' in r.url else None)
    sockets = []
    page.on('websocket', lambda ws: sockets.append(ws.url))
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedin')
    settle(page)
    return ctx, page, chunks, sockets


def until(page, expr, timeout=8000):
    """Poll a JS expression from Python: wait_for_function evaluates inside the page, which the
    CSP (no 'unsafe-eval') blocks once it has to poll."""
    end = time.time() + timeout / 1000
    while time.time() < end:
        if page.evaluate(expr):
            return
        page.wait_for_timeout(100)
    raise AssertionError(f'timed out waiting for: {expr}')


def eventually(fn, timeout=5000):
    """Retry a Python check against the mock hub's log until it holds."""
    end = time.time() + timeout / 1000
    while True:
        try:
            return fn()
        except AssertionError:
            if time.time() > end:
                raise
            time.sleep(0.1)


def wait_phase(page, phase, timeout=8000):
    page.wait_for_selector(f'.drawer .mode[data-phase="{phase}"]', timeout=timeout)


def shot13(page, name):
    page.wait_for_timeout(350)  # let the drawer's slide-in finish
    page.screenshot(path=str(OUT_13 / name))


def term_checks(browser):
    OUT_13.mkdir(parents=True, exist_ok=True)
    post('/__dev/term?reset=1')

    # Sign-in off (older hub, or no agent): no new controls, no agent words, nothing loaded.
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'nodrawer-off')
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=off')
    settle(page)
    assert page.locator('button[data-open]').count() == 0, 'Terminal/Transcript shown without an agent'
    assert page.locator('#s-tintean-lead button[data-copy]').count() == 1, 'copy hint gone without an agent'
    assert 'agent' not in page.eval_on_selector('.hosts li:has(.hn:text-is("pyra"))', 'e => e.title'), 'agent words without agent data'
    check_csp(page, 'nodrawer-off')
    ctx.close()

    # 1. Cards and rows with the new buttons; the xterm chunk is not loaded for the first paint.
    ctx, page, chunks, sockets = open_page(browser, 'cards')
    assert not chunks, f'xterm loaded before any terminal was opened: {chunks}'
    assert page.locator('#s-tintean-lead button[data-open="terminal"]').count() == 1
    assert page.locator('#s-tintean-lead button[data-copy]').count() == 0, 'copy hint still shown beside Terminal'
    assert page.locator('#s-sparks-producer button[data-open="transcript"]').count() == 1
    assert page.locator('#s-sparks-producer button[data-copy]').count() == 1, 'transcript-only card lost its copy hint'
    assert page.locator('#s-back-writer button[data-open]').count() == 0, 'fyre card grew buttons'
    assert page.locator('#s-songs-arranger .racts button[data-open]').count() == 2, 'working row lacks compact buttons'
    assert page.locator('#s-lattice-lead .racts').count() == 0, 'row without either changed'
    pyra = page.eval_on_selector('.hosts li:has(.hn:text-is("pyra"))', 'e => e.title')
    fyre = page.eval_on_selector('.hosts li:has(.hn:text-is("fyre"))', 'e => e.title')
    assert 'agent connected · v0.1.0' in pyra, f'pyra tooltip: {pyra}'
    assert 'feng' in page.eval_on_selector('.hosts li:has(.hn:text-is("feng"))', 'e => e.title')
    assert fyre.endswith('no agent'), f'fyre tooltip: {fyre}'
    page.screenshot(path=str(OUT_13 / 'cards-1600.png'))
    page.locator('.lane-working').screenshot(path=str(OUT_13 / 'working-rows-1600.png'))

    # 2. T on the focused card opens its terminal, watching; same-origin WebSocket under the CSP.
    post('/__dev/term?reset=1')
    page.focus('#s-tintean-lead')
    page.keyboard.press('t')
    wait_phase(page, 'watching')
    assert chunks, 'xterm chunk not loaded on open'
    assert sockets == [BASE.replace('http', 'ws') + '/api/terminal'], f'sockets: {sockets}'
    assert page.evaluate('document.activeElement.closest(".drawer") !== null'), 'focus did not move into the drawer'
    assert page.locator('.drawer').count() == 1
    assert page.inner_text('.dh-hint') == 'Watching. Take the keys to type.'
    renderer = page.eval_on_selector('.tm-screen', 'e => e.dataset.renderer')
    print(f'terminal renderer: {renderer}')
    page.wait_for_timeout(1500)
    # Keystrokes while watching go nowhere, even with the terminal itself focused.
    page.click('.tm-screen')
    page.keyboard.type('watching-secret')
    page.keyboard.press('Enter')
    page.wait_for_timeout(400)
    assert term_frames('input') == [], f'input sent while watching: {term_frames("input")}'
    assert page.locator('.drawer').count() == 1, 'Enter closed the drawer'
    shot13(page, 'terminal-watching-1600.png')
    # Esc while watching closes, and focus returns to the card's Terminal button.
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    # Focus comes back on the next animation frame: wait for it rather than race it.
    until(page, 'document.activeElement.matches("#s-tintean-lead button[data-open=terminal]")', 2000)
    def closed():
        assert any(f['t'] == 'close' for f in term_frames()), 'closing the drawer did not send close'
    eventually(closed)
    # J / K / C still work, and do nothing while a drawer is open (checked below).
    check_csp(page, 'terminal-watching')

    # 3. Take the keys: amber, typing goes through; Esc does not close.
    post('/__dev/term?reset=1')
    page.click('#s-tintean-lead button[data-open="terminal"]')
    wait_phase(page, 'watching')
    page.click('button.take')
    wait_phase(page, 'keys')
    assert page.locator('.drawer.has-keys').count() == 1
    assert page.inner_text('.drawer .mode').strip().lower() == 'you have the keys'
    page.keyboard.type('echo héllo')
    page.keyboard.press('Enter')
    page.keyboard.press('Escape')
    def typed_all():
        typed = ''.join(f['text'] for f in term_frames('input'))
        assert typed == 'echo héllo\r\x1b', f'typed with the keys: {typed!r}'
    eventually(typed_all)
    page.wait_for_timeout(300)
    assert page.locator('.drawer').count() == 1, 'Esc closed the drawer while holding the keys'
    assert all(f['mode'] == 'keys' for f in term_frames('input'))
    assert term_frames('keys') == [dict(term_frames('keys')[0], on=True)]
    page.click('.dh')  # move focus off the terminal, keep the drawer
    shot13(page, 'terminal-keys-1600.png')
    page.locator('.drawer .dh').screenshot(path=str(OUT_13 / 'terminal-keys-header-1600.png'))
    # Release: back to watching, and Esc closes again.
    page.click('button.release')
    wait_phase(page, 'watching')
    def released():
        assert term_frames('keys')[-1]['on'] is False, 'Release did not send keys off'
    eventually(released)
    # Focus goes to the drawer, not to "Take the keys" (a further space or Enter must not take them again).
    assert page.evaluate('document.activeElement.matches(".drawer")'), 'focus not on the drawer after Release'
    n = len(term_frames('input'))
    page.click('.tm-screen')
    page.keyboard.type('after-release')
    page.wait_for_timeout(300)
    assert len(term_frames('input')) == n, 'input sent after Release'
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    check_csp(page, 'terminal-keys')
    ctx.close()

    # 4. The hub drops back to watch when idle: the drawer follows and says why.
    post('/__dev/term?reset=1&idle=1500')
    ctx, page, _, _ = open_page(browser, 'idle')
    page.click('#s-qs-editor button[data-open="terminal"]')
    wait_phase(page, 'watching')
    page.click('button.take')
    wait_phase(page, 'keys')
    wait_phase(page, 'watching', timeout=6000)
    assert 'after 5 minutes without typing' in page.inner_text('.dh-hint'), page.inner_text('.dh-hint')
    assert page.locator('.drawer.has-keys').count() == 0
    check_csp(page, 'idle')
    ctx.close()

    # 5. The host refuses the keys.
    post('/__dev/term?reset=1&refuse=1')
    ctx, page, _, _ = open_page(browser, 'refused')
    page.click('#s-qs-editor button[data-open="terminal"]')
    wait_phase(page, 'watching')
    page.click('button.take')
    page.wait_for_selector('.dh-hint.refused', timeout=5000)
    assert page.inner_text('.dh-hint') == 'This host does not allow typing.'
    assert page.locator('button.take').count() == 0
    page.keyboard.type('nope')
    page.wait_for_timeout(300)
    assert term_frames('input') == [], 'input sent after the host refused keys'
    shot13(page, 'terminal-refused-1600.png')
    # The real pane is resized on the host: the drawer follows and sends no resize back.
    assert page.inner_text('.dfoot span').startswith('104 × 30'), page.inner_text('.dfoot span')
    post('/__dev/term?size=80x24')
    until(page, 'document.querySelector(".dfoot span").textContent.startsWith("80 × 24")', 4000)
    assert term_frames('resize') == [], 'the drawer echoed a resize'
    check_csp(page, 'refused')
    ctx.close()

    # 6. 1280 wide, watching; then the terminal ends: plain words and Reconnect.
    post('/__dev/term?reset=1&exit=3')
    ctx, page, _, _ = open_page(browser, 'exit', 1280, 800)
    page.click('#s-tintean-lead button[data-open="terminal"]')
    wait_phase(page, 'watching')
    page.wait_for_timeout(1200)
    shot13(page, 'terminal-watching-1280.png')
    wait_phase(page, 'ended', timeout=8000)
    assert 'The terminal ended: the tmux session ended.' in page.inner_text('.tm-over')
    page.wait_for_timeout(400)
    page.set_viewport_size({'width': 1600, 'height': 1000})
    page.wait_for_timeout(400)
    shot13(page, 'terminal-exit-1600.png')
    post('/__dev/term?exit=0')
    page.click('.tm-over button')
    wait_phase(page, 'watching')
    assert len(term_frames('open')) == 2, 'Reconnect did not open again'
    check_csp(page, 'exit')
    ctx.close()

    # 7. Agent drops while a terminal is open; opening again says the agent is not connected.
    post('/__dev/term?reset=1')
    ctx, page, _, _ = open_page(browser, 'agentdrop')
    page.click('#s-tintean-lead button[data-open="terminal"]')
    wait_phase(page, 'watching')
    post('/__dev/term?agent=0')
    wait_phase(page, 'ended')
    assert 'disconnected' in page.inner_text('.tm-over'), page.inner_text('.tm-over')
    page.click('.tm-over button')
    until(page, 'document.querySelector(".tm-over") && /not connected/.test(document.querySelector(".tm-over").textContent)', 5000)
    post('/__dev/term?agent=1')
    check_csp(page, 'agentdrop')
    ctx.close()

    # 8. Transcript: R opens it; newest at the bottom; text stays text; Load earlier; follows.
    post('/__dev/term?reset=1')
    ctx, page, chunks, _ = open_page(browser, 'transcript')
    page.focus('#s-tintean-lead')
    page.keyboard.press('r')
    page.wait_for_selector('.tr-items .tr-item', timeout=8000)
    page.wait_for_timeout(500)
    assert not chunks, 'the transcript loaded xterm'
    assert page.locator('.tr-list img, .tr-list b').count() == 0, 'transcript text was parsed as HTML'
    assert page.locator('.tr-text:text("<img src=x onerror=alert(1)>")').count() >= 1, 'untrusted text not shown as text'
    at_bottom = page.eval_on_selector('.tr-list', 'e => e.scrollHeight - e.scrollTop - e.clientHeight < 32')
    assert at_bottom, 'transcript did not open at the newest item'
    shot13(page, 'transcript-1600.png')
    # Show more on a long assistant message.
    page.locator('.tr-item.asst .linkish:text("show more")').last.click()
    page.wait_for_timeout(200)
    # Following: the session adds items; they appear within one poll while at the bottom.
    keys_before = page.eval_on_selector_all('.tr-item', 'els => els.length')
    post('/__dev/transcript-add?sid=tintean-lead&n=2')
    until(page, f'document.querySelectorAll(".tr-item").length >= {keys_before + 2}', 7000)
    # Load earlier: scroll to the top and page back; no duplicates.
    page.eval_on_selector('.tr-list', 'e => e.scrollTop = 0')
    page.wait_for_selector('.tr-earlier', timeout=3000)
    n0 = page.eval_on_selector_all('.tr-item', 'els => els.length')
    page.click('.tr-earlier')
    until(page, f'document.querySelectorAll(".tr-item").length > {n0}', 5000)
    page.wait_for_timeout(300)
    assert page.locator('.dfoot .linkish').count() == 1, 'scrolled up but not paused'
    shot13(page, 'transcript-earlier-1600.png')
    # Esc closes; focus returns to the Transcript button.
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    until(page, 'document.activeElement.matches("#s-tintean-lead button[data-open=transcript]")', 2000)
    # Only one drawer at a time, and J/K do nothing while one is open.
    page.click('#s-tintean-lead button[data-open="transcript"]')
    page.wait_for_selector('.tr-item', timeout=8000)
    page.keyboard.press('j')
    page.keyboard.press('t')
    page.wait_for_timeout(300)
    assert page.locator('.drawer').count() == 1 and page.locator('.drawer-transcript').count() == 1, 'a second drawer opened'
    page.keyboard.press('Escape')
    check_csp(page, 'transcript')
    ctx.close()

    # 9. Transcript errors in plain words: the agent drops while following (503), and the
    #    first load refused in each way the contract names (simulated with page.route).
    post('/__dev/term?reset=1')
    ctx, page, _, _ = open_page(browser, 'tr-errors', allow=('503', '403', '404', 'Failed to load resource'))
    page.click('#s-qs-editor button[data-open="transcript"]')
    page.wait_for_selector('.tr-item', timeout=8000)
    post('/__dev/term?agent=0')
    page.wait_for_selector('.dfoot .bad', timeout=8000)
    assert 'The agent on pyra is not connected.' in page.inner_text('.dfoot .bad')
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    post('/__dev/term?agent=1')
    page.wait_for_selector('#s-qs-editor button[data-open="transcript"]', timeout=5000)
    cases = [
        (503, {'error': 'agent_offline'}, 'The agent on pyra is not connected.'),
        (403, {'error': 'sign_in_required'}, 'Transcripts need sign-in, and sign-in is turned off on this hub.'),
        (404, {'error': 'unknown session'}, 'The hub no longer knows this session.'),
        (None, None, 'Could not reach the hub.'),
    ]
    page.click('#s-qs-editor button[data-open="transcript"]')
    page.wait_for_selector('.tr-item', timeout=8000)
    for k, (status, body, words) in enumerate(cases):
        def handler(route, *_, status=status, body=body):
            if status is None:
                route.abort('aborted')
            else:
                route.fulfill(status=status, content_type='application/json', body=json.dumps(body))
        page.route('**/api/sessions/*/transcript?limit=*', handler)
        page.keyboard.press('Escape')
        page.wait_for_selector('.drawer', state='detached', timeout=3000)
        page.click('#s-qs-editor button[data-open="transcript"]')
        page.wait_for_selector('.tr-msg.bad', timeout=8000)
        got = page.inner_text('.tr-msg.bad p')
        assert got == words, f'{status}: {got!r}'
        if k == 0:
            shot13(page, 'transcript-agent-offline-1600.png')
        page.unroute('**/api/sessions/*/transcript?limit=*')
    # Try again recovers once the hub answers.
    page.click('.tr-msg.bad button')
    page.wait_for_selector('.tr-item', timeout=8000)
    check_csp(page, 'tr-errors')
    ctx.close()

    # 10. 400 px: the drawer is full width.
    post('/__dev/term?reset=1')
    ctx, page, _, _ = open_page(browser, 'drawer-400', 400, 860)
    page.click('#s-tintean-lead button[data-open="terminal"]')
    wait_phase(page, 'watching')
    page.wait_for_timeout(1200)
    width = page.eval_on_selector('.drawer', 'e => e.getBoundingClientRect().width')
    assert width >= 399, f'drawer at 400 px is {width} px wide'
    shot13(page, 'drawer-terminal-400.png')
    page.click('button.take')
    wait_phase(page, 'keys')
    page.click('.dh')
    shot13(page, 'drawer-terminal-keys-400.png')
    page.click('button.release')
    wait_phase(page, 'watching')
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    page.click('#s-tintean-lead button[data-open="transcript"]')
    page.wait_for_selector('.tr-item', timeout=8000)
    page.wait_for_timeout(400)
    shot13(page, 'drawer-transcript-400.png')
    over = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
    assert over <= 0, f'horizontal overflow {over}px at 400'
    check_csp(page, 'drawer-400')
    ctx.close()
    post('/__dev/term?reset=1')


# ---- increment 1.4: Node and runtime in the host list ---------------------------------

def host_checks_14(browser):
    """PHASE1.md 16: Node version and runtime in the host tooltips, the caution mark for a
    Node below the floor, and the terminal chip's title from terminal_kind."""
    OUT_14.mkdir(parents=True, exist_ok=True)
    post('/__dev/term?reset=1')
    want = {
        'pyra': 'agent connected · v0.1.0 · Node 24.11.1 is below 26.15.0',
        'feng': 'agent connected · v0.2.0 · Node 26.15.0 in Electron 45.7.0',
        'fyre': 'no agent',
    }
    for (w, h) in [(1600, 1000), (1280, 800)]:
        tag = f'hosts14-{w}'
        ctx = browser.new_context(viewport={'width': w, 'height': h}, device_scale_factor=2)
        page = ctx.new_page()
        watch(page, tag)
        page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedin')
        settle(page)
        until(page, 'document.querySelector(".hosts li .hwarn") !== null', 5000)
        for host, tail in want.items():
            li = f'.hosts li:has(.hn:text-is("{host}"))'
            title = page.eval_on_selector(li, 'e => e.title')
            label = page.eval_on_selector(li, 'e => e.getAttribute("aria-label")')
            assert title == label and title.endswith(tail), f'{host} tooltip: {title!r}'
        marks = page.eval_on_selector_all('.hosts li:has(.hwarn) .hn', 'els => els.map(e => e.textContent)')
        assert marks == ['pyra'], f'warning marks on {marks}'
        colour = page.eval_on_selector('.hosts .hwarn', 'e => getComputedStyle(e).color')
        assert colour != 'rgb(251, 191, 36)', 'the caution mark is amber'
        page.locator('header.top').screenshot(path=str(OUT_14 / f'header-{w}.png'))
        page.screenshot(path=str(OUT_14 / f'hosts-{w}.png'), clip={'x': w - 760, 'y': 0, 'width': 760, 'height': 60})
        check_csp(page, tag)
        ctx.close()
    # The terminal chip's title: tmux on pyra, the shell's own terminal on feng.
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'chip14')
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedin')
    settle(page)
    page.wait_for_timeout(500)
    for sid, title in [('tintean-lead', 'tmux session'), ('aether-tester', 'shell terminal')]:
        page.click(f'#s-{sid} button[data-open="terminal"]')
        wait_phase(page, 'watching')
        got = page.eval_on_selector('.dh-tmux', 'e => e.title')
        assert got == title, f'{sid} chip title: {got!r}'
        page.keyboard.press('Escape')
        page.wait_for_selector('.drawer', state='detached', timeout=3000)
    check_csp(page, 'chip14')
    ctx.close()


# ---- increment 2.1: approve, deny and answer on cards ---------------------------------

KINDS = ['d-bash', 'd-odd', 'd-write', 'd-sub', 'd-two', 'd-edit', 'd-q1', 'd-q2']
Q1 = 'Should a realm transfer keep the player\u2019s attendance history?'


def decisions():
    return get_json('/__dev/decisions')['decisions']


def decide_page(browser, tag, w=1600, h=1000, allow=()):
    ctx = browser.new_context(viewport={'width': w, 'height': h}, device_scale_factor=1)
    page = ctx.new_page()
    watch(page, tag, allow=allow)
    page.goto(f'{BASE}/?scenario=decide&freeze=1&auth=signedin')
    settle(page)
    page.wait_for_selector('#s-d-bash .dz', timeout=8000)
    return ctx, page


def card_shot(page, sid, name):
    el = page.locator('#s-' + sid)
    el.scroll_into_view_if_needed()
    page.wait_for_timeout(150)
    el.screenshot(path=str(OUT_21 / name))


def one_more(n0, timeout=5000):
    """Exactly one new decision POST arrives (and, after a pause, no second one)."""
    def got():
        assert len(decisions()) >= n0 + 1, 'no decision POST'
    eventually(got, timeout)
    time.sleep(0.6)
    d = decisions()
    assert len(d) == n0 + 1, f'{len(d) - n0} decision POSTs, expected one: {d[n0:]}'
    assert d[-1]['action'] == 'decide', f'missing X-Bridge-Action: {d[-1]}'
    return d[-1]


def decide_checks(browser):
    OUT_21.mkdir(parents=True, exist_ok=True)
    post('/__dev/decide?reset=1')
    post('/__dev/term?reset=1')

    # Sign-in off: no requests, no decision controls (as in Phase 1).
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'decide-off')
    page.goto(f'{BASE}/?scenario=decide&freeze=1&auth=off')
    settle(page)
    assert page.locator('.dz, .rq').count() == 0, 'decision controls without sign-in'
    check_csp(page, 'decide-off')
    ctx.close()

    # 1. Every card kind at 1600, the main ones at 1280 and 400.
    for (w, h) in [(1600, 1000), (1280, 800), (400, 900)]:
        ctx, page = decide_page(browser, f'kinds-{w}', w, h)
        for sid in (KINDS if w == 1600 else ['d-bash', 'd-odd', 'd-two', 'd-q2']):
            card_shot(page, sid, f'card-{sid[2:]}-{w}.png')
        if w == 400:
            over = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
            assert over <= 0, f'horizontal overflow {over}px at 400'
        else:
            page.screenshot(path=str(OUT_21 / f'screen-{w}.png'))
        check_csp(page, f'kinds-{w}')
        ctx.close()

    # Chromium logs every 4xx response; the 410 and 409 below are deliberate.
    ctx, page = decide_page(browser, 'decide', allow=('status of 410', 'status of 409'))
    # What is shown is what runs: hidden characters are visible tokens.
    odd = page.inner_text('#s-d-odd .rq-block.cmd')
    for tok in ['\\x1B', '\\x0D', '\\u202E', '\\u200B', '\\u200D']:
        assert tok in odd, f'{tok} not shown in the command'
    assert page.locator('#s-d-odd .rq-hidden').count() == 1
    assert page.locator('#s-d-odd .rq-more').count() == 1, 'long command clipped without saying so'
    assert page.locator('#s-d-odd .dz-btn.always').count() == 0
    assert page.locator('#s-d-edit .dz-btn.always').count() == 0, 'always shown with can_always false'
    assert page.locator('#s-d-sub .rq-agent').inner_text() == 'from a subagent (test-runner)'
    texts = page.eval_on_selector_all('#s-d-two .dz-btn.always', 'els => els.map(e => e.textContent)')
    assert texts[0] == 'Always allow Bash(curl -s https://api.github.com/repos/joevaughan/songs/releases/latest:*) for this session', texts
    assert '/home/joe/src/shared' in texts[1]
    assert page.locator('.tr-list img, .rq img, .rq b').count() == 0

    # 2. Focus: the card, never Allow; one A does nothing; A A allows; the hint times out.
    page.focus('#s-d-bash')
    assert page.evaluate('document.activeElement.id') == 's-d-bash', 'card did not take focus'
    assert not page.evaluate('document.activeElement.matches("[data-decide]")')
    page.keyboard.press('j')
    page.keyboard.press('k')
    assert page.evaluate('document.activeElement.id') == 's-d-bash', 'J K moved focus onto a control'
    page.keyboard.press('Enter')
    page.keyboard.press(' ')
    n0 = len(decisions())
    page.keyboard.press('a')
    page.wait_for_selector('#s-d-bash .dz-keys.armed', timeout=2000)
    assert page.inner_text('#s-d-bash .dz-keys.armed') == 'Press A again to allow'
    card_shot(page, 'd-bash', 'press-a-again-1600.png')
    time.sleep(0.5)
    assert len(decisions()) == n0, 'a single A, Enter or Space decided'
    page.wait_for_selector('#s-d-bash .dz-keys.armed', state='detached', timeout=4000)  # 3 s time-out
    page.keyboard.press('a')
    page.keyboard.press('a')
    d = one_more(n0)
    assert d['id'] == 'rq-bash' and d['body'] == {'behavior': 'allow', 'always': None, 'answers': None, 'message': None}, d
    page.wait_for_selector('#s-d-bash .dz-status.sent', timeout=3000)
    assert page.inner_text('#s-d-bash .dz-status') == 'Sent to pyra…'
    assert page.locator('#s-d-bash [data-decide]').count() == 0
    card_shot(page, 'd-bash', 'sent-1600.png')
    page.keyboard.press('a')
    page.keyboard.press('a')
    time.sleep(0.4)
    assert len(decisions()) == n0 + 1, 'decided twice by keyboard'

    # 3. Double click on Allow: exactly one POST.
    n0 = len(decisions())
    page.locator('#s-d-sub [data-decide="allow"]').dblclick()
    d = one_more(n0)
    assert d['id'] == 'rq-sub' and d['body']['behavior'] == 'allow'

    # 4. Always for the second suggestion (a folder).
    n0 = len(decisions())
    page.locator('#s-d-two [data-decide="always"][data-index="1"]').click()
    d = one_more(n0)
    assert d['body'] == {'behavior': 'allow', 'always': 1, 'answers': None, 'message': None}, d

    # 5. Deny with a reason; A and D typed into the reason do nothing; Enter does not send.
    n0 = len(decisions())
    page.locator('#s-d-write [data-decide="deny"]').click()
    page.wait_for_selector('#s-d-write .dz-input', timeout=2000)
    assert page.evaluate('document.activeElement.classList.contains("dz-input")'), 'reason field not focused'
    page.keyboard.type('Use the staging branch ')
    page.keyboard.press('d')
    page.keyboard.press('d')
    page.keyboard.press('a')
    page.keyboard.press('a')
    page.keyboard.press('Enter')
    time.sleep(0.5)
    assert len(decisions()) == n0, 'keys or Enter in the reason field decided'
    card_shot(page, 'd-write', 'deny-reason-1600.png')
    page.click('#s-d-write .dz-btn.deny.solid')
    d = one_more(n0)
    assert d['body'] == {'behavior': 'deny', 'always': None, 'answers': None, 'message': 'Use the staging branch ddaa'}, d

    # 6. A single question: one click answers.
    n0 = len(decisions())
    page.locator('#s-d-q1 .q-opt[data-option="Fresh record"]').click()
    d = one_more(n0)
    assert d['body'] == {'behavior': 'allow', 'always': None, 'answers': {Q1: 'Fresh record'}, 'message': None}, d
    # A on a question card does nothing (a question is answered by choosing).

    # 7. Two questions, one multiSelect: selection, then Send answers.
    n0 = len(decisions())
    page.locator('#s-d-q2 .q-opt[data-option="Sprint 14"]').click()
    page.locator('#s-d-q2 .q-opt[data-option="Mixer"]').click()
    page.locator('#s-d-q2 .q-opt[data-option="Save slots"]').click()
    time.sleep(0.3)
    assert len(decisions()) == n0, 'selecting an option sent the answers'
    card_shot(page, 'd-q2', 'questions-selected-1600.png')
    page.locator('#s-d-q2 .dz-btn.answer').click()
    d = one_more(n0)
    assert d['body']['answers'] == {'Which build goes to the playtest?': 'Sprint 14', 'Which areas should testers focus on?': 'Save slots, Mixer'}, d

    # 8. 410 and 409 in plain words; 500 restores the buttons and is not retried.
    post('/__dev/decide?answer=410')
    n0 = len(decisions())
    page.locator('#s-d-edit [data-decide="allow"]').click()
    one_more(n0)
    page.wait_for_selector('#s-d-edit .dz-status.final', timeout=3000)
    assert page.inner_text('#s-d-edit .dz-status') == 'Already answered at the terminal.'
    card_shot(page, 'd-edit', 'gone-410-1600.png')
    post('/__dev/decide?answer=409')
    n0 = len(decisions())
    page.locator('#s-d-odd [data-decide="allow"]').click()
    one_more(n0)
    page.wait_for_selector('#s-d-odd .dz-status.final', timeout=3000)
    assert page.inner_text('#s-d-odd .dz-status') == 'Already decided.'
    card_shot(page, 'd-odd', 'decided-409-1600.png')
    check_csp(page, 'decide')
    ctx.close()

    post('/__dev/decide?reset=1&answer=500')
    ctx, page = decide_page(browser, 'decide-500', allow=('500', 'Failed to load resource'))
    n0 = len(decisions())
    page.locator('#s-d-bash [data-decide="allow"]').click()
    one_more(n0)
    page.wait_for_selector('#s-d-bash .dz-error', timeout=3000)
    assert page.inner_text('#s-d-bash .dz-error') == 'The hub answered 500 (internal).'
    assert page.locator('#s-d-bash [data-decide="allow"]').count() == 1, 'buttons not restored after a failure'
    time.sleep(1)
    assert len(decisions()) == n0 + 1, 'a failed decision was retried'
    card_shot(page, 'd-bash', 'error-500-1600.png')
    check_csp(page, 'decide-500')
    ctx.close()

    # 9. The request vanishes: no stale buttons; in flight: the 410 words for a moment.
    post('/__dev/decide?reset=1')
    ctx, page = decide_page(browser, 'vanish', allow=('410', 'Failed to load resource'))
    post('/__dev/decide?vanish=d-edit')
    page.wait_for_selector('#s-d-edit .dz', state='detached', timeout=4000)
    assert page.locator('#s-d-edit [data-decide]').count() == 0
    post('/__dev/decide?delay=1500')
    page.locator('#s-d-odd [data-decide="allow"]').click()
    page.wait_for_selector('#s-d-odd .dz-status.sent', timeout=2000)
    post('/__dev/decide?vanish=d-odd')
    page.wait_for_selector('#s-d-odd .dz-status.final', timeout=4000)
    assert page.inner_text('#s-d-odd .dz-status') == 'Already answered at the terminal.'
    assert page.locator('#s-d-odd [data-decide]').count() == 0
    page.wait_for_selector('#s-d-odd .dz', state='detached', timeout=8000)
    check_csp(page, 'vanish')
    ctx.close()
    post('/__dev/decide?reset=1')


# ---- increment 2.2: agents ask and report ----------------------------------------------

def answers():
    return get_json('/__dev/answers')['answers']


def reads():
    return get_json('/__dev/reads')['reads']


def ask_page(browser, tag, w=1600, h=1000, allow=()):
    ctx = browser.new_context(viewport={'width': w, 'height': h}, device_scale_factor=1)
    page = ctx.new_page()
    watch(page, tag, allow=allow)
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedin')
    settle(page)
    page.wait_for_selector('#s-ask-songs .ask', timeout=8000)
    page.wait_for_selector('.reports .rp-row', timeout=8000)
    return ctx, page


def shot22(page, name, sel=None):
    page.wait_for_timeout(300)
    if sel:
        el = page.locator(sel)
        el.scroll_into_view_if_needed()
        page.wait_for_timeout(150)
        el.screenshot(path=str(OUT_22 / name))
    else:
        page.screenshot(path=str(OUT_22 / name))


def one_answer(n0, timeout=5000):
    def got():
        assert len(answers()) >= n0 + 1, 'no answer POST'
    eventually(got, timeout)
    time.sleep(0.6)
    a = answers()
    assert len(a) == n0 + 1, f'{len(a) - n0} answer POSTs, expected one: {a[n0:]}'
    assert a[-1]['action'] == 'answer', f'missing X-Bridge-Action: {a[-1]}'
    return a[-1]


def rows(page):
    return page.locator('.rp-row').count()


TOP_ROW_JS = ('() => { const l = document.querySelector(".rp-list").getBoundingClientRect();'
              ' const r = [...document.querySelectorAll(".rp-row")].find(e => e.getBoundingClientRect().bottom > l.top + 1);'
              ' return [r.dataset.rid, Math.round(r.getBoundingClientRect().top - l.top)]; }')
ROW_TOP_JS = ('rid => { const l = document.querySelector(".rp-list").getBoundingClientRect();'
              ' const r = document.querySelector("[data-rid=\\"" + rid + "\\"]"); return Math.round(r.getBoundingClientRect().top - l.top); }')
VISIBLE_ROWS_JS = ('els => { const l = document.querySelector(".rp-list").getBoundingClientRect();'
                   ' return els.filter(e => e.getBoundingClientRect().bottom <= l.bottom + 1).length; }')


def ask_checks(browser):
    OUT_22.mkdir(parents=True, exist_ok=True)
    post('/__dev/asks?reset=1')
    post('/__dev/decide?reset=1')
    post('/__dev/term?reset=1')

    # Sign-in off: no questions, no reports panel (as in Phase 1).
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'ask-off')
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=off')
    settle(page)
    page.wait_for_timeout(500)
    assert page.locator('.ask, .reports, .rline').count() == 0, '2.2 parts shown without sign-in'
    check_csp(page, 'ask-off')
    ctx.close()

    # 1. The whole screen at three sizes: how the map, ribbon and panel share the height.
    for (w, h) in [(1600, 1000), (1280, 800), (400, 900)]:
        ctx, page = ask_page(browser, f'screen22-{w}', w, h)
        if w >= 1100:
            m = page.eval_on_selector('.map-svg', 'e => e.getBoundingClientRect().height')
            pnl = page.eval_on_selector('.reports', 'e => e.getBoundingClientRect().height')
            vis = page.eval_on_selector_all('.rp-row', VISIBLE_ROWS_JS)
            print(f'{w}x{h}: map {m:.0f}px, reports panel {pnl:.0f}px, {vis} rows visible')
            assert m >= 300, f'map squeezed to {m}px at {w}x{h}'
            over = page.evaluate('document.documentElement.scrollHeight - window.innerHeight')
            assert over <= 0, f'page scrolls by {over}px at {w}x{h}'
            shot22(page, f'screen-{w}.png')
        else:
            over = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
            assert over <= 0, f'horizontal overflow {over}px at 400'
            page.screenshot(path=str(OUT_22 / 'screen-400.png'), full_page=True)
            shot22(page, 'reports-400.png', '.reports')
            shot22(page, 'card-ask-songs-400.png', '#s-ask-songs')
        check_csp(page, f'screen22-{w}')
        ctx.close()

    ctx, page = ask_page(browser, 'ask', allow=('status of 409', 'status of 410', 'status of 500'))
    for sid in ['ask-songs', 'ask-aether', 'ask-back', 'ask-quills', 'lattice-test']:
        shot22(page, f'card-{sid}.png', '#s-' + sid)
    assert page.locator('#s-ask-back .ask-agent').inner_text() == 'from a subagent (researcher)'
    assert page.locator('#s-ask-aether .ask-ctx.clamped').count() == 1, 'long context not collapsed'
    page.locator('#s-ask-aether .ask-more').click()
    assert page.locator('#s-ask-aether .ask-ctx.clamped').count() == 0
    shot22(page, 'card-ask-aether-expanded.png', '#s-ask-aether')
    order = page.eval_on_selector('#s-ask-quills', 'e => [...e.querySelectorAll(".rq, .dz, .ask")].map(x => x.className.split(" ")[0])')
    assert order.index('rq') < order.index('ask') and order.index('dz') < order.index('ask'), order
    assert page.locator('#needs #s-lattice-test .rline.k-blocked').count() == 1, 'blocked report card not in Needs you'
    toks = page.eval_on_selector_all('.rp-title .esc', 'els => els.map(e => e.textContent)')
    assert '\\u202E' in toks, f'RLO in a title not shown as a token: {toks}'

    # 2. Option only, under a double click: one POST.
    n0 = len(answers())
    page.locator('#s-ask-songs [data-ask-option="1"]').dblclick()
    a = one_answer(n0)
    assert a['id'] == 'ak-songs' and a['body'] == {'option': 1, 'text': None}, a
    page.wait_for_selector('#s-ask-songs .ask-status.sent', timeout=3000)
    assert page.inner_text('#s-ask-songs .ask-status') == 'Sent to pyra…'
    shot22(page, 'sent.png', '#s-ask-songs')

    # 3. Text only: Enter is a new line, Ctrl+Enter sends.
    n0 = len(answers())
    page.locator('#s-ask-aether textarea').click()
    page.keyboard.type('Batch per frame.')
    page.keyboard.press('Enter')
    page.keyboard.type('Leave private auras in their own row.')
    page.keyboard.press('Enter')
    time.sleep(0.5)
    assert len(answers()) == n0, 'Enter sent the answer'
    page.keyboard.press('Control+Enter')
    a = one_answer(n0)
    assert a['body'] == {'option': None, 'text': 'Batch per frame.\nLeave private auras in their own row.\n'}, a

    # 4. Both: text typed, then an option.
    n0 = len(answers())
    page.locator('#s-ask-back textarea').fill('Only if the streamer is not named anywhere.')
    page.locator('#s-ask-back [data-ask-option="0"]').click()
    a = one_answer(n0)
    assert a['body'] == {'option': 0, 'text': 'Only if the streamer is not named anywhere.'}, a

    # 5. A failure keeps the typed text and restores the form, with no retry. Then 410.
    post('/__dev/asks?answer=500')
    n0 = len(answers())
    page.locator('#s-ask-quills [data-ask-unfold]').click()  # folded beside its permission request
    page.locator('#s-ask-quills .ask textarea').fill('Staging only for now; preview after I read it.')
    page.locator('#s-ask-quills [data-ask-send]').click()
    one_answer(n0)
    page.wait_for_selector('#s-ask-quills .ask .dz-error', timeout=3000)
    assert page.input_value('#s-ask-quills .ask textarea') == 'Staging only for now; preview after I read it.', 'typed text lost after a failure'
    assert 'Your answer is still here' in page.inner_text('#s-ask-quills .ask .dz-error')
    time.sleep(1)
    assert len(answers()) == n0 + 1, 'a failed answer was retried'
    shot22(page, 'error-500.png', '#s-ask-quills')
    post('/__dev/asks?answer=410')
    n0 = len(answers())
    page.locator('#s-ask-quills [data-ask-send]').click()
    one_answer(n0)
    page.wait_for_selector('#s-ask-quills .ask-status.final', timeout=3000)
    assert page.inner_text('#s-ask-quills .ask-status') == 'No longer waiting for an answer: the session ended.'
    shot22(page, 'gone-410.png', '#s-ask-quills')
    check_csp(page, 'ask')
    ctx.close()

    post('/__dev/asks?reset=1&answer=409')
    ctx, page = ask_page(browser, 'ask-409', allow=('status of 409',))
    n0 = len(answers())
    page.locator('#s-ask-songs [data-ask-option="0"]').click()
    one_answer(n0)
    page.wait_for_selector('#s-ask-songs .ask-status.final', timeout=3000)
    assert page.inner_text('#s-ask-songs .ask-status') == 'Already answered.'
    shot22(page, 'answered-409.png', '#s-ask-songs')
    ctx.close()

    # 5b. Questions without a session: their own group at the top of Needs you, same form.
    post('/__dev/asks?reset=1')
    ctx, page = ask_page(browser, 'orphans')
    page.wait_for_selector('.orphans .card.orphan', timeout=8000)
    assert page.locator('.orphans .card.orphan').count() == 2
    assert page.evaluate('document.querySelector("#needs .orphans") === document.querySelector("#needs").children[1]'), 'orphans not at the top of Needs you'
    shot22(page, 'orphans.png', '.orphans')
    n0 = len(answers())
    page.locator('#ask-ak-orphan-2 textarea').fill('First trading day.')
    page.locator('#ask-ak-orphan-2 [data-ask-send]').click()
    a = one_answer(n0)
    assert a['id'] == 'ak-orphan-2' and a['body'] == {'option': None, 'text': 'First trading day.'}, a
    # Undelivered answers: under the session's card when it exists, else in the group; quiet.
    page.wait_for_selector('#s-songs-arranger [data-undelivered="ak-old-1"]', timeout=5000)
    assert 'was not delivered: the session stopped waiting.' in page.inner_text('#s-songs-arranger [data-undelivered="ak-old-1"]')
    page.locator('#s-songs-arranger [data-undelivered="ak-old-1"] button', has_text='show your answer').click()
    assert 'Whole band for the last two bars' in page.inner_text('#s-songs-arranger [data-undelivered="ak-old-1"]')
    shot22(page, 'undelivered-row.png', '#s-songs-arranger')
    assert page.locator('.orphans [data-undelivered="ak-old-2"]').count() == 1, 'undelivered answer without a session not in the group'
    shot22(page, 'orphans-with-undelivered.png', '.orphans')
    page.locator('#s-songs-arranger [data-undelivered="ak-old-1"] button', has_text='dismiss').click()
    assert page.locator('[data-undelivered="ak-old-1"]').count() == 0
    # The normal case: hook status "done", needs_you true, a question: Needs you, never Your turn.
    assert page.locator('#needs #s-ask-songs').count() == 1 and page.locator('.lane-turn #s-ask-songs').count() == 0
    node = page.eval_on_selector('a.node[data-sid="ask-songs"]', 'e => e.getAttribute("aria-label")')
    assert node.endswith('blocking: asked a question'), f'map node for a waiting question: {node}'
    shot22(page, 'done-but-asking.png', '#s-ask-songs')
    # A new prompt clears "needs you" for the blocked report; the report stays unread.
    assert page.locator('#needs #s-lattice-test').count() == 1
    post('/__dev/prompt?sid=lattice-test')
    page.wait_for_selector('#needs #s-lattice-test', state='detached', timeout=5000)
    assert page.locator('.rp-row.unread.k-blocked').count() == 1, 'the blocked report was marked read by a new prompt'
    check_csp(page, 'orphans')
    ctx.close()

    # 6. Reports: filter, open (marks read), the drawer, live arrival, mark all read.
    post('/__dev/asks?reset=1')
    ctx, page = ask_page(browser, 'reports')
    page.click('.rp-chip[data-filter="review"]')
    kinds = page.eval_on_selector_all('.rp-row', 'els => els.map(e => [...e.classList].find(c => c.startsWith("k-")))')
    assert kinds and all(k == 'k-review' for k in kinds), kinds
    shot22(page, 'filter-review.png', '.reports')
    r0 = len(reads())
    page.locator('.rp-row.unread', has_text='The Waiting Room').locator('.rp-open').click()
    page.wait_for_selector('.drawer-report .rd-arts', timeout=5000)
    assert page.locator('.drawer-report .rd-art').count() == 2
    assert 'the-waiting-room.md' in page.inner_text('.drawer-report .rd-arts')
    def was_read():
        r = reads()
        assert len(r) == r0 + 1 and r[-1]['action'] == 'read' and r[-1]['id'] != '*', r[r0:]
    eventually(was_read)
    shot22(page, 'report-drawer-review.png')
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    assert page.locator('.rp-row.unread', has_text='The Waiting Room').count() == 0, 'opened report still unread'
    page.click('.rp-chip[data-filter="blocked"]')
    shot22(page, 'filter-blocked.png', '.reports')
    page.locator('#s-lattice-test .rline').click()
    page.wait_for_selector('.drawer-report .rd-next.blocked', timeout=5000)
    shot22(page, 'report-drawer-blocked.png')
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    page.click('.rp-chip[data-filter="all"]')
    # Live arrival while scrolled down and focused on a row: neither moves.
    page.eval_on_selector('.rp-list', 'e => e.scrollTop = 70')
    page.wait_for_timeout(200)
    page.locator('.rp-row:nth-child(5) .rp-open').focus()
    rid, top = page.evaluate(TOP_ROW_JS)
    focused = page.evaluate('document.activeElement.dataset.report')
    n_rows = rows(page)
    post('/__dev/report?sid=lattice-lead&kind=review&title=Raid%20frames%20on%20the%20pooled%20renderer%3A%20ready%20to%20try')
    def arrived():
        assert rows(page) == n_rows + 1, 'live report did not arrive'
    eventually(arrived, 5000)
    page.wait_for_timeout(300)
    top2 = page.evaluate(ROW_TOP_JS, rid)
    assert abs(top2 - top) <= 2, f'the list jumped: {top} -> {top2}'
    assert page.evaluate('document.activeElement.dataset.report') == focused, 'focus moved on arrival'
    page.eval_on_selector('.rp-list', 'e => e.scrollTop = 0')
    page.wait_for_timeout(200)
    assert 'Raid frames on the pooled renderer' in page.inner_text('.rp-row:first-child')
    shot22(page, 'live-arrival.png', '.reports')
    shot22(page, 'live-arrival-screen.png')
    r0 = len(reads())
    page.click('.rp-readall')
    def all_read():
        assert any(x['id'] == '*' for x in reads()[r0:]), 'read-all not sent'
    eventually(all_read)
    page.wait_for_timeout(300)
    assert page.locator('.rp-row.unread').count() == 0
    check_csp(page, 'reports')
    ctx.close()

    # 7. Paging: more than a page of reports, then Load older.
    for i in range(30):
        post(f'/__dev/report?sid=songs-arranger&kind=progress&title=Bulk%20progress%20{i}')
    ctx, page = ask_page(browser, 'older')
    n = rows(page)
    assert n == 50, f'first page has {n} rows'
    page.locator('.rp-older button').click()
    def older():
        assert rows(page) == 57, f'{rows(page)} rows after Load older'
    eventually(older, 5000)
    check_csp(page, 'older')
    ctx.close()
    post('/__dev/asks?reset=1')


# ---- increment 2.3: start and steer sessions ---------------------------------------------

def steer_log():
    return get_json('/__dev/steers')


def steer_page(browser, tag, w=1600, h=1000, allow=()):
    ctx = browser.new_context(viewport={'width': w, 'height': h}, device_scale_factor=1)
    page = ctx.new_page()
    watch(page, tag, allow=allow)
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=signedin')
    settle(page)
    page.wait_for_selector('[data-new-session]', timeout=8000)
    page.wait_for_timeout(400)
    return ctx, page


def shot23(page, name, sel=None):
    page.wait_for_timeout(300)
    if sel:
        el = page.locator(sel).first
        el.scroll_into_view_if_needed()
        page.wait_for_timeout(150)
        el.screenshot(path=str(OUT_23 / name))
    else:
        page.screenshot(path=str(OUT_23 / name))


def one_steer(n0, op, timeout=5000):
    def got():
        assert len(steer_log()['steers']) >= n0 + 1, f'no {op} POST'
    eventually(got, timeout)
    time.sleep(0.6)
    st = steer_log()['steers']
    assert len(st) == n0 + 1, f'{len(st) - n0} steer POSTs, expected one: {st[n0:]}'
    assert st[-1]['op'] == op and st[-1]['action'] == 'steer', st[-1]
    return st[-1]


def open_row_steer(page, sid):
    page.locator(f'#s-{sid} [data-steer-toggle]').click()
    page.wait_for_selector(f'#s-{sid} .row-steer', timeout=3000)


def new_form(page, host='pyra'):
    page.click('[data-new-session]')
    page.wait_for_selector('.drawer-launch', timeout=5000)
    if page.locator('.drawer-launch .ns-progress').count():
        page.locator('.drawer-launch .ns-actions .linkish').click()
    page.wait_for_selector('.drawer-launch .ns-form', timeout=3000)
    page.click(f'.ns-host[data-host="{host}"]')


def launch_checks(browser):
    post('/__dev/steer?reset=1')
    post('/__dev/asks?reset=1')
    # Sign-in off: nothing of 2.3.
    ctx = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page = ctx.new_page()
    watch(page, 'steer-off')
    page.goto(f'{BASE}/?scenario=rich&freeze=1&auth=off')
    settle(page)
    page.wait_for_timeout(400)
    assert page.locator('[data-new-session], .st-prompt, .mode-chip, [data-steer-toggle]').count() == 0, '2.3 controls without sign-in'
    check_csp(page, 'steer-off')
    ctx.close()

    # No host can launch: the button explains how to turn it on.
    post('/__dev/steer?nolaunch=1')
    ctx, page = steer_page(browser, 'launch-none')
    page.click('[data-new-session]')
    page.wait_for_selector('.ns-none', timeout=3000)
    assert 'allow.launch' in page.inner_text('.ns-none')
    shot23(page, 'launch-none.png')
    ctx.close()
    post('/__dev/steer?nolaunch=0')

    ctx, page = steer_page(browser, 'launch', allow=('status of 400',))
    new_form(page)
    hosts = page.eval_on_selector_all('.ns-host', 'els => els.map(e => e.dataset.host)')
    assert hosts == ['fyre', 'pyra'], f'hosts offered: {hosts}'
    assert page.get_attribute('.ns-mode[data-mode="acceptEdits"]', 'aria-checked') == 'true', 'mode not preset to the host default'
    assert page.locator('.ns-mode').count() == 4
    shot23(page, 'form-empty.png')
    page.click('.ns-project[data-project="songs"]')
    assert page.input_value('#ns-cwd') == '/home/joe/src/songs'
    page.fill('#ns-role', 'mixer')
    assert 'songs/mixer' in page.inner_text('.ns-labelprev')
    shot23(page, 'form-project.png')
    # Folder completion, one level at a time, by keyboard; typing never waits.
    page.fill('#ns-cwd', '')
    page.click('#ns-cwd')
    page.keyboard.type('/home/joe/src/')
    page.wait_for_selector('.ff-item:has-text("new-game-jam/")', timeout=4000)
    shot23(page, 'form-dirs.png')
    page.keyboard.type('ta')
    page.wait_for_selector('.ff-item:has-text("taisce/")', timeout=3000)
    assert page.locator('.ff-item').count() == 1
    page.keyboard.press('Enter')
    assert page.input_value('#ns-cwd') == '/home/joe/src/taisce/', page.input_value('#ns-cwd')
    page.wait_for_selector('.ff-item:has-text("strategies/")', timeout=4000)
    page.keyboard.press('Escape')
    assert page.locator('.drawer-launch').count() == 1, 'Esc in the folder list closed the drawer'
    assert page.locator('.ns-project.on').count() == 0, 'project kept for another folder'
    # What the hub would refuse is said before sending.
    l0 = len(steer_log()['launches'])
    page.fill('#ns-prompt', '/init')
    page.click('[data-start]')
    page.wait_for_selector('.ns-err', timeout=2000)
    assert '! or /' in page.inner_text('.ns-form')
    time.sleep(0.4)
    assert len(steer_log()['launches']) == l0, 'a refused form was sent'
    shot23(page, 'form-invalid.png')
    # A launch that just runs: one POST under a double click, the body of section 16.
    page.click('.ns-project[data-project="songs"]')
    page.fill('#ns-role', 'mixer')
    page.click('.ns-mode[data-mode="plan"]')
    page.fill('#ns-prompt', 'Check the mix levels against v2')
    page.locator('[data-start]').dblclick()
    def launched():
        assert len(steer_log()['launches']) >= l0 + 1
    eventually(launched)
    time.sleep(0.6)
    L = steer_log()['launches']
    assert len(L) == l0 + 1, f'{len(L) - l0} launch POSTs'
    assert L[-1]['body'] == {'host': 'pyra', 'cwd': '/home/joe/src/songs', 'mode': 'plan', 'project': 'songs', 'role': 'mixer', 'prompt': 'Check the mix levels against v2'}, L[-1]
    page.wait_for_selector('.ns-progress', timeout=3000)
    shot23(page, 'launch-starting.png')
    page.wait_for_selector('.ns-step.s-done:has-text("Running")', timeout=6000)
    page.wait_for_selector('[data-open-terminal]', timeout=4000)
    shot23(page, 'launch-running.png')
    # Needs trust: the question in the drawer, then as a card in Needs you; survives a reload.
    page.locator('.ns-actions .linkish').click()
    page.fill('#ns-cwd', '/home/joe/src/new-game-jam')
    page.fill('#ns-prompt', '')
    page.click('[data-start]')
    page.wait_for_selector('.drawer-launch [data-trust="yes"]', timeout=6000)
    assert 'trust /home/joe/src/new-game-jam' in page.inner_text('.drawer-launch .trust')
    shot23(page, 'launch-trust.png')
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    page.wait_for_selector('#needs .trust-card', timeout=3000)
    page.reload()
    settle(page)
    page.wait_for_selector('#needs .trust-card', timeout=6000)
    shot23(page, 'trust-card.png', '#needs .trust-card')
    page.locator('#needs .trust-card [data-trust="yes"]').dblclick()
    def trusted():
        t = [x for x in steer_log()['launches'] if 'trust' in x]
        assert t and t[-1]['body'] == {'trust': True}, t
    eventually(trusted)
    assert len([x for x in steer_log()['launches'] if 'trust' in x]) == 1, 'trust sent twice'
    page.wait_for_selector('#needs .trust-card', state='detached', timeout=6000)
    # Declined and failed, in words.
    new_form(page)
    page.fill('#ns-cwd', '/home/joe/src/new-game-jam')
    page.click('[data-start]')
    page.wait_for_selector('.drawer-launch [data-trust="no"]', timeout=6000)
    page.click('.drawer-launch [data-trust="no"]')
    page.wait_for_selector('.ns-fail', timeout=4000)
    assert 'not trusted' in page.inner_text('.ns-fail')
    shot23(page, 'launch-declined.png')
    page.locator('.ns-actions .linkish').click()
    page.fill('#ns-cwd', '/home/joe/src/broken-proj')
    page.click('[data-start]')
    page.wait_for_selector('.ns-fail', timeout=6000)
    assert 'Claude Code was not found' in page.inner_text('.ns-fail')
    shot23(page, 'launch-failed.png')
    # Refused by the hub: words, the form kept.
    post('/__dev/steer?launch_refuse=too_many')
    page.locator('.ns-actions .linkish').click()
    page.click('[data-start]')
    page.wait_for_selector('.ns-actions .dz-error', timeout=4000)
    assert 'launch.max' in page.inner_text('.ns-actions .dz-error')
    assert page.input_value('#ns-cwd') == '/home/joe/src/broken-proj'
    post('/__dev/steer?launch_refuse=')
    check_csp(page, 'launch')
    ctx.close()
    windows_checks(browser)


def windows_checks(browser):
    """fyre is Windows: paths with drives and backslashes, completion with `\\`, mismatches in words."""
    post('/__dev/steer?reset=1')
    ctx, page = steer_page(browser, 'windows', allow=('status of 400', 'status of 409'))
    new_form(page, 'fyre')
    page.wait_for_selector('.ns-project[data-project="quills-and-swoon"]', timeout=4000)
    # A registry project with a Windows folder fills the field unchanged.
    page.click('.ns-project[data-project="quills-and-swoon"]')
    assert page.input_value('#ns-cwd') == 'E:\\src\\veoj\\quills-and-swoon', page.input_value('#ns-cwd')
    shot23(page, 'fyre-project.png')
    # Recent folders: long Windows paths shortened in the middle, the last folder kept.
    page.fill('#ns-cwd', '')
    page.click('#ns-cwd')
    page.wait_for_selector('.ff-item', timeout=3000)
    labels = page.eval_on_selector_all('.ff-name', 'els => els.map(e => e.textContent)')
    long = [x for x in labels if 'Spring Campaign' in x or '…' in x]
    assert long and long[0].endswith('\\Very Long Folder Name For The Spring Campaign Material') and '…' in long[0], labels
    shot23(page, 'fyre-recent.png')
    # Completion one level at a time with \\, from the drive root, names with spaces and & ; $ ( ) # '.
    page.keyboard.type('E:\\')
    until(page, '[...document.querySelectorAll(".ff-name")].some(e => e.textContent === "src\\\\")', 4000)
    page.keyboard.type('sr')
    page.keyboard.press('Enter')
    assert page.input_value('#ns-cwd') == 'E:\\src\\', page.input_value('#ns-cwd')
    until(page, '[...document.querySelectorAll(".ff-name")].some(e => e.textContent === "joev\\\\")', 4000)
    page.keyboard.type('jo')
    page.keyboard.press('Enter')
    page.wait_for_selector('.ff-item:has-text("New Jam & Co; $(test) #1")', timeout=4000)
    shot23(page, 'fyre-dirs.png')
    page.keyboard.type('Ne')
    page.keyboard.press('Enter')
    assert page.input_value('#ns-cwd') == 'E:\\src\\joev\\New Jam & Co; $(test) #1\\', page.input_value('#ns-cwd')
    page.keyboard.press('Escape')
    # Forward slashes are kept as typed.
    page.fill('#ns-cwd', '')
    page.click('#ns-cwd')
    page.keyboard.type('C:/Users/joev.8TY20/My Projects/')
    until(page, '[...document.querySelectorAll(".ff-name")].some(e => e.textContent === "Joe\'s Notes/")', 4000)
    page.keyboard.press('Escape')
    # Mismatches and UNC in words, before sending.
    l0 = len(steer_log()['launches'])
    page.fill('#ns-cwd', '/home/joe/src/songs')
    page.wait_for_selector('[data-path-problem]', timeout=2000)
    assert 'runs Windows' in page.inner_text('[data-path-problem]')
    shot23(page, 'fyre-mismatch.png')
    page.fill('#ns-cwd', '\\\\nas\\share\\proj')
    page.wait_for_selector('[data-path-problem]', timeout=2000)
    assert 'Network paths' in page.inner_text('[data-path-problem]')
    page.click('[data-start]')
    time.sleep(0.4)
    assert len(steer_log()['launches']) == l0, 'a refused Windows path was sent'
    # A path with spaces and odd characters: sent exactly as shown (trailing separator dropped in the field first).
    page.fill('#ns-cwd', 'E:\\src\\joev\\New Jam & Co; $(test) #1\\')
    page.click('[data-start]')
    def sent():
        assert len(steer_log()['launches']) == l0 + 1
    eventually(sent)
    body = steer_log()['launches'][-1]['body']
    assert body['cwd'] == 'E:\\src\\joev\\New Jam & Co; $(test) #1' and body['host'] == 'fyre', body
    # It asks for trust: the long Windows path wraps inside the drawer and on the card.
    page.wait_for_selector('.drawer-launch [data-trust="yes"]', timeout=6000)
    assert 'trust E:\\src\\joev\\New Jam & Co; $(test) #1.' in page.inner_text('.drawer-launch .trust-q')
    page.keyboard.press('Escape')
    page.wait_for_selector('.drawer', state='detached', timeout=3000)
    # A second one in the long C:\\ folder, to see the trust card wrap a long path.
    new_form(page, 'fyre')
    page.fill('#ns-cwd', 'C:\\Users\\joev.8TY20\\My Projects\\New Client Work (2026)\\Very Long Folder Name For The Spring Campaign Material')
    page.click('[data-start]')
    page.wait_for_selector('.drawer-launch [data-trust="yes"]', timeout=6000)
    shot23(page, 'fyre-trust-drawer.png')
    assert steer_log()['launches'][-1]['body']['cwd'] == 'C:\\Users\\joev.8TY20\\My Projects\\New Client Work (2026)\\Very Long Folder Name For The Spring Campaign Material'
    page.keyboard.press('Escape')
    page.wait_for_selector('#needs .trust-card', timeout=4000)
    shot23(page, 'fyre-trust-card.png', '#needs .trust-card >> nth=-1')
    for el in page.query_selector_all('#needs .trust-card'):
        w = el.evaluate('e => e.scrollWidth - e.clientWidth')
        assert w <= 0, f'trust card widened by {w}px'
    over = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
    assert over <= 0, f'horizontal overflow {over}px'
    check_csp(page, 'windows')
    ctx.close()
    post('/__dev/steer?reset=1')


def steer_checks(browser):
    OUT_23.mkdir(parents=True, exist_ok=True)
    launch_checks(browser)
    post('/__dev/steer?reset=1')
    post('/__dev/asks?reset=1')
    ctx, page = steer_page(browser, 'steer', allow=('status of 409', 'status of 504', 'status of 403'))

    # No prompt box on a card with a request, a question or a terminal dialog; Interrupt only while working.
    for sid in ['ask-quills', 'ask-songs', 'qs-editor', 'tintean-lead']:
        assert page.locator(f'#s-{sid} .st-prompt').count() == 0, f'prompt box on {sid}'
    assert page.locator('#s-ask-quills .mode-chip').count() == 1, 'mode chip missing on a steerable card'
    assert page.locator('#s-qs-author').inner_text().find('Interrupted from the Bridge') >= 0, 'interrupted look missing'
    assert page.locator('[data-interrupt]').count() == 0, 'Interrupt shown on a card that is not working'
    shot23(page, 'densest-1600.png', '#s-ask-quills')

    # The prompt box on a finished card: one quiet line, open on focus, Ctrl+Enter sends once.
    sid = 'sparks-producer'
    box = page.locator(f'#s-{sid} .st-text')
    shot23(page, 'card-prompt-closed.png', f'#s-{sid}')
    box.click()
    page.keyboard.type('Write the sprint 15 plan')
    page.keyboard.press('Enter')
    page.keyboard.type('using the carry-over stories first.')
    shot23(page, 'card-prompt-focused.png', f'#s-{sid}')
    n0 = len(steer_log()['steers'])
    time.sleep(0.3)
    assert len(steer_log()['steers']) == n0, 'Enter sent the prompt'
    page.keyboard.press('Control+Enter')
    page.keyboard.press('Control+Enter')
    s = one_steer(n0, 'prompt')
    assert s['body'] == {'text': 'Write the sprint 15 plan\nusing the carry-over stories first.', 'clear': False}, s
    # Sent: the session starts working, so its card moves to the Working lane.
    page.wait_for_selector(f'.lane-working #s-{sid}', timeout=4000)

    # Queue on a working row (the steer toggle opens its panel).
    sid = 'songs-arranger'
    open_row_steer(page, sid)
    assert page.inner_text(f'#s-{sid} [data-send]') == 'Queue prompt'
    page.locator(f'#s-{sid} .st-text').fill('Then try the fiddle an octave down.')
    shot23(page, 'row-queue.png', f'#s-{sid}')
    n0 = len(steer_log()['steers'])
    page.locator(f'#s-{sid} [data-send]').dblclick()
    one_steer(n0, 'prompt')
    page.wait_for_selector(f'#s-{sid} .st-done:has-text("Queued")', timeout=3000)
    shot23(page, 'row-queued.png', f'#s-{sid}')
    # The mode menu.
    page.locator(f'#s-{sid} [data-mode-chip]').click()
    page.wait_for_selector(f'#s-{sid} .mode-menu', timeout=2000)
    shot23(page, 'mode-menu.png', f'#s-{sid}')
    n0 = len(steer_log()['steers'])
    page.locator(f'#s-{sid} .mode-item[data-mode="plan"]').click()
    s = one_steer(n0, 'mode')
    assert s['body'] == {'mode': 'plan'}, s
    until(page, f'document.querySelector("#s-{sid} [data-mode-chip]").textContent.startsWith("plan")', 4000)
    # Interrupt: one click, cooled down, in words.
    n0 = len(steer_log()['steers'])
    page.locator(f'#s-{sid} [data-interrupt]').dblclick()
    s = one_steer(n0, 'interrupt')
    assert s['body'] == {}, s
    page.wait_for_selector(f'#s-{sid}.interrupted', timeout=4000)
    shot23(page, 'card-interrupted.png', f'#s-{sid}')

    # Every refusal beside the prompt, the typed text kept.
    sid = 'aether-tester'
    open_row_steer(page, sid)
    text = 'Run the visual suite again with the new baseline'
    codes = ['dialog_open', 'unknown_state', 'input_not_empty', 'refused_prefix', 'bad_text', 'state_changed', 'busy', 'not_claude', 'not_steerable', 'host_offline', 'not_allowed']
    for code in codes:
        post(f'/__dev/steer?refuse={code}&op=prompt')
        page.locator(f'#s-{sid} .st-text').fill(text)
        n0 = len(steer_log()['steers'])
        page.locator(f'#s-{sid} [data-send]').click()
        one_steer(n0, 'prompt')
        page.wait_for_selector(f'#s-{sid} .st-refusal', timeout=3000)
        words = page.inner_text(f'#s-{sid} .st-refusal')
        assert 'could not do that' not in words, f'{code}: generic words'
        assert page.input_value(f'#s-{sid} .st-text') == text, f'{code}: typed text lost'
        if code == 'input_not_empty':
            shot23(page, 'refusal-input-not-empty.png', f'#s-{sid}')
            n0 = len(steer_log()['steers'])
            page.locator(f'#s-{sid} [data-send-anyway]').click()
            s = one_steer(n0, 'prompt')
            assert s['body'] == {'text': text, 'clear': True}, s
            page.wait_for_selector(f'#s-{sid} .st-done', timeout=3000)
            page.wait_for_selector(f'#s-{sid} .st-text', timeout=5000)
        if code == 'dialog_open':
            shot23(page, 'refusal-dialog-open.png', f'#s-{sid}')
    post('/__dev/steer?refuse=&answer=504&op=prompt')
    page.locator(f'#s-{sid} .st-text').fill(text)
    n0 = len(steer_log()['steers'])
    page.locator(f'#s-{sid} [data-send]').click()
    one_steer(n0, 'prompt')
    page.wait_for_selector(f'#s-{sid} .st-refusal', timeout=3000)
    assert 'may or may not' in page.inner_text(f'#s-{sid} .st-refusal')
    assert page.input_value(f'#s-{sid} .st-text') == text, '504: typed text lost'
    shot23(page, 'refusal-504.png', f'#s-{sid}')
    post('/__dev/steer?answer=&op=')

    # End: a confirmation, then a second one naming the running work.
    post('/__dev/steer?refuse=work_running&op=end')
    page.locator(f'#s-{sid} [data-card-menu]').click()
    page.locator(f'#s-{sid} [data-end]').click()
    assert 'aetherui' in page.inner_text(f'#s-{sid} .st-confirm').lower() or 'AetherUI' in page.inner_text(f'#s-{sid} .st-confirm')
    n0 = len(steer_log()['steers'])
    page.locator(f'#s-{sid} [data-end-confirm]').click()
    s = one_steer(n0, 'end')
    assert s['body'] == {'force': False}, s
    page.wait_for_selector(f'#s-{sid} [data-end-force]', timeout=3000)
    assert 'npm run dev' in page.inner_text(f'#s-{sid} .st-confirm')
    shot23(page, 'end-work-running.png', f'#s-{sid}')
    n0 = len(steer_log()['steers'])
    page.locator(f'#s-{sid} [data-end-force]').click()
    s = one_steer(n0, 'end')
    assert s['body'] == {'force': True}, s
    page.wait_for_selector(f'#s-{sid}', state='detached', timeout=5000)
    post('/__dev/steer?refuse=still_running&op=end')
    sid = 'loose-scratch'
    open_row_steer(page, sid)
    page.locator(f'#s-{sid} [data-card-menu]').click()
    page.locator(f'#s-{sid} [data-end]').click()
    page.locator(f'#s-{sid} [data-end-confirm]').click()
    page.wait_for_selector(f'#s-{sid} .st-refusal', timeout=3000)
    assert 'close it at its terminal' in page.inner_text(f'#s-{sid} .st-refusal')
    post('/__dev/steer?refuse=&op=')
    check_csp(page, 'steer')
    ctx.close()

    # The densest card at 1280, and the screen and the form at 400.
    post('/__dev/asks?reset=1')
    ctx, page = steer_page(browser, 'steer-1280', 1280, 800)
    shot23(page, 'densest-1280.png', '#s-ask-quills')
    page.locator('#s-ask-quills [data-ask-unfold]').click()
    shot23(page, 'densest-1280-unfolded.png', '#s-ask-quills')
    shot23(page, 'screen-1280.png')
    ctx.close()
    ctx, page = steer_page(browser, 'steer-400', 400, 900)
    over = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
    assert over <= 0, f'horizontal overflow {over}px at 400'
    page.screenshot(path=str(OUT_23 / 'screen-400.png'), full_page=True)
    new_form(page)
    shot23(page, 'form-400.png')
    check_csp(page, 'steer-400')
    ctx.close()
    post('/__dev/steer?reset=1')
    post('/__dev/asks?reset=1')


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    post('/__dev/offline?on=0')
    with sync_playwright() as p:
        browser = p.chromium.launch()
        if os.environ.get('ONLY') == '23':  # just the 2.3 start and steer checks
            steer_checks(browser)
            browser.close()
            return finish()
        if os.environ.get('ONLY') == '22':  # just the 2.2 ask and report checks
            ask_checks(browser)
            browser.close()
            return finish()
        if os.environ.get('ONLY') == '21':  # just the 2.1 decision checks
            decide_checks(browser)
            browser.close()
            return finish()
        if os.environ.get('ONLY') == '14':  # just the 1.4 header checks
            host_checks_14(browser)
            browser.close()
            return finish()
        if os.environ.get('ONLY') == '13':  # just the 1.3 drawer checks
            term_checks(browser)
            browser.close()
            return finish()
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
        term_checks(browser)
        host_checks_14(browser)
        decide_checks(browser)
        ask_checks(browser)
        steer_checks(browser)
        browser.close()
    finish()


def finish():

    # 503 on /api/events while offline is expected to log a console error in Chromium.
    real = [x for x in problems if not ('[offline]' in x and ('503' in x or 'EventSource' in x or 'event-stream' in x or 'ERR_INCOMPLETE_CHUNKED_ENCODING' in x))]
    print(json.dumps({'shots': sorted(f.name for f in OUT.glob('*.png')), 'auth_shots': sorted(f.name for f in OUT_AUTH.glob('*.png')),
                      'shots_13': sorted(f.name for f in OUT_13.glob('*.png')), 'shots_14': sorted(f.name for f in OUT_14.glob('*.png')), 'shots_21': sorted(f.name for f in OUT_21.glob('*.png')), 'shots_22': sorted(f.name for f in OUT_22.glob('*.png')), 'shots_23': sorted(f.name for f in OUT_23.glob('*.png')), 'problems': real, 'ignored_offline': len(problems) - len(real)}, indent=1))
    if real:
        sys.exit(1)


if __name__ == '__main__':
    main()
