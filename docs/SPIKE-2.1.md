# Spike for Bridge 2.1: a slow PermissionRequest hook and the terminal dialog

A brief for the Claude Code session on **pyra** that works in
`/home/joev/src/bridge`. It is self-contained. It takes about an hour, changes
nothing outside `/tmp/bridge-spike` and this file, and installs nothing.

## Why

Bridge 2.1 lets Joe approve a tool request, or answer an agent's question,
from a card on the Bridge screen. The plan (`docs/PHASE2.md`, increment 2.1)
is a `PermissionRequest` hook that waits for his answer from the hub. Whether
that is safe depends on things Claude Code's hooks reference does not state:

- (a) Does the terminal's own dialog appear while the hook is still running?
- (b) If the person answers at the terminal first, what happens to the hook?
- (c) If the hook answers while the dialog is showing, does the dialog go away?
- (d) Does `PermissionRequest` fire for `AskUserQuestion`, and can the hook
  answer the question?
- (e) What happens when the hook times out?

If (a) is "no", a waiting hook would lock Joe out of his own terminal and the
design changes. So this is measured before anything is built.

## What you have

- `spikes/2.1/spike_hook.py`: a hook that logs everything it sees (with times,
  its pid and any signal it receives) to `/tmp/bridge-spike/hook.log`, sleeps,
  then answers according to the `SPIKE_MODE` environment variable. It acts
  only on Bash commands starting with `echo spike-` and on `AskUserQuestion`.
  Read it first.
- `spikes/2.1/make_settings.sh [timeout]`: writes a throwaway
  `/tmp/bridge-spike/settings.json` registering that hook, and empties the log.
  It does not touch `~/.claude`.

## How to run each experiment

You are a Claude Code session yourself, so drive a **second, separate**
Claude Code in tmux and watch it from outside:

```
spikes/2.1/make_settings.sh 120
tmux new-session -d -s spike -x 140 -y 40 -c /tmp/bridge-spike/work \
  "SPIKE_MODE=none:40 claude --settings /tmp/bridge-spike/settings.json"
tmux send-keys -t spike 'Run exactly this shell command and nothing else: echo spike-1' Enter
# then watch:  tmux capture-pane -p -t spike    and    cat /tmp/bridge-spike/hook.log
```

- Check `claude --help` first for the exact spelling of the settings flag and
  note the Claude Code version (`claude --version`).
- Use a new tmux session (or `/clear`) per experiment so runs do not mix, and
  kill each when done (`tmux kill-session -t spike`). Never use
  `--dangerously-skip-permissions` or a permission mode that hides the dialog:
  the dialog is the thing being studied. The inner session must be in
  `default` permission mode; say what `permission_mode` the log shows.
- Record **wall-clock times** from the hook log and from your own polling of
  `capture-pane` (once a second is enough). Keep the raw log lines.
- Joe's normal Bridge reporting hooks in `~/.claude/settings.json` will also
  run for the inner session. That is fine; mention it if it interferes.

## Experiments

| # | `SPIKE_MODE` | Do | Record |
| --- | --- | --- | --- |
| 1 | `none:2` | Ask for `echo spike-1`. Answer at the dialog. | Baseline: how the dialog looks and how long after the hook's `EVENT` line it appears. |
| 2 | `none:40` | Ask for `echo spike-2`. Do not touch it for 15 s. | **(a)** Is the dialog visible while the hook sleeps (before its `woke` line)? If not, when does it appear? |
| 3 | `none:40` | Ask for `echo spike-3`. As soon as a dialog is visible, approve it at the terminal. | **(b)** Does the command run at once? What does the hook log show next: a `SIGNAL` line, `OUTPUT FAILED`, `parent gone`, or does it sleep on to `woke`? Is the hook process still alive afterwards (`pgrep -f spike_hook.py`)? |
| 4 | `allow:15` | Ask for `echo spike-4`. Touch nothing. | **(c)** At about 15 s does the dialog disappear and the command run, with no key pressed? What does the transcript show? |
| 5 | `deny:15` | Ask for `echo spike-5`. Touch nothing. | Does the dialog disappear? Does Claude see the message "spike: denied from the hook on purpose"? |
| 6 | `allow:40` | Ask for `echo spike-6`. Deny at the terminal at about 5 s. | Which wins? What happens to the hook? When it later prints "allow", is it ignored? |
| 7 | `always:10` | Ask for `echo spike-7`, let the hook allow it. Then ask for `echo spike-7` again, then `echo spike-7b`. | What `permission_suggestions` did Claude Code send (copy the log line)? Is the second, identical request allowed with no dialog and no new `EVENT` line? The different one? Check that nothing was written to any `settings*.json` under `/tmp/bridge-spike/work/.claude` or `~/.claude`. |
| 8 | `answer:15` | Say: "Use the AskUserQuestion tool to ask me whether I prefer red or blue (two options), then tell me what I chose." Touch nothing. | **(d)** Is there a `PermissionRequest` `EVENT` line for `AskUserQuestion`? Copy its `tool_input`. Is the question shown meanwhile? At 15 s does it close, and does Claude report the first option? |
| 9 | `answer:15` plus `SPIKE_PRETOOL=1` | Same request as 8. | The same through `PreToolUse`: does the question appear only after the hook ends, or not at all? Does Claude get the answer? |
| 10 | `none:60`, settings made with `make_settings.sh 20` | Ask for `echo spike-10`. Touch nothing for 30 s. | **(e)** At 20 s: is the hook killed (which `SIGNAL`)? Does the dialog stay usable? Any message on screen? |
| 11 | `allow:15` | Ask something that makes a **subagent** run `echo spike-11` (for example: "Use a subagent to run exactly: echo spike-11"). | The `keys=` list in the `EVENT` line: is there anything identifying the subagent (`agent_id`, `agent_type`, a parent id)? Does the hook's allow work for it? |

If an experiment cannot be run as written, say why and run the nearest thing
that answers its question.

## Report

Write the results into this file under a new heading `## Results`, then
commit on a branch and open a pull request against `main` of
`joevaughan/bridge` (docs only; do not push to `main`). Include:

1. Claude Code version, tmux version, and the `permission_mode` seen.
2. A direct answer to each of (a) to (e), one or two sentences each, with the
   experiment numbers it rests on.
3. A table: experiment, what happened, the log lines that show it.
4. Anything surprising, anything you could not determine, and anything about
   driving Claude Code through tmux that may have distorted a result (for
   example a dialog that only renders when the pane is attached).
5. Your reading of what this means for `docs/PHASE2.md` section 2 ("the hook
   waits alongside the dialog") versus section 5 (the fallback). State it as
   an opinion, separately from the observations.

Do not change `docs/PHASE2.md`, the hooks, the hub or anything else. If
something in this brief conflicts with what you find, stop and ask Joe.
