# Bridge hub

The collector for the Bridge (see `../docs/CONTRACT.md`, section 1, and `../docs/PHASE1.md`). It receives Claude Code hook events from every host, keeps one row per session in SQLite, resolves sessions to projects from a registry, records a timeline of status changes, and serves the Bridge screen (`ui/`), the plain Phase 0 page and a small JSON/SSE API. Node 26, TypeScript, `node:http`, `node:sqlite`, and one runtime dependency.

**Runtime dependency: `yaml`** (`^2`, the current major). The registry is a YAML file, and Node has no built-in YAML parser; a hand-written one for a file that is edited by people and rejected whole on any error would be the larger risk. `yaml` is a single package with no dependencies of its own. It is the only entry in `dependencies`; the Docker image installs it with `npm ci --omit=dev`.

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

With neither `REGISTRY_FILE` nor `REGISTRY_REPO` there is no registry and every session is unregistered. A registry that fails validation, or a failed fetch, keeps the last good registry and reports the error in `GET /api/registry`.

## Endpoints

- `POST /hooks/claude` intake. Headers `X-Bridge-Host` (required), `X-Bridge-Label` (optional `project/role`). Always an empty body: `200`, `400` (bad host/body), `401` (bad token), `413` (over 1 MB). `hook_event_name: "BridgePing"` (from `bridge_hooks.py status`, no `session_id`) only records the host as heard from.
- `GET /healthz`, `GET /api/sessions`, `GET /api/waiting`, `GET /api/hosts`.
- `GET /api/events` (SSE): `event: state` on connect and on every change (carries `hosts`); `event: timeline` (one timeline item per new transition); `event: registry` (data `{"loaded_at":…}`, sent when the registry changes, followed at once by a fresh `state`).
- `GET /api/registry`: `{source, loaded_at, error, workspaces, projects}` (no paths). `source` is `file`, `github` or `null`.
- `GET /api/timeline?limit=50&before=<id>`: `{"items":[…]}`, newest first. `limit` is 1 to 200; `before` is an exclusive transition id for paging. Anything else is `400` with an empty body.
- `POST /api/sessions/<id>/dismiss` with `X-Bridge-Action: dismiss`: ends a stuck session by hand (`end_reason` `dismissed`). Same auth as the read endpoints. The page's **dismiss** button uses it.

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

Builds, then runs the `node:test` suites (`dist/*.test.js`): state machine, intake, auth, persistence, SSE, registry parsing and resolution, the registry loader (file and GitHub, with an injected `fetch` and timers: no network), transitions and the timeline API, static serving of both roots, and the read token on every page. The UI has its own tests (`cd ui && npm test`).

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
