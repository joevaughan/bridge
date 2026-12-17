# Bridge UI (Phase 1.1 main screen)

The map-and-decisions screen the hub serves at `/`. Preact + TypeScript, built
with Vite into a static `dist/` (`index.html` plus hashed files under
`dist/assets/`). The spec is `docs/PHASE1.md` section 3; the API it reads is in
`docs/PHASE1.md` sections 1-2 and `docs/CONTRACT.md` 1.3-1.4.

## Scripts

Node 26.15.0 or later (`engines` + `engine-strict=true`; `npm ci` refuses older).

| Command | What it does |
| --- | --- |
| `npm ci` | Install exactly from `package-lock.json` |
| `npm test` | Vitest unit tests (layout, status mapping, model helpers, palette contrast, terminal frames and state machine, transcript paging, drawer keys) |
| `npm run build` | Type-check, then build `dist/` |
| `npm run dev` | Vite dev server; proxies `/api` to `HUB_URL` (default the mock hub on :8790) |
| `npm run mock-hub` | Serve `dist/` with the hub's CSP and a fake API (below) |

## Structure

```
src/
  main.tsx        entry: fonts, stylesheet, <App/>
  App.tsx         header, layout, ribbon, keyboard (j / k / c / t / r), the open drawer
  BridgeMap.tsx   the SVG map: clusters, nodes, tethers, YOU beacon
  Panel.tsx       Needs you / Your turn cards, Working rows
  auth.ts         sign-in: login URL, redirect loop guard, /api/me reading (pure, tested) and browser glue
  account.tsx     user chip with Sign out, and the "Sign-in did not hold" panel
  controls.tsx    copy hint (with plain-http fallback) and two-click dismiss
  Drawer.tsx      1.3: the drawer from the right (focus, Esc, Tab), its title and close button
  TerminalDrawer.tsx    1.3: the terminal drawer: /api/terminal socket, watching / keys, Reconnect
  TranscriptDrawer.tsx  1.3: the transcript drawer: paging, following every 3 s, errors
  xtermView.ts    1.3: xterm.js + fit + WebGL, theme, the CSP-safe open() (lazy chunk)
  frames.ts       1.3: bridge-term.v1 frames: base64, UTF-8, splitting, parsing (pure, tested)
  termstate.ts    1.3: terminal state machine (pure, tested)
  transcript.ts   1.3: transcript items, merge and paging rules, error words (pure, tested)
  drawerkeys.ts   1.3: keyboard rules for cards and drawer (pure, tested)
  RequestCard.tsx 2.1: a pending request on a card: what it wants, Allow / Deny / Always, questions
  NewSession.tsx  2.3: the New session drawer: host, project, folder completion, role, mode, first prompt; then the launch
  Steer.tsx       2.3: on cards and rows: the prompt box, Interrupt, the mode chip, the menu with End…
  useLaunches.ts  2.3: launches from GET /api/launches and the SSE `launch` event; start and trust
  steer.ts        2.3: modes, prompt rules, bodies, refusals and launch states in words, folder completion (pure, tested)
  Ask.tsx         2.2: a question an agent waits on: options, a text box, Send answer
  Reports.tsx     2.2: kind glyphs, the report line on cards, the reports panel, the report drawer
  useReports.ts   2.2: the reports list: first page, Load older, live arrivals, reads
  reports.ts      2.2: report and ask parsing, merging, counts, answer body, Ctrl+Enter (pure, tested)
  decide.ts       2.1: request parsing, exact display of untrusted text, decision body, answers map, A A / D D (pure, tested)
  hub.ts          GET /api/registry, /api/timeline, SSE /api/events, reconnect
  layout.ts       pure map geometry: mapLayout(projectCount), nodeLayout, tetherPath
  visual.ts       pure status-to-node mapping (PHASE1.md 3.2 table)
  model.ts        pure helpers: lanes, headlines, ribbon filter, host dots
  colour.ts       colour mixing and contrast checks for registry colours
  *.test.ts       unit tests
dev/              not bundled
  fixtures.mjs    scenarios shaped exactly as the API
  mock-hub.mjs    fake hub (stdlib + `ws` for the pretend terminal)
  steer-mock.mjs  2.3: host caps, launches, steering with refusal switches, folders and a fake tree
  ask-fixtures.mjs  2.2: questions and a day of reports for scenario "rich" (signed in)
  decide-fixtures.mjs  2.1: scenario "decide", one blocking session per kind of request
  term-fixtures.mjs  1.3: which sessions have terminals/transcripts, canned transcript, terminal screen
  shoot.py        headless Chromium screenshots + console/CSP check
```

## Running against the mock hub

```sh
npm run build
npm run mock-hub                      # http://localhost:8790
# pick a scenario (remembered in a cookie): rich, allclear, noregistry, empty, many, regerror
open 'http://localhost:8790/?scenario=rich'
# add &freeze=1 to stop the scripted changes, &reset=1 to restart a scenario
curl -X POST 'localhost:8790/__dev/offline?on=1'   # drop the event stream (on=0 to restore)
PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers python3 dev/shoot.py   # screenshots to /tmp/bridge-ui-shots
```

Fake sign-in (PHASE1.md 1.2): `/?auth=off|signedin|signedout|nohold` (remembered in a cookie). `shoot.py` also checks it and writes screenshots to `/tmp/bridge-ui-shots-12/`.

Terminals and transcripts (PHASE1.md 13) appear with `?auth=signedin` only, as on the real
hub. Switches: `curl -X POST 'localhost:8790/__dev/term?refuse=1'` (host refuses keys),
`?agent=0` (agents disconnect), `?exit=5` (terminals end after 5 s), `?idle=2000` (keys
idle limit in ms), `?reset=1`. `GET /__dev/term-log` lists every frame the browser sent.
`POST /__dev/transcript-add?sid=<id>&n=2` adds transcript items. `shoot.py` checks all of it
and writes screenshots to `/tmp/bridge-ui-shots-13/`; `ONLY=13` runs just those checks.

Decisions (PHASE2.md 5): `/?scenario=decide&auth=signedin`. Switches: `curl -X POST
'localhost:8790/__dev/decide?answer=409'` (or `410`, `500`, `ok`), `?delay=1500`,
`?vanish=<session id>` (the request ends; `&moveon=1` also sets the session working),
`?reset=1`. `GET /__dev/decisions` lists every decision POST. Screenshots go to
`/tmp/bridge-ui-shots-21/`; `ONLY=21` runs just those checks.

Questions and reports (PHASE2.md 10): `/?scenario=rich&auth=signedin`. Switches:
`curl -X POST 'localhost:8790/__dev/asks?answer=409'` (or `410`, `500`, `ok`), `?vanish=<session id>`,
`?reset=1`; `POST /__dev/report?sid=<id>&kind=review&title=…` pushes a report live.
`GET /__dev/answers` and `GET /__dev/reads` list what the browser sent. Screenshots go to
`/tmp/bridge-ui-shots-22/`; `ONLY=22` runs just those checks.

Starting and steering (PHASE2.md 17): `/?scenario=rich&auth=signedin`. pyra can launch and
steer, feng steers, fyre neither. A folder under `/home/joe/src/new-*` asks for trust, one with
`broken` in it fails. Switches: `curl -X POST 'localhost:8790/__dev/steer?refuse=input_not_empty&op=prompt'`
(any code; `&once=1`), `?answer=504`, `?launch_refuse=too_many`, `?nolaunch=1`, `?reset=1`.
`GET /__dev/steers` lists what the browser sent. Screenshots go to `/tmp/bridge-ui-shots-23/`;
`ONLY=23` runs just those checks.

`shoot.py` exits non-zero on any console error, page error, external request
or CSP violation.

## Running against a real hub

Production: build, and the hub serves `hub/ui/dist` at `/` (PHASE1.md 3.1).
Development against a running hub: `HUB_URL=http://fawkes.8ty20.net:8700 npm run dev`
(the dev server proxies `/api`; the event stream works through it). If the hub
has `BRIDGE_READ_TOKEN` set, open the page once with `?token=…` on the hub's own
origin first.

## Rules for contributors

The page runs under this Content-Security-Policy and must stay at zero violations:

```
default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:;
connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

- No inline `<script>`, no `<style>` blocks, no `style="…"` attributes in markup and
  no style strings. Put styles in `src/style.css`. Preact's object form
  (`style={{ '--pc': colour }}`) is fine for genuinely dynamic values, as are SVG
  presentation attributes (`fill`, `stroke`, `opacity`, …).
- No external requests: fonts come from `@fontsource-variable/*`; nothing from a CDN.
- API text is rendered as text. Never `dangerouslySetInnerHTML`.
- Nothing on the screen may look like it answers a session (that is Phase 2).
- Amber means "waiting on you". Do not use it for anything else, except the one state
  PHASE1.md 13 gives it: the terminal drawer while you have the keys.
- xterm.js would add `<style>` elements, which the CSP blocks: `xtermView.ts` opens the
  terminal with those created as inert `<template>`s, and their rules live in `style.css`
  (`.tm-screen`). Keep the two in step when changing the terminal theme or font.
- Decisions (2.1): nothing decides by default, by focus, or by one key press; a request is
  sent at most once and never retried automatically; request text is shown exactly
  (`segments()` in `decide.ts` makes control, bidi and invisible characters visible).
- Nothing typed in a terminal leaves the browser unless the hub has confirmed keys mode
  (`canType` in `termstate.ts`). Transcript text is untrusted: text nodes only.
- Map positions must stay a pure function of (slot, project count): change
  `layout.ts` only with its tests passing for 1 to 14 projects.
