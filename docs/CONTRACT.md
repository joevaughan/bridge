# The Bridge — Phase 0 contract

Phase 0 goal: **no Claude Code session waits unnoticed.** Every session on
fyre (Windows), pyra (Debian) and feng (macOS) reports its lifecycle to one
small service on fawkes; one page and one tray badge show who is waiting.

This file is the single source of truth for the three parts built in parallel:
`hub/` (the collector), `hooks/` (per-host installers) and the agent-shell
patch. If a part needs something not written here, it adds a note to
`docs/OPEN-QUESTIONS.md` rather than inventing a new interface.

## 1. Hub ("collector", the seed of the Phase 1 hub)

- Node 26+, TypeScript, as few dependencies as practical. SQLite via `node:sqlite`.
- Listens on `PORT` (default **8700**). Data directory `DATA_DIR` (default `/data`).
- One container, no Docker socket, no SSH keys.

### 1.1 Intake

`POST /hooks/claude` — body is the Claude Code hook input JSON, unchanged.

| Header | Required | Meaning |
| --- | --- | --- |
| `Authorization: Bearer <token>` | yes when env `BRIDGE_TOKEN` is set | shared intake token |
| `X-Bridge-Host` | yes | short host name: `fyre`, `pyra`, `feng`, … |
| `X-Bridge-Label` | no | `project/role` for this session; may be empty or absent |

Response rules (these protect the sessions, do not relax them):

- Always answer as fast as possible, **`200` with an empty body**. Claude Code
  treats an empty 2xx as a no-op. Never return a JSON body: a JSON body is
  parsed as a hook decision and could allow, deny or block something.
- Bad or missing token: `401`, empty body. Missing `X-Bridge-Host` or a body
  that is not a JSON object with `session_id` and `hook_event_name`: `400`,
  empty body. (Non-2xx is a non-blocking error for Claude Code.)
- Unknown `hook_event_name`: store the event, change no state, `200`.
- `hook_event_name: "BridgePing"` (sent by `bridge_hooks.py status`; no
  `session_id` needed): record the host as heard from, create no session and
  no event row, `200`. Every other accepted event also records its host.
- Body limit 1 MB (`413`, empty body, beyond it). Store at most 16 KB of the raw JSON per event (truncate).

### 1.2 Hook input fields used

Common to all events: `session_id`, `transcript_path`, `cwd`,
`permission_mode` (not on every event), `hook_event_name`, and when inside a
subagent `agent_id`, `agent_type`.

The installers register all of these as command hooks (section 2), so a
session appears on the hub as soon as it starts.

Events handled by the hub (all registered by the installers):

| Event | Extra fields used |
| --- | --- |
| `SessionStart` | `source` (startup, resume, clear, compact, fork), `model`, `session_title` |
| `UserPromptSubmit` | `prompt`, `session_title` |
| `PreToolUse` (matcher `AskUserQuestion\|ExitPlanMode` only) | `tool_name`, `tool_input` |
| `PermissionRequest` | `tool_name`, `tool_input`, `mcp_server` |
| `PostToolUse`, `PostToolUseFailure` | `tool_name` |
| `PermissionDenied` | `tool_name` |
| `Notification` | `notification_type`, `message`, `title` |
| `Stop` | `last_assistant_message`, `background_tasks` |
| `SubagentStart`, `SubagentStop` | `agent_id`, `agent_type` |
| `SessionEnd` | `reason` (clear, resume, logout, prompt_input_exit, other) |

`Notification.notification_type` values seen in the docs: `permission_prompt`
(fires ~6 s after a permission prompt appears), `idle_prompt` (fires ~60 s
after Claude finished and nobody typed), `elicitation_dialog`,
`elicitation_url_dialog`, `agent_needs_input`, `agent_completed`,
`auth_success`, `auth_storage_failure`, `elicitation_complete`,
`elicitation_response`, `quota_auto_resume_*`, `plugin_notification`.

### 1.3 Session model

One row per `session_id`:

```
id, host, label, project, role, cwd, title, model, permission_mode,
status, status_since, detail, last_prompt, idle (bool), subagents (int >= 0),
need_kind, need_tool, need_agent,
started_at, last_event_at, ended_at, end_reason
```

- `need_kind` is `permission`, `question`, `plan`, `notification` or empty;
  `need_tool` is the tool that raised the need; `need_agent` is the
  `agent_id` that raised it (empty for the main agent). All three are set on
  entering a `needs_*` status and cleared on leaving it.

- `label` = `X-Bridge-Label` if non-empty (latest non-empty wins).
- `project` = part of `label` before the first `/` (a label with no `/` is
  the project), else the last path segment of `cwd` (handle both `/` and `\`
  separators).
- `role` = part of `label` after the first `/`, else empty.
- All timestamps ISO 8601 UTC. Text excerpts: `detail` <= 280 chars,
  `last_prompt` <= 140 chars, single line, trimmed, with an ellipsis if cut.

Status values and what moves a session into them:

| Status | Lane | Entered on |
| --- | --- | --- |
| `ready` | — | `SessionStart` (any source) when the session is new or was `ended` |
| `working` | Working | `UserPromptSubmit`; `PostToolUse`; `PostToolUseFailure`; `PermissionDenied` |
| `needs_permission` | **Needs you** (blocking) | `PermissionRequest`; `Notification` `permission_prompt` |
| `needs_input` | **Needs you** (blocking) | `PreToolUse` for `AskUserQuestion` or `ExitPlanMode`; `Notification` `elicitation_dialog`, `elicitation_url_dialog`, `agent_needs_input` |
| `done` | Your turn | `Stop` |
| `ended` | Recently ended | `SessionEnd` |

Rules:

- A session never seen before is created on its first event, whatever the event.
- `SessionStart` on a session that is `working`, `needs_*` or `done` (e.g.
  source `compact`) updates `model`/`title` but does not change status.
- `detail` on entry: `needs_permission` → `<tool_name>: <summary>` where the
  summary is `tool_input.command` for Bash, `tool_input.file_path` for
  Edit/Write/Read-style tools, else compact JSON of `tool_input`;
  `Notification permission_prompt` keeps an existing `needs_permission`
  detail and otherwise uses `message`. `needs_input` → the first question's
  text for `AskUserQuestion` (`tool_input.questions[0].question`), `Plan
  ready for approval` for `ExitPlanMode`, else the notification `message`.
  `done` → excerpt of `last_assistant_message`.
- `Notification idle_prompt` sets `idle = true` when status is `done`; any
  move to `working` clears `idle`.
- `SubagentStart` increments `subagents`, `SubagentStop` decrements (floor 0).
  Neither changes the status, in any status. (Until 18 December 2026 they
  moved a session to `working`. Claude Code also sends them for short helpers
  of its own after a turn has finished, about a second after `Stop` and again
  after about three minutes of quiet, so every finished session went back to
  Working and lost its `detail`. Work after a finished turn shows as a
  `UserPromptSubmit`, which is also how a background agent's result arrives,
  or as a tool event.) Known limit: whether those helpers send a
  `SubagentStart` to match their `SubagentStop` is not measured, so the
  counter can be one low while a real background agent runs.
  Events carrying `agent_id` (i.e. fired inside a subagent) still apply to
  the parent session's row.
- `Stop` while `subagents > 0` or with a non-empty `background_tasks` still
  moves to `done`; put `background work still running` at the end of `detail`.
- **A blocking status is never cleared by unrelated activity.** While a
  session is `needs_permission` or `needs_input`: `UserPromptSubmit`, `Stop`
  and `SessionEnd` always apply; `PostToolUse`, `PostToolUseFailure` and
  `PermissionDenied` move it to `working` only when they come from the same
  agent context as `need_agent` and, if `need_tool` is known, name the same
  tool; `SubagentStart`/`SubagentStop` only adjust the counter. Known limit:
  no hook fires when a permission is approved in the terminal, so the card
  clears when the approved tool finishes, not when it starts.
- A `Notification` that maps to a `needs_*` status keeps the detail of a
  session already in that status.
- `status_since` changes only when `status` changes.
- A session with no event for 12 h that is not `ended` is reported with
  `stale: true` and leaves the waiting counts. Ended sessions drop out of
  `/api/sessions` after 30 minutes. Events older than 14 days are pruned.

### 1.4 Read API (JSON)

- `GET /healthz` → `{"ok":true}`.
- `GET /api/sessions` → `{"sessions":[Session…]}` — everything not dropped.
- `GET /api/waiting` →
  `{"blocking":N,"yourTurn":M,"sessions":[Session…]}` — sessions whose status
  is `needs_permission`, `needs_input` or `done`, not stale, blocking first,
  then oldest `status_since` first.
- `GET /api/events` — Server-Sent Events. On connect and on every state
  change send `event: state` with data
  `{"blocking":N,"yourTurn":M,"working":K,"sessions":[Session…]}` (all
  sessions as in `/api/sessions`), plus `"hosts":[HostSeen…]`. Comment
  heartbeat every 20 s.
- `GET /api/hosts` → `{"hosts":[{"host","last_seen","last_kind"}…]}`, sorted
  by host. `last_kind` is `event` or `ping`. Kept across restarts.
- `GET /` — the waiting page (static files from `hub/public`).
- `POST /api/sessions/<id>/dismiss` with header `X-Bridge-Action: dismiss` —
  ends a session by hand (a card left behind when its terminal was closed
  without `SessionEnd`): status `ended`, `end_reason` `dismissed`, and a
  `BridgeDismiss` row in the event log. Same auth as the read endpoints; the
  header is required so that another site cannot trigger it from a browser
  (403 without it). `{"ok":true,"changed":true}`, or `changed:false` if the
  session had already ended; 404 for an unknown session. A later hook event
  from the session revives it as after any `SessionEnd`. The page offers it as
  a two-click **dismiss** button on every card and open row.

Read endpoints are open on the LAN in Phase 0. If env `BRIDGE_READ_TOKEN` is
set they require it, as `Authorization: Bearer`, or once as `?token=` which
sets an HttpOnly cookie for the page.

### 1.5 The page

Single static page, vanilla JS, no build step, **no external requests**
(no CDN, no web fonts). It follows the approved mock-up's look:

- Colours: ground `#0A0F1E`, panel `#0E1528`, card `#131B36`, line `#222C52`,
  text `#E6EAF5`, secondary `#B4BEDB`, muted `#8E9ABF`; "needs you" amber
  `#FBBF24` with text `#FDE68A` on `#2A2110`, amber border `#5B4A16`;
  ok green `#34D399`. Type: `'Space Grotesk', 'Inter', system-ui` for
  headings, `Inter, system-ui` body, `'JetBrains Mono', ui-monospace` for
  metadata (use local fonts if present; never fetch).
- Header: amber ring mark + "Bridge", counts, per-host dots (a host is
  green if it was heard from in the last 15 minutes, else grey with how long
  ago it was last heard, or "never"), from the hub's `hosts` list.
- Lanes in this order: **Needs you** (large cards: `project · role · host`,
  a pill with `blocking · 12 min` that ticks live, headline = what it needs,
  detail, and a copyable hint such as `tmux attach -t <label>` when a label
  exists and the host is not fyre); **Your turn** (finished sessions, same
  card, calmer border, idle ones marked); **Working** (compact rows);
  **Recently ended** (compact, muted).
- Live via SSE with automatic reconnect; a visible "disconnected" state.
- `document.title` shows the blocking count, e.g. `(2) Bridge`.
- Empty state: "All clear. Nothing is waiting on you." in green.
- Real `<button>`s, keyboard focus visible, text contrast >= 4.5:1.

## 2. Hooks (per host)

Installed in the **user** settings file, `~/.claude/settings.json`
(`C:\Users\<user>\.claude\settings.json` on Windows), merged without touching
anything else in the file.

The hooks are **command hooks** (`type: "command"`), not HTTP hooks: Claude
Code refuses `type: "http"` hooks whose host resolves to a private (LAN)
address, which fawkes is. Each hook runs `bridge_post.py`, which POSTs the
hook's stdin JSON to `/hooks/claude` with the headers of section 1.1.

Constraints taken from the Claude Code hooks reference:

- Exec form: `command` (the Python executable) plus `args`, no shell.
- **Default command hook timeout is 600 s.** Every Bridge hook sets a short
  `timeout`. A failure or timeout is non-blocking. The script prints nothing
  (stdout on `UserPromptSubmit` and `SessionStart` would reach Claude's
  context) and always exits 0.
- Hooks are synchronous: `async: true` hooks are independent background
  processes whose events could reach the hub out of order.
- `SessionEnd` hooks share a 1.5 s budget unless a hook sets a longer
  `timeout`.
- The installer copies `bridge_post.py` to `~/.claude/bridge/` and the hooks
  run that copy with an upgrade-proof Python (`py -3` on Windows,
  `/usr/bin/python3` elsewhere). Failures go to `~/.claude/bridge/post.log`.

Requirement: with the hub unreachable (fawkes powered off), a session must
not be slowed by more than ~1 s per hook and must never be blocked.

Per-session label: the environment variable `BRIDGE_LABEL` (`project/role`),
set by the `bridge-session` helper before it starts `claude`, inherited by the
hook process and sent as `X-Bridge-Label`.

## 3. agent-shell (fyre, and any machine the shell runs on)

Profile key `bridge`: `{ "url": "http://fawkes.8ty20.net:8700", "enabled": true, "token": null }`.
When enabled, the shell follows `GET <url>/api/events` and:

- shows the waiting state on the tray icon and tooltip, and in the tray menu
  (an item that opens the page);
- raises one desktop notification when a session **newly** becomes blocking
  (not on every update, not for sessions already blocking when the shell
  starts — those get a single summary notification);
- never lets a hub outage affect the rest of the shell.

## 4. Deployment conventions (fawkes)

- Stacks live in the GitHub repo `joevaughan/portainer-stacks`, one compose
  file per stack at `fawkes/<name>.yml`, git-synced by Arcane (deploy mode).
- Host data lives under `/home/joev/sites/<name>/…`.
- Own images are published as `ghcr.io/joevaughan/<image>:<tag>`.
- fawkes ports already taken: 53, 80, 443, 1337, 3080, 3443, 3552, 8000.
- Hub address for clients: `http://fawkes.8ty20.net:8700`.

## 5. Node policy

**Node 26 LTS, at the latest security release, everywhere the Bridge runs Node.**
As of 9 December 2026 that is **26.15.0**.

| Where Node runs | How the version is set | How it stays current |
| --- | --- | --- |
| Hub image (fawkes) | `FROM node:26-slim` in `hub/Dockerfile` | The image workflow rebuilds daily with a fresh base; Arcane auto-updates the container |
| CI | `actions/setup-node` with `node-version: 26` and `check-latest: true` | Resolved at every run |
| Host agents (Phase 1: fyre, pyra, feng) | The host's own Node 26 | The agent reports its Node version to the hub on connect; the hub shows it per host and flags any host below the floor |

Rules:

- **The floor** is `engines.node` in `hub/package.json` (and in every later
  package), enforced by `engine-strict=true` in `.npmrc`: `npm ci` refuses an
  older Node, in CI, in the Docker build and on a host. Raise the floor to the
  new release whenever Node publishes a security release for 26.x.
- **The daily check** in the image workflow fails while the published image
  is behind the newest 26.x. That means the `node:26-slim` base has not caught
  up with a release yet; the job passes by itself once it has.
- **agent-shell is the exception.** It runs on the Node that Electron embeds,
  which follows Electron's releases, not this policy. Keeping it patched means
  keeping Electron current. The system Node on fyre is only used to build it.
- The hooks use Python, not Node, so Phase 0 runs no Node on fyre, pyra or feng.
