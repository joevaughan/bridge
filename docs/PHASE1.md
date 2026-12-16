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

---

# Increment 1.3: the host agent

Goal: the Bridge can see what is running on each host, read a session's
transcript, and open a session's terminal, without anyone logging in to the
host. Hosts in this increment: **pyra, feng, fawkes** (Linux and macOS).
fyre follows in 1.4 through agent-shell.

**Rules for the whole increment**
- Nothing changes on merge: with no agent connected the hub behaves as in 1.2.
- Transcripts and terminals exist **only in sign-in mode** and only for a
  signed-in person. Never for a host token, never on a hub with sign-in off.
- The agent dials out. No host opens a listening port.
- The agent attaches to **existing tmux sessions only**. It has no way to run
  a command chosen by the hub.
- No native Node modules anywhere (no `node-pty`). Node policy as before
  (`>=26.15.0`, `engine-strict`).

## 11. The agent (`agent/` at the repository root)

A TypeScript package `bridge-agent`, its own `package.json`, `.npmrc`
(`engine-strict=true`), tests, and build to `agent/dist`. Runtime dependency:
`ws` only.

### 11.1 Configuration

File `~/.config/bridge-agent/config.json` (mode 600), all keys optional
except `url` and `host`:

```json
{
  "url": "wss://bridge.8ty20.net",
  "host": "pyra",
  "token_file": "~/.bridge-token",
  "allow": { "transcripts": true, "terminals": true, "keys": true }
}
```

- `url` must be `wss://`, or `ws://` for `localhost`/`127.0.0.1` only. The
  agent refuses to start with a plain `ws://` LAN address: terminal traffic
  must not cross the network in the clear.
- `allow` is the host's own switch. If `terminals` is false the agent does not
  advertise or honour terminals, whatever the hub asks; if `keys` is false it
  accepts terminals in watch mode only and ignores input. Defaults: all true.
- The token is read from `token_file` at each connection attempt.

### 11.2 Commands

- `bridge-agent run` : the daemon. Reconnects with back-off (1, 2, 5, 10, 30,
  then 60 s), logs one line per state change to stderr, never logs the token,
  terminal data or transcript text.
- `bridge-agent doctor` : the on-host self-test. Prints, one per line with
  `ok` / `PROBLEM`: Node version; tmux found and its version (needs >= 3.2);
  `claude` found and its version; config readable and valid; token file
  readable (never prints it); hub reachable and the token accepted (opens the
  agent socket, receives `welcome`, closes); then a **terminal round trip
  entirely on the host**: creates a throwaway tmux session
  `bridge-doctor-<pid>` running `cat`, attaches through the agent's own
  terminal code, sends `hello\r`, expects to read `hello` back, resizes,
  checks the size changed, closes, kills the session. Ends with one summary
  line: `doctor: all good` or `doctor: N problem(s)`. Exit code 0 or 1.
  `--offline` skips the hub checks.
- `agent/install.sh install|status|uninstall` : installs the daemon for the
  current user. Linux: a systemd **user** unit `bridge-agent.service`
  (`Restart=always`, `RestartSec=5`), and prints the one command to enable
  lingering if it is off. macOS: a LaunchAgent
  `~/Library/LaunchAgents/net.8ty20.bridge-agent.plist` (`KeepAlive`). Both
  run `node <repo>/agent/dist/main.js run` with the absolute path of the Node
  that ran the installer, and a `PATH` that includes where `tmux` and `claude`
  were found at install time. `status` shows the service state and the last
  20 log lines. `--dry-run` prints what would be written.

### 11.3 Inventory

Every `inventory_interval_s` (from `welcome`, default 15) and at once after
connecting, the agent sends what exists on the host:

- tmux: `list-sessions` and `list-panes -a` with explicit `-F` formats.
- Claude processes: processes whose command is `claude` (the Claude Code
  CLI), with pid, cwd, tty and start time. Linux: `/proc`. macOS: `ps` plus
  `lsof -a -d cwd -p <pid> -Fn` for the cwd. A pane whose tty equals a
  process's tty links the two.
- Versions once per connection in `hello`.

If nothing changed since the last send, send `{"t":"inventory","same":true}`.

### 11.4 Transcripts

Claude Code keeps each session's transcript as JSON lines under
`~/.claude/projects/<folder derived from cwd>/<session_id>.jsonl`. The agent
finds the file by **session id** (search `~/.claude/projects/*/<id>.jsonl`;
the id must match `^[0-9a-fA-F-]{8,64}$`, nothing else is ever used to build a
path) and returns a simplified, size-limited view. It reads only inside
`~/.claude/projects`, after resolving symlinks.

Each item: `{"i":<line number>,"ts":…,"role":"user"|"assistant"|"tool"|"system","kind":"text"|"tool_use"|"tool_result"|"other","tool":…,"text":…,"truncated":bool}`.
`text` is at most 4000 characters (tool results 1500). Thinking blocks and
images are dropped. Unknown line shapes become `kind:"other"` with empty
text, never an error. A request returns at most 200 items and 256 KB.

### 11.5 Terminals

One terminal = one attachment to one existing tmux session, shown as its
active pane. Implementation: **tmux control mode** (`tmux -C attach-session
-t <name>`) over pipes; no pty needed.

- The session name must come from the agent's own latest inventory, compared
  as a whole string. It is passed to tmux as a single argv element, never
  through a shell.
- On open: set the client size (`refresh-client -C <cols>x<rows>`), take a
  snapshot of the active pane (`capture-pane -p -e -J`, including the
  alternate screen when in use, plus cursor position), then stream `%output`
  for that pane. Following the active pane when it changes is a nice-to-have;
  if not done, say so.
- **watch mode** (the default): the control client sets the `ignore-size`
  and `read-only` client flags, so watching never resizes or disturbs the
  real terminal. Input frames are dropped.
- **keys mode**: input is sent with `send-keys -H` (hex), in order, at most
  4096 bytes per frame. Entering keys mode clears `read-only` (and
  `ignore-size` only if the browser asked to resize). Leaving it restores both.
- Output is decoded from control mode's octal escapes to bytes and sent on.
  Back-pressure: if the hub is slow, coalesce, and above 1 MB buffered drop
  the oldest and send a fresh snapshot.
- Limits: 4 terminals at once per host. The control client is always closed
  when the terminal closes, the socket drops, or the agent exits.

### 11.6 Wire protocol, agent ⇄ hub

WebSocket to `<url>/agent`, subprotocol `bridge-agent.v1`, headers
`Authorization: Bearer <host token>` and `X-Bridge-Host: <host>`. JSON text
frames, each with a `t` field. Byte strings are base64 in `data`.
Maximum frame 512 KB. WebSocket ping every 20 s from the hub; either side
drops the connection after 60 s of silence.

| Direction | Frame |
| --- | --- |
| A→H | `{"t":"hello","v":1,"host","agent_version","node","os":{"platform","release"},"tmux":<version or null>,"claude":<version or null>,"caps":["inventory","transcripts","terminals","keys"]}` (caps reflect `allow` and what was found) |
| H→A | `{"t":"welcome","v":1,"inventory_interval_s":15,"features":{"transcripts":bool,"terminals":bool}}` (features false when the hub is not in sign-in mode) |
| A→H | `{"t":"inventory","at":<ISO>,"tmux":[{"name","id","created","attached":<n>,"panes":[{"id":"%3","window":"@1","active":bool,"tty","cwd","command","pid","cols","rows"}]}],"claude":[{"pid","cwd","tty","started_at","pane":<pane id or null>,"tmux":<session name or null>}]}` |
| H→A | `{"t":"req","id","op":"transcript.read","session_id","after":<i or null>,"limit":<n>}` |
| A→H | `{"t":"res","id","ok":true,"found":bool,"items":[…],"next":<i or null>}` or `{"t":"res","id","ok":false,"error":{"code","message"}}` |
| H→A | `{"t":"term.open","term":<id>,"session":<tmux name>,"cols","rows"}` (always opens in watch mode) |
| A→H | `{"t":"term.opened","term","pane","cols","rows","snapshot":<base64>}` or `{"t":"term.error","term","code","message"}` |
| A→H | `{"t":"term.data","term","data"}` |
| H→A | `{"t":"term.mode","term","mode":"watch"|"keys"}` → A→H `{"t":"term.mode","term","mode":<the mode now in force>}` |
| H→A | `{"t":"term.input","term","data"}` (ignored unless in keys mode) |
| H→A | `{"t":"term.resize","term","cols","rows"}` (2..500 each) |
| both | `{"t":"term.close","term","reason"}` ; A→H `{"t":"term.exit","term","reason"}` when tmux ends it |

Error codes: `no_such_session`, `not_allowed`, `too_many`, `tmux_failed`,
`bad_request`, `not_found`.

## 12. The hub

Runtime dependency added: `ws`.

- `GET /agent` (WebSocket upgrade): needs a **host token of its own**
  (`BRIDGE_HOST_TOKENS`; the shared token is refused) and a matching
  `X-Bridge-Host`. One connection per host; a new one replaces the old.
  Served on any host name, like `/hooks/claude`.
- `GET /api/hosts`: each host gains
  `"agent":{"connected":bool,"since","version","node","tmux","claude","caps":[…]}`
  (only when an agent has ever connected, so 1.2 output is unchanged otherwise).
- `GET /api/inventory`: `{"hosts":[{"host","at","tmux":[…],"claude":[…]}]}`.
  Person only.
- Sessions (`/api/sessions`, SSE `state`) gain
  `"terminal":{"host","tmux":<name>}` or `null`, and `"transcript":bool`.
  `terminal` is set when the session's host agent is connected with the
  `terminals` cap, the hub is in sign-in mode, and the inventory links the
  session to a tmux session: first by a tmux session whose name equals the
  session's `label`; else by exactly one Claude process on that host whose
  cwd equals the session's cwd and which sits in a tmux pane. Only added
  when an agent is connected (1.2 output unchanged otherwise).
- `GET /api/sessions/<id>/transcript?after=<i>&limit=<n>`: person only.
  Relays to the host's agent with a 10 s timeout. `503 {"error":"agent_offline"}`
  when that host's agent is not connected; `404` unknown session;
  `403 {"error":"sign_in_required"}` when sign-in mode is off. Never cached,
  never stored.
- `GET /api/terminal` (WebSocket upgrade), subprotocol `bridge-term.v1`:
  needs a **person's session cookie** and an `Origin` equal to `PUBLIC_URL`.
  Refused (`403`) when sign-in mode is off and for host tokens. One socket =
  one terminal. Frames (JSON, `t` field):

  | Direction | Frame |
  | --- | --- |
  | B→H | `{"t":"open","session_id":<Bridge session id>,"cols","rows"}` or `{"t":"open","host","tmux","cols","rows"}` (for inventory entries with no Bridge session) |
  | H→B | `{"t":"opened","host","tmux","pane","cols","rows","snapshot"}` or `{"t":"error","code","message"}` |
  | H→B | `{"t":"data","data"}` |
  | B→H | `{"t":"keys","on":bool}` → H→B `{"t":"mode","mode"}` |
  | B→H | `{"t":"input","data"}` ; `{"t":"resize","cols","rows"}` ; `{"t":"close"}` |
  | H→B | `{"t":"exit","reason"}` |

  The hub keeps the mode itself and drops `input` unless the terminal is in
  keys mode. Keys mode falls back to watch after 5 minutes without input.
  The terminal closes when either socket closes, when the person's session
  ends or expires, and when the agent disconnects. Limits: 8 terminals per
  person, 4 per host, input frame 4096 bytes.
- **Audit.** Table `terminal_log` (ts, username, host, tmux, term, action:
  `open`|`keys_on`|`keys_off`|`close`, detail). One log line each as well.
  `GET /api/terminal-log?limit=<n>` for a person. Terminal data and
  transcript text are never logged or stored. Transcript reads are logged
  (username, host, session id) as a log line only.
- The CSP gains `connect-src 'self'` only if it is not already enough for
  same-origin WebSockets (it is in current browsers: say what you verified).

## 13. The screen

- A session card whose session has `terminal` shows a **Terminal** button in
  place of the copyable attach hint; one with `transcript` shows
  **Transcript**. Sessions with neither look as they do in 1.2.
- Both open a **drawer** from the right (about 60% of the width, full
  height, the map still visible and live behind it; `Esc` closes it unless
  the terminal has the keys).
- **Terminal drawer:** xterm.js, bundled, sized to the drawer. Header: project
  colour dot, project · role · host, the tmux name, and the mode. It opens
  as **Watching** (calm, muted). A **Take the keys** button switches to keys
  mode: the header turns amber and says **You have the keys**, with a
  **Release** button; typing goes to the session. While watching, keystrokes
  go nowhere and a small hint says so. Closing the drawer closes the socket.
  If the terminal ends or the agent drops, the drawer says so and offers
  **Reconnect**.
- **Transcript drawer:** the simplified items as a readable conversation
  (you / assistant / tool lines in the muted mono style), newest at the
  bottom, "load earlier" at the top, and it follows new items every 3 s
  while open and scrolled to the bottom.
- Header host list: the tooltip gains "agent connected · v…" or "no agent".
- The strict CSP stays. xterm.js must run under it; if it truly cannot,
  stop and report exactly which directive it needs and why, rather than
  loosening the policy quietly.
- Keyboard: `T` on the focused card opens its terminal, `R` its transcript.

## 14. Tests and delivery for 1.3

- Agent: unit tests for the control-mode parser (octal escapes, split
  frames, `%begin/%end` blocks), inventory parsing (Linux and macOS sample
  outputs), transcript simplifying and the path rule, config validation;
  integration tests against **real tmux** (skipped with a clear message when
  tmux is missing): open, snapshot, watch does not resize the real client,
  keys reach the pane, input dropped in watch mode, resize, close leaves no
  control client behind, session killed underneath.
- Hub: a fake agent and a fake browser in the tests; every rule in section
  12 (who may connect, sign-in mode off, mode kept by the hub, the 5-minute
  fall-back, limits, audit rows, clean-up on every kind of disconnect,
  replacement of an agent connection, transcript relay time-out).
- End to end in the workspace: real hub + real agent + real tmux + the dev
  OpenID provider + the built screen in headless Chromium: open a terminal,
  see output, take the keys, type, see the effect in tmux, release, close.
- `docs/RUNBOOK-agent.md`: per host (pyra, feng, fawkes), every step naming
  the system, file and command: build, `doctor --offline`, config, `doctor`,
  install, check on the screen; the Nginx Proxy Manager WebSocket setting;
  how to switch terminals or keys off on one host; uninstall.
- A CI workflow that runs the agent's tests on pull requests touching `agent/**`.

---

# Increment 1.4: fyre, through agent-shell

Goal: fyre joins the other hosts. The Bridge lives in a tab of agent-shell,
and Claude Code sessions on fyre can be watched and driven from the Bridge
like those on pyra. This closes Phase 1: **one view shows every session on
every host**.

fyre has no tmux. agent-shell already hosts a real terminal (Electron 45,
`@lydell/node-pty`, xterm 6) for its Chat tab, so agent-shell is the
terminal host on fyre, and it carries the Bridge agent inside it.

**Who builds what**

| Part | Repository | Built and proven where |
| --- | --- | --- |
| The agent as a library, with pluggable terminals (15) | `joevaughan/bridge`, `agent/` | The cloud workspace: Linux, real tmux, plus Node 22 and 24 for the library |
| Hub and screen additions (16) | `joevaughan/bridge`, `hub/` | The cloud workspace |
| The Bridge tab, session terminals, the embedded agent (17) | `joevaughan/agent-core`, `agent-shell/` | **On fyre**, by the Claude Code session there, which can run what it builds |

The brief for the fyre session is `docs/HANDOFF-1.4-fyre.md`.

**Rules for the whole increment**
- Nothing changes on merge of the bridge-repo part: the daemon on pyra, feng
  and fawkes behaves as in 1.3 (same frames, same tests passing).
- All the 1.3 rules stand: terminals and transcripts only in sign-in mode and
  only for a person; the host's own `allow` switch; the hub keeps the mode.

## 15. The agent as a library (`agent/`)

### 15.1 Entry points

- The CLI and daemon are unchanged (`dist/main.js`; Node `>=26.15.0`).
- New library entry `bridge-agent` → `dist/embed.js` (with types). It must
  load and run on **Node 22 and later** and on **Windows**, because Electron
  carries its own Node. No native modules, runtime dependency `ws` only.
  The package keeps `engines.node >=26.15.0` for the daemon; say in the
  README that an embedder installs it from a tarball and why the engines
  field does not apply to it.

```ts
import { createAgent } from "bridge-agent";

const agent = createAgent({
  url: "wss://bridge.8ty20.net",          // same rule as the daemon: wss, or ws for localhost
  host: "fyre",
  token: () => readTokenSomehow(),         // called at every connection attempt; string or Promise<string>
  allow: { transcripts: true, terminals: true, keys: true },
  terminals: myProvider,                   // a TerminalProvider, or null for none
  transcripts: { projectsRoot },           // or false; default ~/.claude/projects
  runtime: { name: "electron", version: process.versions.electron },
  log: (line) => {},                       // one line per state change; never secrets, terminal bytes or transcript text
});
agent.start();                             // connects, reconnects with the daemon's back-off
agent.on("state", (s) => {});              // { connected, since, lastError }
await agent.stop();                        // closes every terminal handle, then the socket
```

### 15.2 Terminal providers

Where terminals come from is behind one interface. The tmux code of 1.3
becomes `TmuxProvider` (exported), used by the daemon exactly as before.

```ts
interface TerminalProvider {
  readonly kind: string;                              // "tmux", "shell", ...
  list(): Promise<TerminalInfo[]>;                    // what exists now; feeds the inventory
  open(name: string, size: { cols: number; rows: number }): Promise<TerminalHandle>;
}
interface TerminalInfo {
  name: string;                                       // what the hub links to a session's label
  id: string;
  created?: string;                                   // ISO time
  attached: number;                                   // local viewers, 0 if unknown
  panes: { id: string; active: boolean; cwd: string | null; command: string | null;
           pid: number | null; tty?: string | null; cols: number; rows: number }[];
}
interface TerminalHandle {
  readonly pane: string;
  readonly cols: number;                              // the real size now
  readonly rows: number;
  snapshot(): Promise<Uint8Array>;                    // bytes that repaint the current screen from a blank terminal
  onData(cb: (bytes: Uint8Array) => void): void;      // output from now on, in order
  onSize(cb: (cols: number, rows: number) => void): void;
  onExit(cb: (reason: string) => void): void;         // one lower-case word, e.g. "session_ended"
  setMode(mode: "watch" | "keys"): Promise<"watch" | "keys">;   // answers the mode now in force
  input(bytes: Uint8Array): void;                     // the agent calls this only in keys mode
  resize(cols: number, rows: number): void;           // only in keys mode; a provider may decline and say so through onSize
  close(): void;                                      // idempotent; must release everything
}
```

Rules the agent enforces around any provider (so an embedder cannot get them
wrong): a name is opened only if it is in the provider's latest `list()`;
`input` and `resize` are never forwarded outside keys mode; `allow.keys:
false` never reaches `setMode("keys")`; at most 4 open handles; every handle
is closed when the socket drops or the agent stops; 1 MB back-pressure with a
fresh snapshot, as in 1.3.

Rules a provider must meet: watching must not resize or disturb the real
terminal; `snapshot()` followed by `onData` must lose and duplicate nothing
that matters to the picture (a full repaint is acceptable); `close()` leaves
nothing running that the provider started for the viewer.

### 15.3 Conformance harness

`runProviderConformance(provider, { name })` (exported): given a provider and
the name of a terminal that is running a plain echo of its input (the caller
starts it: `cat` on Unix, a tiny Node echo script elsewhere), it checks the
rules above through the public interface and returns
`{ ok: boolean, checks: { name: string, ok: boolean, detail: string }[] }`:
listing; open and snapshot; output arrives; input in keys mode comes back;
size reported; watch does not change the size; resize in keys mode is applied
or declined through `onSize`; close is idempotent; exit is reported when the
terminal ends. The tmux provider must pass it in this repository's tests; the
agent-shell provider must pass it on fyre.

### 15.4 Inventory and versions

- The inventory's `tmux` list is the provider's `list()` (the field name stays
  for compatibility). Claude process discovery stays as in 1.3 on Linux and
  macOS and is **skipped on Windows** (the list is empty there).
- `hello` gains three optional fields; older hubs ignore unknown fields is
  NOT assumed, so the hub part (16) ships first:
  `"runtime":{"name":"node"|"electron","version":…}`,
  `"system_node":<version of the `node` found on PATH, or null>`,
  `"terminal_kind":<provider.kind or null>`.
  `"node"` stays the version the agent itself runs on.
- Transcripts work on Windows (`%USERPROFILE%\.claude\projects`), with the
  same path rule: built only from a validated session id, never leaving the
  projects folder after resolving links.

## 16. Hub and screen

- The hub accepts the three new `hello` fields (validated: short strings, or
  null) and shows them in `/api/hosts[].agent` as `runtime`, `system_node`,
  `terminal_kind`. Absent fields stay absent (1.3 agents unchanged).
- `/api/hosts[].agent.node_ok`: true when `system_node` (or, when that is
  absent, `node`) is at least 26.15.0; false otherwise; absent when neither
  is known. The floor is the Node policy's (`CONTRACT.md` section 5), held in
  one constant.
- Screen: the host tooltip shows the Node version and, when `node_ok` is
  false, the host name in the header carries a small warning mark and the
  tooltip says "Node <version> is below 26.15.0". The terminal drawer's chip
  shows the terminal's name as before; its title says "tmux session" or
  "shell terminal" from `terminal_kind`.
- Nothing else changes: a shell-hosted terminal is linked to a session the
  same way as tmux (terminal name equals the session's label).

## 17. agent-shell (`joevaughan/agent-core`, built on fyre)

Stated as outcomes; the how is the fyre session's, within agent-shell's
existing conventions.

1. **A Bridge tab.** A tab like the existing ones, showing the Bridge screen
   from the address in the profile (`bridge.public_url`, default
   `https://bridge.8ty20.net`). It keeps its sign-in between launches (its own
   persistent session partition). It may navigate only to that origin and to
   the sign-in origins listed in the profile (`bridge.signin_origins`, default
   `["https://authentik.8ty20.net"]`); any other link opens in the system
   browser. No Node integration, context isolation on, sandbox on, no preload
   that exposes anything, every permission request denied. The tab's dot
   reflects whether the hub answers. The tray's Bridge menu item opens this
   tab instead of a browser.
2. **Session terminals.** agent-shell can start more Claude Code sessions,
   each in its own terminal that the shell owns, labelled `project/role`
   (the label reaches the hooks, so the hub sees it), in a folder picked by
   hand, with recent folders remembered; project ids for the label are
   offered from the hub's `/api/registry`. They are visible and usable
   inside agent-shell, survive tab switches, and end cleanly with the app.
   The existing Chat session is one of them, under a label from the profile.
3. **The embedded agent.** agent-shell runs `createAgent` with a provider
   over those terminals, `host` and token from the profile (`bridge.host`,
   `bridge.token`), the `allow` switches from the profile (`bridge.allow`).
   Watching from the Bridge never resizes or types into a terminal. With the
   keys, typing reaches it. A resize from the Bridge is declined while the
   terminal is on screen in agent-shell (the local size wins) and applied
   otherwise. The snapshot repaints the current screen (for example from a
   headless terminal model kept per session).
4. **Proven on fyre.** The conformance harness passes against the real
   provider on Windows; agent-shell's own tests pass; and by hand: fyre shows
   `agent.connected` on `/api/hosts` with `terminal_kind: "shell"`, a fyre
   session's card has Terminal and Transcript, watching and taking the keys
   work from a browser on another machine, and closing agent-shell ends the
   sessions and the agent connection.

## 18. Delivery for 1.4

- Bridge repo, one pull request: sections 15 and 16, tests (the daemon's 1.3
  tests unchanged and passing; the library's tests also run on Node 22 and 24
  in CI), `docs/HANDOFF-1.4-fyre.md`, and how to produce the tarball the
  shell installs (`npm pack` in `agent/`).
- agent-core repo, one pull request from the fyre session: section 17, with
  its report of what was run on fyre and what was not.
