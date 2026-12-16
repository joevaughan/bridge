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

## 1. What Claude Code offers (from its hooks reference, read 16 December 2026)

- A `PermissionRequest` hook runs when Claude Code is about to ask for
  permission. Its input has `session_id`, `cwd`, `permission_mode`,
  `tool_name`, `tool_input` and, optionally, `permission_suggestions`: the
  permission updates Claude Code itself proposes ("always allow …").
  There is no `tool_use_id`.
- It answers with
  `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{…}}}`.
  `decision.behavior` is `"allow"` or `"deny"`. With allow: `updatedInput`
  (replaces the whole input) and `updatedPermissions` (entries such as
  `{"type":"addRules","rules":[{"toolName","ruleContent"}],"behavior":"allow","destination":"session"}`;
  destinations `session`, `localSettings`, `projectSettings`, `userSettings`).
  With deny: `message` (told to Claude) and `interrupt`.
  Exit codes are not read as a decision on this event.
- `AskUserQuestion` is answered by allowing with `updatedInput` holding the
  original `questions` plus an `answers` map (`{"<question text>":"<label>"}`).
- Command hooks default to a 600 s time-out, set per hook with `timeout`.

**What the reference does not say, and the design depends on:**

- (a) Does the terminal's own dialog appear while a `PermissionRequest` hook
  is still running, or only after the hook ends?
- (b) If the dialog is showing and the person answers there, what happens to
  the hook: is it killed, and how?
- (c) If the hook answers while the dialog is showing, does the dialog go away?
- (d) Does `PermissionRequest` fire for `AskUserQuestion`, and with what input?
- (e) What happens when the hook times out?

These are settled by a spike on pyra before anything else is built:
`docs/SPIKE-2.1.md`. The design below assumes the good case, "the hook runs
alongside the dialog and whoever answers first wins"; section 5 says what
changes if the spike shows otherwise.

## 2. How a decision travels

```
Claude Code ──PermissionRequest──▶ decide hook (on the host, waits)
                                      │  long-poll, host token
                                      ▼
                                    hub ──▶ card on the screen ──▶ a person clicks
                                      │◀── decision (signed-in person)
decide hook ◀── decision ─────────────┘
   │ checks it against the host's own rules, prints the hook answer
   ▼
Claude Code carries on
```

- The existing reporting hook is unchanged: it still posts every event and
  returns at once.
- A second command hook, **the decide hook** (`bridge_decide.py`), is
  registered on `PermissionRequest` only when the host opted in. It sends the
  request to the hub and waits. It prints a decision only when a person made
  one. In every other case (hub unreachable, refused, time-out, anything
  unexpected) it prints nothing and exits 0, which leaves the terminal dialog
  in charge.
- If the person answers at the terminal, the request is over. The hub must
  learn that at once so the card clears (how depends on spike answer (b)).

## 3. The host's side (hooks)

- Opt-in at install: `install.sh install --decisions on` (and
  `install.ps1 -Decisions on`). Default off. `--session-rules on` separately
  allows "always for that session". Both are recorded in
  `~/.config/bridge/hooks.json` (mode 600), which the decide hook reads on
  every run, so switching off needs no reinstall. `status` shows both.
- The decide hook enforces, whatever the hub says:
  - `behavior` must be `allow` or `deny`.
  - **No `updatedInput`**, except for `AskUserQuestion`, where the hook
    builds it itself: its own `tool_input` plus `answers`. Each answer must be
    one of that question's option labels, or free text of at most 2000
    characters when the person chose to type one. The hub supplies only the
    answers, never the questions.
  - `updatedPermissions` only when `--session-rules on`, only entries equal
    to one of this request's own `permission_suggestions` (same type, rules
    and behaviour), only of type `addRules` with behaviour `allow`, and
    always rewritten to `"destination":"session"`.
  - `message` on deny: at most 1000 characters, control characters removed.
  - Anything else in the hub's answer is dropped. A malformed answer is
    treated as no decision.
- The decide hook never logs tool input, answers or the token. Its log has
  one line per request: time, tool name, outcome (`bridge-allowed`,
  `bridge-denied`, `no-decision`, `refused: <why>`).

## 4. The hub and the screen

- `POST /hooks/decide` (host token of its own, `X-Bridge-Host` must match):
  body is the hook's input. The hub registers a **pending request** for that
  session and holds the connection for up to 50 s, then answers
  `{"wait":"<request id>"}`; the hook polls `GET /hooks/decide/<request id>`
  the same way until a decision, or until it is killed or times out.
  A request with no poll for 20 s is closed as `gone` (answered elsewhere or
  the session died) and its card clears.
- Pending requests live in memory only. They are never written to the
  database; a hub restart forgets them, and the hook's next poll gets `404`,
  which it treats as no decision.
- Sessions gain `"request":{"id","tool","input_summary","suggestions":[…],"questions":[…],"can_always":bool,"since"}`
  while one is pending, for a signed-in person only. `input_summary` is the
  tool input as text, at most 4000 characters, exactly as received.
- `POST /api/requests/<id>/decision` (a person's session, `X-Bridge-Action:
  decide`, `Origin` equal to `PUBLIC_URL`): body
  `{"behavior":"allow"|"deny","always":<index into suggestions>|null,"answers":{…}|null,"message":<string>|null}`.
  One decision per request; a second is `409`. Refused `403` for host tokens
  and when sign-in mode is off.
- **Audit:** table `decision_log` (ts, username, host, session id, tool,
  input summary truncated to 500 characters, behaviour, always-rule text or
  null). `GET /api/decision-log?limit=<n>` for a person.
- **Screen:** a card with a pending request shows the request text and
  **Allow**, **Deny**, and, when the host allows it and Claude Code proposed
  a rule, **Always allow `<rule>` for this session** with the rule spelled
  out on the button. A question shows its options as buttons (and a text box
  when the question allows a typed answer). Deny offers an optional reason.
  After a click the card shows "sent" until the session moves on, and
  "answered at the terminal" if it was answered there first. Keyboard: `A`
  allow, `D` deny on the focused card, each asking for a second key press to
  confirm.
- Cards for hosts that have not opted in look as in Phase 1 (Terminal
  button, no decision buttons).

## 5. If the spike shows the dialog waits for the hook

Then a hook that waits would stop the person answering at the terminal, which
rule 3 forbids. In that case the decide hook waits only a short, per-host
time (default 0 = off), and remote answering goes through the terminal
instead: the card's buttons take the keys on that session's terminal and send
the keystroke for the chosen answer, using what 1.3 built. This section is
rewritten after the spike either way.

## 6. Delivery for 2.1

- The spike report (`docs/SPIKE-2.1.md`, "Results") decides section 5.
- Bridge repo, one pull request: hooks (decide hook, installer flags, tests
  against a fake hub), hub (pending requests, decision API, audit; tests),
  screen (cards; tests and screenshots).
- **Before merge**, on pyra: the decide hook installed from the branch with
  the hub from the pull request's image run locally, and the by-hand checks
  in the pull request passed against real Claude Code: allow, deny with a
  reason, always-for-session, a question answered, answered at the terminal
  first, hub stopped mid-request.
