# The Bridge — Phase 1 ("Eyes") contract

Gate for the phase: **one view shows every session on every host.**

Phase 1 ships as four increments. Each is one pull request, deployable on
its own, and each later increment gets its detailed contract written before
it is built.

| Increment | What it adds | New exposure |
| --- | --- | --- |
| **1.1** Registry, timeline, the Bridge screen | Projects and workspaces from a registry; a timeline of what happened; the map-and-decisions screen from the approved mock-up | None: same data, same LAN-only access as Phase 0 |
| **1.2** Sign-in | HTTPS; Authentik sign-in for people; a token per host agent | Removes the open read API |
| **1.3** Host agent | A TypeScript daemon on fyre, pyra and feng: session inventory, transcripts, terminal attach to tmux | Transcripts and terminals, behind 1.2 |
| **1.4** agent-shell | A Bridge tab in the shell; shell-hosted terminals for sessions on fyre; per-host Node version reporting | — |

Everything below specifies **increment 1.1**. `docs/CONTRACT.md` (Phase 0)
stays in force; this file only adds to it.

## 1. Registry

The registry says which projects exist, which workspace each belongs to, its
colour, and which folders on which hosts belong to it. It lives in the
private GitHub repo `joevaughan/bridge-registry`, file `registry.yaml`:

```yaml
version: 1
workspaces:
  - id: drveoj
    name: DrVeoj
projects:
  - id: quills-and-swoon          # also matches the project part of a bridge-session label
    name: Quills & Swoon
    workspace: drveoj
    colour: "#B197FC"
    paths:
      - { host: fyre, path: 'E:\src\veoj\quills-and-swoon' }
```

Rules:

- `id`: `[a-z0-9][a-z0-9-]{0,39}`, unique. `colour`: `#RRGGBB`. `workspace`
  must name a workspace. `paths` may be empty or absent. In a path entry
  `host` is optional (absent = any host).
- **The order of `projects` is the order of slots on the map.** Reordering
  the file moves clusters; appending adds one at the end.
- Unknown keys are ignored, so later phases can add to the file.
- A registry that fails validation is rejected whole: the hub keeps the last
  good one and reports the error (section 1.3).

### 1.1 Where the hub reads it

| Env var | Meaning |
| --- | --- |
| `REGISTRY_FILE` | Path to a local `registry.yaml`. Re-read when its mtime changes (checked every 10 s). For development, tests and the demo. Wins over `REGISTRY_REPO`. |
| `REGISTRY_REPO` | `owner/repo`, e.g. `joevaughan/bridge-registry`. Fetched from the GitHub contents API (`Accept: application/vnd.github.raw+json`) at start and every 5 minutes, with `If-None-Match`. |
| `REGISTRY_TOKEN` | Token for a private repo (fine-grained, read-only *Contents* on that one repo). Never logged. |
| `REGISTRY_REF` | Branch or tag, default `main`. |
| `REGISTRY_PATH` | File path in the repo, default `registry.yaml`. |

With neither set there is no registry and every session is unregistered.
A failed fetch keeps the last good registry.

### 1.2 Resolving a session to a project

Done when a session is serialised, never stored, so editing the registry
re-homes existing sessions:

1. If the project part of the session's label equals a project `id` → that project.
2. Else the project with the **longest** `paths` entry that is a prefix of the
   session's `cwd`, among entries whose `host` is absent or equals the
   session's host. Matching is by whole path segments. Both `/` and `\` are
   separators. A path that starts with a drive letter or contains `\` is
   compared case-insensitively; any other path is case-sensitive. Trailing
   separators are ignored.
3. Else the session is **unregistered**.

Every Session object in every API response and SSE payload gains:

| Field | Registered | Unregistered |
| --- | --- | --- |
| `project_id` | the project id | `null` |
| `project_name` | the project's `name` | the Phase 0 `project` value |
| `workspace_id`, `workspace_name` | from the registry | `null` |
| `colour` | the project's colour | `null` |
| `slot` | zero-based index of the project in the registry | `null` |

The Phase 0 fields (`project`, `role`, …) are unchanged.

Sessions also gain `need_options`: for a need raised by `AskUserQuestion`,
the option labels of the first question (`tool_input.questions[0].options[].label`),
at most 4, each cut to 60 characters; otherwise `[]`. Persisted with the
other `need_*` fields and cleared with them.

### 1.3 `GET /api/registry`

```json
{
  "source": "file" | "github" | null,
  "loaded_at": "2026-12-16T13:00:00.000Z" | null,
  "error": null | "projects[3].colour: expected #RRGGBB",
  "workspaces": [{ "id": "drveoj", "name": "DrVeoj" }],
  "projects": [{ "id": "quills-and-swoon", "name": "Quills & Swoon",
                 "workspace": "drveoj", "colour": "#B197FC", "slot": 0 }]
}
```

`paths` are not returned. Same auth as the other read endpoints. When the
registry changes the hub sends SSE `event: registry` (data `{"loaded_at":…}`)
followed by a fresh `event: state`.

## 2. Timeline

The hub records one **transition** each time a session's status changes,
including its creation, in a new table
`transitions(id INTEGER PRIMARY KEY AUTOINCREMENT, ts, session_id, host, from_status, to_status, kind, summary)`.

| `kind` | When | `summary` (single line, at most 140 chars) |
| --- | --- | --- |
| `started` | a session is first seen, or revived after `ended` | empty |
| `working` | any status → `working` | the session's `last_prompt` |
| `asked` | → `needs_permission` or `needs_input` | the session's `detail` |
| `finished` | → `done` | the session's `detail` |
| `ended` | → `ended` by `SessionEnd` | the `end_reason` |
| `dismissed` | → `ended` by the dismiss endpoint | empty |

A change of need while the status stays the same is not a transition.
Transitions are pruned with events (14 days).

- `GET /api/timeline?limit=50&before=<id>` →
  `{"items":[Item…]}`, newest first, `limit` 1–200 (default 50), `before`
  an exclusive transition id for paging.
- `Item` = `{ "id", "ts", "kind", "from_status", "to_status", "summary",
  "session_id", "host", "project", "role", "project_id", "project_name",
  "colour" }` — the project fields resolved as in section 1.2 at read time,
  from the session row if it still exists, else `project_name` = `""`.
- SSE `event: timeline`, data = one `Item`, sent for every new transition.

## 3. The Bridge screen

The screen is the approved mock-up's main screen, driven by real data. It
replaces the Phase 0 page at `/`. The Phase 0 page stays available at
`/list/` (same files, moved) as the plain fallback.

### 3.1 Packaging

- Source in `hub/ui/`: its own `package.json`, TypeScript, Preact, Vite.
  `npm run build` writes `hub/ui/dist/`. `engines.node` and `.npmrc` follow
  the Node policy (`docs/CONTRACT.md` section 5).
- The hub serves `ui/dist` at `/` and the Phase 0 files at `/list/`.
  If `ui/dist` does not exist (a dev checkout that has not built the UI),
  `/` redirects to `/list/`.
- **No external requests.** Fonts (Inter, Space Grotesk, JetBrains Mono) are
  bundled from `@fontsource` packages and served by the hub.
- The Content-Security-Policy stays strict: as Phase 0 plus `font-src 'self'`.
  No inline scripts, no inline `style="…"` attributes in markup (styles set
  through the DOM style API and SVG presentation attributes are fine).
- Hashed asset files are served with a long cache lifetime; `index.html`
  with `no-cache`.

### 3.2 Layout (desktop first, 1280 px and wider; stacks below 1100 px)

Palette and type are those of Phase 0 section 1.5, which came from the mock-up.

- **Header.** Mark and "Bridge"; counts (blocking, your turn, working);
  one dot per host with how long ago it was heard; live/disconnected
  indicator; a link to `/list/`.
- **Map (left, the larger part).** An SVG.
  - A **YOU** beacon at the centre: amber ring while anything is waiting,
    green when all clear, with the line `N waiting, M blocking` or
    `All clear. Nothing is waiting on you.` beneath it.
  - One **cluster per registered project**, at the position given by its
    `slot` (positions are a pure function of slot index and project count, so
    the map is stable between visits). A cluster is a soft disc and dashed
    ring in the project's colour, with the project name and its hosts in the
    middle. A project with no open sessions is drawn dim, with no nodes.
  - Unregistered sessions share one neutral grey cluster named **Unsorted**,
    drawn only when it has sessions; its nodes are labelled with the Phase 0
    project name.
  - One **node per open session** (every status except `ended`), on the
    cluster's ring, labelled with its role (or `session` when it has none):

    | Status | Node | Tether to YOU |
    | --- | --- | --- |
    | `working` | filled in the project colour, slow breathing | none |
    | `ready` | hollow ring in the project colour | none |
    | `done` | hollow ring in the project colour | thin, dim, amber, static |
    | `needs_permission`, `needs_input` | filled amber with a pulsing ring | bright amber, flowing dashes |

    A session with subagents shows up to three small satellites and `+n`.
    Stale sessions are drawn like `ready`, at half opacity.
  - Hovering or focusing a node highlights its card or row on the right, and
    the reverse. Clicking a node scrolls its card into view.
- **Right column.**
  - **Needs you**: one large card per blocking session, oldest first:
    `project · role · host`, a pill `blocking · 12 min` that ticks, the
    headline (as Phase 0), the detail, and for a question its `need_options`
    as plain read-only chips under the line `Answer in the terminal`. No
    control may look like it answers the session: answering arrives in Phase 2.
    Foot of the card: the copyable `tmux attach -t '<label>'` hint (as
    Phase 0) and the two-click dismiss.
  - **Your turn**: compact cards for `done` sessions.
  - **Working**: single-line rows for `working` and `ready` sessions.
- **Ribbon (bottom of the map column).** The timeline for the last hour as
  chips, oldest left, newest right, auto-scrolled to the newest: time,
  project dot, and a phrase built from `kind`, role and `summary`. `asked`
  chips are amber. `working` items are shown only when they follow an
  `asked` or `finished` item for the same session (i.e. you answered).

### 3.3 Behaviour

- Data: `GET /api/registry`, `GET /api/timeline`, then `GET /api/events`
  (SSE: `state`, `timeline`, `registry`). Automatic reconnect with a visible
  disconnected state; elapsed times tick locally.
- **Motion means state.** Nothing animates unless something is working or
  waiting. `prefers-reduced-motion` turns all animation off.
- `document.title` shows the blocking count, as Phase 0.
- Keyboard: `j` / `k` move focus through the cards and rows; `c` copies the
  focused card's attach hint. Visible focus everywhere; real buttons and
  links; text contrast at least 4.5:1.
- All text from the API is rendered as text, never as HTML.

## 4. Tests and delivery for 1.1

- Hub: unit tests for registry validation and resolution (including Windows
  paths, longest-prefix, label match, a bad registry keeping the last good
  one), transitions and the timeline API, the new session fields, and static
  serving of `/`, `/list/` and the redirect when the UI is not built.
- UI: unit tests for the slot layout and the status-to-node mapping; the
  build passes; headless Chrome loads the built screen against the demo
  scenario with no console errors and no CSP violations.
- `hub/scripts/demo.mjs` is extended with a demo registry so the screen can
  be reviewed without touching real data.
- The image workflow builds and tests the UI, and the Dockerfile ships it.

---

# Increment 1.2: sign-in

Goal: nobody reads or steers the Bridge without proving who they are. People
sign in through Authentik (OpenID Connect). Machines (hooks, agent-shell, later
the host agents) each present their own host token.

**Rule for the whole increment: nothing changes on merge.** With none of the
new settings present the hub behaves exactly as in 1.1.

## 5. Settings

| Variable | Meaning |
| --- | --- |
| `PUBLIC_URL` | The address people use, e.g. `https://bridge.8ty20.net`. Must be `https://`, except `http://localhost[:port]` and `http://127.0.0.1[:port]` for development. No path, no trailing slash. |
| `OIDC_ISSUER` | Issuer URL, for Authentik `https://authentik.8ty20.net/application/o/<slug>/`. Discovery is read from `<issuer>/.well-known/openid-configuration`. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The Authentik provider's client (confidential client). |
| `OIDC_ALLOWED_USERS` | Comma-separated. A person is let in when their `preferred_username`, or their `email` (only when `email_verified` is true), matches an entry, ignoring case. |
| `OIDC_ALLOWED_GROUPS` | Optional, comma-separated. A person is let in when the `groups` claim holds one of these (exact match). |
| `BRIDGE_HOST_TOKENS` | Comma-separated `host=token` pairs, e.g. `fyre=…,pyra=…`. Host names are compared ignoring case. Each token at least 24 characters. |
| `BRIDGE_TOKEN` | The Phase 0 shared intake token. Still honoured (see 7). |

**Sign-in mode** is on when `OIDC_ISSUER` is set. Then `PUBLIC_URL`,
`OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and at least one of
`OIDC_ALLOWED_USERS` / `OIDC_ALLOWED_GROUPS` are required. If sign-in mode is
on and the settings are incomplete or invalid, the hub **fails closed**: it
starts, keeps accepting hook events, answers `/healthz`, logs the exact
reason once, and answers every page and `/api/*` request with `503` and a
short plain-text reason (which names the missing variable, never a value).

Secrets (`OIDC_CLIENT_SECRET`, tokens, cookies, codes) are never logged and
never appear in an error body.

## 6. People: the sign-in flow

Authorization-code flow with PKCE (S256), `state` and `nonce`. Scopes
`openid profile email`. Redirect URI is exactly `<PUBLIC_URL>/auth/callback`.

- `GET /auth/login?return=<path>`: starts the flow. `return` is kept only if it
  is a same-site path (starts with a single `/`, no `//`, no `\`, no scheme);
  anything else becomes `/`. The pending flow (state, nonce, PKCE verifier,
  return path) lives in a short-lived (10 min) `HttpOnly; Secure; SameSite=Lax`
  cookie or server-side row; it is single use.
- `GET /auth/callback`: checks `state`, exchanges the code, validates the ID
  token (signature against the issuer's JWKS, `iss`, `aud`, `exp`, `nonce`),
  applies the allow-list, creates a session, redirects to the return path.
  A person who authenticates but is not on the allow-list gets `403` with a
  plain page saying the account is not allowed and a "sign out" link; no
  session is created. Any other failure: `400` with a plain page and a
  "try again" link. Nothing from the provider's error text is echoed
  unescaped.
- `POST /auth/logout` (needs the session and header `X-Bridge-Action: logout`):
  deletes the session, clears the cookie, answers `{"ok":true,"redirect":"…"}`
  where redirect is the provider's `end_session_endpoint` when discovery
  offers one (with `post_logout_redirect_uri=<PUBLIC_URL>/auth/signed-out` and
  `id_token_hint` is NOT stored or sent), else `/auth/signed-out`.
- `GET /auth/signed-out`: plain page with a "sign in" link. Open to all.
- `GET /api/me`: `{"auth":"oidc","user":{"name":…,"username":…,"email":…},"expires_at":…}`
  for a person; `{"auth":"host","host":"fyre"}` for a host token;
  `{"auth":"none"}` when sign-in mode is off.

**Session.** Random 32-byte id in cookie `__Host-bridge`
(`Secure; HttpOnly; SameSite=Lax; Path=/`); only its SHA-256 is stored, in
SQLite table `auth_sessions` (hash, sub, username, name, email, created_at,
last_seen_at, expires_at). Lifetime: 30 days absolute, ended earlier after 7
days without use (`last_seen_at` updated at most once a minute). Expired rows
are pruned. An open SSE stream is closed when its session ends or expires
(checked at least once a minute).

**Library.** Use a maintained OpenID Connect client library for discovery,
the code exchange and ID-token validation rather than hand-rolled JWT checks.
Check that it installs and runs on Node 26.15.0 with `engine-strict`. Say in
the README which library and why.

## 7. Machines: host tokens

`Authorization: Bearer <token>`.

- A token from `BRIDGE_HOST_TOKENS` identifies its host. On
  `POST /hooks/claude` the `X-Bridge-Host` header must equal that host
  (ignoring case), else `403` with an empty body, and the event is dropped.
- The shared `BRIDGE_TOKEN`, while set, is still accepted on `/hooks/claude`
  for any host (migration). Each use is counted per host; `GET /api/hosts`
  gains `"token":"own"|"shared"|"none"` per host (how its latest event was
  authenticated) so the screen can show which hosts still use the shared token.
- With `BRIDGE_HOST_TOKENS` unset and `BRIDGE_TOKEN` unset, intake stays open
  as in Phase 0 (development only; log a warning at start when sign-in mode is
  on and intake is open).
- `BRIDGE_REQUIRE_TOKEN=1` (set by the fawkes stack file) closes that door:
  with no token configured every event is refused with `401`.
- All comparisons are constant-time over digests.

## 8. What each route needs when sign-in mode is on

| Route | Needs |
| --- | --- |
| `/healthz` | nothing |
| `POST /hooks/claude` | host token or shared token (7) |
| `/auth/login`, `/auth/callback`, `/auth/signed-out` | nothing |
| `GET /api/*` incl. `/api/events` | a person's session **or** a host token |
| `POST /api/sessions/<id>/dismiss` | a person's session, plus `X-Bridge-Action: dismiss`, plus `Origin` (when sent) equal to `PUBLIC_URL`. Host tokens may not dismiss. |
| `POST /auth/logout` | a person's session, `X-Bridge-Action: logout`, same `Origin` rule |
| `/`, `/list/`, assets | a person's session; without one, `GET` of a page (`/`, `/list/`) redirects to `/auth/login?return=<path>`, anything else is `401` |

- An `/api/*` request without credentials: `401 {"error":"unauthorized","login":"/auth/login"}`.
- A browser request for a page whose `Host` is not the `PUBLIC_URL` host
  (someone opened `http://fawkes.8ty20.net:8700/`) is redirected to the same
  path on `PUBLIC_URL`. `/api/*`, `/hooks/claude` and `/healthz` are served on
  any host name (machines use the LAN address).
- `BRIDGE_READ_TOKEN` and its `?token=` cookie are ignored in sign-in mode
  (log one warning at start if it is set).
- Responses that depend on the session carry `Cache-Control: no-store`.
  The CSP is unchanged. Add `Referrer-Policy: no-referrer` and
  `X-Content-Type-Options: nosniff` everywhere, and
  `Strict-Transport-Security: max-age=31536000` when `PUBLIC_URL` is https.
- The hub never trusts `X-Forwarded-*` headers; `PUBLIC_URL` is the only
  source of its own address.

## 9. The screen

- At start the screen reads `/api/me`. For a person it shows the name in the
  header (right side, before "Plain list") with a "Sign out" control; for
  `auth: none` it shows nothing new.
- Any `401` from the API, or the event stream closing with `401` on
  reconnect, sends the browser to `/auth/login?return=<current path>`. No
  redirect loop: if the screen arrives back and is still refused, it shows a
  "sign-in did not hold" message with a retry link instead of redirecting again.
- Hosts still on the shared token are marked in the host list in the header
  (a small "shared token" note in the host's tooltip/title is enough).
- The `/list/` page gets the same `401` handling (redirect to sign-in).

## 10. Tests and delivery for 1.2

- A test OpenID provider (in the tests, standard library plus whatever the
  chosen library needs) that serves discovery, JWKS, authorize, token and
  end-session, signs RS256 ID tokens, and can be told to misbehave: wrong
  `nonce`, wrong `aud`, expired token, bad signature, error redirect.
- Tests for: the full happy path; each misbehaviour refused; allow-list by
  username, by verified email, unverified email refused, by group, nobody
  listed refused; `return` sanitising (open-redirect attempts); state reuse
  refused; session expiry (absolute and idle) and pruning; SSE closed on
  logout; every row of the table in 8, with and without credentials; host
  token bound to its host; shared token still accepted and reported; fail
  closed on each incomplete configuration; secrets absent from logs and error
  bodies; sign-in mode off leaves all 1.1 tests passing unchanged.
- `scripts/dev-oidc.mjs`: the same test provider as a small standalone
  program (one fixed user, configurable username) so the whole flow can be
  run by hand and by a headless browser against `http://localhost`.
- `docs/RUNBOOK-signin.md`: the steps on Authentik, Nginx Proxy Manager,
  Arcane and each host, every step naming the system, the URL or file, and the
  exact field. Include the proxy settings the event stream needs (no response
  buffering, long read timeout) and how to roll back (remove `OIDC_ISSUER`).
- `deploy/fawkes/bridge.yml` passes the new variables through, each defaulting
  to empty.
