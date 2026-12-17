# Spike for Bridge 2.3: starting and steering a session through tmux

A brief for the Claude Code session on **pyra** that works in
`/home/joev/src/bridge`. It is self-contained, needs nobody at the Bridge,
changes nothing outside `/tmp/bridge-spike23` and this file, and installs
nothing. Allow about an hour.

## Why

Bridge 2.3 lets Joe start a Claude Code session from the Bridge, in any
folder on a host, and steer a running one from its card. His decisions
(17 December 2026):

- A started session is **ordinary Claude Code in tmux**, the same as one
  started by hand.
- Steering in the first cut: **send it a prompt, interrupt it, end it,
  change its permission mode**.
- The launch form picks a registry project or any folder, and a
  permission mode.

The host agent already types into tmux panes for "Take the keys". Steering
means the agent sends particular keys by itself, when nobody is looking at
the pane. That is only safe if we know exactly what those keys do **in
every state the session can be in**. The worst case to rule out: a prompt
sent from the Bridge lands in an open permission dialog and its Enter
approves a command.

What this spike measures:

- (a) **Starting**: the first prompt on the command line, the folder-trust
  dialog, knowing the new session's id in advance, passing a label.
- (b) **Sending a prompt** by keys: when idle, when working, and when a
  dialog is open.
- (c) **Interrupting** with Esc in each state.
- (d) **Ending** a session.
- (e) **Changing the permission mode**, and knowing which mode it is in.

## What you have

- `spikes/2.3/make_settings.sh`: writes
  `/tmp/bridge-spike23/settings23.json`, which logs **every** hook event of
  the inner session in full (`/tmp/bridge-spike23/hook23.log`, using
  `spikes/2.2/log_hook.py`), and creates `/tmp/bridge-spike23/trusted`.

## How to run

Drive a second Claude Code in tmux, as in the earlier spikes:

```
spikes/2.3/make_settings.sh
tmux new-session -d -s spike23 -x 140 -y 40 -c /tmp/bridge-spike23/trusted \
  "claude --permission-mode manual --settings /tmp/bridge-spike23/settings23.json"
```

- Record `claude --version`, `tmux -V`, and the lines of `claude --help`
  for `--permission-mode`, `--session-id` and anything about trust.
- Send text with `tmux send-keys -t <name> -l '<text>'` and the key
  separately (`tmux send-keys -t <name> Enter`), unless the experiment says
  otherwise. Read the pane with `tmux capture-pane -p -t <name>`.
- For every experiment keep: the pane text that shows the result, and the
  matching lines of `hook23.log` (event name, `permission_mode`,
  `session_id`). Times from the log.
- A new tmux session per experiment unless it says otherwise. Kill them
  when done.
- Joe's Bridge hooks are installed on pyra and will also run; inner
  sessions will show on his Bridge and a permission dialog will show as a
  card. That is harmless. **Do not answer those cards** and tell Joe at the
  start that he should not either.
- To get a permission dialog on demand in `manual` mode, ask for a harmless
  command the session has no rule for, for example
  `Run this exact command: date > /tmp/bridge-spike23/d.txt`.
- To keep the session busy for a while, ask for
  `Run this exact command: sleep 60` (approve it at the pane yourself).

## Experiments

### (a) Starting

| # | Do | Record |
| --- | --- | --- |
| A1 | Start in `trusted` with a first prompt on the command line: `claude --permission-mode manual --settings … "Reply with the single word READY"` | Does the prompt run at once, with no key pressed? Which hook events fire, in what order? |
| A2 | The same in a **new, never-used folder** (`mkdir /tmp/bridge-spike23/fresh-$RANDOM`) | Is there a trust dialog? Its exact text and options, which is highlighted, which key accepts. Does any hook event fire **before** it is answered? After accepting, does the first prompt run by itself? Where is the trust recorded (name the file and key only)? |
| A3 | Start with `--session-id <a uuid you generate>` (check the flag exists and its spelling) | Is the hook events' `session_id` that uuid? Does it work together with a first prompt? What happens if the id is already in use? |
| A4 | Start with a label: `tmux new-session -d -e BRIDGE_LABEL=spike/a4 …` and, separately, `env BRIDGE_LABEL=spike/a4 claude …` inside the command | Which of the two reaches hook commands' environment? (Add a line to the hook command if needed to print it; say what you changed.) |
| A5 | Start once with each mode `claude --help` lists for `--permission-mode` (do **not** test a bypass/skip-permissions mode beyond checking whether it starts or asks to confirm; exit at once) | For each: does it start, what does the pane's status line say, and what `permission_mode` do the hook events carry? |
| A6 | In A1's session, type `/exit` | Does the tmux session end when Claude Code exits? Does `SessionEnd` fire, with what `reason`? |

### (b) Sending a prompt

| # | State | Do | Record |
| --- | --- | --- | --- |
| B1 | idle | one line + Enter | Baseline: `UserPromptSubmit` carries the text. |
| B2 | idle | three lines, sent as a bracketed paste: `tmux load-buffer -b sp <file>` then `tmux paste-buffer -p -d -b sp -t <name>`, then Enter | One prompt of three lines, or three prompts? What does the input box show? The `UserPromptSubmit` text. |
| B3 | idle | the same three lines with `send-keys -l` (no bracketed paste) | What happens at each newline? |
| B4 | idle | a 4,000-character single paste, then Enter | Is it collapsed in the box ("Pasted text")? Is the whole text submitted? |
| B5 | idle | each of these as its own prompt, by bracketed paste + Enter: `!echo spike-bang`, `/help`, `#spike note`, `@` followed by a file name | Which are treated as something other than a plain prompt (shell mode, a command, memory, a file picker)? Exactly what happened. Did `!echo` run a shell command with no permission dialog? |
| B6 | idle | the same four, each with **one leading space** | Does a leading space make them plain prompts? Is the space kept in `UserPromptSubmit`? |
| B7 | working (`sleep 60` running) | one line + Enter | Queued? When is `UserPromptSubmit` logged? Does it run after the turn? What does the pane show meanwhile? |
| B8 | **permission dialog open** | one line of text, **no Enter** | Where does the text go? Does any letter or digit act as a choice in the dialog (try text starting with `1`, `2`, `y`, `n`)? |
| B9 | **permission dialog open** | Enter alone | Does Enter choose the highlighted option, and which option is highlighted by default? (This is the dangerous one. Use the harmless `date` command.) |
| B10 | **permission dialog open** | a bracketed paste of one line, then Enter | Same questions as B8 and B9 for a paste. |
| B11 | AskUserQuestion dialog open (ask the session to ask you a question with two options) | a line of text, then Enter | Where does it go; what gets chosen? |
| B12 | the trust dialog of A2 open | a line of text, then Enter | Where does it go; what gets chosen? |
| B13 | any state | From the pane text alone (`capture-pane`), what reliably tells these apart: idle at the prompt, working, a permission dialog, a question dialog, the trust dialog? Quote the distinguishing lines. |

### (c) Interrupting

| # | State | Do | Record |
| --- | --- | --- | --- |
| C1 | working (`sleep 60`) | Esc once | Does it stop? Pane text. Which hook events fire (`Stop`? `PostToolUse`? none?) and what does the next event say? Is the session usable at once? |
| C2 | working, model writing a long answer (ask for 400 words) | Esc once | Same. |
| C3 | idle, empty input | Esc once; then Esc twice quickly | Anything? (Does a double Esc open a rewind or history menu? How is it dismissed?) |
| C4 | idle, text typed but not sent | Esc once | Is the typed text cleared? |
| C5 | permission dialog open | Esc once | Denied? What does Claude do next? |
| C6 | a subagent running (ask for one that runs `sleep 60`) | Esc once | What stops: the subagent, the main agent, both? |
| C7 | a queued prompt waiting (as B7) | Esc once | Is the queued prompt dropped, kept, or run? |

### (d) Ending

| # | State | Do | Record |
| --- | --- | --- | --- |
| D1 | idle | `/exit` + Enter | Baseline (A6). |
| D2 | working (`sleep 60`) | `/exit` + Enter | Is it queued, or does it exit? |
| D3 | idle | Ctrl-C once; twice; Ctrl-D once; twice (`send-keys C-c`, `C-d`) | Which sequence exits, and what does the pane say in between? |
| D4 | working | `tmux kill-session -t <name>` | Does `SessionEnd` fire (reason)? Is any `sleep` or `claude` process left (`pgrep`)? |
| D5 | idle | `tmux kill-session` | Does `SessionEnd` fire? |

### (e) Permission mode

| # | Do | Record |
| --- | --- | --- |
| E1 | Start in `manual`; send Shift+Tab (`send-keys BTab`) repeatedly, reading the pane after each | The full cycle, in order, with the status-line text of each mode. Is `auto` in it? Is plan mode? Does the cycle differ when started in another mode (try starting in `auto`)? |
| E2 | After each Shift+Tab in E1 | Does **any** hook event fire on the change? If not, send a trivial prompt and record the `permission_mode` of its `UserPromptSubmit`: does it match the status line? |
| E3 | Look through `/help` and the slash-command list | Is there any way to set a mode **by name** (a slash command, a setting that takes effect in a running session)? If so, try it. |
| E4 | Shift+Tab while working (`sleep 60`), and while a permission dialog is open | Does the mode change? Does it affect the open dialog (for example, switching to an accepting mode approves it)? |
| E5 | In the pane text | The exact line(s) that name the current mode, for each mode, so a program could read it. |

If an experiment cannot be run as written, say why and run the nearest thing
that answers its question. If something surprising turns up that bears on
"keys sent blind into a session", follow it for a few minutes and report it.

## Rules

- Do not commit to `main`.
- Do not edit `~/.claude/settings.json`, `~/.claude.json`, or the Bridge
  hooks. Trust entries that Claude Code itself adds for the scratch folders
  are fine; list them.
- Every inner session runs under `/tmp/bridge-spike23` and only ever runs
  the harmless commands above.
- Kill every inner tmux session and leftover process at the end, and say
  that you did.

## Report

Write the results into this file under a new heading `## Results`: versions,
one row per experiment (what happened, with the pane or log line that shows
it), then **Surprising**, then your opinion on these design questions:

1. Can a prompt be sent blind with no risk of answering a dialog? If not,
   what check must the host make first, and from what (the pane text, the
   session's last hook event, both)?
2. What is the safest key sequence for each of: send a prompt (one line and
   several), interrupt, end.
3. Can the permission mode be set reliably, and how should the Bridge learn
   the mode a session is really in?
4. How should the launcher deal with the trust dialog for a new folder?

Commit only this file on a new branch `spike-2.3-results`, push, and open a
pull request into `main`. Give Joe the link.
