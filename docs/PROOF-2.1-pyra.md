# Proof for Bridge 2.1 on pyra: decisions from cards, against real Claude Code

A brief for the Claude Code session on **pyra** that works in
`/home/joev/src/bridge`. It is the gate for merging the hooks pull request:
that code is not merged until this has been run and written up.

**This proof needs Joe at the Bridge screen.** Only a signed-in person can
click a card. You set each case up and watch the terminal side; Joe clicks.
Tell him, before each case, exactly which card to expect and what to click,
then wait for him to say he has done it.

## What is being proven

The decide hook (`hooks/bridge_decide.py`) waits beside Claude Code's own
permission dialog, shows the request as a card on the Bridge, and passes a
person's decision back. Contract: `docs/PHASE2.md`, increment 2.1. It was
tested off-host against a fake hub and, with the real hub and screen, by
feeding it requests by hand. It has **never run under real Claude Code**.

## Before you start

1. The hub side is live: `curl -s https://bridge.8ty20.net/healthz` answers,
   and Joe confirms the hub and screen pull request is merged and deployed.
2. In `/home/joev/src/bridge`: `git fetch origin && git checkout phase2-answers-1-hooks`.
   Read `hooks/README.md`, section "Decisions", and `docs/PHASE2.md` 2.1.
3. `cd hooks && python3 -m unittest discover -s tests` passes (126 tests).
4. Note what is installed now: `./install.sh status`. Keep the output: the
   `host`, `url` and token-file arguments are reused below, and it is the
   state you restore if something goes wrong.

## Install from the branch, on pyra only

```
cd /home/joev/src/bridge/hooks
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token \
    --decisions on --session-rules on --decide-url https://bridge.8ty20.net --dry-run
```

Read the dry run. It must change only: one new `PermissionRequest` hook
entry in `~/.claude/settings.json`, a new `~/.config/bridge/hooks.json`, and
`bridge_decide.py` copied beside `bridge_post.py`. If it shows anything else,
stop. Then run it again without `--dry-run`, and `./install.sh status`.

From this moment every Claude Code session on pyra, **including you**, has
the decide hook. Your own permission requests will appear as cards too. That
is expected. pyra's default mode is `auto`, so you will raise few.

**To back out at any point:**
`./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --decisions off`

## How to run a case

As in the spike: a **second** Claude Code in tmux, in a scratch folder, in
manual permission mode so that dialogs appear.

```
mkdir -p /tmp/bridge-proof/work
tmux new-session -d -s proof -x 140 -y 40 -c /tmp/bridge-proof/work \
  "BRIDGE_LABEL=bridge/proof claude --permission-mode manual"
tmux send-keys -t proof 'Run exactly this shell command and nothing else: echo proof-1 > out1.txt'
tmux send-keys -t proof Enter
```

- Send the text and the Enter separately (the spike found a combined
  send can be swallowed).
- The session appears on the Bridge under the label `bridge/proof` on pyra.
  When it asks for permission, its card should show the request with
  **Allow** and **Deny**.
- Commands that prompt in manual mode (from the spike): `echo proof-N > outN.txt`
  (its suggestion is a folder, `addDirectories`), and
  `echo proof-N && curl -s -m 2 http://127.0.0.1:9/ ; true` (its suggestion is
  a rule, `addRules`). A plain `echo` does not prompt.
- Watch three things per case: the tmux pane (`tmux capture-pane -p -t proof`),
  `~/.claude/bridge/decide.log` (one line per request), and whether a
  `bridge_decide.py` process is still alive (`pgrep -af bridge_decide.py`).
- Use a new tmux session or `/clear` between cases. Kill it when done.

## Cases

For each: what you did, what Joe did, what the pane showed, the `decide.log`
line, and whether the decide hook process ended.

| # | Set up | Joe does | Expect |
| --- | --- | --- | --- |
| 1 | `echo proof-1 > out1.txt` | Clicks **Allow** on the card | Dialog closes by itself, file is written, pane says it was allowed by a hook. Log: `bridge-allowed`. Card returns to normal. |
| 2 | `echo proof-2 > out2.txt` | Clicks **Deny**, types a reason, **Send denial** | Dialog closes, file not written, Claude quotes the reason. Log: `bridge-denied`. |
| 3 | `echo proof-3 && curl -s -m 2 http://127.0.0.1:9/ ; true` | Clicks **Always allow `Bash(…)` for this session** | Runs. Then ask for the **identical** command again: it runs with **no dialog and no card**. A different command prompts again. No `settings*.json` changed under `/tmp/bridge-proof/work/.claude` or `~/.claude` (compare checksums before and after). Log: `bridge-allowed-always`. |
| 4 | `echo proof-4 > sub/out4.txt` (a folder suggestion) | Clicks the **Always allow … (this folder)** button if one is offered | Say what was offered and what happened on a second write to the same folder. |
| 5 | "Use the AskUserQuestion tool to ask me whether I prefer red or blue (two options), then tell me what I chose." | Clicks **Blue** on the card | The question closes in the pane and Claude says blue. Log: `bridge-answered`. |
| 6 | The same question again | Nothing. **You** answer it in the pane (select an option, Enter) | Claude gets the terminal's answer. The card clears within a few seconds. The decide hook process ends. Log: `gone: answered_elsewhere`. |
| 7 | `echo proof-7 > out7.txt` | Nothing. **You** approve in the pane | File written. Card clears within a few seconds, hook process ends. Log: `gone: answered_elsewhere`. Time it. |
| 8 | `echo proof-8 > out8.txt` | Nothing. **You** deny in the pane | Log: `gone: SIGTERM`. Card clears at once. |
| 9 | `echo proof-9 > out9.txt` | Nothing. **You** press Esc in the pane | What happens to the dialog, the hook and the card? (Not measured in the spike.) |
| 10 | `echo proof-10 > out10.txt` | Clicks **Allow** at the same moment you approve in the pane (count down together) | Exactly one of them wins, the file is written once, nothing hangs. Say which won and what the card showed. |
| 11 | Edit `~/.config/bridge/hooks.json`: `"decisions": false`. Then `echo proof-11 > out11.txt` | Looks at the card | No Allow or Deny on the card (it looks as in Phase 1). The dialog works in the pane. Set it back to `true` afterwards. |
| 12 | "Use a subagent to run exactly: echo proof-12 > out12.txt" | Clicks **Allow** | Card says it is from a subagent. File written. |
| 13 | `echo proof-13 > out13.txt`, and leave it | Nothing for 3 minutes, then clicks **Allow** | The hook waited across several 50-second polls and the allow still works. |

**Not on pyra's list** (Joe does these himself, they need the hub stopped):
after case 13, with a request waiting, Joe restarts the `bridge` container in
Arcane. Expect: the dialog in the pane still works, the decide hook ends by
itself, and nothing was decided.

If a case cannot be run as written, say why and run the nearest thing that
answers its question. If anything decides a request that nobody decided, or
runs something other than what the card showed, **stop, back out (above),
and say so first**.

## Report

Write the results into this file under a new heading `## Results`, commit on
the branch `phase2-answers-1-hooks` and push it (that updates the open hooks
pull request; do not push to `main`). Include:

1. Claude Code version, and the `./install.sh status` output after installing.
2. The table: case, what happened, the `decide.log` line, pass or fail.
3. Anything surprising, anything you could not determine, and anything about
   driving through tmux that may have distorted a result.
4. A plain verdict: is the decide hook safe to merge and to turn on for the
   other hosts? State it as your opinion, separately from the observations.
5. Whether you left decisions on or off on pyra, and how to switch.

Do not change the hook, the hub or the contract. Problems go in the report.

## Results

Run on pyra on 17 December 2026, 07:31 to 08:08 local time, with Joe at the
Bridge screen. Each case was run once. Decisions were turned on from the
branch `phase2-answers-1-hooks` (commit `4a64e8a`).

### 1. Version and install

Claude Code **2.1.351**. Before: 126 tests passed, decisions off. The dry run
changed only what the brief allows (`hooks.json`, `bridge_decide.py`, one new
`PermissionRequest` entry; it also re-copies `bridge_post.py`, as every
install does). `./install.sh status` after installing:

```
Bridge hooks: installed (12 handlers on 12 events)
  host:    pyra
  url:     http://fawkes.8ty20.net:8700/hooks/claude
  token:   file /home/joev/.bridge-token
  runs:    /usr/bin/python3 /home/joev/.claude/bridge/bridge_post.py
  end-to-end: ok: hub accepted a test event (HTTP 200)
hub http://fawkes.8ty20.net:8700/healthz: reachable (HTTP 200)
decisions: on (/home/joev/.config/bridge/hooks.json)
session rules: on
decide url: https://bridge.8ty20.net
decide hook: registered on PermissionRequest (time-out 43200 s), runs /home/joev/.claude/bridge/bridge_decide.py
decide hub https://bridge.8ty20.net/healthz: reachable (HTTP 200); the token is exercised on the first real request
RESULT: OK. This host's events reach the hub.
```

The backup of `settings.json` is `settings.json.bridge-backup-20261217-073102`.

### 2. Cases

"Terminal" is what I saw in the tmux pane and the files. "Card" is what Joe
reported seeing on the screen; where Joe did not report, it says so.

| # | What happened | `decide.log` | Result |
| --- | --- | --- | --- |
| 1 | Joe clicked Allow. Dialog closed by itself, pane said "Allowed by PermissionRequest hook", `out1.txt` = `proof-1`, hook ended. | `07:31:27Z Bash bridge-allowed` | Pass |
| 2 | Joe clicked Deny with the reason "testing deny" and sent it. Dialog closed, file not written, Claude quoted "testing deny". | `07:32:26Z Bash bridge-denied` | Pass |
| 3 | Joe clicked the always-allow button. Ran. The identical command then ran with no dialog, no decide process and no log line. A different `curl` prompted again. No `settings*.json` changed (sha256 of `~/.claude/settings.json` identical before and after) and no `.claude` folder appeared in the work folder. | `07:33:19Z Bash bridge-allowed-always` (the different command: `07:33:55Z gone: SIGTERM`, I denied it in the pane at once) | Pass. Not seen: the button's label (Joe said "always allowed"), and whether a card appeared for the different command (I denied it within 0.05 s). |
| 4 | Joe clicked "Allow (this folder)". Ran, `sub/out4.txt` written. A **second write to the same folder prompted again** (new dialog, new decide process). Answering the next dialog with Claude Code's own option 2 ("always allow access to .../sub") did not stop a third write prompting either. | `07:34:35Z Bash bridge-allowed-always` | Pass for the click. The folder rule never sticks for a `Bash` redirect, with or without the hook, so this is Claude Code's behaviour. See section 3. |
| 5 | Joe clicked Blue. Question closed in the pane, Claude said "You chose Blue." | `07:36:18Z AskUserQuestion bridge-answered` | Pass |
| 6 | I answered in the pane (Red) at 07:37:19.8. Claude got Red. Hook gone within 1 s. Joe: the card "disappeared too quickly to see that red was selected". | `07:37:19Z AskUserQuestion gone: answered_elsewhere` | Pass. Card timing: gone in well under a few seconds (Joe's report); not measured exactly. |
| 7 | The dialog sat open about 8 minutes, hook alive throughout. I approved in the pane at 07:46:07.7. File written, hook gone within 0.4 s (first poll). Joe: something flashed up and was gone too fast to read (I took this to be this card). | `07:46:07Z Bash gone: answered_elsewhere` | Pass on the terminal side. Card-side time and final state not captured. |
| 8 | I denied in the pane at 07:46:52.4. Command not run, "Interrupted". Hook exited. | `07:46:52Z Bash gone: SIGTERM` | Pass on the terminal side. **Card not observed** (Joe's reply did not address it). |
| 9 | I pressed Esc at 07:50:05.9. Dialog closed, "Interrupted · What should Claude do instead?", command not run, hook got SIGTERM and exited. Joe: the card cleared. | `07:50:05Z Bash gone: SIGTERM` | Pass. Esc behaves like a deny (this was not measured in the spike). |
| 10 | Not a true race. Joe's Allow landed at 08:01:18, my pane keypress at 08:01:20.0, so the card won by about 1.7 s. File written once, nothing hung, nothing ran twice. My `1` went into the prompt box as stray text (cleared). | `08:01:18Z Bash bridge-allowed` | Partial. The simultaneous case was not tested. Card state after the click not reported. |
| 11 | With `"decisions": false`: the card had no Allow or Deny (Joe: "looks as expected"). Dialog worked: approved in the pane, `out11.txt` = `proof-11`. `hooks.json` restored to its original contents and mode 600. | `08:02:13Z Bash refused: decisions off` | Pass |
| 12 | Subagent ran in the background and raised the request. Card said it was from a subagent. Joe clicked Allow, `out12.txt` = `proof-12`. The main pane showed no dialog for it. | `08:04:10Z Bash bridge-allowed` | Pass |
| 13 | The hook waited from 08:04:28 to 08:07:39 (3 min 11 s, several 50 s polls). Joe's Allow then worked, `out13.txt` = `proof-13`. | `08:07:39Z Bash bridge-allowed` | Pass |

Not run: the hub restart (Joe's own step, needs the hub stopped).

Every `decide.log` line above comes from the proof sessions. Nothing was
decided that nobody decided, and every file or output matched the command the
card showed. My own session raised no requests.

### 3. Surprises, limits and distortions

- **A new prompt clears the card while the dialog is still open (07:35:13).**
  While a dialog was pending, a message I had typed into the same session
  (queued behind the dialog) was submitted, and the log shows
  `gone: answered_elsewhere` nine seconds before I answered the dialog. The
  hub apparently treats a new prompt as "the session moved on". The decide hook
  then exits and the terminal dialog stays in charge, so this fails safe, but
  the card disappears while the request is still waiting. Joe can no longer
  answer it from the screen.
- **Folder "always allow" does nothing for Bash redirects.** In case 4 neither
  the card's button nor Claude Code's own option 2 stopped the next
  `echo ... > sub/file` prompting. Whether the hook applied the folder is not
  logged; the same behaviour without the hook says it is not the hook's fault.
- **Card timings were not measured on the screen.** Joe could see the cards
  clear, but they changed faster than he could read. All timings above are
  hook-process and log times, not what the screen showed.
- **A subagent's request shows no dialog in the pane** (case 12), as in the
  spike. The card is the only place it is visible while it waits.
- **Driving through tmux.** Text and Enter were sent separately. A second
  message sent while a dialog was open was queued (case 4) and produced the
  surprise above. Counting down in text cannot synchronise a keypress better
  than about a second or two (case 10). Nothing was attached to a terminal.
- **Case 3's different command and case 4** were not watched on the card side.
- Each case ran once; log times have 1 s resolution.

### 4. Verdict (my opinion)

On pyra, against real Claude Code 2.1.351, the decide hook did what the
contract says in every case I could run. A card decision closed the dialog by
itself (1, 2, 3, 5, 12, 13). A terminal answer made the hook go away within a
second (6, 7, 8, 9). Turning decisions off at once worked (11). It waited more
than three minutes and then still delivered (13). No decision was ever made
that a person had not made.

I think it is **safe to merge**. I would want these settled before it is
turned on for the other hosts: Joe's hub-restart check (not done); one real
simultaneous click and keypress; a look at the screen for cases 8 and 10; and
a decision about the "new prompt clears the card" behaviour above. fyre is
Windows, where signals work differently, so it needs its own run: the pyra
result on SIGTERM does not carry over.

### 5. State left on pyra

Decisions and session rules are **on** (`~/.config/bridge/hooks.json`:
`decisions` true, `session_rules` true). Every Claude Code session on pyra has
the decide hook. To switch off at once, set `"decisions": false` in that file.
To remove the decide hook:
`./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --decisions off`.
I left it on so Joe can run the hub-restart check; I did not turn it off.
