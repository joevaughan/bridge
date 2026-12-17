# Proof 2.2 on pyra: the Bridge tools with real Claude Code

For the Claude Code session on pyra. Run this from the branch
`phase2-2-tools` of `joevaughan/bridge`, **after** the hub and screen pull
request for 2.2 is merged and the hub on fawkes has been redeployed.

Everything else about 2.2 has been tested off-host: the MCP server over real
stdio against a fake hub (60 tests), the hub (219 tests), the screen (198),
and all three together (real hub, real `bridge_mcp.py`, the built screen in
headless Chromium). This proof covers only what needs real Claude Code and
could not be measured in the spike (`docs/SPIKE-2.2.md`). Keep it to the six
checks below. Do not repeat the spike.

## Rules

- Do not commit to `main`. Write results to a new branch and open a pull
  request (see *Results*).
- Never print or write down the contents of `~/.bridge-token`.
- Inner sessions run in tmux, each with `--permission-mode manual`
  (pyra's default mode is `auto`), in a scratch folder under `/tmp`.
- **Joe answers on the Bridge** (`https://bridge.8ty20.net`) in checks 2, 3
  and 4. Tell him in plain words, each time, which card to answer and when
  ("answer now" or "wait until I say, about five minutes"). Everything else
  you do yourself.

## Set-up

1. `git fetch origin && git checkout phase2-2-tools && git pull`
2. `python3 -m unittest discover -s hooks/tests` (expect 186, all passing).
3. In `hooks/`, with pyra's normal install arguments:
   `./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --tools on --decide-url https://bridge.8ty20.net --dry-run`
   Read what it would do, then run the same without `--dry-run`.
4. `./install.sh status` (expect tools on, and the server known to
   Claude Code), and `claude mcp get bridge`.
5. Record: Claude Code version, and the `mcp__bridge` line in
   `permissions.allow` of `~/.claude/settings.json`.

## Checks

For each: what you did, what happened, and the matching lines of
`mcp.log` (beside the installed `bridge_mcp.py`; it holds no text).

1. **Reports, no dialog.** In a new inner session, ask Claude to send one
   Bridge report of each kind (done, review, blocked, progress), the
   review one with an artifact path. Expect: no permission dialog; four
   "Reported to the Bridge." results. Ask Joe to confirm they show under
   the right session on the Bridge (one sentence from him is enough).
2. **A question answered within two minutes.** Ask Claude to use the
   Bridge `ask` tool with two options, then continue with a trivial step
   that depends on the answer (for example, write the chosen word to a
   file). Joe answers at once. Expect: Claude gets the answer in the same
   turn and does the step.
3. **A question answered after five minutes.** The same, but Joe waits
   until you tell him (after about five minutes). Expect: at two minutes
   the call moves to the background and Claude ends its turn **without
   doing the dependent step**; after the answer, Claude wakes with no key
   pressed and does it. Record whether Claude did anything while waiting.
   Record also whether the card stayed on the Bridge the whole time (Joe
   can say).
4. **A subagent asks.** Ask Claude to have a subagent use the Bridge
   `ask` tool. Joe answers after the two-minute mark. Expect: the card
   says it is from a subagent; the subagent gets the answer. Record what
   the main agent did meanwhile.
5. **The session closes while a question waits.** Ask a question, wait
   for the two-minute switch, then end the inner session (`/exit`, or
   kill the tmux session if that does not end it). Expect: `mcp.log` shows
   the question going; the server process is gone (`pgrep -f
   bridge_mcp.py` shows none for that session). Ask Joe whether the card
   cleared.
6. **Tools off.** The install command from set-up step 3 with `--tools off`, then a new
   inner session: ask Claude which Bridge tools it has. Expect: none.
   `claude mcp get bridge` no longer finds the server, and `mcp__bridge`
   is gone from `permissions.allow`. Then turn tools back on
   (`--tools on`) and leave them on.

If a check cannot be run as written, say why and what you did instead.

## Writing up

Append a `## Results` section to this file with: versions, the six checks,
anything surprising, and your opinion on whether the wording of the tool
descriptions and instructions made Claude behave as intended (stop and
wait after `ask`; reports at sensible moments). Commit only this file on a
new branch `proof-2.2-pyra-results` (from `phase2-2-tools`), push, and open
a pull request **into `phase2-2-tools`**. Give Joe the link.

## Results

Run on pyra, 2026-12-17, from branch `phase2-2-tools` at `ae12d3a`, with the hub and
screen PR #20 already merged (main at `34f4b35`). Joe was at the Bridge for checks 1 to 5.

### Versions and set-up

- Claude Code 2.1.351, Sonnet 5.5, Python `/usr/bin/python3`.
- `python3 -m unittest discover -s hooks/tests`: 186 tests, all passing (83 s).
- Dry run read, then the real install: `bridge_mcp.py` copied beside the other
  hooks, server registered at user scope, `tools: true` added to
  `~/.config/bridge/hooks.json`, `"mcp__bridge"` added to `permissions.allow`.
- `install.sh status`: tools on, "Claude Code knows the server 'bridge'
  (Status: Connected)", `permission mcp__bridge: allowed`. `claude mcp get bridge`:
  Connected, stdio, `--host pyra --token-file ...` (the token file path, not its contents).
- `permissions.allow` line: `"mcp__bridge"` (the whole server, no per-tool entries).
- Inner sessions: tmux, `--permission-mode manual`, `BRIDGE_LABEL=proof22/cN`, in
  `/tmp/bridge-proof22/work` (I accepted the trust prompt for that new folder).

### The six checks

| # | Check | Result |
|---|---|---|
| 1 | Reports, no dialog | Pass |
| 2 | Question answered at once | Pass |
| 3 | Question answered after 5 min | Pass |
| 4 | Subagent asks | Pass |
| 5 | Session closes while a question waits | Pass, with one log gap (below) |
| 6 | Tools off | Pass |

**1. Reports, no dialog.** One new session, one prompt asking for a report of each
kind (done, review with artifact `/tmp/bridge-proof22/work/review.md`, blocked,
progress). Claude made four calls in 7 s; no permission dialog; each returned
"Reported to the Bridge." Joe confirmed all four show under the right session on
the Bridge. `mcp.log`:
```
12:11:33Z report reported done
12:11:35Z report reported review
12:11:35Z report reported blocked
12:11:36Z report reported progress
```

**2. Answered within two minutes.** Asked "Which word?" (apple / pear), then to
write the answer to a file. Joe answered about 80 s after the card went up. Claude
got the answer in the same turn and went straight to the dependent step (the file
write; I approved the ordinary manual-mode write dialog at the terminal). File
contains `apple`. `mcp.log`: `12:14:42Z ask answered (option)`.

**3. Answered after five minutes.** Asked "Which colour?" (red / blue) at 12:15:22.
At about two minutes (seen at 12:17:44) the call had moved to a background task;
Claude ended its turn with "1 MCP task still running" and said it had not written
the file yet. It did nothing else while waiting (no tool calls, no further output).
At 12:20:37 (5 min) I told Joe to answer; he did, at about 12:21:05. Claude woke with
no key pressed ("MCP task ... (bridge/ask) completed"), and went to write `blue`
(again stopping at the ordinary write dialog, which I approved). Joe says the
card stayed on the Bridge the whole time. `mcp.log`: `12:21:05Z ask answered (option)`.

**4. A subagent asks.** Asked Claude to start a subagent that uses `ask`
("Which fruit?", fig / plum). Claude's Agent tool backgrounded the subagent by itself.
The main agent ended its turn at once ("The subagent is running in the background...
I'll report what it got once it finishes") and did nothing else meanwhile. Joe
waited until after 2 min and answered; the card said it was from a subagent. The
subagent got `plum` and the main agent reported it. `mcp.log`:
`12:23:59Z ask answered (option)`.

**5. The session closes while a question waits.** Asked "Which number?" at 12:24:37;
the switch to background was visible by 12:26. At 12:27:06 I sent `/exit`. Claude
Code asked what to do with the running MCP task (Exit and stop tasks / Move to
background and exit / Stay); I chose "Exit and stop tasks". The tmux session ended
and `pgrep -f bridge_mcp.py` showed no process. Joe says the card cleared quickly.
**Gap:** `mcp.log` has no line for this question (no `cancelled`, no `gone: input
closed`). Last lines are still the 12:23:59 answer. See *Surprising*.

**6. Tools off.** `--tools off`: output "server 'bridge' removed from Claude Code";
`claude mcp get bridge` says `No MCP server named "bridge"`; `mcp__bridge` count in
`settings.json` is 0; `status` says `tools: off`. A new session asked which Bridge
tools it has answered "None". Then `--tools on`: registered again, Connected,
`mcp__bridge` allowed, and left on. No server process remains.

### Surprising

1. **Check 5 leaves no `mcp.log` line, so the server cannot have told the hub
   the question was gone.** The server only logs on `notifications/cancelled`, end of
   its stdin (`shutdown`) or an answer. With "Exit and stop tasks" Claude Code
   evidently ended the process without either (`bridge_mcp.py` has no signal
   handler either). The card still cleared quickly on the Bridge, so something else
   cleared it (most likely the `SessionEnd` hook; I cannot see hub logs from here, so
   this is unverified). If the card relied on the server's own "gone" call, that
   path did not run. Worth a look: either handle SIGTERM/SIGHUP in the server, or
   state that session end is what clears the card. The other exit choice ("Move to
   background and exit") was not tried.
2. Every dependent step that writes a file stopped at a normal manual-mode write
   dialog. That is the inner session's mode, not the tools; noted so it is not
   mistaken for Claude failing to proceed. In `auto` mode this would not happen.
3. In check 4 the input box showed a greyed line `what did the subagent get?`. I
   did not type it; it looks like Claude Code's own prompt suggestion.
4. Claude Code asked to trust the new scratch folder before the first session
   (one `~/.claude.json` entry for `/tmp/bridge-proof22/work`).

### Opinion: do the descriptions and instructions work?

Yes, on this evidence.

- **Stop and wait after `ask`:** in check 3 Claude behaved as intended: it ended its
  turn, said plainly that nothing had been written yet and that it would write the file
  once the answer came, did nothing else for the three minutes, and acted on the
  wake-up with no prompt. It never wrote the file early or guessed an answer. In
  check 2 it carried on in the same turn. Same in the subagent case.
- **Reports at sensible moments:** the test only asked for the four kinds on
  request, so it shows Claude uses the tool without a dialog and picks the right
  kind for the wording. It does not show Claude reporting unprompted at sensible
  moments; that needs a longer, real task and was out of scope.
- One small thing: in check 1 Claude invented sensible but bland titles ("Test
  report: ..."); fine.

### After the proof (17 December 2026)

- **Check 5's log gap is fixed.** The server now treats SIGTERM, SIGHUP and SIGINT
  like the end of its input: it tells the hub each waiting question is gone
  (`ask gone: signal` in `mcp.log`) and exits. Tested for SIGTERM and SIGHUP.
  Which signal Claude Code sends on "Exit and stop tasks" was not measured; if
  it is one that cannot be caught, nothing changes, and the card still clears
  as it did in the proof: the hub ends a question on the session's
  `SessionEnd`, and failing that after 90 s without a poll. Windows cannot
  catch a terminate, so fyre relies on those two.
- Not proven, and accepted: "Move to background and exit" with a question
  waiting; Claude reporting unprompted at sensible moments on a real task
  (that will show in daily use, and the wording can be tuned then).
