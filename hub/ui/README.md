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
| `npm test` | Vitest unit tests (layout, status mapping, model helpers, palette contrast) |
| `npm run build` | Type-check, then build `dist/` |
| `npm run dev` | Vite dev server; proxies `/api` to `HUB_URL` (default the mock hub on :8790) |
| `npm run mock-hub` | Serve `dist/` with the hub's CSP and a fake API (below) |

## Structure

```
src/
  main.tsx        entry: fonts, stylesheet, <App/>
  App.tsx         header, layout, ribbon, keyboard (j / k / c)
  BridgeMap.tsx   the SVG map: clusters, nodes, tethers, YOU beacon
  Panel.tsx       Needs you / Your turn cards, Working rows
  auth.ts         sign-in: login URL, redirect loop guard, /api/me reading (pure, tested) and browser glue
  account.tsx     user chip with Sign out, and the "Sign-in did not hold" panel
  controls.tsx    copy hint (with plain-http fallback) and two-click dismiss
  hub.ts          GET /api/registry, /api/timeline, SSE /api/events, reconnect
  layout.ts       pure map geometry: mapLayout(projectCount), nodeLayout, tetherPath
  visual.ts       pure status-to-node mapping (PHASE1.md 3.2 table)
  model.ts        pure helpers: lanes, headlines, ribbon filter, host dots
  colour.ts       colour mixing and contrast checks for registry colours
  *.test.ts       unit tests
dev/              not bundled
  fixtures.mjs    scenarios shaped exactly as the API
  mock-hub.mjs    stdlib-only fake hub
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
- Amber means "waiting on you". Do not use it for anything else.
- Map positions must stay a pure function of (slot, project count): change
  `layout.ts` only with its tests passing for 1 to 14 projects.
