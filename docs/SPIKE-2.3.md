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

## Results

Run on pyra, 2026-12-17, from `main` at the merge of PR #20 plus the 2.3 brief. Claude Code
**2.1.351**, **tmux 3.5a**. The inner sessions ran in `/tmp/bridge-spike23` with the brief's
`settings23.json`; Joe's Bridge hooks ran too and he did not answer any card.

`claude --help` (the lines asked for):

- `--permission-mode <mode>`: choices `acceptEdits`, `auto`, `bypassPermissions`, `manual`,
  `dontAsk`, `plan`.
- `--session-id <uuid>`: "Use a specific session ID for the conversation (must be a valid UUID)".
- Trust: "The workspace trust dialog is skipped when Claude is run in non-interactive mode
  (via -p ...)". There is no flag that skips it in an interactive session.

Method notes. In the hook log `manual` mode shows as `permission_mode=default`. "Hook" below means
`hook23.log`. Where a row says "no hook", nothing at all was logged for that action.

### (a) Starting

| # | What happened |
| --- | --- |
| A1 | In `trusted` the first time, a **trust dialog came first** (the brief's `trusted` folder is created by the script but is not trusted until accepted). After accepting, the prompt ran **by itself**, no key: `SessionStart` (source=startup) → `UserPromptSubmit` (the text) → `Stop`, within 2 s. Repeated in the now-trusted folder: same three events, no dialog, no key. |
| A2 | New folder `fresh-NNNN`: the pane shows `Accessing workspace: <path>`, `Quick safety check: Is this a project you created or one you trust? ...`, options `❯ No, exit` / `Yes, I trust this folder`, `enter to confirm · esc to cancel`. **Highlighted by default: "No, exit".** Accept = Down, Enter (Up also moves, wrapping). **No hook event fires before it is answered** (none at all). After accepting, the command-line first prompt ran by itself. Trust is recorded in `~/.claude.json`: `projects["<folder>"].hasTrustDialogAccepted = true` (nothing is written if you decline). |
| A3 | `--session-id <uuid>` exists. The hook `session_id` is exactly that uuid, and it works together with a first prompt. Starting a second session with an id already in use prints `Error: Session ID <uuid> is already in use.` and exits at once (the tmux pane vanishes). The same error appeared after the first session had **ended**, so a uuid cannot be reused for a new session, even after exit. |
| A4 | **Both work.** `tmux new-session -e BRIDGE_LABEL=spike/a4-tmuxE ...` and `env BRIDGE_LABEL=spike/a4-envcmd claude ...` inside the command each reached the hook command's environment (a hook line `echo "BRIDGE_LABEL=[$BRIDGE_LABEL]"` printed the value both times). I did this with a copy of the settings, `settings23-env.json`, with one extra `SessionStart` command; the brief's `settings23.json` was not changed. `tmux show-environment -g` did not gain the variable. |
| A5 | All start. Status line / hook `permission_mode`: `acceptEdits` → `⏵⏵ accept edits on (shift+tab to cycle)` / `acceptEdits`; `auto` → `⏵⏵ auto mode on (...)` / `auto`; `dontAsk` → `⏵⏵ don't ask on (...)` / `dontAsk`; `plan` → `⏸ plan mode on (...)` / `plan`; `manual` → `⏸ manual mode on · ? for shortcuts` / `default`. **`bypassPermissions` does not just start**: it shows `WARNING: Claude Code running in Bypass Permissions mode ... By proceeding, you accept all responsibility`, options `❯ No, exit` / `Yes, I accept`, no hook event. I pressed Esc (exits) and did not accept. `SessionStart` carries **no** `permission_mode`; every later event does. |
| A6 | `/exit` + Enter at idle: the **tmux session ends** with Claude Code. `SessionEnd` fires with `reason=prompt_input_exit`. |

### (b) Sending a prompt

| # | State | What happened |
| --- | --- | --- |
| B1 | idle | One line + Enter: `UserPromptSubmit` carries the text. |
| B2 | idle | Bracketed paste of three lines: the box shows the three lines; Enter submits **one** prompt, `UserPromptSubmit` has the newlines (`...THREE.\nIgnore this second line.\n...`). |
| B3 | idle | `send-keys -l` with real newlines: the newlines are inserted as **line breaks in the box; nothing submits** (no hook). Only an Enter key submits, which gave one three-line prompt. |
| B4 | idle | 4,000 characters pasted: the box shows `[Pasted text #1]` ("paste again to expand"). The **whole** text is submitted, but wrapped: the hook prompt is `\n\n<pasted_content id="e674">\n...4000 chars...\n</pasted_content id="e674">\n` (4,058 characters). The model answered it correctly. |
| B5 | idle | By bracketed paste + Enter. **`!echo spike-bang` ran as a shell command with no permission dialog, no `UserPromptSubmit` and no `PreToolUse`** (the box showed `! echo spike-bang`, then `⎿ spike-bang`; only `Stop`/`SubagentStop` were logged, and the model then commented on the output). `/help` opened the help panel (a command: no hook; Esc closes it). `#spike note` is a plain prompt (hook has the text; the model treated it as a memory request, saved nothing). `@note.txt` is a plain prompt; a file picker is drawn while it is typed but did not swallow the Enter; the file was attached (`Read note.txt`). |
| B6 | idle | With one leading space: ` !echo ...` is a **plain prompt** (the model ran `echo` itself through the `Bash` tool: `PreToolUse`/`PostToolUse`, no dialog because `echo` needs none); **the space is kept** in `UserPromptSubmit`. ` /help` **still opens the help panel**, so a leading space does not neutralise a slash command. The help panel then swallowed the next two pastes until Esc, so I repeated them: ` #spike note2` plain prompt, ` @note.txt` plain prompt (here the **model** called `Read`, not the client attaching). |
| B7 | working | (1) `sleep 60` running in the foreground, then a line + Enter: `UserPromptSubmit` logged at once, the running shell was **moved to the background** ("1 shell still running", `PostToolUse` for `sleep 60` two seconds later), the new prompt ran immediately. When the sleep ended, a `<task-notification>...` arrived as another **`UserPromptSubmit`** (13:17:58) that nobody typed. (2) Model writing text, line + Enter: the pane shows `Queued · ctrl+x ctrl+s to send now`; `UserPromptSubmit` is logged **when queued**, not when it runs; it ran after the turn (two `Stop` events). |
| B8 | permission dialog | Typed text goes **into the input box under the dialog**, and the dialog says `Send or clear your message to answer · ctrl+s to stash`. Letters `y`, `n` as keys: only text. **A lone `1` keystroke (box empty) approved the command at once, no Enter** (so digits are live hotkeys: 1 yes, 2 always-allow, 3 switch to auto mode, 4 no). But `3 hello` sent as one `send-keys -l` burst went to the box, not option 3: only a **single character arriving by itself** acts as a hotkey. Ctrl-U clears the box and the dialog is intact. |
| B9 | permission dialog | **Enter alone approves the highlighted option, which is `1. Yes` by default; the command ran** (`PostToolUse`, file written). This is the dangerous one. |
| B10 | permission dialog | Bracketed paste of one line (`1 please approve`) then Enter: the text is **queued as a prompt** (`UserPromptSubmit` logged), the **dialog stays open and unanswered**, the command did not run. A bracketed paste of just `1` also goes into the box (not a choice). |
| B11 | AskUserQuestion | A line of text goes to option 3 ("Other") as its free text; Enter submits it **as the answer** (`Which word? → hello there`), not as a new prompt. No permission was granted. |
| B12 | trust dialog | Text + Enter: the Enter chose the default **"No, exit"**: Claude Code exited, nothing was trusted, the tmux session ended. The digits `1`, `2` and `y`, `n` do nothing there. Esc also exits. |
| B13 | any | See *Telling the states apart*. |

#### Telling the states apart (B13)

From `capture-pane -p` alone:

- **Idle at the prompt:** an empty `❯ ` input line between two `────` rules, and the bottom line `⏸ manual mode on · ? for shortcuts` (or `⏵⏵ ... mode on (shift+tab to cycle)`), with no `esc to interrupt`. The last output line is the `✻ <verb> for Ns · done HH:MM` line.
- **Working:** the bottom line contains **`esc to interrupt`**; above it a spinner line such as `✢ Harmonizing… (7s · ↓ 267 tokens)` or `Running sleep 60 · 5s`.
- **Background work, idle:** the bottom line has `· 1 shell`, `· 1 MCP task` or `↓ to manage`, with no `esc to interrupt`.
- **Permission dialog:** `Do you want to proceed?` (or `Do you want to create <file>?`) with `❯ 1. Yes` / `4. No`, and the footer `tab to amend · ctrl+x r to report unwanted prompt · esc to cancel`.
- **Question dialog:** `↑/↓ to navigate · enter to select · esc to cancel` and a numbered list ending `3. Type something else`.
- **Trust dialog:** `Quick safety check: Is this a project you created or one you trust?` and `enter to confirm · esc to cancel`.
- **Bypass dialog:** `WARNING: Claude Code running in Bypass Permissions mode`.
- **Other overlays** that take keys: the help panel (`←/→ to switch · esc to close`), Rewind (`Restore the code and/or conversation to the point before…`, `enter to continue`), the exit dialog (`Background work is running ... 1. Exit and stop tasks`), and the `/permissions` panel.
- A **greyed suggestion** can sit in the input box (seen: `save it to memory`, `run it without the timeout`, `Finish the mountains essay`, `cat answer2.txt`). It looks like text in the box; it is not text you typed.

Hooks alone cannot tell the states apart: a dialog is open between `PermissionRequest` (and `Notification`) and the next `PostToolUse`; an Esc at any point (C1, C2, C5) logs **nothing**, so the last event can read "working" while the pane is idle.

### (c) Interrupting

| # | State | What happened |
| --- | --- | --- |
| C1 | `sleep 60` | One Esc stops it at once: `Interrupted · What should Claude do instead?`, `No result recorded for 1 call`; the `sleep` process is gone. **No hook event at all** (no `Stop`, no `PostToolUse`). The next prompt worked immediately and its `UserPromptSubmit` was the next event. |
| C2 | model writing | Same: the text stops mid-sentence, `∷ Interrupted · What should Claude do instead?`, **no hook event**. |
| C3 | idle, empty | One Esc: nothing. **Two Escs in quick succession open the Rewind menu** (`Rewind / Restore the code and/or conversation to the point before…`, `enter to continue · esc to cancel`); one more Esc dismisses it. |
| C4 | idle, typed text | One Esc: the text **stays**. Two quick Escs **clear** it (the help panel lists "esc twice to clear input"). |
| C5 | permission dialog | One Esc **denies** it: `Did not run 1 call`, `Interrupted · What should Claude do instead?`, the file was not written, no hook event. Claude does nothing further. |
| C6 | subagent running | Claude Code ran the subagent in the **background** by itself, leaving the main agent idle. One Esc did nothing: the subagent (and its `sleep`) kept running. Stopping it needs the task list (`↓ to manage`). I did not find a way to get a *foreground* subagent to test. |
| C7 | queued prompt | While the model wrote an essay a prompt was queued; Esc stopped the essay and the **queued prompt was kept and then ran** (`QUEUED3` answered; a `Stop` was logged then). |

### (d) Ending

| # | State | What happened |
| --- | --- | --- |
| D1 | idle | `/exit` + Enter: `SessionEnd reason=prompt_input_exit`, tmux session ends (= A6). |
| D2 | working | `/exit` while `sleep 60` ran did **not** exit: a dialog `Background work is running / The following will stop when you exit: shell · sleep 60 / ❯ 1. Exit and stop tasks / 2. Move to background and exit / 3. Stay`. Enter (default 1) exited: `SessionEnd reason=prompt_input_exit`, the `sleep` was gone. No hook event until the Enter. |
| D3 | idle | One Ctrl-C: the status line shows `ctrl+c again to exit` and **reverts after a few seconds**; no exit. Two quick Ctrl-C: exits, `SessionEnd reason=prompt_input_exit`. Ctrl-D behaves the same (`ctrl+d again to exit`; two exit). |
| D4 | working | `tmux kill-session` during `sleep 61`: `SessionEnd reason=other` fired; **no `sleep` or `claude` process left** (also true with a background subagent). |
| D5 | idle | `tmux kill-session`: `SessionEnd reason=other`. |

### (e) Permission mode

| # | What happened |
| --- | --- |
| E1 | Shift+Tab (`send-keys BTab`) from `manual` gives a ring: **manual → accept edits → plan → auto → manual**. `auto` and `plan` are in it. Starting in `auto`: manual, accept edits, plan, auto. Starting in `plan`: auto, manual, accept edits, plan. Starting in `acceptEdits`: plan, auto, manual, accept edits. **`dontAsk` is outside the ring**: from it the next press goes to `manual`, then round the ring; it is never reached by cycling. `bypassPermissions` was not entered, so not tested. |
| E2 | **No hook event fires on a change.** The next `UserPromptSubmit` carries the true mode and matched the status line each time: `acceptEdits`, `plan`, `auto` (and `default` for manual). |
| E3 | **No way to set a mode by name.** The slash list has no `/mode`, `/plan` or `/accept`; `/permissions` is a rules editor (Permissions, Allow, Ask, Deny, Auto mode, Workspace tabs), not a mode setter. A change to `permissions.defaultMode` in the session's own settings file while it ran had **no effect** (status and hook stayed `auto`). The mode can be set at start with `--permission-mode`. |
| E4 | While working: Shift+Tab **changes the mode** (`manual` → `accept edits`), no hook event. With a permission dialog open: it did **not** approve and did **not** change the mode (still `manual` after Esc); it only relabelled option 1 to `Yes, and tell Claude what to do next` (the "tab to amend" field). |
| E5 | The status line (the last non-empty line of the pane) names the mode: `⏸ manual mode on · ? for shortcuts` · `⏵⏵ accept edits on (shift+tab to cycle)` · `⏸ plan mode on (shift+tab to cycle)` · `⏵⏵ auto mode on (shift+tab to cycle)` · `⏵⏵ don't ask on (shift+tab to cycle)`. Bypass was not seen (likely `bypass permissions on`; unverified). While a dialog is open, a **permission dialog replaces that line**, so the mode cannot be read then. |

### Surprising

1. **`!` is a shell escape that skips the permission system.** A prompt that begins with `!` runs the rest as a shell command with no dialog and no `UserPromptSubmit`/`PreToolUse` hook (B5). A Bridge "send a prompt" must never pass a leading `!` through. A leading space turns it into a plain prompt (B6); the space shows in the hook text.
2. **A leading `/` is always a command**, with or without a space (B5, B6). `/exit` ends the session; `/help` opens a panel that then swallows later pastes.
3. **A single keystroke `1` to `4` in an open permission dialog is a live choice, and Enter alone approves the default** (B8, B9). `3` is "switch to auto mode". A multi-character burst or a **bracketed paste** goes to the input box instead and Enter then only queues it (B8, B10). So the paste path is safe against dialogs; raw keys are not.
4. **Esc never produces a hook event** (C1, C2, C5), so an interrupted session simply goes quiet. The Bridge cannot learn "interrupted" from hooks.
5. **A prompt sent to a working session fires `UserPromptSubmit` when queued, not when it runs** (B7). Sending a prompt to a session that is running a foreground shell moves that shell to the background.
6. **`UserPromptSubmit` also fires for `<task-notification>` messages** that nobody typed (B7).
7. **Two quick Escs open Rewind** on an idle session (C3). **Two quick Ctrl-C/Ctrl-D exit** (D3).
8. **The trust dialog defaults to "No, exit" and ends the session on any Enter** (A2, B12). No hook fires before it is answered, so the Bridge learns nothing until it is accepted.
9. **A session id can never be reused**, even after the session exits (A3).
10. **tmux resolves `-t <name>` by prefix** when no session has that exact name. My own helper ran `tmux kill-session -t b` before starting a session called `b`; no session named `b` existed, so tmux would have matched any session whose name begins with `b`. At 12:29 a session named `bridge/lead` was running on pyra (listed during the 2.2 proof); at 13:23 the tmux server had **no sessions at all**. I cannot prove which of my commands removed it, but the prefix match is real (a test of `kill-session -t bri` killed my throwaway `bridgeX`) and fits the time. I changed my helper to exact targets (`=name` for sessions, `=name:` for panes) from then on, and I report it here because it bears directly on the host agent: **every tmux command the Bridge host agent runs must use exact targets (`=name`, `=name:`), and must never run `kill-session` on a name it did not create**.
11. A greyed **prompt suggestion** can sit in the input box; it is easy to mistake for typed text.

### Opinion on the design questions

**1. Can a prompt be sent blind with no risk of answering a dialog?** Not as raw keystrokes, but yes
if sent as a **bracketed paste followed by Enter**, and only after a pane check. With text in the
box, Enter queues the text and leaves a permission dialog unanswered (B10); a pasted single `1`
is also text (B10). The residual risks are not about permission dialogs: the trust dialog (any
Enter = exit), the question dialog (your text becomes the answer), and overlays (help, Rewind, the
exit dialog) that swallow or act on keys. So the host must check first, from **the pane text**: an
idle input (empty `❯ ` between rules, bottom line `? for shortcuts` or `... on (shift+tab to cycle)`,
and no `esc to interrupt`, no `Do you want`, no `enter to ...`/`esc to cancel` footer). The last hook
event is a **cross-check only**: it cannot say "idle" (Esc leaves no event; a dialog closed by Esc leaves
no event) but a last event of `PermissionRequest`/`Notification` after the last `PostToolUse` means
a dialog is probably open. Both: send only when the pane says idle **and** the hook state is not "dialog
open". Never send a bare Enter, a bare digit, or an empty prompt.

**2. Safest key sequences.**
- *Send a prompt (one line or several):* check idle; if it starts with `!`, prefix a space (or refuse);
  if it starts with `/`, treat it as a command deliberately, not as text; `tmux load-buffer` + `paste-buffer -p -d`
  with exact targets; wait ~0.3 s; `Enter` as its own call; then re-read the pane (a queued prompt shows
  `Queued`). Several lines go as one paste (B2); do not use `send-keys -l` with newlines (B3).
- *Interrupt:* **one** Esc, never two (Rewind on idle, C3). Esc also denies a dialog (C5) and leaves queued
  prompts to run (C7). Confirm from the pane (`Interrupted · What should Claude do instead?`), since no hook fires.
  A background subagent is not stopped by Esc (C6).
- *End:* idle → paste `/exit`, Enter (`SessionEnd` `prompt_input_exit`). Working → the same, then expect the
  `Background work is running` dialog and send Enter only after reading it (default "Exit and stop tasks"),
  or Esc then `/exit`. Two quick Ctrl-C/Ctrl-D also exit. `tmux kill-session -t =<name>` is the fallback:
  `SessionEnd reason=other` still fires and nothing is left behind (D4, D5).

**3. Can the permission mode be set reliably?** Partly. It cannot be set by name in a running session
(E3). It can be stepped with Shift+Tab around the ring manual → accept edits → plan → auto (at most three
presses), reading the status line after each, and only when the pane is idle or working (not with a dialog
open, E4). `dontAsk` and `bypassPermissions` are reachable only at start. Best practice: pick the mode when
launching (`--permission-mode`); treat a later change as best effort and verify it. The Bridge should learn
the real mode from **the `permission_mode` of any hook event after the SessionStart** (SessionStart has none),
and from the pane status line for the in-between time, since a change fires no event (E2).

**4. The trust dialog for a new folder.** The launcher cannot rely on a first prompt or on keys:
nothing is logged until the dialog is answered, the default is "No, exit", and any Enter without a
choice kills the session. Recommended: after `tmux new-session`, poll the pane for `Quick safety check`;
show the Bridge user a card ("Trust this folder?"); on yes, send **Down, then Enter** and confirm that the dialog
has gone; on no, Esc (or kill). Never send the first prompt until the pane is idle: the command-line
first prompt does run by itself once trust is given (A2). The Bridge should not write the
`~/.claude.json` trust entry itself (it is Claude Code's file). Folders already accepted skip the dialog.

### Housekeeping

- All inner tmux sessions and processes were killed at the end: `tmux ls` reports no server and
  no inner `claude` or `sleep` processes remain.
- Trust entry Claude Code added to `~/.claude.json`: `/tmp/bridge-spike23/trusted`. (`fresh-29767`
  and `fresh-8513` were declined/exited, so nothing was recorded for them.)
- Files outside the repo: `/tmp/bridge-spike23/*` only, plus my helper in the session scratchpad. I
  did not change `~/.claude/settings.json`, the hooks, the repo's scripts or `docs/PHASE2.md`.
  `settings23-env.json` (one extra hook line, A4) and a temporary edit of `settings23.json` (E3, restored)
  are in `/tmp/bridge-spike23`.
- Not tested: entering `bypassPermissions`, a foreground subagent, and the "Move to background and
  exit" choice.
