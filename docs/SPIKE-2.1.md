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

## Results

Run on pyra on 17 December 2026, between 05:35 and 05:48 local time. Each
experiment was run once.

### 1. Versions and mode

- Claude Code **2.1.351** (the outer session and the inner one), tmux **3.5a**.
- The log shows `permission_mode=default` for every experiment. The inner
  session was started with `--permission-mode manual`, see *Deviations*.

### 2. Direct answers

- **(a) Does the terminal's dialog appear while the hook is still running?**
  Yes. The dialog was on screen within about a second of the hook's `EVENT`
  line and stayed up for the whole sleep, 40 s in experiment 2, and it was
  still there after the hook woke and gave no decision. (Experiments 1, 2, 3.)
- **(b) If the person answers at the terminal first, what happens to the hook?**
  It depends on the answer. *Approve* (experiment 3): the command ran at
  once and the hook was **not signalled**. It kept sleeping to its own end
  (`woke`, `exit` at +40 s) and nothing logged `SIGNAL`, `OUTPUT FAILED` or
  `parent gone`. *Deny* (experiment 6): the hook received **SIGTERM** at the
  instant of the key press. Whether the difference is approve against deny,
  or the deny interrupting the turn, is not established (one run each).
- **(c) If the hook answers while the dialog is showing, does the dialog go
  away?** Yes, for both answers. `allow` at 15 s closed the dialog, ran the
  command with no key pressed, and the transcript says "Allowed by
  PermissionRequest hook" (experiment 4). `deny` closed it, the command did
  not run, and Claude quoted the hook's message back (experiment 5).
- **(d) Does `PermissionRequest` fire for `AskUserQuestion`, and can the hook
  answer?** Yes to both. The event has `permission_suggestions: null` and
  `tool_input` is `{"questions": [{"question", "header", "options":
  [{"label", "description"}], "multiSelect"}]}`. The question was shown while
  the hook slept. Returning `decision.updatedInput` with an added
  `"answers": {"<question text>": "<option label>"}` closed the question and
  Claude reported the chosen option (experiment 8). The same answer through
  `PreToolUse` also reaches Claude, but the question is never shown while the
  hook runs, and no `PermissionRequest` event follows (experiment 9).
- **(e) What happens when the hook times out?** Claude Code sends the hook
  **SIGTERM** exactly at the configured timeout (+20.0 s in experiment 10).
  The dialog stays up, nothing is printed on screen, and it works normally:
  approving it ran the command.

### 3. Experiments

| # | Mode | What happened | Log lines |
| --- | --- | --- | --- |
| 1 | `none:2` | Dialog visible at 05:37:13, one second after the event. Option 1 ran the command. | `05:37:12 EVENT PermissionRequest tool=Bash permission_mode=default` / `woke` 05:37:14 |
| 2 | `none:40` | Dialog from 05:38:40 to past 05:39:25. It stayed after the hook woke with no decision. | `05:38:40 EVENT` ... `05:39:20 woke` / `exit` |
| 3 | `none:40` | Approved at 05:39:38 (0.02 s after the dialog was seen). Command ran at once. The hook stayed alive (pids 288109 and 288111 until 05:40:18). | `05:39:37 EVENT`, then `05:40:18 +40.0s woke`, `exit`. No `SIGNAL`. |
| 4 | `allow:15` | Dialog 05:40:41, hook allowed 05:40:56, dialog gone, command ran. Transcript: "Allowed by PermissionRequest hook". | `05:40:56 OUTPUT {... "decision": {"behavior": "allow"}}` |
| 5 | `deny:15` | Dialog closed at 05:41:30. Command not run. Claude quoted the message. | `05:41:30 OUTPUT {... "behavior": "deny", "message": "spike: denied from the hook on purpose"}` |
| 6 | `allow:40` | Denied at the terminal (key 4) at 05:41:57. Terminal won, command never ran, screen showed "Interrupted". The hook got SIGTERM at once and never printed `allow`. | `05:41:51 EVENT`, `05:41:57 +5.5s SIGNAL SIGTERM received`, `exit` |
| 7 | `always:10` | Needs a command whose suggestion is `addRules`, see *Deviations*. First request (05:44:20) prompted. The hook rewrote the suggestion's destination to `session`. The identical request at 05:44:38 got **no dialog and no new `EVENT`** and was allowed. A different command (05:44:54) prompted again. No `settings*.json` was written under `/tmp/bridge-spike/work/.claude` or `~/.claude`. | `permission_suggestions [{"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "curl -s -m 2 http://127.0.0.1:9/"}], "behavior": "allow", "destination": "localSettings"}]`, then `OUTPUT ... "updatedPermissions": [{... "destination": "session"}]` |
| 8 | `answer:15` | Question on screen at 05:45:29 while the hook slept. Closed at 05:45:37. Claude: "You chose red." | `05:45:22 EVENT PermissionRequest tool=AskUserQuestion`, `permission_suggestions null`, `05:45:37 OUTPUT ... "answers": {"Do you prefer red or blue?": "Red"}` |
| 9 | `answer:15`, `SPIKE_PRETOOL=1` | Question **never shown**. The session showed "working" from 05:46:04 to 05:46:20. Claude got the answer ("You chose red"). No `PermissionRequest` event. | `05:46:04 EVENT PreToolUse tool=AskUserQuestion`, `05:46:19 OUTPUT {... "permissionDecision": "allow", "updatedInput": {... "answers": ...}}` |
| 10 | `none:60`, timeout 20 | Dialog from 05:46:43. Hook killed at 05:47:03. Dialog stayed and approving it ran the command. | `05:47:03 pid=300404 +20.0s SIGNAL SIGTERM received`, `exit` |
| 11 | `allow:15` | A subagent (run in the background) made the request. The event has two extra keys, **`agent_id` and `agent_type`**. The hook's allow worked: `out11.txt` was written. | `keys=['agent_id', 'agent_type', 'context_window', 'cwd', ...]`, `05:47:50 OUTPUT ... "behavior": "allow"` |

### 4. Deviations, surprises and limits

- **The brief's launch line shows no dialogs on this machine.**
  `~/.claude/settings.json` sets `permissions.defaultMode` to `auto`, so the
  inner session started in auto mode and ran the command with no dialog and
  no hook event. That run was discarded. `--permission-mode` has no `default`
  choice in 2.1.351; `manual` gave `permission_mode=default` in the hook input.
- **`echo spike-N` on its own never prompts.** Even in manual mode Claude Code
  runs a plain `echo` without asking, so the hook never fires. Every
  experiment except 7's rerun, 8 and 9 used `echo spike-N > outN.txt` (the file is
  written into `/tmp/bridge-spike/work`), which prompts and still matches the
  hook's `echo spike-` test. Its suggestion is `addDirectories`, not
  `addRules`: the hook forwards only `addRules`, so a first run of
  experiment 7 sent `updatedPermissions: []` and the identical request
  prompted again (it was not allowed silently). Experiment 7 was repeated
  with `echo spike-7e && curl -s -m 2 http://127.0.0.1:9/ ; true`, whose
  suggestion is an `addRules` entry. (Two probe commands for this were denied
  at the dialog and never ran.) `echo ... | tee file` gives
  `addDirectories` plus `setMode acceptEdits`.
- **Folder trust.** The inner session asked to trust `/tmp/bridge-spike/work`
  and I accepted. Claude Code recorded that in `~/.claude.json`
  (`projects["/tmp/bridge-spike/work"].hasTrustDialogAccepted`), which is
  outside `/tmp/bridge-spike`. Nothing else outside it changed: the repo was
  clean and `~/.claude/settings.json` was not touched.
- **Driving through tmux.** The first Enter after a fresh start, or after
  `/clear`, was twice swallowed when sent in the same `send-keys` call as the
  text; sending text and Enter separately fixed it. Nothing was ever attached,
  so I cannot say whether an attached client renders differently. tmux
  warned "focus-events off". Timings are from 1 s polling and a log with 1 s
  resolution. Each experiment ran once. My first screen-state check missed the
  question UI's footer, so it showed "idle" while the question was visible in
  experiment 8; the screen text was checked directly.
- **Not determined:**
  - Whether a subagent's request shows a dialog in the main pane (experiment
    11 polled "idle" throughout and no snapshot was taken mid-wait).
  - The values of `agent_id` and `agent_type` (the hook logs key names only).
  - Whether the question in experiment 8 can still be answered at the
    terminal while the hook waits (not tried).
  - Whether the SIGTERM in experiment 6 comes from denying or from the
    interrupt (Esc was not tried).
  - Whether the hub saw the inner sessions: Joe's reporting hooks ran for
    them too (host `pyra`, working folder `/tmp/bridge-spike/work`) without
    visible interference, but the hub now returns 401 to an unauthenticated
    read, so I could not look.

### 5. What this means for PHASE2.md (opinion)

The observations favour section 2, "the hook waits alongside the dialog",
over the section 5 fallback. The dialog is up for the whole wait (a), so a
waiting hook does not lock Joe out of his terminal, and rule 3 holds. A
hub answer closes the dialog by itself (c), and a timeout leaves a working
dialog behind (e). That matches the doc's "print nothing and exit 0" design.

Three things in section 2 need adjusting. First, "the hub must learn at
once" cannot rely on the hook being told: after an *approve* at the terminal
the hook is left running unaware (b), so the decide hook should watch for the
session moving on (the reporting hook's `PostToolUse`, as the hub already
sees it) and exit, or the card stays up until the hook's timeout. After a
*deny* the hook gets SIGTERM and can clear its card on the way out. Second,
put the answer to `AskUserQuestion` on `PermissionRequest`, not
`PreToolUse`: the PreToolUse route hides the question for as long as the hook
waits (d), which is the lock-out section 5 is written to avoid. Third,
"always allow" from a card is possible but the hook must rewrite
`destination` from `localSettings` to `session` as the spike hook does,
because the unmodified suggestion would write a settings file; a rule built
from `addDirectories` suggestions is a different shape and the hook needs to
decide what to do with it.

I would keep section 5 only as the answer for hosts where the decide hook is
off. I would not call this settled until the untried cases above (answering a
question at the terminal while the hook waits, and Esc) have been run once.
