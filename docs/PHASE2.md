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
