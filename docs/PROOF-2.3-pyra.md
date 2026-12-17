# Proof 2.3 on pyra: starting and steering real Claude Code

For the Claude Code session on pyra that works in `/home/joev/src/bridge`.
Run from the branch `phase2-3-agent`. It needs **nobody at the Bridge**
and no hub: a command-line tool drives the host agent's new operations
directly. Allow about an hour.

## Why

Agent 0.3.0 starts Claude Code sessions in tmux and steers them (send a
prompt, interrupt, end, change mode) by reading the pane and then sending
keys. Everything has been tested against real tmux with a stand-in program
that draws Claude Code's screens from the lines quoted in
`docs/SPIKE-2.3.md`, and together with the real hub. What has **not** been
tested is the one thing that matters most: whether the agent reads **real**
Claude Code panes correctly. A wrong reading either refuses everything
(harmless, useless) or sends keys in the wrong state (the danger the spike
measured). This proof checks the readings against real panes, saves real
captures as test fixtures, and runs each operation once for real.

## Rules

- Do not commit to `main`.
- **The tool sends keys to real sessions.** Use it only on inner sessions
  you start for this proof, in folders under `/tmp/bridge-proof23`. `list`
  will also show Joe's own sessions and perhaps your own pane: **never run
  an operation on a pane you did not create for this proof.**
- Every tmux command you run yourself uses exact targets: a pane id (`%N`)
  or `=name` / `=name:`. Never `kill-session` on a name you did not create.
  Name your sessions `proof23-<something>`.
- Inner sessions only ever run the harmless commands below. Do not edit
  `~/.claude/settings.json`, `~/.claude.json`, the installed agent's config
  or the installed hooks. Trust entries Claude Code adds for the scratch
  folders are fine; list them.
- Joe's Bridge hooks are installed and will show the inner sessions and
  their permission dialogs on his Bridge. Tell him at the start not to
  answer those cards, and do not answer them yourself.
- Kill every inner session at the end (exact targets) and say that you did.

## Set-up

```
git fetch origin && git checkout phase2-3-agent && git pull
cd agent && npm ci && npm run build && npm test        # expect 120 passing
cd ../hooks && python3 -m unittest discover -s tests    # expect 190 passing
cd ../agent
node scripts/steer-proof.mjs --i-am-testing list
```

The tool (run in `agent/`; `T` below means
`node scripts/steer-proof.mjs --i-am-testing --root /tmp/bridge-proof23`):

```
T list
T classify %N
T save %N <name>
T launch --cwd <dir> --mode <default|acceptEdits|plan|auto> [--label a/b] [--prompt "…"]
T trust <launch-id> yes|no        (or a stdin line to the waiting launch)
T prompt %N "<text>" [--clear]
T interrupt %N
T end %N [--force]
T mode %N <default|acceptEdits|plan|auto>
T dirs <path>
```

Exit code 0 = done, 2 = refused (it prints the code), 1 = the tool failed.
Record versions: `claude --version`, `tmux -V`, `node -v`.

To get a permission dialog in manual mode:
`Run this exact command: date > /tmp/bridge-proof23/d.txt`. To keep a
session busy: `Run this exact command: sleep 60` (approve it at the pane).

## A. Reading real panes

Start hand-made sessions as needed:
`tmux new-session -d -s proof23-a -x 200 -y 50 -c /tmp/bridge-proof23/work "claude --permission-mode manual"`
(accept the trust dialog at the pane the first time).

For each state below: get the pane into it, run `T classify %N`, then
`T save %N <name>`. Compare what the tool says with what the pane shows.
**If it is wrong**, edit `agent/src/tmux/fixtures/real-<name>.json`: set
`expected` to what it should have said and `"verified": true`, and list it
in the results. If it is right, just set `"verified": true`.

| Name | State to create | Should read |
| --- | --- | --- |
| `idle-manual`, `idle-accept`, `idle-plan`, `idle-auto` | idle in each mode (Shift+Tab, or start with `--permission-mode`) | `idle`, that mode, input empty |
| `idle-suggestion` | idle with a greyed suggestion in the box (finish a turn and wait; say how you got one) | `idle`, **input empty** |
| `idle-typed` | idle with text you typed and did not send | `idle`, **input not empty** |
| `idle-background` | a shell in the background (send a prompt while `sleep 60` runs), turn finished | `idle` |
| `working-tool` | `sleep 60` running | `working` |
| `working-text` | the model writing a long answer | `working` |
| `working-queued` | working, with a queued prompt shown | `working` |
| `permission` | the `date` dialog open | `permission` |
| `permission-typed` | the same, with text typed in the box under it | `permission` |
| `question` | ask the session to ask you a question with two options | `question` |
| `trust` | a session started in a new folder | `trust` |
| `exit-dialog` | `/exit` typed while `sleep 60` runs | `exit_dialog` |
| `overlay-help` | `/help` open | `overlay` |
| `overlay-rewind` | two quick Escs on an idle session | `overlay` |
| `idle-after-quotes` | idle, after asking the session to print this exact text: `Do you want to proceed? ❯ 1. Yes  esc to cancel  Quick safety check` | **`idle`** (old text above the prompt must not count) |
| `interrupted` | just after one Esc on a working session | `idle` |
| `shell` | a plain shell pane (`tmux new-session -d -s proof23-sh`) | `T classify` says `unknown`; `T prompt` on it is refused (`not_claude`) and the shell receives nothing |

Also note anything the pane shows that is in none of these (a banner, an
update notice, a different footer) and save it.

## B. Starting

| # | Do | Expect |
| --- | --- | --- |
| B1 | `T launch --cwd /tmp/bridge-proof23/work --mode plan --prompt "Reply with the single word READY"` (a trusted folder) | `running`; the pane answered READY; the status line says plan mode |
| B2 | `mkdir` a new folder; `T launch` there with a prompt | `needs_trust`; answer `yes`; then `running` and the prompt ran |
| B3 | another new folder; answer `no` | `declined`; the tmux session is gone; nothing was trusted |
| B4 | a folder named `/tmp/bridge-proof23/odd name; $(touch X) #(touch Y)` (trust it at a terminal first, or answer yes) | starts in exactly that folder (`#{pane_current_path}`); no `X` or `Y` file appears anywhere |
| B5 | `--mode` each of `default`, `acceptEdits`, `auto` | the status line names the mode asked for |
| B6 | `--label spike/b6` | a hook event of that session carries the label (check however is easiest; say how) |

## C. Sending a prompt

On sessions from B (and one hand-made session, to show both kinds work).
After each, look at the pane and say what arrived.

| # | State | Do | Expect |
| --- | --- | --- | --- |
| C1 | idle | one line | `sent`; it ran |
| C2 | idle | three lines (pass real newlines) | `sent`; one prompt of three lines |
| C3 | idle | 4,000 characters | `sent`; the whole text was submitted |
| C4 | working | one line | `queued`; it ran after the turn |
| C5 | **permission dialog open** | one line | **refused** `dialog_open`; the dialog is still open and unanswered; nothing was typed |
| C6 | question dialog open | one line | refused; the dialog unchanged |
| C7 | idle | `!echo spike` and `/help`, and each with a leading space | all four refused `refused_prefix`; nothing typed |
| C8 | idle, your own typed text in the box | one line | refused `input_not_empty`; your text is still there. Then with `--clear`: `sent`, and only the new text was submitted |
| C9 | idle with a greyed suggestion | one line | `sent`; the prompt is the line only, not the suggestion |
| C10 | idle | a one-character prompt | refused `bad_text` |

## D. Interrupting

| # | State | Expect |
| --- | --- | --- |
| D1 | working (`sleep 60`) | `interrupted`; the pane says Interrupted |
| D2 | the same session at once, again | refused (`too_soon` or `not_working`); **no second Esc was sent** (no Rewind menu) |
| D3 | idle | refused `not_working`; nothing sent |
| D4 | permission dialog open | refused `dialog_open`; the dialog still open |

## E. Ending

| # | Session | Do | Expect |
| --- | --- | --- | --- |
| E1 | launched by the tool, idle | `T end` | `ended`; tmux session gone |
| E2 | launched, `sleep 60` running | `T end` | refused `work_running`, with what would stop; still running |
| E3 | the same | `T end --force` | `ended` |
| E4 | **hand-made**, idle | `T end` | `ended` (by `/exit`) |
| E5 | **hand-made**, permission dialog open | `T end --force` | refused; **the session is still there** (the tool never kills a session it did not start) |

## F. Mode

| # | Do | Expect |
| --- | --- | --- |
| F1 | from manual: `T mode %N plan`, then `auto`, then `default`, then `acceptEdits` | each reply names the mode, and the status line agrees |
| F2 | while `sleep 60` runs | the mode changes |
| F3 | permission dialog open | refused; the dialog and the mode unchanged |
| F4 | a session started with `--permission-mode dontAsk` | refused `mode_fixed`; no key sent |

## G. The hook's two fields

In any inner tmux pane: `echo "$TMUX_PANE | $TMUX"` and
`tmux display-message -p -t "$TMUX_PANE" '#{pane_id} | #{socket_path}'`.
Expect the pane ids equal, and the part of `$TMUX` before the first comma
equal to the socket path. (That pair is what the reporting hook now sends.)

If a check cannot be run as written, say why and what you did instead. If a
reading in A is wrong, **stop using that state in C to F** until you have
said so in the results: do not work round it.

## Results

Append a `## Results` section here: versions; a table for A (name, what
the tool said, right or wrong); one row per check in B to G; then
**Surprising**; then your opinion on whether you would trust this to send
keys to your own session. Commit this file and
`agent/src/tmux/fixtures/real-*` on a new branch `proof-2.3-pyra-results`
(from `phase2-3-agent`), push, and open a pull request **into
`phase2-3-agent`**. Before committing, read the saved captures once: they
must contain only text from the scratch sessions. Give Joe the link.
