# Phase 2: Answers

Done when: **an answer given in the Bridge resumes work on another host.**

Phase 1 made the Bridge a window. Phase 2 lets it act: approve a tool request,
answer an agent's question, and later start and steer sessions. This file is
the contract. It grows one increment at a time, as `PHASE1.md` did.

## Decisions (Joe, 16 December 2026)

| Question | Decision |
| --- | --- |
| What is built first | Approving and answering on cards (increment 2.1) |
| What one click on a card may grant | That one request, **or** "always for that session" |
| Where the Bridge may start a session | Any folder on the host (increment 2.3) |
| How it is built | Split: contract, hub, screen and hook code written off-host; **proven on a real host (pyra) before merge** |

## Increments

| | What | Done when |
| --- | --- | --- |
| 2.1 | Approve, deny and answer on cards | A permission request or a question raised by a session on one host is answered on the Bridge from another machine, and the session carries on |
| 2.2 | Agents ask and report (`ask`, `report` as a Bridge tool) | An agent's question arrives as a card with its context, and the answer returns to it |
| 2.3 | Start and steer sessions from the Bridge; project manifests | A session started from the screen on another host delivers its first ask |

## Safety rules for all of Phase 2

These bind every increment. They exist because from here on the hub can
change what happens on a host.

1. **A person decides, one decision at a time.** Every decision is made by a
   signed-in person with a deliberate click. Host tokens can never decide.
   Nothing is decided by default, by time-out or by a rule on the hub.
2. **The host has the last word.** Each host opts in to each power separately
   (decisions, session-long rules, launching), in a file on that host. The
   hub cannot turn a power on. With the power off, that host behaves exactly
   as in Phase 1.
3. **The terminal always still works.** If the hub is down, slow or wrong,
   the request can be answered at the terminal as today. A Bridge failure
   never blocks or decides a request ("fail to the terminal").
4. **What you approve is what runs.** The card shows the request as the
   session made it. The hub cannot alter a tool's input. The only thing the
   hub may add to an approval is the answer to a question the agent asked.
5. **"Always for that session" means exactly that.** The rule lives in that
   session's memory and dies with it. It is never written to a settings
   file, it is never a change of permission mode, and it can only be a rule
   that Claude Code itself proposed for that request, shown on the button
   before it is clicked. The host checks this, not only the hub.
6. **Everything is recorded.** Who decided what, on which host and session,
   when, and whether a session-long rule was granted.

---

# Increment 2.1: approve and answer on cards

## 1. What Claude Code does (measured on pyra, 17 December 2026)

From its hooks reference and the spike in `docs/SPIKE-2.1.md` (Claude Code
2.1.351, one run per case):

- A `PermissionRequest` hook's input has `session_id`, `cwd`,
  `permission_mode`, `tool_name`, `tool_input`, optionally
  `permission_suggestions`, and for a subagent's request `agent_id` and
  `agent_type`. There is no `tool_use_id`.
- **The terminal's dialog is on screen within about a second and stays up
  while the hook is still running.** A waiting hook does not lock the
  terminal.
- **If the hook answers, the dialog closes by itself** and the session
  carries on (allow), or Claude is told the reason (deny).
- **If the person approves at the terminal, the hook is not told.** It keeps
  running. If the person denies at the terminal, the hook gets SIGTERM.
- **At its time-out the hook gets SIGTERM; the dialog stays and works.**
- `AskUserQuestion` raises `PermissionRequest` too (`permission_suggestions`
  is null). Allowing with `updatedInput` = the original input plus
  `"answers":{"<question text>":"<option label>"}` answers it, and the
  question stays visible at the terminal meanwhile. The `PreToolUse` route
  hides the question while the hook runs, so it is not used.
- `permission_suggestions` entries seen: `addRules` (for example
  `Bash(curl …)`), `addDirectories`, and `setMode` (`acceptEdits`), all with
  `"destination":"localSettings"`. Returning an `addRules` entry rewritten to
  `"destination":"session"` allowed the identical request afterwards with no
  dialog and wrote no settings file.
- A plain `echo` never prompts. With `defaultMode: auto` (pyra's setting)
  few requests prompt at all; those that do behave as above.

Not yet tried, and part of the proof before merge (section 6): answering a
question at the terminal while the hook waits; pressing Esc.

## 2. How a decision travels

```
Claude Code ──PermissionRequest──▶ decide hook (on the host, waits beside the dialog)
                                      │  HTTPS long-poll, the host's own token
                                      ▼
                                    hub ──▶ card on the screen ──▶ a person clicks
                                      │◀── decision (signed-in person)
decide hook ◀── decision ─────────────┘
   │ checks it against the host's own rules, prints the hook answer
   ▼
Claude Code closes its dialog and carries on
```

- The existing reporting hook is unchanged: it posts every event and returns
  at once.
- A second command hook, **the decide hook** (`bridge_decide.py`), is
  registered on `PermissionRequest` only when the host opted in. It sends the
  request to the hub and waits. It prints a decision only when a person made
  one. In every other case (hub unreachable or refusing, request gone,
  time-out, a signal, anything unexpected) it prints nothing and exits 0,
  which leaves the terminal dialog in charge.
- Because an approval at the terminal does not stop the hook, **the hub
  tells the hook when the request is over**: the reporting hook's later
  events for that session (section 4) end the pending request, and the
  decide hook's next poll says so.

## 3. The host's side (hooks)

### 3.1 Opting in

- `install.sh install … --decisions on --decide-url https://bridge.8ty20.net`
  (and `install.ps1 … -Decisions on -DecideUrl …`). Default off.
  `--session-rules on` separately allows "always for that session".
- Recorded in `~/.config/bridge/hooks.json` (mode 600; on Windows
  `%USERPROFILE%\.config\bridge\hooks.json`):

  ```json
  { "decisions": true, "session_rules": true,
    "decide_url": "https://bridge.8ty20.net", "decide_timeout_s": 43200 }
  ```

  The decide hook reads it on every run, so `"decisions": false` switches it
  off with no reinstall. Unknown keys and wrong types make the file invalid,
  and an invalid or missing file means off.
- `decide_url` must be `https://`, or `http://` for `localhost` / `127.0.0.1`
  only. Decisions never cross the network in the clear, unlike the reporting
  hook's events.
- The hook is registered with `"timeout": <decide_timeout_s>` (default 12
  hours, range 60 to 86400) and matcher `""`. `status` reports whether
  decisions and session rules are on, and `uninstall` removes the hook.
- The host name, token file and Python are the reporting hook's.

### 3.2 What the decide hook does

1. Reads its input. Not `PermissionRequest`, or decisions off, or no valid
   config: exit 0, no output.
2. `POST <decide_url>/hooks/decide` with the reporting hook's headers
   (`Authorization: Bearer`, `X-Bridge-Host`, `X-Bridge-Label`) and body:

   ```json
   { "v": 1, "session_id": "…", "cwd": "…", "permission_mode": "default",
     "agent_id": "…or null", "agent_type": "…or null",
     "tool_name": "Bash", "tool_input": { … },
     "suggestions": [ { "kind": "rule"|"directory", "text": "Bash(curl -s …)" } ],
     "can_always": true }
   ```

   - `tool_input` is sent for display only. Any string in it longer than 8000
     characters is cut to that length with `…[+N characters]` appended, and
     the body is refused locally if it still exceeds 256 KB (then: no
     decision).
   - `suggestions` lists, in order, only the entries of this request's
     `permission_suggestions` that the hook would be willing to apply
     (3.3), as display text. `can_always` is `session_rules` from the config
     and true only if that list is not empty.
3. Polls: each answer is JSON with a `state`:
   - `{"state":"pending","id":"<request id>"}`: call
     `GET <decide_url>/hooks/decide/<id>` (same headers) and repeat. **The
     `POST` is answered at once**, so the hook knows the id before it waits
     and can always say "gone" if it is stopped. The hub holds each `GET` up
     to 50 s; the hook's own HTTP time-out is 65 s.
   - `{"state":"decided","id":…,"decision":{…}}`: go to step 4.
   - `{"state":"gone","id":…,"reason":…}` or `{"state":"off"}`: exit 0, no output.
   - Any HTTP error, network error or malformed answer: for `POST`, exit 0 at
     once; for a poll, retry after 2 s up to 3 times in a row, then exit 0.
4. Validates the decision (3.3), prints the hook answer, exits 0.
5. On SIGTERM, SIGINT or SIGHUP (a denial at the terminal, or the time-out):
   tell the hub with `POST <decide_url>/hooks/decide/<id>/gone` (1 s
   time-out, errors ignored), then exit 0 with no output.

### 3.3 The host's rules for a decision

The hub's `decision` is
`{"behavior":"allow"|"deny","always":<index>|null,"answers":{…}|null,"message":<string>|null}`.
Whatever the hub sends, the hook only ever prints one of:

- **Deny:** `{"behavior":"deny","message":…}`. The message is at most 1000
  characters with control characters removed; absent or empty becomes
  "Denied from the Bridge."
- **Allow:** `{"behavior":"allow"}`.
- **Allow, always for this session:** only when `session_rules` is on and
  `always` is a valid index into the `suggestions` list the hook itself sent.
  The hook then adds `updatedPermissions` with exactly that one entry of its
  **own input's** `permission_suggestions`, with `"destination":"session"`.
  Only two kinds of entry are ever eligible: `addRules` with behaviour
  `allow`, and `addDirectories`. `setMode`, `replaceRules`, `removeRules`,
  `removeDirectories`, and any `deny` or `ask` rule are never eligible.
  An `always` the hook cannot honour makes the whole decision invalid.
- **An answer to `AskUserQuestion`:** only when `tool_name` is
  `AskUserQuestion`. `answers` must have exactly one entry per question,
  keyed by the question text. Each value is one option's label; or, for a
  `multiSelect` question, several labels joined with `", "`; or free text of
  at most 2000 characters, control characters removed (the person typed an
  answer of their own). The hook prints allow with `updatedInput` = its
  **own** `tool_input` plus `answers`. For any other tool `answers` must be
  null, and an `AskUserQuestion` allow without valid `answers` is invalid.
- `updatedInput` is never printed for any other tool. `interrupt` is never
  printed.
- An invalid decision is treated as no decision: no output, and the reason
  goes to the log.

The decide hook logs one line per request to `decide.log` beside the script
(time, tool name, outcome: `bridge-allowed`, `bridge-allowed-always`,
`bridge-answered`, `bridge-denied`, `gone: <reason>`, `no-decision: <why>`,
`refused: <why>`). It never logs tool input, answers, messages or the token.

## 4. The hub

All of this exists only in sign-in mode. Otherwise `/hooks/decide` answers
`{"state":"off"}` and the decision API is `403`.

- `POST /hooks/decide` and `GET /hooks/decide/<id>`: a host token of its own
  (the shared token is refused) with a matching `X-Bridge-Host`. Served on
  any host name. Body at most 256 KB, validated field by field; `v` must be 1.
  The `POST` creates a **pending request** `{id, host, session_id,
  agent_id, tool_name, tool_input, suggestions, can_always, since}` and
  answers at once with `{"state":"pending","id":…}`. Each `GET` is held up to
  50 s. A `GET` for an id that belongs to another host is `404`.
- **One pending request per (host, session, agent).** A new one for the same
  three ends the old one (`gone: superseded`).
- **A pending request ends as `gone`** when: the reporting hook delivers a
  later event for that session and agent that shows it is over
  (`PostToolUse` or `PostToolUseFailure` for the same tool,
  `PermissionDenied`, `Stop`, `SubagentStop` for that agent, `SessionEnd`),
  reason `answered_elsewhere` or `session_ended`; the hook says so
  (`…/gone`), reason `answered_elsewhere`; no poll arrives for 20 s, reason
  `hook_gone`; or the hub shuts down.
  **A new prompt (`UserPromptSubmit`) does not end it:** Claude Code lets a
  message be typed and queued while a dialog is open, and the proof on pyra
  showed a card vanishing nine seconds before its dialog was answered.
- **A decision** is stored on the request and handed to the next poll (or
  the one being held). Once handed over the request is `delivered` and is
  dropped when the session's next event arrives, or after 30 s.
  A decision made for a request that ended before it could be handed over is
  not delivered; the person is told (section 5) and the audit row says
  `not_delivered`.
- Pending requests live in memory only: never in the database, and a hub
  restart forgets them (the hook's next poll gets `404` and gives up).
- **Sessions gain `"request"`** while one is pending, **for a signed-in
  person only** (never in what a host token reads, including the event
  stream that agent-shell follows):

  ```json
  { "id": "…", "tool": "Bash", "agent": {"id":"…","type":"…"} | null,
    "input": { … as received … }, "suggestions": [ {"index":0,"kind":"rule","text":"Bash(curl -s …)"} ],
    "can_always": true, "questions": [ … for AskUserQuestion … ] | null,
    "state": "pending" | "delivered", "since": "…" }
  ```

- `POST /api/requests/<id>/decision`: a person's session cookie,
  `X-Bridge-Action: decide`, and `Origin` equal to `PUBLIC_URL`. Body is the
  decision object of 3.3. The hub checks its shape (behaviour; `always` an
  index the hook offered and `can_always` true; `answers` only for
  `AskUserQuestion`, one per question; `message` only with deny, at most 1000
  characters). `200 {"ok":true,"state":"delivered"|"waiting"}`; `404`
  unknown; `409 {"error":"already_decided"}`; `410 {"error":"gone","reason":…}`
  when it ended first; `403` for host tokens and when sign-in mode is off.
- **Audit:** table `decision_log` (ts, username, host, session id, agent id,
  tool, input summary of at most 500 characters, behaviour, always-rule text
  or null, outcome `delivered`|`not_delivered`). For `AskUserQuestion` the
  summary is the question texts, and the answers are **not** stored.
  `GET /api/decision-log?limit=<n>` for a person. One log line per decision,
  with the same fields except the input summary.
- Limits: 4 pending requests per session, 64 per host; beyond that the
  oldest ends as `gone: superseded`.

## 5. The screen

- A card whose session has a `request` shows it in place of the plain
  "needs permission" text:
  - the tool and what it wants to do (for `Bash`: the command in full, in
    mono, scrollable, never clipped silently; for file tools: the path and a
    short preview; otherwise the input as indented JSON), and "from a
    subagent (`<type>`)" when `agent` is set;
  - **Allow** and **Deny**;
  - for each suggestion when `can_always`: **Always allow `<text>` for this
    session**, the rule or folder spelled out on the button;
  - Deny opens a one-line optional reason, then **Send denial**.
- A question (`questions` set) shows each question with its options as
  buttons (one click answers a single question with single choice; several
  questions or `multiSelect` use selection plus **Send answers**), and
  always a "type an answer" field per question.
- After a click the buttons are replaced by "Sent to `<host>`…" until the
  session moves on. `410` shows "Already answered at the terminal." `409`
  shows "Already decided." Any other failure shows the error and restores
  the buttons.
- The **Terminal** button stays on the card. Cards for sessions with no
  `request` (host not opted in, or the hook is not waiting) look as in
  Phase 1.
- Keyboard on the focused card: `A` then `A` allows, `D` then `D` denies
  (a single key press never decides). Nothing else decides from the
  keyboard.
- The amber "needs you" language is unchanged. The decision buttons must be
  unmistakable and hard to hit by accident: Allow is not the default-focused
  control when a card gains focus.

## 6. Delivery for 2.1

Two pull requests, because only one of them can be proven off-host:

1. **Hub and screen** (`hub/`): inert until a host opts in. Tests with a
   fake decide hook and a fake browser; the screen against the mock hub with
   screenshots. Merged and deployed first.
2. **Hooks** (`hooks/`): the decide hook, installer flags, tests against a
   fake hub. **Not merged until proven on pyra** from the branch, against the
   live hub, with real Claude Code:
   - allow from the card; deny with a reason (Claude quotes it);
   - always-for-session with an `addRules` suggestion: the identical request
     then runs with no dialog and no card, and no `settings*.json` changed;
   - a question answered from the card; a question answered **at the
     terminal** while the card is up (the card clears);
   - approved at the terminal first (the card clears within a few seconds,
     and the decide hook exits); denied at the terminal first; **Esc**;
   - the hub stopped mid-request (the dialog still works; the hook exits);
   - `"decisions": false` in `hooks.json` (no card buttons, nothing waits);
   - a subagent's request.
   The brief for that proof is written with the hooks pull request.

**2.1 is done (17 December 2026):** proven on pyra
(`docs/PROOF-2.1-pyra.md`) and, for what differs on Windows, on fyre
(`docs/PROOF-2.1-fyre.md`); on for all four hosts.

---

# Increment 2.2: agents ask and report

## Decisions (Joe, 17 December 2026)

| Question | Decision |
| --- | --- |
| An agent asks and Joe is not there | It waits for his answer |
| What agents report | Work finished; something to review; blocked or failed; progress on long jobs |
| Which sessions get the tools | All sessions on hosts that opt in |
| How long the hub keeps reports and questions | 30 days |

## 7. What Claude Code does (measured on pyra, 17 December 2026)

From its MCP reference and the spike in `docs/SPIKE-2.2.md` (Claude Code
2.1.351):

- A stdio MCP server runs as **one process per session**. Its environment has
  `CLAUDE_CODE_SESSION_ID`, equal to the hooks' `session_id`, and inherits
  the claude process's own variables (so `BRIDGE_LABEL` arrives too). A
  subagent's calls go to the same process.
- Every `tools/call` carries `_meta["claudecode/toolUseId"]`, equal to the
  hook events' `tool_use_id`. Only the hook events say which subagent
  (`agent_id`, `agent_type`).
- The server's `instructions` reach the model.
- First use of a tool prompts for permission unless it is allowed in advance.
- **A call that runs past two minutes moves to the background.** Claude gets
  a "still running, you'll be notified" result and ends its turn; the session
  stays usable; `PostToolUse` fires then, not at completion. **When the call
  finishes, the result arrives as a notification and Claude wakes and carries
  on by itself, with no key pressed.**
- A silent call is aborted by the idle time-out (30 minutes by default; the
  server is **not told**). A progress notification every 30 s kept a
  10-minute call alive.
- Esc on a foreground call, and a per-server `timeout`, send the server
  `notifications/cancelled`.

Not measured, and part of the proof before merge (section 11): a call still
waiting when its session ends or is resumed; stopping a backgrounded call;
a subagent's call at two minutes; a wait longer than half an hour.

## 8. The tools (`hooks/bridge_mcp.py`)

A stdio MCP server in Python (standard library only, as the hooks),
installed beside them. Server name **`bridge`**, so the tools are
`mcp__bridge__report` and `mcp__bridge__ask`.

### 8.1 Opting in

- `install.sh install … --tools on` (and `install.ps1 … -Tools on`). Default
  off. Needs `decide_url` (the same HTTPS address as decisions; `--decide-url`
  if not yet set). Recorded as `"tools": true` in `~/.config/bridge/hooks.json`.
- With tools on the installer:
  - copies `bridge_mcp.py` beside `bridge_post.py`;
  - registers the server at **user scope** through Claude Code's own command
    (`claude mcp add-json --scope user bridge '<json>'`), never by editing
    `~/.claude.json` itself. The entry is stdio, runs the same Python as the
    hooks with `--host`, `--token-file` and `--config`, and sets no `timeout`;
  - adds `mcp__bridge` to `permissions.allow` in `~/.claude/settings.json`,
    so the tools never raise a permission dialog.
  With tools off it removes all three (`claude mcp remove --scope user bridge`).
  `--dry-run` shows each step. `status` shows tools on or off and whether
  Claude Code lists the server. If `claude` is not on `PATH` the installer
  says so and changes nothing for tools.
- The server reads `hooks.json` at start. With `"tools": false` (or an
  invalid file) it still starts, but lists **no tools**, so switching off
  takes effect for new sessions without touching Claude Code's config.

### 8.2 `report`

Tell Joe something, without waiting. Returns at once.

| Argument | |
| --- | --- |
| `kind` | `"done"` (a piece of work is finished), `"review"` (something is ready for him to look at), `"blocked"` (cannot continue, or something failed), `"progress"` (a note on a long job) |
| `title` | One line, at most 120 characters |
| `summary` | What happened, in plain words; at most 2000 characters |
| `artifacts` | Optional, at most 20: `{"path": <absolute path on this host>, "what": <a few words>}` |
| `next` | Optional: what happens next, or what is needed from him; at most 500 characters |

Result text: `Reported to the Bridge.` or, on any failure, `The Bridge could
not be reached; the report was not recorded. Carry on.` A report never fails
the agent's work.

### 8.3 `ask`

Ask Joe a question and **wait for his answer**.

| Argument | |
| --- | --- |
| `question` | The question, at most 500 characters |
| `context` | What he needs to know to answer without opening the session: what you are doing, what you found, the options as you see them; at most 4000 characters |
| `options` | Optional, 2 to 6: `{"label": <short>, "description": <one line>}`. He can always type his own answer instead |

- The server posts the question and long-polls for the answer, sending an
  MCP progress notification every 25 s for as long as it waits (when the call
  carries a `progressToken`), so the idle time-out never ends a waiting call.
- Result text when answered: `Joe's answer (from the Bridge): <answer>`.
  When he chose an option the answer is its label, followed by anything he
  typed.
- The call goes to the background at two minutes like any other. The tool's
  description and the server's instructions tell the model: **after asking,
  stop and wait; do not carry on with work that depends on the answer; the
  answer arrives by itself.**
- On `notifications/cancelled`, or when its input closes (the session
  ended), the server tells the hub the question is gone and stops waiting.
- If the hub cannot be reached, or stops answering for 5 minutes: result
  `The Bridge could not be reached, so the question was not delivered. Ask in
  the conversation instead.` (and the hub is told the question is gone, best
  effort).

### 8.4 Instructions given to the model

The server's `instructions`, at most 900 characters, say: what the Bridge is
(Joe's screen for all his sessions; he may not be at this terminal); to
`report` when a piece of work is done, when something is ready for review,
and when blocked or failed, and on long jobs at real milestones only, never
more than about once in fifteen minutes; to write titles and summaries for
someone who has not read the session; to `ask` when a decision is needed to
continue and to put what he needs into `context`; after `ask`, to stop and
wait; and that quick either-or questions while he is plainly present can
still use the normal question dialog.

### 8.5 The host's rules

- HTTPS only (`decide_url` rules), the host's own token, no redirects,
  certificates verified, proxy variables ignored: as the decide hook.
- Arguments are checked and cut to the limits above before anything is sent.
- The answer is treated as text: at most 4000 characters, control characters
  removed, returned to the model only inside the fixed sentence above.
- The server never reads files, runs anything or returns anything but those
  fixed sentences. It logs one line per call to `mcp.log` beside the script
  (time, tool, outcome), never the text of a report, a question or an answer.

## 9. The hub

All of this exists only in sign-in mode. Otherwise the three endpoints
answer `{"state":"off"}` and the tools report "could not be reached".

- **Identity.** Each request carries `session_id` (from
  `CLAUDE_CODE_SESSION_ID`, or `null`), `label` (`BRIDGE_LABEL`, or `""`),
  `cwd` (`CLAUDE_PROJECT_DIR`, or the server's own), and `tool_use_id` (from
  `_meta`, or `null`). The hub attaches the report or question to that
  session of that host. The agent (`agent_id`, `agent_type`) is taken from
  the reporting hook's `PreToolUse` event with the same `tool_use_id`, when
  one has arrived (it normally arrives first); otherwise the main agent.
  With no `session_id`, it is attached to no session and shown under the host.
- `POST /hooks/report` (host token of its own, matching `X-Bridge-Host`):
  `{"v":1, identity…, "kind","title","summary","artifacts","next"}` →
  `{"ok":true,"id":…}`. Limits re-checked. At most 30 reports an hour per
  session; beyond that `429` and the tool says so.
- `POST /hooks/ask`: `{"v":1, identity…, "id":<uuid made by the server>,
  "question","context","options"}` → `{"state":"pending","id":…}` at once.
  Posting the same `id` again is harmless (same answer), which lets the
  server re-register after a hub restart.
  `GET /hooks/ask/<id>` is held up to 50 s →
  `{"state":"pending"}` | `{"state":"answered","answer":{"text":…,"option":<index>|null}}`
  | `{"state":"gone","reason":…}`. `POST /hooks/ask/<id>/gone`.
  An id is visible only to the host that created it.
- **A question ends as `gone`** when the server says so, when the session
  ends (`SessionEnd`), or when no poll arrives for 90 s (`server_gone`).
  Nothing else ends it: not `PostToolUse` (it fires at two minutes), not
  `Stop` (Claude ends its turn while it waits), not a new prompt.
- **Storage.** Reports and questions are kept in the database
  (`reports`, `asks`), with their text, for 30 days, then pruned. A pending
  question survives a hub restart. An answer is stored with the username,
  the time, and whether it was delivered.
- **Sessions** gain, for a signed-in person only (never for a host token):
  `"ask": {"id","question","context","options","agent","since"}` while one
  is pending, and `"report": {"id","kind","title","at","unread":bool}` for
  the latest report. A session with a pending question counts as **needing
  you**, whatever its hook status says.
- `POST /api/asks/<id>/answer`: a person's session, `X-Bridge-Action:
  answer`, `Origin` equal to `PUBLIC_URL`; body
  `{"option":<index>|null,"text":<string>|null}` with at least one of the
  two, text at most 4000 characters. `200`; `409` already answered; `410`
  gone; `403` for host tokens.
- `GET /api/reports?limit=<n>&before=<id>&session_id=<id>&kind=<kind>`
  (person only): newest first, full text. `POST /api/reports/<id>/read`
  (`X-Bridge-Action: read`) marks one read; `POST /api/reports/read-all`.
  A `blocked` report keeps its session in **needing you** until it is read
  or the session moves on (a new prompt).
- SSE: a `report` event `{id, session_id, host, kind, title, at}` to
  persons only, so the screen can show it arrive.
- Log lines carry ids, kinds and outcomes, never the text.

**As built** (where the hub goes beyond the text above):

- Every reader gets a text-free `"needs_you": true` on a session with a
  pending question or an unread `blocked` report not yet cleared by a new
  prompt. **A host token** also sees that session's `status` as
  `needs_input`, with the `detail` Phase 1 would show, because agent-shell
  0.1.10 counts waiting sessions by status. A person keeps the real hook
  status (normally `done` while a question waits) beside `ask`.
- `POST /hooks/ask` answers the current state, so a re-POST may return
  `{"state":"answered","id","answer"}` or `{"state":"gone","id","reason"}`.
  An answered question repeats its answer on every poll; the first
  hand-over marks it delivered. Reasons for `gone`: `session_ended`,
  `cancelled`, `server_gone`, `expired`.
- `GET /api/asks` (person only): `{"asks":[…pending, with or without a
  session…],"undelivered":[{"id","host","session_id","label","question",
  "answer","answered_by","answered_at","reason"}]}`. A question for a
  session the hub has not seen still counts as waiting, and attaches to the
  session when it appears. `undelivered` is an answer whose asking server
  went away before picking it up; the answer is kept.
- Answer: `200 {"ok":true,"state":"delivered"|"waiting"}`,
  `400 {"error":"bad_answer"}`, `409 {"error":"already_answered"}`,
  `410 {"error":"gone","reason"}`. Reports: `429 {"error":"rate_limited"}`;
  read `{"ok":true,"changed"}`; read-all `{"ok":true,"count"}`.
- Over-long fields are refused, not cut (the MCP server cuts, counting
  UTF-16 units as the hub does). Option `description` is at most 300 at the
  hub; the server cuts it to 200.
- The installer keeps a marker file so that turning tools off removes
  `mcp__bridge` from `permissions.allow` only if the installer added it.

## 10. The screen

- **A question** takes the card over as a permission request does: the
  question, the context below it (collapsed after a few lines, expandable),
  the options as buttons (label and description), and always a text box with
  **Send answer**. Choosing an option with text typed sends both. After
  sending: "Sent to `<host>`…" until the session moves on; `410` "No longer
  waiting for an answer."; `409` "Already answered." Never sent twice.
- **Reports on the card:** the latest report's kind and title under the
  card's headline, with an unread mark. `blocked` shows in the needs-you
  language; `review` gets a distinct "to review" chip; `done` and `progress`
  are quiet.
- **The reports panel:** the list under the map that the mock-up showed as
  "FYI". Newest first, each row: kind, project · role · host, title, time.
  A row opens the report in the drawer: summary, artifacts (path and what,
  with a copy button; opening them is Phase 3), next, and **Transcript** /
  **Terminal** for that session. Filter by kind. "Mark all read."
- The ribbon gains report marks (a small glyph per kind).
- Everything an agent wrote is untrusted text: shown as text, with the same
  visible tokens for control and direction-override characters as commands.
- The header's waiting count includes pending questions and unread
  `blocked` reports.

## 11. Delivery for 2.2

Two pull requests, as in 2.1.

1. **Hub and screen:** inert until a host turns tools on. Tests with a fake
   MCP server client and a fake browser; the screen against the mock hub.
2. **The MCP server and installer flags** (`hooks/`): tests against a fake
   hub, driving the server over real stdio. **Not merged until proven on
   pyra** from the branch with real Claude Code. The proof is short, and only
   covers what could not be measured off-host:
   - a `report` of each kind appears on the Bridge under the right session;
   - an `ask` answered within two minutes: Claude gets the answer and carries on;
   - an `ask` answered after five minutes: Claude wakes by itself and carries on;
   - an `ask` from a subagent;
   - the session closed while a question waits: the card clears;
   - the tools raise no permission dialog; `"tools": false` removes them from
     a new session.


**2.2 is done (17 December 2026):** proven on pyra
(`docs/PROOF-2.2-pyra.md`); tools on for all four hosts.

---

# Increment 2.3: start and steer sessions

## Decisions (Joe, 17 December 2026)

| Question | Decision |
| --- | --- |
| How a session started from the Bridge runs | Ordinary Claude Code in tmux, the same as one started by hand |
| Steering in the first cut | Send it a prompt; interrupt it; end it; change its permission mode |
| The launch form | Registry projects (folder filled in), plus any folder on the host |
| Permission mode at launch | Chosen on the form, preset to the host's default |

The contract is written after the spike in `docs/SPIKE-2.3.md`, which
measures what the keys the host agent would send do in every state of a
session (idle, working, a dialog open).
