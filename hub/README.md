# Bridge hub

The collector for the Bridge (see `../docs/CONTRACT.md`, section 1, and `../docs/PHASE1.md`). It receives Claude Code hook events from every host, keeps one row per session in SQLite, resolves sessions to projects from a registry, records a timeline of status changes, and serves the Bridge screen (`ui/`), the plain Phase 0 page and a small JSON/SSE API. Node 26, TypeScript, `node:http`, `node:sqlite`, and two runtime dependencies.

**Runtime dependency: `yaml`** (`^2`, the current major). The registry is a YAML file, and Node has no built-in YAML parser; a hand-written one for a file that is edited by people and rejected whole on any error would be the larger risk. `yaml` is a single package with no dependencies of its own.

**Runtime dependency: `openid-client`** (`^6.9.1`; it brings `oauth4webapi` and `jose`, by the same author, and nothing else: three packages in all). Sign-in (increment 1.2) needs discovery, the authorization-code exchange with PKCE, and ID-token validation (signature against the issuer's JWKS, `iss`, `aud`, `exp`, `nonce`); the contract asks for a maintained library rather than hand-rolled JWT checks. `openid-client` is the most used OpenID Connect relying-party library for Node, is OpenID-certified, is actively maintained, uses only web APIs (`fetch`, WebCrypto) and has no native code. It is ESM-only; the hub compiles to CommonJS and loads it with a plain `require` (Node 26 loads ES modules from `require`), checked in the compiled `dist/` and with a production-only install. Two settings matter and are tested: `enableNonRepudiationChecks` (without it the library does not check the ID token's signature when it comes straight from the token endpoint over TLS; the contract asks for the check) and `allowInsecureRequests` (only for an `http://localhost` or `http://127.0.0.1` issuer, i.e. `scripts/dev-oidc.mjs`). JWKS rotation is the library's: the key set is cached for 5 minutes and fetched again when a token names an unknown key and the cached set is at least a minute old. The smaller alternative, `oauth4webapi` alone, would need more of our own glue for the same checks.

These are the entries in `dependencies`; the Docker image installs them with `npm ci --omit=dev`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8700` | listen port |
| `DATA_DIR` | `/data` | directory for `bridge.db` (created if missing) |
| `BRIDGE_TOKEN` | unset | intake bearer token; when set, `POST /hooks/claude` requires it |
| `BRIDGE_ALLOW_BACKDATE` | unset | TEST ONLY. Set to `1` to let intake take the event time from an `X-Bridge-Time: <ISO 8601>` header (used by the demo). Never set it in the Dockerfile or compose |
| `BRIDGE_READ_TOKEN` | unset | when set, read endpoints and the pages need it (`Authorization: Bearer`, or `?token=` once, which sets an HttpOnly cookie). `/healthz` stays open |
| `REGISTRY_FILE` | unset | path to a local `registry.yaml`; re-read when its mtime changes (checked every 10 s). For development, tests and the demo. Wins over `REGISTRY_REPO` |
| `REGISTRY_REPO` | unset | `owner/repo` (e.g. `joevaughan/bridge-registry`); fetched from the GitHub contents API (`Accept: application/vnd.github.raw+json`) at start and every 5 minutes, with `If-None-Match` |
| `REGISTRY_TOKEN` | unset | token for a private repo (fine-grained, read-only *Contents* on that one repo). Never logged |
| `REGISTRY_REF` | `main` | branch or tag |
| `REGISTRY_PATH` | `registry.yaml` | file path in the repo |
| `UI_DIR` | `<hub>/ui/dist` | folder of the built Bridge screen (for tests and unusual layouts) |
| `OIDC_ISSUER` | unset | turns **sign-in mode** on (see below). Authentik: `https://authentik.8ty20.net/application/o/<slug>/`; discovery is read from `<issuer>/.well-known/openid-configuration` and the issuer must match it exactly (trailing slash included) |
| `PUBLIC_URL` | unset | required in sign-in mode: the address people use, exactly `https://host[:port]` (no path, no trailing slash); plain `http://` only for `localhost` / `127.0.0.1` |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | unset | required in sign-in mode: the provider's confidential client (sent with HTTP Basic). The secret is never logged |
| `OIDC_ALLOWED_USERS` | unset | comma-separated; a person is let in when `preferred_username`, or `email` with `email_verified: true`, matches (case ignored) |
| `OIDC_ALLOWED_GROUPS` | unset | comma-separated; a person is let in when the `groups` claim holds one exactly. At least one of the two lists is required in sign-in mode |
| `BRIDGE_HOST_TOKENS` | unset | `host=token,host=token` (tokens at least 24 characters, host names compared ignoring case). Works with sign-in mode on or off |
| `BRIDGE_REQUIRE_TOKEN` | unset | `1`: never run with open intake. With neither `BRIDGE_HOST_TOKENS` nor `BRIDGE_TOKEN` set, every hook event is refused (`401`) instead of accepted. The fawkes stack file sets it |

With neither `REGISTRY_FILE` nor `REGISTRY_REPO` there is no registry and every session is unregistered. A registry that fails validation, or a failed fetch, keeps the last good registry and reports the error in `GET /api/registry`.

## Sign-in (increment 1.2)

With none of the new variables set, nothing changes. With `OIDC_ISSUER` set:

- **Incomplete or invalid settings fail closed**: the hub starts, takes hook events, answers `/healthz`, logs `sign-in: FAILING CLOSED: <reason>` once, and answers every page, `/api/*` and `/auth/*` request with `503` and a plain-text reason that names the variable (never a value). An invalid `BRIDGE_HOST_TOKENS` counts as invalid settings.
- **Discovery** runs in the background (retries 1, 2, 5, 10, 30, then every 60 s; each distinct failure logged once). Until it succeeds, `/auth/login` and `/auth/callback` answer `503`; people already signed in keep working (sessions are local). Every request to the issuer times out after 10 s.
- **People**: `GET /auth/login?return=<path>` (authorization code + PKCE S256, `state`, `nonce`, scopes `openid profile email`, redirect URI exactly `<PUBLIC_URL>/auth/callback`). The pending flow is held in memory for 10 minutes, single use, keyed by a random id in the cookie `__Host-bridge-flow`. `GET /auth/callback` creates a session: cookie `__Host-bridge` (`Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000`), only its SHA-256 stored in table `auth_sessions`; 30 days absolute, 7 days idle (`last_seen_at` written at most once a minute; an open event stream counts as use). If the ID token carries neither `preferred_username` nor `email`, userinfo is asked. `POST /auth/logout` (header `X-Bridge-Action: logout`, `Origin` equal to `PUBLIC_URL` when sent) answers `{"ok":true,"redirect":…}`: the provider's end-session URL with `post_logout_redirect_uri=<PUBLIC_URL>/auth/signed-out` and `client_id` (no `id_token_hint`), else `/auth/signed-out`. Open event streams of that session are closed at once, and of expired sessions within a minute.
- **Machines**: `Authorization: Bearer <host token>`. On `/hooks/claude` the `X-Bridge-Host` must be that token's host (else `403`, empty body, event dropped); the shared `BRIDGE_TOKEN` is accepted for any host while set. `GET /api/hosts` (and the SSE `hosts`) gain `token` (`own`, `shared` or `none`: how the host's latest event was authenticated) and `shared_uses` (count of events on the shared token), only when sign-in mode is on or `BRIDGE_HOST_TOKENS` is set. With neither host tokens nor `BRIDGE_TOKEN`, intake is open (Phase 0; a warning is logged in sign-in mode).
- **Routes**: `/healthz`, `/auth/login`, `/auth/callback`, `/auth/signed-out`: open. `GET /api/*` (incl. `/api/events`): a person's session or a host token, else `401 {"error":"unauthorized","login":"/auth/login"}`. `POST /api/sessions/<id>/dismiss`: a person's session, `X-Bridge-Action: dismiss`, `Origin` (when sent) equal to `PUBLIC_URL`; host tokens get `403`. `/`, `/list/`, assets: a person's session; without one a page (`/`, `/list`, anything ending in `/` or `.html`) redirects to `/auth/login?return=<path>`, anything else is `401`.
- A page or `/auth/*` request whose `Host` is not the `PUBLIC_URL` host is redirected to the same path on `PUBLIC_URL`; `/api/*`, `/hooks/claude` and `/healthz` answer on any name. `X-Forwarded-*` headers are never read.
- `BRIDGE_READ_TOKEN` (and its `?token=` cookie) is ignored, with a warning at start.
- Headers: `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` on every response, `Strict-Transport-Security: max-age=31536000` when `PUBLIC_URL` is `https://`. Everything that depends on the session is `Cache-Control: no-store`; the content-hashed UI assets are `private, max-age=31536000, immutable`. The CSP is unchanged.
- `GET /api/me`: `{"auth":"oidc","user":{"name","username","email"},"expires_at"}` (the absolute end), `{"auth":"host","host":"fyre"}`, or `{"auth":"none"}` when sign-in mode is off (behind `BRIDGE_READ_TOKEN` if that is set).

### Sign-in on localhost

`scripts/dev-oidc.mjs` is the tests' OpenID provider as a program: one user, approved without a login form. Build first.

    npm run build
    node scripts/dev-oidc.mjs --port 9400 --username joe --hub http://localhost:8700

It prints the settings for the hub, e.g.:

    PORT=8700 DATA_DIR=/tmp/bridge-signin PUBLIC_URL=http://localhost:8700 \
      OIDC_ISSUER=http://127.0.0.1:9400/application/o/bridge/ OIDC_CLIENT_ID=bridge-dev \
      OIDC_CLIENT_SECRET=dev-only-client-secret-not-for-production OIDC_ALLOWED_USERS=joe npm start

Open `http://localhost:8700/` (use `localhost`, not `127.0.0.1`, so the cookie host matches `PUBLIC_URL`). The cookies are `Secure` with the `__Host-` prefix even on plain http. Browsers treat `http://localhost` as a secure context: checked with headless Chrome 158 (sign-in, `/api/me`, the event stream and sign-out all work on `http://localhost:8712`) and with curl 8.5. Firefox and Safari were not checked. Opening the hub as `http://127.0.0.1:…` while `PUBLIC_URL` says `localhost` just redirects to `localhost`.

## Endpoints

- `POST /hooks/claude` intake. Headers `X-Bridge-Host` (required), `X-Bridge-Label` (optional `project/role`). Always an empty body: `200`, `400` (bad host/body), `401` (bad token), `413` (over 1 MB). `hook_event_name: "BridgePing"` (from `bridge_hooks.py status`, no `session_id`) only records the host as heard from.
- `GET /healthz`, `GET /api/sessions`, `GET /api/waiting`, `GET /api/hosts`.
- `GET /api/events` (SSE): `event: state` on connect and on every change (carries `hosts`); `event: timeline` (one timeline item per new transition); `event: registry` (data `{"loaded_at":…}`, sent when the registry changes, followed at once by a fresh `state`).
- `GET /api/registry`: `{source, loaded_at, error, workspaces, projects}` (no paths). `source` is `file`, `github` or `null`.
- `GET /api/timeline?limit=50&before=<id>`: `{"items":[…]}`, newest first. `limit` is 1 to 200; `before` is an exclusive transition id for paging. Anything else is `400` with an empty body.
- `POST /api/sessions/<id>/dismiss` with `X-Bridge-Action: dismiss`: ends a stuck session by hand (`end_reason` `dismissed`). Same auth as the read endpoints (in sign-in mode: a person only, see above). The page's **dismiss** button uses it.
- `GET /api/me`: who is asking (see Sign-in).
- `POST /hooks/claude` answers `403` (empty body) when a host token is used with another host's `X-Bridge-Host`.

### Pages

- `/` serves the Bridge screen from `ui/dist` (the build of `ui/`). Files under its `assets/` folder are content-hashed and sent with `Cache-Control: public, max-age=31536000, immutable`; `index.html` and everything else with `no-cache`. If `ui/dist/index.html` does not exist (a checkout that has not built the UI), `/` redirects (302) to `/list/`. The check is made per request, so building the UI needs no restart.
- `/list/` serves the Phase 0 page from `public/`. `/list` redirects to `/list/`. The page's own files are relative and its API calls are root-relative (`/api/...`), so it works unchanged under `/list/`.
- Both folders are protected against path traversal. The Content-Security-Policy is `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; ...`; nothing is fetched from outside.
- With `BRIDGE_READ_TOKEN` set, `/`, `/list/`, the UI assets and every `/api/` read endpoint need the token (a `?token=` on a page sets the cookie and redirects to the clean URL).

### Registry and sessions

Sessions resolve to a project when they are serialised (never stored), so editing the registry re-homes existing sessions: by the project part of the label equalling a project `id`, else by the longest `paths` entry that is a whole-segment prefix of the `cwd` (and whose `host` is absent or equal; `/` and `\` both separate; drive-letter or backslash paths ignore case). Every session gains `project_id`, `project_name`, `workspace_id`, `workspace_name`, `colour` and `slot` (`null`, and the Phase 0 `project` as `project_name`, when unregistered), and `need_options` (the option labels of an `AskUserQuestion`, at most 4 of at most 60 characters, else `[]`; stored with the other `need_*` fields). `docs/PHASE1.md` section 1 has the file format.

### Timeline

Each status change of a session, including its creation, is stored in the `transitions` table (`started`, `working`, `asked`, `finished`, `ended`, `dismissed`; see `docs/PHASE1.md` section 2) and pruned with events after 14 days. A change of need within the same status is not a transition. Items resolve their project when read, from the session if it still exists (else `project_name` is empty).

Hosts: every accepted event (and every `BridgePing`) updates that host's `last_seen` in the `hosts` table, kept across restarts. The page shows each host's last-heard age, so a host whose hooks stopped working stands out.

Session rows carry three additive fields beyond the contract: `need_kind`, `need_tool` and `need_agent`. They record what the session is blocked on (`need_agent` is the `agent_id` that raised the need, empty for the main agent) and drive the page headlines.

Clearing rule: while a session is `needs_permission` or `needs_input`, unrelated activity does not clear it. `UserPromptSubmit` moves to working, `Stop` to done, `SessionEnd` to ended. `PostToolUse`, `PostToolUseFailure` and `PermissionDenied` move to working only when the event's agent context equals `need_agent` and (`need_tool` is empty or equals the event's `tool_name`); otherwise only `last_event_at` changes. `SubagentStart`/`SubagentStop` only adjust the counter. A new permission request or question replaces the need (status_since kept if the status is unchanged).

## Run locally

    npm ci
    npm run build
    PORT=8700 DATA_DIR=/tmp/bridge-data npm start

To see the Bridge screen, build the UI too (`cd ui && npm ci && npm run build`); until then `/` redirects to `/list/`.

## Tests

    npm test

Builds, then runs the `node:test` suites (`dist/*.test.js`): state machine, intake, auth, persistence, SSE, registry parsing and resolution, the registry loader (file and GitHub, with an injected `fetch` and timers: no network), transitions and the timeline API, static serving of both roots, the read token on every page, and sign-in (`signin.test.ts`, against the in-process provider in `src/oidc-provider.ts` on 127.0.0.1: the happy path, each provider misbehaviour, the allow-list, `return=` sanitising, state reuse, session expiry and pruning, SSE closing, every row of the route table, host tokens, fail-closed settings, discovery down at start and timeouts, JWKS rotation, and secrets absent from logs and error bodies). The UI has its own tests (`cd ui && npm test`).

## Demo

With the hub running:

    npm run demo -- http://localhost:8700 [token]

Posts nine sessions across fyre, pyra and feng: 2 blocking (one an `AskUserQuestion` with three options), 3 your turn (one idle), 3 working (one with subagents), 1 ended; the steps are sent oldest first and spread over the last hour, so the timeline gets 37 transitions. Start the hub with `BRIDGE_ALLOW_BACKDATE=1` to get varied ages and that spread (blocking 12 and 4 min, your turn 31 min idle and 2 min); without it every age and transition is about now. The summary lines count only `demo-` sessions. Re-running is harmless.

To see projects, workspaces, colours and slots, start the hub with the demo registry (`scripts/demo-registry.yaml`: 3 workspaces, 8 projects):

    DATA_DIR=/tmp/bridge-demo BRIDGE_ALLOW_BACKDATE=1 REGISTRY_FILE=scripts/demo-registry.yaml npm start
    npm run demo -- http://localhost:8700

In the demo, `demo-unlabelled` resolves by path alone (a Windows path in another case), `demo-addon-ui` by label alone, and `demo-unregistered` not at all; the others match both. `sparks-audio` has no sessions, so the map draws it dim. Edit the registry file while the hub runs (the hub checks every 10 s) and sessions move.

## Docker

    docker build -t bridge-hub .
    docker run --rm -p 8700:8700 -v bridge-data:/data -e BRIDGE_TOKEN=... bridge-hub

The build context is `hub/`. The build stage compiles the hub and builds `ui/` (`npm ci` in each); the runtime stage holds `dist/`, `public/`, `ui/dist/` and the production dependency (`npm ci --omit=dev`). Add `-e REGISTRY_REPO=joevaughan/bridge-registry -e REGISTRY_TOKEN=...` for the registry.
