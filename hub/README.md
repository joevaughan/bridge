# Bridge hub

The collector for the Bridge (see `../docs/CONTRACT.md`, section 1). It receives Claude Code hook events from every host, keeps one row per session in SQLite, and serves a static waiting page plus a small JSON/SSE API. Node 26, TypeScript, no runtime dependencies (`node:http`, `node:sqlite`).

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8700` | listen port |
| `DATA_DIR` | `/data` | directory for `bridge.db` (created if missing) |
| `BRIDGE_TOKEN` | unset | intake bearer token; when set, `POST /hooks/claude` requires it |
| `BRIDGE_ALLOW_BACKDATE` | unset | TEST ONLY. Set to `1` to let intake take the event time from an `X-Bridge-Time: <ISO 8601>` header (used by the demo). Never set it in the Dockerfile or compose |
| `BRIDGE_READ_TOKEN` | unset | when set, read endpoints and the page need it (`Authorization: Bearer`, or `?token=` once, which sets an HttpOnly cookie). `/healthz` stays open |

## Endpoints

- `POST /hooks/claude` intake. Headers `X-Bridge-Host` (required), `X-Bridge-Label` (optional `project/role`). Always an empty body: `200`, `400` (bad host/body), `401` (bad token), `413` (over 1 MB). `hook_event_name: "BridgePing"` (from `bridge_hooks.py status`, no `session_id`) only records the host as heard from.
- `GET /healthz`, `GET /api/sessions`, `GET /api/waiting`, `GET /api/hosts`, `GET /api/events` (SSE, `event: state`, which also carries `hosts`), `GET /` (page from `public/`).
- `POST /api/sessions/<id>/dismiss` with `X-Bridge-Action: dismiss`: ends a stuck session by hand (`end_reason` `dismissed`). Same auth as the read endpoints. The page's **dismiss** button uses it.

Hosts: every accepted event (and every `BridgePing`) updates that host's `last_seen` in the `hosts` table, kept across restarts. The page shows each host's last-heard age, so a host whose hooks stopped working stands out.

Session rows carry three additive fields beyond the contract: `need_kind`, `need_tool` and `need_agent`. They record what the session is blocked on (`need_agent` is the `agent_id` that raised the need, empty for the main agent) and drive the page headlines.

Clearing rule: while a session is `needs_permission` or `needs_input`, unrelated activity does not clear it. `UserPromptSubmit` moves to working, `Stop` to done, `SessionEnd` to ended. `PostToolUse`, `PostToolUseFailure` and `PermissionDenied` move to working only when the event's agent context equals `need_agent` and (`need_tool` is empty or equals the event's `tool_name`); otherwise only `last_event_at` changes. `SubagentStart`/`SubagentStop` only adjust the counter. A new permission request or question replaces the need (status_since kept if the status is unchanged).

## Run locally

    npm ci
    npm run build
    PORT=8700 DATA_DIR=/tmp/bridge-data npm start

## Tests

    npm test

Builds, then runs the `node:test` suites (`dist/*.test.js`): state machine, intake, auth, persistence, SSE.

## Demo

With the hub running:

    npm run demo -- http://localhost:8700 [token]

Posts seven sessions across fyre, pyra and feng: 2 blocking, 2 your turn (one idle), 2 working (one with subagents), 1 ended. Start the hub with `BRIDGE_ALLOW_BACKDATE=1` to get varied ages (blocking 12 and 4 min, your turn 31 min idle and 2 min); without it every age is about zero. The summary line counts only `demo-` sessions. Re-running is harmless.

## Docker

    docker build -t bridge-hub .
    docker run --rm -p 8700:8700 -v bridge-data:/data -e BRIDGE_TOKEN=... bridge-hub
