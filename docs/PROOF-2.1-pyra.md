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
