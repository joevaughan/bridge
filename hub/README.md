# Bridge hub

The collector for the Bridge (see `../docs/CONTRACT.md`, section 1, and `../docs/PHASE1.md`). It receives Claude Code hook events from every host, keeps one row per session in SQLite, resolves sessions to projects from a registry, records a timeline of status changes, and serves the Bridge screen (`ui/`), the plain Phase 0 page and a small JSON/SSE API. Node 26, TypeScript, `node:http`, `node:sqlite`, and two runtime dependencies.

**Runtime dependency: `yaml`** (`^2`, the current major). The registry is a YAML file, and Node has no built-in YAML parser; a hand-written one for a file that is edited by people and rejected whole on any error would be the larger risk. `yaml` is a single package with no dependencies of its own.

**Runtime dependency: `openid-client`** (`^6.9.1`; it brings `oauth4webapi` and `jose`, by the same author, and nothing else: three packages in all). Sign-in (increment 1.2) needs discovery, the authorization-code exchange with PKCE, and ID-token validation (signature against the issuer's JWKS, `iss`, `aud`, `exp`, `nonce`); the contract asks for a maintained library rather than hand-rolled JWT checks. `openid-client` is the most used OpenID Connect relying-party library for Node, is OpenID-certified, is actively maintained, uses only web APIs (`fetch`, WebCrypto) and has no native code. It is ESM-only; the hub compiles to CommonJS and loads it with a plain `require` (Node 26 loads ES modules from `require`), checked in the compiled `dist/` and with a production-only install. Two settings matter and are tested: `enableNonRepudiationChecks` (without it the library does not check the ID token's signature when it comes straight from the token endpoint over TLS; the contract asks for the check) and `allowInsecureRequests` (only for an `http://localhost` or `http://127.0.0.1` issuer, i.e. `scripts/dev-oidc.mjs`). JWKS rotation is the library's: the key set is cached for 5 minutes and fetched again when a token names an unknown key and the cached set is at least a minute old. The smaller alternative, `oauth4webapi` alone, would need more of our own glue for the same checks.

**Runtime dependency: `ws`** (`^8.23.3`; no dependencies of its own, no install scripts, no native code; the optional `bufferutil`/`utf-8-validate` add-ons are not installed). Increment 1.3 needs two WebSocket endpoints (the host agents and the browser terminals); Node has a WebSocket *client* built in but no server. `ws` is the standard Node WebSocket server, used here in `noServer` mode so the hub authenticates every handshake itself before the upgrade completes. 8.23.3 was published on 2026-12-16; its diff against 8.23.2 was read before adopting it (client-side handshake and extension-negotiation hardening, `Allow`/`Upgrade` headers on two server error answers; nothing new is required, fetched or run). `@types/ws` is a dev dependency.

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

## Host agents and terminals (increment 1.3)

With no agent connected nothing changes: sessions, `/api/hosts` and the SSE `state` carry no new fields until an agent has said hello (since the hub started). `docs/PHASE1.md` sections 11.6 and 12 are the contract; the code is `src/live.ts` (agents, terminals, transcripts, audit) and `src/wire.ts` (every frame's shape).

- **WebSockets.** Only `Upgrade: websocket` requests reach the upgrade handler (any other `Upgrade`, e.g. `h2c`, is served as a plain request, as before). Two paths are upgraded; any other path is answered `404` and the socket destroyed. Every check is made before the handshake completes; a refusal is a plain HTTP answer with a short JSON body.
  - `GET /agent`, subprotocol `bridge-agent.v1` (required, `400` without): `Authorization: Bearer <host token>` from `BRIDGE_HOST_TOKENS` and `X-Bridge-Host` equal to its host (ignoring case). No token or an unknown one: `401`; the shared `BRIDGE_TOKEN`, a host mismatch, or any `Origin` header (browsers): `403`. Served in every mode on any host name; with sign-in mode off the agent is told `features` false. One connection per host: a new one replaces the old (closed with `4001`; its terminals end with reason `agent_replaced`). `hello` must come first, within 10 s, and name the token's host. Frames over 512 KB close the socket (`1009`). A malformed frame is ignored and counted (logged with its count, never its content); the 20th closes the connection (`1008`). Ping every 20 s; 60 s without a frame or pong drops the socket.
  - `GET /api/terminal`, subprotocol `bridge-term.v1`: sign-in mode on (else `403 {"error":"sign_in_required"}`; `503` when failing closed), `Origin` exactly `PUBLIC_URL` (a missing `Origin` is refused, `403`), and a person's session cookie (none or expired: `401`; a host token: `403`). Frames over 64 KB close the socket.
- **Sessions** gain `terminal` (`{"host","tmux"}` or `null`) and `transcript` (bool), recomputed whenever an inventory changes or an agent connects or goes, and pushed on the SSE `state`. `terminal` needs sign-in mode, the host's agent connected with the `terminals` cap, and a link: a tmux session named exactly like the session's label, else exactly one Claude process with the session's `cwd` sitting in a tmux pane. `transcript` needs sign-in mode and the agent connected with the `transcripts` cap.
- `GET /api/hosts`: hosts whose agent has said hello since the hub started gain `agent` (`connected`, `since` = when it connected or went, `version`, `node`, `tmux`, `claude`, `caps`), then `node_ok`). 1.4 (`docs/PHASE1.md` section 16): `runtime` (`{name, version}`), `system_node` and `terminal_kind` appear only when the agent's hello carried them. `node_ok` compares `system_node` (or, when that is absent or null, `node`) with `NODE_FLOOR` (`26.15.0`, `src/live.ts`); versions are read leniently (leading `v`, missing parts as 0, anything after the numbers such as `-nightly` ignored); it is absent when the version is missing or unreadable. Unknown hello keys are ignored; a 1.4 field with the wrong shape makes the hello malformed. A host that only ever ran the agent and never sent a hook event is not listed (it is in `/api/inventory`).
- `GET /api/inventory` (a person only; `403` for host tokens and with sign-in mode off): `{"hosts":[{"host","at","tmux","claude"}]}`, the latest inventory of each **connected** agent, rebuilt with only the fields of section 11.6 (missing optional fields are `null`).
- `GET /api/sessions/<id>/transcript?after=<i>&limit=<n>` or `?before=<i>&limit=<n>` (a person only): relayed to the host's agent, `limit` 1..200 (default 100), `after` and `before` non-negative integers, at most one of them (`before` is sent to the agent only when given: the page ending before that line; neither gives the newest items). `200 {"found","items","next"}` plus `more` and `first` when the agent sends them (type-checked, else the reply is malformed and ignored); `404` unknown session; `400` bad parameters or a session id the agent's path rule would refuse; `403 {"error":"sign_in_required"}` with sign-in mode off, `{"error":"not_allowed"}` without the `transcripts` cap; `503 {"error":"agent_offline"}` (also when the agent goes while asked) or `{"error":"busy"}` (8 requests in flight); `504 {"error":"agent_timeout"}` after 10 s. Agent errors map `not_found` → 404, `not_allowed` → 403, `bad_request` → 400, others → 502. Never cached, never stored; one log line per read (`transcript: <user> read <host> <session id>`).
- **Terminals.** One socket is one terminal. The browser sends `open` within 10 s (by `session_id`, or by `host`+`tmux` for a name in the host's latest inventory), the agent must answer within 10 s. The hub keeps the mode: it opens in watch, asks the agent for keys on `{"t":"keys","on":true}` and reports `mode: keys` only once the agent confirmed (the host may refuse: the browser then gets `mode: watch`; a host without the `keys` cap is refused without asking). `input` is dropped unless in keys mode, and keys fall back to watch after 5 minutes without input. A keys report the hub did not ask for is answered with `term.mode watch`. The agent's `term.size` (the real pane changed size) is remembered per terminal and forwarded as `{"t":"size","cols","rows"}` when both are within 2..500 (otherwise dropped, not counted as malformed). Limits: 8 terminals per person (by `sub`), 4 per host, `cols`/`rows` 2..500, `input` at most 4096 bytes decoded. Any malformed or out-of-limit browser frame closes that terminal (`error` `bad_request`, close code `1008`). A terminal ends, on both sides and without leaving an entry, when the browser socket closes, the agent socket closes or is replaced, the sign-in session is signed out or expires (checked with the event streams, at least once a minute), the agent sends `term.exit`/`term.close`, the browser cannot keep up (8 MB unsent: `exit` `too_slow`), or the hub shuts down (`exit` `hub_shutdown`; `close()` waits at most 1 s for sockets, then drops them).
- **Audit.** Table `terminal_log` (`ts, username, host, tmux, term, action, detail`; `open` with `<cols>x<rows>`, `keys_on`, `keys_off` with `released`/`idle`/`agent`, `close` with the reason), one log line each, kept 90 days. `GET /api/terminal-log?limit=<n>` (a person only; 1..500, default 50), newest first. Terminal data and transcript text are never logged or stored.
- **CSP**: unchanged. It already has `connect-src 'self'`, which in CSP Level 3 covers same-origin `ws:`/`wss:`; this was **not** checked in a browser here.

### A fake agent on localhost

`scripts/fake-agent.mjs` is the tests' fake agent (`src/fake-agent.ts`) as a program: no tmux, nothing on the machine is read or run. Build first, start the hub with the host in `BRIDGE_HOST_TOKENS` (and sign-in mode, see above, for terminals and transcripts), then:

    BRIDGE_AGENT_TOKEN=<pyra's token> node scripts/fake-agent.mjs --hub http://localhost:8700 --host pyra \
      --tmux demo,other --session <a Bridge session id> --tick-ms 1000

Each `--tmux` name becomes a tmux session with a Claude process in it (name it like a session's label to get the Terminal button). Its terminals show a one-line snapshot, print `tick <n>` every `--tick-ms`, and echo input in keys mode; `--refuse-keys` plays a host whose own switch says no. `--session` ids get a short canned transcript. It reconnects when the hub restarts.

## Decisions (increment 2.1)

`docs/PHASE2.md` sections 3.2 and 4 are the contract; the code is `src/decide.ts`. Nothing changes until a host's decide hook posts a request: the `request` field appears on a session only while one is shown.

- **The hook's side** (served on any host name): `POST /hooks/decide`, `GET /hooks/decide/<id>`, `POST /hooks/decide/<id>/gone`. A host token of its own (`401` without one, `403` for the shared `BRIDGE_TOKEN` or a mismatched `X-Bridge-Host`). An id is seen only by the host that made it: another host's id answers exactly like an unknown one (`404 {"error":"not_found"}`). With sign-in mode off (or failing closed) all three answer `200 {"state":"off"}` after the token check, and nothing is stored. The body (section 3.2) is refused with `413` as soon as it passes 256 KB (from `Content-Length` or while reading) and with `400` unless every field has its type and size: `v` 1; `agent_id`/`agent_type` present (string or null); `tool_input` an object; at most 8 `suggestions`, each exactly `{kind: "rule"|"directory", text}` (1..2000 characters); `can_always` false when there are none; for `AskUserQuestion`, `tool_input.questions` with unique question texts. Unknown top-level keys are ignored.
- **The long-poll.** `POST /hooks/decide` creates the pending request and answers at once with `{"state":"pending","id"}` (so the hook can say `…/gone` from the start); the hook then polls `GET …/<id>`, each held up to 50 s and answered `{"state":"pending","id"}` if nothing happened. A newer poll replaces a held one. A decision answers the held poll at once (`{"state":"decided","id","decision":{"behavior","always","answers","message"}}`), or the next poll when none is held. It is handed over exactly once; later polls get `{"state":"gone","id","reason":"delivered"}`. A dropped connection is not the end: only 20 s with no poll in flight and none arriving is (`gone: hook_gone`). Other ends: `superseded` (a new request for the same host, session and agent context, or beyond 4 per session / 64 per host), `answered_elsewhere` and `session_ended` (the reporting hook's events below, or the hook's `/gone`), `hub_shutdown`. No time-out ever decides anything.
- **Events that end a pending request**, matched on host, session and agent context (`agent_id`, empty for the main agent, as `need_agent` in `state.ts`): `PostToolUse`/`PostToolUseFailure` for the same tool, `PermissionDenied`, `Stop`, `SubagentStop`. `SessionEnd` ends every request of the session. `UserPromptSubmit` ends none: a message can be queued and submitted while a dialog is still open. A delivered request shows as `delivered` until the next event of its session (same agent context, or session-wide) or 30 s.
- **Sessions gain `request`** (section 4's shape) for a signed-in person only: `/api/sessions`, `/api/waiting` and the SSE `state` of a person's stream. A host token never sees it (including agent-shell's event stream). A request shows only on a session of the host whose token made it; when a session has several (one per agent context), the oldest pending one is shown.
- `POST /api/requests/<id>/decision`: a person's session cookie (`401`; host token `403`), `X-Bridge-Action: decide` and `Origin` exactly `PUBLIC_URL` (a missing `Origin` is refused, unlike dismiss), body at most 16 KB. The decision `{"behavior","always","answers","message"}` (absent keys count as null; unknown keys, wrong types and anything the request does not allow are `400 {"error":"bad_decision","reason"}`; nothing is repaired). `200 {"ok":true,"state":"delivered"|"waiting"}`; `404` unknown; `409 {"error":"already_decided"}` for any second decision (even identical, even concurrent); `410 {"error":"gone","reason"}` when it ended first. With sign-in mode off: `403 {"error":"sign_in_required"}`.
- **Audit**: table `decision_log` (`ts, username, host, session_id, agent_id, tool, summary, behavior, always_rule, outcome`), outcome `delivered` or `not_delivered` (a decision stored but the request ended before a poll took it, or a decision posted after it ended: `410`). `GET /api/decision-log?limit=<n>` (a person only; 1..500, default 50), newest first, kept 90 days. One log line per decision with the same fields except the summary. The **summary** is at most 500 characters: for `AskUserQuestion` the question texts only (never the answers); otherwise the command (`Bash`), the path, URL or pattern, else the input as JSON. **It can therefore hold part of a command, and whatever that command contains.** Deny messages, answers and the rest of the tool input are never stored or logged by the decide path. (The reporting hook's raw events, stored for 14 days since Phase 0, do carry the `PermissionRequest` event's full `tool_input`.)
- Pending requests live in memory only; a hub restart forgets them (the hook's next poll gets `404`). Ended and delivered requests are remembered for 10 minutes so late polls and decisions get `gone`/`409`/`410`.

### A fake decide hook on localhost

`scripts/fake-decide.mjs` is the tests' fake hook (`src/fake-decide.ts`) as a program. Build first, start the hub in sign-in mode with the host in `BRIDGE_HOST_TOKENS`, then:

    BRIDGE_HOOK_TOKEN=<pyra's token> node scripts/fake-decide.mjs --hub http://localhost:8700 --host pyra --label demo

It reports `SessionStart` and the `PermissionRequest` event (as the reporting hook would, so the card exists; `--no-report` skips that), posts a Bash request with one "always" rule (`--no-always` for none, `--command` to change it, `--agent-id` for a subagent's request, `--question` for an `AskUserQuestion`), long-polls, and prints to stdout exactly what the real hook would print to Claude Code (`--session-rules off` plays a host without session rules). Ctrl-C tells the hub it is gone.

## Agents ask and report (increment 2.2)

`docs/PHASE2.md` section 9 is the contract; the code is `src/tools.ts`. Nothing changes until a host's MCP server posts: `ask` and `report` appear on a session only when there is one.

- **The server's side** (served on any host name; the same rules as `/hooks/decide`: a host token of its own, matching `X-Bridge-Host`, ids seen only by their host with the same `404 {"error":"not_found"}` as an unknown one, `200 {"state":"off"}` outside sign-in mode after the token check, `413` past 64 KB while reading, `400 {"error":"bad_request"}` for anything over the limits of 8.2 and 8.3: never cut).
  - `POST /hooks/report` `{"v":1,"session_id","label","cwd","tool_use_id","kind","title","summary","artifacts","next"}` (`artifacts` and `next` optional) → `{"ok":true,"id"}`; `429 {"error":"rate_limited"}` past 30 an hour per (host, session).
  - `POST /hooks/ask` `{…identity, "id":<uuid>,"question","context","options"}` → `{"state":"pending","id"}` at once. The same id again from the same host answers its current state: `{"state":"pending","id"}`, `{"state":"answered","id","answer":{"text","option"}}` or `{"state":"gone","id","reason"}`. The same id from another host is `404`.
  - `GET /hooks/ask/<id>` held up to 50 s: `{"state":"pending"}` | `{"state":"answered","answer":{"text","option"}}` | `{"state":"gone","reason"}`. An answered question keeps answering with its answer; the first hand-over marks it delivered.
  - `POST /hooks/ask/<id>/gone` → `{"state":"gone","id","reason":"cancelled"}` (or `{"state":"answered","id"}` if it was answered first).
- **A question ends** (`gone`) only by the session's `SessionEnd` (`session_ended`), the server's `/gone` (`cancelled`), or 90 s with no poll in flight and none arriving (`server_gone`). A dropped connection is not the end. Questions are stored (table `asks`): a pending one survives a hub restart and gets a fresh 90 s from start-up; a held poll is told `{"state":"pending"}` when the hub stops.
- **Agent**: joined on `tool_use_id` with the reporting hook's `PreToolUse` event (same host and session), whichever arrives first (a late event is joined for 60 s). No match: the main agent (`agent: null`).
- **Sessions** gain, for a signed-in person only, `ask` (`{"id","question","context","options","agent","since"}`, the oldest pending question of that session) and `report` (`{"id","kind","title","at","unread"}`, its latest report). A session with a pending question or an unread `blocked` report (until read, or until a `UserPromptSubmit` in that session, which leaves it unread) counts as **needing you**: it is in `blocking`, listed first in `/api/waiting`, and carries the text-free `"needs_you": true`, for every reader. A **host token** also sees its `status` as `needs_input` (agent-shell counts by status); its `detail` stays what Phase 1 shows, and no `ask`, `report` or other agent text reaches it. Persons see the real hook status. Questions and reports show only on sessions of the host that made them. A pending question that no session shows (no session id, or no session of its host with that id yet) is still counted in `blocking`; it attaches to the session when that turns up.
- `GET /api/asks` (a person only; not in the contract): `{"asks":[…],"undelivered":[…]}`. `asks`: every pending question, oldest first, with `host`, `session_id`, `label` and `cwd`, including questions with no session. `undelivered` (newest first, at most 50): answers whose question went away before its server took them, `{"id","host","session_id","label","question","answer":{"text","option"},"answered_by","answered_at","reason"}`. An answer given while no poll is held waits 90 s (a fresh 90 s after a restart) for the server's next poll; if none comes the question ends `gone: server_gone`, the answer stays stored and undelivered.
- `POST /api/asks/<id>/answer` (a person's cookie, `X-Bridge-Action: answer`, `Origin` exactly `PUBLIC_URL`, at most 16 KB): `{"option":<index>|null,"text":<string>|null}`, absent keys null, unknown keys refused, an empty `text` counts as none, at least one of the two, `option` an index of the question's options, `text` at most 4000. `200 {"ok":true,"state":"delivered"|"waiting"}`; `400 {"error":"bad_answer"}`; `404`; `409 {"error":"already_answered"}` (one answer per question, also when concurrent); `410 {"error":"gone","reason"}`.
- `GET /api/reports?limit=&before=<report id>&session_id=&kind=` (a person only; limit 1..200, default 50): `{"items":[{"id","host","session_id","label","cwd","agent","kind","title","summary","artifacts","next","at","unread"}]}`, newest first. `POST /api/reports/<id>/read` → `{"ok":true,"changed"}` and `POST /api/reports/read-all` → `{"ok":true,"count"}` (cookie, `X-Bridge-Action: read`, `Origin` exactly `PUBLIC_URL`).
- SSE: `event: report` `{"id","session_id","host","kind","title","at"}` to persons' streams only.
- Reports and questions (with their text: decided) are kept 30 days (`ASK_REPORT_RETAIN_MS`), pruned at start and hourly. Log lines carry ids, kinds and outcomes, never text.

### A fake MCP server on localhost

`scripts/fake-bridge-mcp.mjs` makes the MCP server's calls to the hub (it is `src/fake-mcp.ts`, the tests' client; it does not speak MCP). Build first, start the hub in sign-in mode with the host in `BRIDGE_HOST_TOKENS`, then:

    BRIDGE_HOOK_TOKEN=<pyra's token> node scripts/fake-bridge-mcp.mjs --report blocked
    BRIDGE_HOOK_TOKEN=<pyra's token> node scripts/fake-bridge-mcp.mjs --ask

`--report <done|review|blocked|progress>` posts one made-up report; `--ask` posts a question with two options, long-polls, and prints the result text the model would get. By default it first starts a session with a `SessionStart` event (`--session <id>` to reuse one, `--no-session` for a question with no session, `--no-start` to skip the event). Ctrl-C tells the hub the question is gone.

## Start and steer sessions (increment 2.3)

`docs/PHASE2.md` sections 14 to 16 are the contract; the code is `src/steer.ts` (and the op relay in `src/live.ts`). Nothing changes for a host whose agent does not advertise the `launch` or `steer` cap.

- **Where the screen finds it** (a signed-in person only; never for a host token):
  - `/api/hosts` and the SSE `state`'s `hosts[]`: a host whose connected agent has either cap gains, beside `agent`, `"can":{"launch":bool,"steer":bool}` and, with `launch`, `"launch":{"modes","default_mode","roots"}` (from its hello; modes limited to the ring `default`, `acceptEdits`, `plan`, `auto`).
  - `/api/sessions`, `/api/waiting` and the SSE `state`'s `sessions[]`: `"steer":true` when the host can steer and the hub holds the session's pane.
- **The pane** comes only from the reporting hook (section 15): `tmux_pane` (`%N`) and `tmux_socket` (an absolute path of at most 255 characters, else none) of the latest event, kept in table `session_panes`, cleared by `SessionEnd`. A request never names a pane or socket.
- **Every route** needs a person's session (`401`; host tokens `403`), `Origin` exactly `PUBLIC_URL` (missing refused) on POSTs, the action header, and sign-in mode (`403 {"error":"sign_in_required"}` otherwise). A host whose agent is not connected: `409 {"error":"host_offline"}`; without the cap: `403 {"error":"not_allowed"}`. The agent has 20 s to answer (`504 {"error":"timeout"}`).
- **Text rules** (prompts at launch and later), checked by the hub before relaying and again by the agent: at most 8000 characters; line ends become `\n`; no other control character (no ESC, no tab): `bad_text`; 2 to 8000 characters after trimming: `bad_text`; first character `!` or `/` after leading whitespace, zero-width characters and BOM: `refused_prefix`. The hub's own refusals are `400`.
- `POST /api/launches` (`X-Bridge-Action: launch`) `{"host","cwd","mode","project","role","prompt"}` (the last three may be absent or null; other keys refused): `cwd` absolute for the host's platform (`bad_cwd`), `mode` in the ring and in the host's `launch.modes` (`bad_mode`), `project` a registry id (`bad_project`), `role` `[a-z0-9][a-z0-9-]{0,39}` and only with a project (`bad_role`). Label `project/role`, `project`, or empty. The hub makes the launch id (uuid), records it, relays `session.launch`, and answers `201 {"launch":{"id","host","cwd","mode","label","state":"starting","session_id"}}`; an agent refusal is `400 {"error":<code>}` (`403` for `not_allowed`). It then follows the agent's `launch` frames (`needs_trust`, `running`, `declined`, `failed` with `code`) for launches of that host only; `declined` and `failed` are final. A launch still `starting` or `needs_trust` whose host is gone for 2 minutes becomes `unknown`. The session's first hook event links it (and makes a `starting`/`needs_trust`/`unknown` launch `running`).
- `POST /api/launches/<id>/trust` (`trust`) `{"trust":bool}`: only in `needs_trust` (`409 {"error":"not_waiting","state"}`); relayed as `launch.trust`; `200 {"ok":true}`.
- `GET /api/launches`: the last 50, `{"launches":[{"id","host","cwd","mode","label","project","session_id","tmux","state","code","by","at","updated_at","prompt_length","linked"}]}`. SSE `event: launch` `{"id","host","state","cwd","code"?}` to persons.
- `POST /api/sessions/<id>/prompt` `{"text","clear"?}`, `/interrupt` (empty body or `{}`), `/end` `{"force"?}`, `/mode` `{"mode"}` (`X-Bridge-Action: steer`; other keys refused): `404` unknown session; `409 {"error":"not_steerable"}` without a pane; `409 {"error":"busy"}` while another request for that session is in flight; `400 bad_mode` (not in the ring, or not in the host's hello `steer.modes` when it sends one). Relayed with the hub's pane and socket: `200 {"ok":true,"outcome":"sent"|"queued"|"interrupted"|"no_effect"|"ended"}` or (mode) `{"ok":true,"mode"}`; refusals `409 {"error":<the agent's code>}` plus only `stops` (`work_running`), `mode` (`mode_not_set`) and `state` (`dialog_open`, one of the pane states).
- After `interrupted` the session's status is `interrupted` (detail "Interrupted from the Bridge"): counted as your turn, never blocking or working. A host token (agent-shell) sees it as `done`. The next hook event replaces it. After a mode change (or `mode_not_set`) the session's `permission_mode` is the mode the agent read, until the next event.
- `GET /api/hosts/<host>/folders`: `{"host","projects":[{"id","name","cwd"}],"recent":[{"cwd","last_seen"}]}`: registry project folders for that host (or for any host), then the folders of that host's sessions in the last 30 days (newest first, at most 30). `GET /api/hosts/<host>/dirs?path=` relays `fs.dirs` (needs the `launch` cap): `{"path","dirs","truncated"}`, names only (no slashes, at most 255 each, at most 500), anything else is a malformed answer.
- Tables `launches` and `steer_log` (`GET /api/steer-log?limit=`, a person only) keep who, when, host, session, action, outcome and the prompt's length, **never its text**, for 30 days; log lines likewise.

### The fake agent for 2.3

`scripts/fake-agent.mjs --launch --steer [--roots /home/joe] [--default-mode acceptEdits] [--launch-behavior run|trust|fail|silent] [--launch-fail-code …] [--launch-delay-ms …] [--op-delay-ms …] [--mode-stuck] [--steer-session <session id>:<pane>]` answers the 2.3 ops as the agent would (its refusals included); a launched session reports its `SessionStart` with its pane, so its card can be steered. Change what a pane pretends to show on stdin: `pane %7 working`, `pane %7 idle plan`, `pane %7 idle default some typed text`, `pane %7 permission`.

## Run locally

    npm ci
    npm run build
    PORT=8700 DATA_DIR=/tmp/bridge-data npm start

To see the Bridge screen, build the UI too (`cd ui && npm ci && npm run build`); until then `/` redirects to `/list/`.

## Tests

    npm test

Builds, then runs the `node:test` suites (`dist/*.test.js`): state machine, intake, auth, persistence, SSE, registry parsing and resolution, the registry loader (file and GitHub, with an injected `fetch` and timers: no network), transitions and the timeline API, static serving of both roots, the read token on every page, and sign-in (`signin.test.ts`, against the in-process provider in `src/oidc-provider.ts` on 127.0.0.1: the happy path, each provider misbehaviour, the allow-list, `return=` sanitising, state reuse, session expiry and pruning, SSE closing, every row of the route table, host tokens, fail-closed settings, discovery down at start and timeouts, JWKS rotation, and secrets absent from logs and error bodies), and the host agents and terminals (`live.test.ts`, with the fake agent of `src/fake-agent.ts` and the fake browser in `src/testkit.ts`: who may connect on both sockets, sign-in mode off, the inventory merge, the hub keeping the mode, the keys fall-back, limits, malformed frames, the audit, clean-up on every kind of end, agent replacement, the open and transcript time-outs, and terminal and transcript text absent from logs and the database files), and decisions (`decide.test.ts`, with the fake hook of `src/fake-decide.ts`: the hook endpoints' auth and id scoping, sign-in mode off, body validation and the 256 KB limit while reading, the long-poll and its time-outs, who sees a request, the decision API's checks and concurrency, every ending rule and limit, the audit, and secrets absent from logs and the database files), and the agents' tools (`tools.test.ts`, with `src/fake-mcp.ts`: the limits, auth and id scoping, sign-in mode off, who sees text and who only the count, the long-poll, answers and their concurrency, the ending rules, a restart with a question pending, agent attribution in both orders, reports with their filters, read state and rate limit, retention, and text absent from logs), and launching and steering (`steer.test.ts`: the text rules, nothing changing without the caps, who sees `can`/`launch`/`steer`, every route's checks, launches with trust, decline, failure, foreign frames and a vanished host, each steering op in a state that succeeds and one that refuses, busy, time-outs, folders and dirs, and prompt text absent from logs and the database). The UI has its own tests (`cd ui && npm test`).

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
