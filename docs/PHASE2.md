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
- `POST /api/reports/<id>/dismiss` (person only, `X-Bridge-Action: dismiss`,
  `Origin` equal to `PUBLIC_URL`; added 18 December 2026): the report is
  deleted, for everyone and for good. `200 {"ok":true}`; `404` when there is
  no such report (so a second dismiss is a 404); `403` for host tokens. The
  session's card falls back to its previous report, and a dismissed `blocked`
  report no longer keeps its session in needing you. Without a dismiss, a
  report leaves only by the 30-day retention.
- SSE: a `report` event `{id, session_id, host, kind, title, at}` to
  persons only, so the screen can show it arrive; a `report_gone` event
  `{id}` to persons only when one is dismissed, so every open page drops it.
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

## 12. What Claude Code does (measured on pyra, 17 December 2026)

From `docs/SPIKE-2.3.md` (Claude Code 2.1.351, tmux 3.5a). The design below
follows from these; each rule names the experiment.

- **Raw keys are not safe; a bracketed paste is.** With a permission dialog
  open, Enter alone approves the default "Yes" (B9) and a lone digit `1`-`4`
  is a live choice (B8). A bracketed paste goes to the input box, and the
  Enter after it only queues the text; the dialog stays unanswered (B10).
- **`!` at the start of a prompt runs a shell command with no permission
  dialog and no hook event** (B5). **`/` at the start is always a command**,
  with or without a leading space (B5, B6).
- A new folder shows a **trust dialog whose default is "No, exit"**; any
  Enter ends the session; no hook event fires until it is answered (A2, B12).
  A command-line first prompt runs by itself once trust is given.
- `--session-id <uuid>` fixes the session id; an id can never be reused (A3).
  `tmux new-session -e NAME=value` reaches the hooks (A4).
- **Esc produces no hook event** (C1, C2, C5). One Esc interrupts work, and
  denies an open dialog; two quick Escs on an idle session open Rewind (C3).
  Esc does not stop a background subagent (C6).
- `/exit` ends an idle session and its tmux session (`SessionEnd`,
  `prompt_input_exit`); with work running it raises a dialog first (D2).
  `tmux kill-session` also gives `SessionEnd` (`other`) and leaves nothing
  behind (D4).
- **The permission mode cannot be set by name in a running session** (E3).
  Shift+Tab steps a ring: manual → accept edits → plan → auto → manual (E1);
  `dontAsk` and bypass are outside it. No hook fires on a change; the next
  event's `permission_mode` is right (`default` = manual), and the pane's
  last line names the mode (E5). `bypassPermissions` asks for confirmation
  at start (A5).
- The pane text tells the states apart (B13); hooks alone cannot.
- **tmux matches `-t <name>` by prefix** when no session has that exact
  name. Every command must use exact targets (surprise 10).

## 13. Scope of 2.3

- Hosts with the tmux agent: **pyra, feng, fawkes**. fyre (agent-shell, no
  tmux) keeps what it has; the same operations through its own terminals are
  a later increment.
- A host takes part only when its own agent config says so (13.1). Nothing
  changes for a host that has not opted in.
- **Steering works on any Claude Code session in a tmux pane on such a
  host**, started from the Bridge or by hand, once the reporting hook has
  told the hub which pane it is in (section 15).
- Not in 2.3: slash commands from the Bridge (other than the agent's own
  `/exit`), `!` commands, resuming old sessions, moving a session between
  hosts.

### 13.1 Agent configuration (`bridge-agent` 0.3.0)

```json
{
  "allow": { "transcripts": true, "terminals": true, "keys": true,
             "launch": false, "steer": false },
  "launch": { "roots": ["/"], "modes": ["default", "acceptEdits", "plan", "auto"],
              "max": 8, "claude": "claude" },
  "steer":  { "modes": ["default", "acceptEdits", "plan", "auto"] }
}
```

- `allow.launch` and `allow.steer` default to **false**. With them off the
  agent does not advertise the caps and refuses the ops, whatever the hub
  asks.
- `launch.roots`: a launch folder's real path must be inside one of these.
  `launch.modes` / `steer.modes`: the only modes the Bridge may start or
  set. `bypassPermissions` and `dontAsk` are refused even if listed.
  `launch.max`: sessions started by the Bridge and still alive.
- `hello` gains caps `launch`, `steer` and
  `"launch":{"modes":[…],"default_mode":<from ~/.claude/settings.json permissions.defaultMode, or "default">,"roots":[…]}`.

## 14. The host agent's operations

All are `{"t":"req","id","op":…}` → `{"t":"res","id","ok":…}` on the existing
channel. Every tmux command uses exact targets: a pane id (`%N`), a session
id (`$N`), or `=name`. The agent never kills a tmux session it did not
create (it marks its own with the tmux user option `@bridge-launch`).

### 14.1 Reading the pane

`capture-pane -p -e` of the target pane, classified by the lines measured in
B13 and E5:

| State | Told by |
| --- | --- |
| `trust` | `Quick safety check: Is this a project you created or one you trust?` |
| `bypass` | `WARNING: Claude Code running in Bypass Permissions mode` |
| `permission` | `Do you want to proceed?` / `Do you want to … ?` with `❯ 1. Yes`-style options and the footer `esc to cancel` |
| `question` | `enter to select · esc to cancel` with a numbered list |
| `exit_dialog` | `Background work is running` |
| `overlay` | `esc to close`, the Rewind text, or any other `enter to …` / `esc to cancel` footer not listed above |
| `working` | the last line contains `esc to interrupt` |
| `idle` | an input line `❯ ` between two rules, the last line names a mode, none of the above (background work shown as `· 1 shell` etc. is still idle) |
| `unknown` | anything else, including a pane that is not Claude Code |

The mode is read from the last line (`manual mode on`, `accept edits on`,
`plan mode on`, `auto mode on`, `don't ask on`); null when a dialog covers it.
The input box is **empty** when the input line holds nothing, or only dimmed
text (Claude Code's own suggestion). The classifier is a pure function with
fixtures; real captures are added to the fixtures during the proof on pyra.
**`unknown` refuses everything.**

### 14.2 `session.launch`

`{"op":"session.launch","launch":<uuid>,"cwd","mode","label","prompt":<string or null>}`

1. Refuse unless: `allow.launch`; fewer than `launch.max` alive; `cwd` is
   absolute, exists, is a directory, real path inside a root; `mode` allowed;
   `label` matches `[a-z0-9][a-z0-9-]{0,39}(/[a-z0-9][a-z0-9-]{0,39})?` or is
   empty; `prompt` passes 14.3's text rules.
2. New session id (uuid). tmux session name `bridge-<first 8 of the launch id>`
   (refuse if `=name` exists). Start, with no shell:
   `tmux new-session -d -s <name> -x 200 -y 50 -c <cwd> -e BRIDGE_LABEL=<label> -e BRIDGE_LAUNCH=<launch> <claude> --permission-mode <mode> --session-id <uuid>`
   then set `@bridge-launch` on it. **The prompt is never put on the command
   line.** Reply `{"ok":true,"session_id","tmux":<name>,"pane"}` at once.
3. Then watch the pane (every 500 ms, up to 60 s) and send
   `{"t":"launch","launch","state"}` frames:
   - `trust` → `needs_trust` (with the folder). It waits, up to 10 minutes,
     for `{"op":"launch.trust","launch","trust":bool}`. Yes: re-read the
     pane; press Down until `❯` is on `Yes, I trust this folder` (at most
     twice), then Enter, then confirm the dialog has gone. No, or time out:
     kill the session (it is ours) → `declined`.
   - `idle` → if there is a prompt, send it by 14.3 → `running`.
   - the session ends, `bypass`, or 60 s of `unknown` → `failed` with a code
     (`exited`, `timeout`, `claude_not_found`), and the session is killed if
     still there.
4. Errors: `not_allowed`, `too_many`, `bad_cwd`, `outside_roots`,
   `bad_mode`, `bad_label`, `bad_text`, `tmux_failed`.

### 14.3 `session.prompt`

`{"op":"session.prompt","pane":"%N","socket":<path>,"text","clear":bool}`

Checks, in order; any failure changes nothing:

1. `allow.steer`. `socket` is the agent's own tmux server. The pane exists
   and the agent's own process inventory has a `claude` process in it
   (`not_claude` otherwise).
2. Text: 2 to 8,000 characters after trimming; line ends become `\n`; no
   other control characters, no ESC (`bad_text`). **First character `!` or
   `/` → `refused_prefix`.**
3. Pane state `idle` or `working` (`dialog_open` with the state's name,
   or `unknown_state`).
4. Input box empty, else `input_not_empty`; with `"clear":true` send Ctrl-U
   first and re-check.

Then: `load-buffer` the text from stdin into a uniquely named buffer;
`paste-buffer -p -d` into the pane; after 300 ms re-read: state unchanged and
the box no longer empty, else Ctrl-U and `state_changed`. Then Enter as its
own call; re-read: reply `{"ok":true,"outcome":"sent"|"queued"}`. One prompt
per pane at a time (`busy`).

### 14.4 `session.interrupt`

`{"op":"session.interrupt","pane","socket"}`. Check 1 of 14.3. State must be
`working` (`not_working`; a dialog → `dialog_open`: deny it on the card
instead). **One** Esc, never a second within 3 s for that pane. Re-read:
`{"ok":true,"outcome":"interrupted"|"no_effect"}`.

### 14.5 `session.end`

`{"op":"session.end","pane","socket","force":bool}`. Check 1 of 14.3.

- `idle`, box empty: paste `/exit`, Enter (the one slash command the agent
  itself sends). If the session goes: `ended`. If `exit_dialog` appears:
  without `force`, Esc and reply `{"ok":false,"error":{"code":"work_running","stops":[<the lines the dialog lists>]}}`;
  with `force`, confirm `❯` is on `1. Exit and stop tasks`, Enter.
- `working`: without `force` → `work_running`. With `force`: one Esc, wait
  for `idle`, then as above.
- A dialog or `unknown`: refuse, unless `force` and the tmux session carries
  `@bridge-launch`: then `kill-session` on its id.
- After 5 s, if it is still there and it is one the agent launched:
  `kill-session`. A session started by hand is never killed:
  `{"ok":false,"error":{"code":"still_running"}}`.

### 14.6 `session.mode`

`{"op":"session.mode","pane","socket","mode"}`. Check 1 of 14.3; `mode` in
`steer.modes`. State `idle` or `working`; current mode read from the pane
and in the ring (`mode_fixed` otherwise). One Shift+Tab at a time, re-reading
after each, at most three, stopping when the last line names the target.
Reply `{"ok":true,"mode":<what the pane now says>}`; if it is not the target,
`{"ok":false,"error":{"code":"mode_not_set","mode":<actual>}}`.

### 14.7 `fs.dirs`

`{"op":"fs.dirs","path"}` → `{"ok":true,"path":<real path>,"dirs":[names],"truncated":bool}`:
the names of sub-folders only (no files, no dot-folders unless the path
names one), at most 500, sorted; only with `allow.launch` and inside a root.

## 15. The reporting hook

`bridge_post.py` adds to every event, when set in its environment:
`"tmux_pane"` (`TMUX_PANE`, must match `%[0-9]+`) and `"tmux_socket"` (the
path part of `TMUX`). Nothing else changes. The hub stores the latest pair
per session; `SessionEnd` clears it.

## 16. The hub

All person-only, with `X-Bridge-Action` and the `Origin` rule, sign-in mode
only; host tokens get 403.

- Hosts (wherever the screen reads host state) gain
  `"can":{"launch":bool,"steer":bool}`, `"launch":{"modes","default_mode","roots"}`.
  A session gains text-free `"steer":true` when its host can steer and the
  hub holds its pane.
- `POST /api/launches` (`X-Bridge-Action: launch`):
  `{"host","cwd","mode","project":<id or null>,"role":<string or null>,"prompt":<string or null>}`
  → label = `project/role`, `project`, or empty →
  `201 {"launch":{"id","host","cwd","mode","label","state":"starting","session_id"}}`.
  Errors carry the agent's code: `409 host_offline`, `403 not_allowed`,
  `400` for the rest.
  `GET /api/launches` (last 50). `POST /api/launches/<id>/trust`
  (`X-Bridge-Action: trust`) `{"trust":bool}`.
  SSE `launch` events `{id, host, state, cwd, code?}` to persons.
- `GET /api/hosts/<host>/dirs?path=` → the agent's `fs.dirs`.
  `GET /api/hosts/<host>/folders` → folders of that host's registry
  projects, and the folders of sessions seen there in the last 30 days
  (newest first, at most 30).
- `POST /api/sessions/<id>/prompt` `{"text","clear":bool}` (`steer`),
  `/interrupt`, `/end` `{"force":bool}`, `/mode` `{"mode"}`: relayed with the
  session's pane and socket; `200 {"ok":true,…}` or
  `409 {"error":<the agent's code>,…}`; `404` unknown session;
  `409 not_steerable`; `504` when the agent does not answer in 20 s.
- Because Esc and Shift+Tab raise no hook event: after `interrupted` the hub
  sets the session's status to `interrupted` (shown as ready for you, with
  "Interrupted from the Bridge"); after a mode change it stores the mode the
  agent read. The next real hook event overrides both.
- Tables `launches` and `steer_log` (who, when, host, session, action,
  outcome, the prompt's length; **never its text**), kept 30 days. Prompt
  text is not logged.

## 17. The screen

- **New session** button in the header → a form in the drawer: host (only
  hosts that can launch); project (registry projects with a folder on that
  host; picking one fills the folder) or a folder typed with completion from
  `folders` and `dirs`; role (optional, shown as `project/role`); mode,
  preset to the host's default, with one line on what each means; first
  prompt (optional). **Start**. Then the steps as they happen: starting →
  "Claude Code asks whether to trust `<folder>`" with **Trust it** / **Do
  not** → running, with a button to open its terminal. Failures in words.
- **On a card** of a session with `steer`: a prompt box (**Send**;
  Ctrl+Enter sends); **Interrupt** while it is working; a mode chip that
  opens the list of modes the host allows; **End…** in the card's menu, with
  a confirmation, and a second one naming the running work when the agent
  answers `work_running`.
- Every refusal is shown in words beside the control, with what to do:
  `dialog_open` ("Answer its dialog first"), `input_not_empty` ("There is
  unsent text in its terminal" + **Send anyway**), `refused_prefix`
  ("Prompts that start with ! or / are not sent from the Bridge"),
  `unknown_state` ("The Bridge cannot tell what this terminal is showing" +
  open terminal), and so on. Typed text is never lost on a refusal.
- A prompt box never appears on a card whose session has an open permission
  request or question.

## 18. Delivery for 2.3

1. **Hub and screen**: inert until a host sets `allow.launch` / `allow.steer`.
   Tests with a fake agent; the screen against the mock hub.
2. **Agent 0.3.0 and the hook's two fields**: tests against real tmux with a
   stand-in program that draws each state's pane text. **Not merged until
   proven on pyra** with real Claude Code: each pane state classified from a
   real capture (saved as fixtures); launch into a trusted and a new folder;
   a prompt when idle, working, and with a dialog open (refused); interrupt;
   end with and without running work; each mode reached and read back; a
   dimmed suggestion read as an empty box.

## 19. As built (where 2.3 goes beyond the text above)

Found while building; all are tests now.

- **tmux expands `#(…)` in `new-session -c`**: a folder named `a#(touch x)b`
  ran `touch`. The agent doubles every `#` in the folder and checks
  `#{pane_current_path}` after starting. **An argument ending in `;` splits a
  tmux command**: such arguments are refused, and the folder is given a
  trailing `/`. tmux ignores a missing target silently for some commands, so
  every read checks the ids it gets back. All tmux calls go through one
  function that refuses any `-t` that is not `%N`, `$N` or `=name`.
- More agent codes: `too_soon` (a second Esc within 3 s), `busy`,
  `state_changed`, `tmux_too_old` (below 3.2), `claude_not_found`, and launch
  failures `trust_failed`, `bypass`, `exited`, `timeout`, `agent_stopped`.
  A socket that is not the agent's own server answers `not_claude`.
- Shapes: `session.end` → `{"ok":true,"outcome":"ended"}` (`"how":"killed"`
  when the agent killed its own session, `"how":"exited_to_shell"` when
  Claude Code exited and left the shell it was typed into, and its session); modes are ids everywhere
  (`default` is the pane's "manual"; the agent starts Claude Code with
  `--permission-mode manual` for it); `dialog_open` carries `state`; the hub
  relays only `stops`, `mode`, `state` from an error. `hello` also carries
  `"steer":{"modes"}`.
- Launch frames are queued while the hub is away; an open trust question is
  re-sent on reconnect. The hub also sets `running` when the session's first
  hook event arrives. A launch whose host goes away is `unknown` after two
  minutes.
- Text rules: TAB is refused; U+00AD, U+180E, U+200B, U+200C, U+200D, U+2060
  and U+FEFF are stripped before the first-character check.
- `can`, `launch`, and a session's `steer` go to signed-in persons only. An
  interrupted session reads `interrupted` to a person and `done` to a host
  token. `GET /api/steer-log` lists Bridge actions (no text).
- Screen: a launch waiting for trust is also a card in Needs you; the card's
  copyable attach hint now uses an exact target (`tmux attach -t '=name'`).
- Checked together off-host: the real hub, the real agent 0.3.0 and real
  tmux, with the agent test kit's stand-in for Claude Code (launch into a
  folder named `new proj; $(touch X) #(touch Y)` with trust answered from a
  signed-in session, first prompt, steering prompt, mode change, refusals,
  end). Not yet with real Claude Code: that is the proof on pyra.

---

# Increment 2.4: fyre, through psmux

## 20. What psmux does (measured on fyre, 17 December 2026)

psmux 3.4.0 on Windows 11, Claude Code 2.1.351 (`docs/SPIKE-fyre-psmux.md`,
`spikes/fyre-psmux/`; the multi-session run is quoted in section 23).

Like tmux: named keys and `send-keys -H` arrive as the right bytes;
`paste-buffer -p` brackets a paste (also a one-character one); `=name` is
exact (a name without `=` does not prefix-match at all); a missing target is
an error; `capture-pane -p -e` keeps SGR 2 (dim); user options mark one
session; `kill-session -t =name` ends one session and its program; a session
goes when its program exits; `-e NAME=value` reaches the program unchanged;
the program starts in the working directory of the command that ran
`new-session`. Claude Code's screens on Windows are the Linux ones.

Unlike tmux:

- **Every session has its own server process, its own window `@1` and its
  own pane `%1`.** Three sessions: three panes all called `%1`. **A bare
  `-t %1` always reached the newest session**, whichever session was meant
  (keys, captures and `display-message` alike).
- Session-qualified targets reach the right session: `=S:`, `=S:.%N`,
  `=S:0.0`, `=S:@1.%N`, `$N`, `$N:`. (`=S:%N` is refused: "can't find
  window".) Session ids `$N` are unique in a namespace.
- **Paste buffers belong to one session's server, and `load-buffer` cannot be
  aimed**: it always loaded into the newest session, so `paste-buffer -t =S:`
  said "no buffer" for the others.
- **`new-session … <program> <args>` joins the arguments into one line and
  parses it again.** An argument with a space is split; quotes inside one are
  dropped; with `;`, `$( )`, `#( )`, `&` or `%…%` the line is run by `pwsh`
  (an injected `New-Item` ran when started from PowerShell).
- `TMUX` in a pane is `/tmp/psmux-<server pid>/<namespace>,<port>,0`;
  `#{socket_path}` is `<home>\.psmux/<namespace>`; `#{pid}` asked of a
  session is that session's server pid, the one in `TMUX`.
  `PSMUX_SESSION` holds the session's name.
- `#{pane_current_command}` is the executable's name (`claude`, `node`) and
  `#{pane_pid}` is the program, when it was started from plain arguments.
- The server keeps the environment of whatever started it (`NO_COLOR=1` from
  a Claude Code tool shell removed all dim from every pane).
- Control mode will not attach by session id, echoes each command, and
  answers a `send-keys` that arrived with `%error … timed out`.

## 21. The agent on psmux (`bridge-agent` 0.4.0)

The operations of section 14, with these differences when the multiplexer
is psmux (`-V` prints a line beginning `psmux `; 3.4.0 or newer, else the
caps are not advertised). Nothing changes on real tmux.

1. **A pane is (session name, pane id), never a pane id alone.** Every
   command addresses `=<session>:.<%N>` (or `=<session>:` / `=<session>` where
   a session is meant). The one function all tmux calls go through refuses a
   bare `%N` on psmux. Session names must match
   `[A-Za-z0-9][A-Za-z0-9_/+-]{0,127}`.
2. **Steering ops need `session`** (the hook's `tmux_session`, relayed by the
   hub); without it: `not_steerable`. Before any key, in place of check 1 of
   14.3:
   - the namespace (last part of the hook's `socket`) is the agent's own;
   - `display-message -p -t =S:.%N` answers with session `S` and pane `%N`;
   - **that session's `#{pid}` is the server pid in the hook's `socket`**
     (`/tmp/psmux-<pid>/…`), so a session that was closed and started again
     under the same name is not steered on an old report (`not_steerable`);
   - `#{pane_current_command}` is Claude Code's executable (`not_claude`).
3. **A prompt is sent as bytes, not through a buffer:** `send-keys -t <target>
   -H` with `ESC[200~`, the text (UTF-8, line ends as CR), `ESC[201~`, in
   pieces of at most 1,000 bytes, in order, with the pane's lock held. If a
   piece fails, the agent still sends `ESC[201~`, then Ctrl-U, and answers
   `state_changed` with `"pasted_removed"`. Everything before and after the
   paste (the reads, the checks, Enter as its own call) is as on tmux.
4. **Starting:** only a fixed program and arguments that match
   `[A-Za-z0-9._:\\/=+-]+` are ever passed: `claude`, `--permission-mode`,
   the mode, `--session-id`, the id, and `-e` values that match the same
   rule. `launch.claude` must itself match it (a name on `PATH`, or a path
   without spaces), or launching is off with a message. The folder is never
   an argument. After starting, the agent checks `#{pane_start_command}` is
   exactly the line it expects, `#{pane_current_command}` is Claude Code and
   `#{pane_current_path}` is the folder (native real paths, case ignored);
   otherwise it kills its own session: `tmux_failed`.
5. Not in 2.4: the Bridge's Terminal view of psmux sessions (control mode
   differs); agent teams' split panes are steerable only as far as rule 2
   passes. A psmux server started with `NO_COLOR` makes every suggestion
   read as typed text: prompts are refused with `input_not_empty` until
   "Send anyway" (fails safe); doctor says so.
6. `fs.dirs` and folder checks work on drive paths; UNC is refused.

fyre has one connection to the hub, held by agent-shell. So the psmux
operations run **inside agent-shell**, beside its own terminals: the library
exports the session operations on their own, and a helper that adds them to
another terminal provider.

## 22. Hook, hub and screen

- `bridge_post.py` adds `"tmux_session"` (from `PSMUX_SESSION`, same name
  rule) beside a valid pane and socket. Real tmux sets no such variable.
- The hub stores it and passes it as `"session"` in steering ops; accepts
  drive paths for a Windows host (UNC refused); gives the screen the host's
  platform. The screen's New session form completes Windows folders.

## 23. Delivery for 2.4

1. One pull request: everything above, plus the reader's tolerance of a
   custom status line (all hosts), the macOS installer fix and the clearer
   hooks status line. **Not merged until the agent's psmux operations are
   proven on fyre** with real Claude Code, using `agent/scripts/steer-proof.mjs`
   in a private namespace (`docs/PROOF-2.4-fyre.md`).
2. Then agent-shell (`joevaughan/agent-core`, built on fyre): vendor the new
   library, add the psmux operations to its provider, a release.

The multi-session run on fyre, in full, is
`spikes/fyre-psmux/report-multi-fyre.md`.
