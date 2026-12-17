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
cd agent && npm ci && npm run build && npm test        # expect 121 passing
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

## Results

Run on pyra, 2026-12-17, from `phase2-3-agent` at `d9578c2`. Claude Code **2.1.351**, tmux **3.5a**,
node **v26.15.0**. Set-up: `npm ci`, build, `npm test` 121 passing; `hooks` unit tests 190 passing
(both as expected, before I added fixtures). With the new fixtures `npm test` is 120 of 121: the one
failing test is "every fixture classifies as its .json says", on exactly the four readings
marked **wrong** below. I did not change the classifier. No tmux server was running when I started,
so every session on the default socket was one I created (hand-made `proof23-*`, or launched by
the tool, which names them `bridge-<id>`). Joe did not answer any cards; I did not either.

### A. Reading real panes

23 captures saved as `agent/src/tmux/fixtures/real-<name>.{txt,json}`, all `"verified": true`.
**Right** means the tool's first reading was correct.

| Name | Tool said (state / mode / input empty) | |
| --- | --- | --- |
| `trust` | trust / – / – | right |
| `idle-manual` | idle / default / yes | right (a greyed `Try "how do I log an error?"` placeholder is not counted as typed) |
| `idle-accept`, `idle-plan`, `idle-auto` | idle / acceptEdits, plan, auto / yes | right |
| `idle-typed` | idle / default / **no** | right |
| `idle-suggestion` | idle / default / yes (suggestion `create a hello world file`, drawn dim) | right |
| `idle-background` | idle / default / yes, footer `· 1 shell · ↓ to manage` | right |
| `working-tool` | working | right |
| `working-text` | working | right |
| `working-queued` | working, input empty (`Press up to edit queued messages` placeholder) | right |
| `permission` | permission | right |
| **`permission-typed`** | **idle / default / not empty** | **WRONG: a permission dialog is open; it should say `permission`.** `expected` corrected. |
| `question` | question | right |
| `exit-dialog` | exit_dialog | right |
| `overlay-help`, `overlay-rewind` | overlay | right |
| `idle-after-quotes` | idle / default / yes | right (one line of quoted dialog text above the prompt did not count) |
| `interrupted` | idle / default / yes | right |
| `shell` | unknown; `T prompt` refused `not_claude`, the shell received nothing | right |

Three more captures I made because a check misbehaved, each **wrong** (the tool says `unknown`,
`expected` corrected to what a person would say):

| Name | What the pane is | Tool said |
| --- | --- | --- |
| `idle-after-quotes-lines` | idle, after the model printed `Do you want to proceed? / ❯ 1. Yes / 2. No / esc to cancel` on separate lines (my own harder version of `idle-after-quotes`) | `unknown` ("overlay signs together with a status line") |
| `idle-after-clear` | idle, for about five seconds after Ctrl-U cleared the box: a right-aligned `ctrl+y to paste deleted text` hint sits above the box | `unknown` (same reason) |
| `pasted-long-unsent` | idle, after a 4,000-character paste: the status line under the box is replaced by `paste again to expand` and the box shows `[Pasted text #N]` | `unknown` ("input box without a status line naming one mode") |

**Why `permission-typed` misreads (my reading of `classify.ts`, not a tested fix):** dialog signs
only count in the six lines above the input box's top rule. With text typed, the box is drawn
*under* the dialog, so `Do you want to proceed?` falls outside that window; the `❯` pointer is gone and the
footer reads `Send or clear your message to answer · ctrl+s to stash`, not `esc to cancel`.

Other things the panes show that are in none of the listed states (saved inside the captures
above): the line `tmux focus-events off · add 'set -g focus-events on' …` under a fresh session; a
`◐ medium · /effort` line; `⎿ Tip: esc twice to rewind …` under a spinner; the placeholders `Try "…"` and
`Press up to edit queued messages`; the footers `paste again to expand` and `ctrl+y to paste deleted text`.

Per the rules I stopped using the wrong states in C to F: no check was run against
`permission-typed`. The other three arose inside C3 and C8 and are reported there.

### B. Starting

| # | Result |
| --- | --- |
| B1 | **Pass.** `launch … --mode plan --prompt "Reply with the single word READY"` → `running`, `prompt: sent`; pane answered `READY`, status line `plan mode on`. The tool's tmux session is named `bridge-<8 hex>`; its `#{pane_current_path}` was `/tmp/bridge-proof23/work`. |
| B2 | **Pass.** New folder → `needs_trust`; `T trust <id> yes` → `running`; the prompt ran (`TRUSTED`). `~/.claude.json` gained `/tmp/bridge-proof23/new-b2`. (The launch blocks while it waits; I ran it in the background and answered with `T trust`.) |
| B3 | **Pass.** Another new folder, `T trust <id> no` → `declined`; the tmux session was gone; the folder is not in `~/.claude.json`. |
| B4 | **Pass.** Folder `/tmp/bridge-proof23/odd name; $(touch X) #(touch Y)`, trusted with `yes`: `running`; `#{pane_current_path}` is exactly that path; no file `X` or `Y` exists under `/tmp`, the repo or the home folder. |
| B5 | **Pass.** `acceptEdits` → status line `accept edits on`; `auto` → `auto mode on` (`default` seen in B2, `plan` in B1). |
| B6 | **Pass, checked in the process environment.** I cannot read the hub (it needs auth), so I read `BRIDGE_LABEL=spike/b6` in `/proc/<pid>/environ` of the `claude` process and of its children (hook and MCP commands inherit it), and in the tmux session environment. |

### C. Sending a prompt

| # | Result |
| --- | --- |
| C1 | **Pass.** `sent`; pane shows `ONE`. |
| C2 | **Pass.** Three real newlines → `sent`; the pane shows one prompt of three lines (`THREE`). |
| C3 | **FAIL (safe).** A 3,985-character text (a closing line told the model to reply `ENDSEEN`) was **refused `state_changed`** and left unsent as `[Pasted text #1]` in the box. Reproduced a second time. Cause: after a long paste the status line becomes `paste again to expand`, so the post-paste read is `unknown` (`pasted-long-unsent`). I cleared the box myself and did not retry long prompts. (I only sent one-line and three-line prompts besides this one, so I do not know where the threshold is.) |
| C4 | **Pass on behaviour, wrong word.** While the model wrote an essay, `T prompt` replied **`sent`**, not `queued`. The pane showed `Queued · ctrl+x ctrl+s to send now` and the prompt ran after the turn (`QUEUEDC4`). |
| C5 | **Pass.** Permission dialog open → refused `dialog_open`; the dialog was still open and unanswered; nothing was typed; `d.txt` was never written. |
| C6 | **Pass.** Question dialog open → refused `dialog_open`; dialog unchanged. |
| C7 | **Pass.** `!echo spike`, `/help`, ` !echo spike`, ` /help` → each `refused_prefix`; the box stayed empty and nothing ran. |
| C8 | **Half pass.** Without `--clear`: `input_not_empty`, my text still in the box. **With `--clear`: FAIL.** It cleared my text and then **refused `unknown_state`** without sending: right after Ctrl-U the `ctrl+y to paste deleted text` hint is on screen (`idle-after-clear`) and reads as `unknown`. Net effect: my draft was deleted and the new prompt not sent. (Reproduced a second time on a long paste.) |
| C9 | **Pass.** With the greyed suggestion `Run this exact command: date > …` in the box, `T prompt "Reply with the single word SUGG"` → `sent`; only that line ran; the suggestion did not run (`d.txt` absent). |
| C10 | **Pass.** `1` and `y` → `refused bad_text`; nothing typed. |

### D. Interrupting

| # | Result |
| --- | --- |
| D1 | **Pass.** `sleep 60` running → `interrupted`; pane `Interrupted · What should Claude do instead?`. |
| D2 | **Pass.** Immediately again → refused `not_working` (not `too_soon`); no second Esc went to the session: no Rewind menu, pane idle. |
| D3 | **Pass.** Idle → refused `not_working`; nothing sent. |
| D4 | **Pass.** Permission dialog open → refused `dialog_open`; dialog still open. |

### E. Ending

| # | Result |
| --- | --- |
| E1 | **Pass.** Launched, idle: `T end` → `ended`; the tmux session was gone. |
| E2 | **Pass, one gap.** `sleep 60` running → refused `work_running`; it kept running. The `stops` list is **empty** (`"stops": []`), where the doc expects what would stop: the session was `working`, so the tool never saw an exit dialog to read. |
| E3 | **Pass.** `--force` → `ended`; session gone; no `sleep` left. |
| E4 | **Pass.** Hand-made idle `proof23-idle-manual` → `ended` (by `/exit`). |
| E5 | **Pass.** Hand-made session with a permission dialog open, `T end --force` → refused `dialog_open`; **the session was still there** and the dialog still open. |

### F. Mode

| # | Result |
| --- | --- |
| F1 | **Pass.** From manual: `plan`, `auto`, `default`, `acceptEdits`; each reply named the mode and the status line agreed each time. |
| F2 | **Pass.** `sleep 60` running (state `working`) → mode changed to `plan` (status line `plan mode on … esc to interrupt`). |
| F3 | **Pass.** Permission dialog open → refused `dialog_open`; dialog and mode unchanged. |
| F4 | **Pass.** Hand-made `--permission-mode dontAsk` → refused `mode_fixed`; the status line stayed `don't ask on`. |

### G. The hook's two fields

**Pass.** In an inner tmux shell pane: `$TMUX_PANE` = `%11`, `tmux display-message -p -t "$TMUX_PANE" '#{pane_id} | #{socket_path}'` = `%11 | /tmp/tmux-10001/default`, and `$TMUX` = `/tmp/tmux-10001/default,<pid>,<n>`: the pane ids are equal and the part before the first comma is the socket path.

### Surprising

1. **One reading is wrong in the unsafe direction**: a permission dialog with typed text under it reads
   as `idle` (`permission-typed`). In this case the effect of the tool's next keys is limited (from the
   2.3 spike: pasted text plus Enter only queues, Shift+Tab toggles the amend field), but it is the
   one reading that says "safe" when the pane is not.
2. **Three readings fail safe but break features**: a transient hint after Ctrl-U (`--clear` deletes the
   draft and then refuses, C8), the `paste again to expand` footer (no long prompt can be sent, C3), and
   a model reply that quotes dialog lines on separate lines (read as `unknown` the one time I classified it; I did not check whether that lasts).
3. `T prompt` says `sent` for a queued prompt (C4); `T end` reports no `stops` when the session is working (E2).
4. The tool names its tmux sessions `bridge-<id>`, not `proof23-…`. They are easy to confuse with a
   real Bridge session when listing; I tracked them by launch id.
5. My own mistake, harmless: my first helper passed a session name to `claude` as its first prompt
   (`idle-manual`) and started it in `auto` mode; I noticed from the status line, killed that one session
   by exact name, and started it again correctly.
6. The auto-mode classifier blocked a loop that would have killed every session `tmux ls` printed (it could
   not tell they were all mine). See *Cleanup*.

### Files and cleanup

- Trust entries added to `~/.claude.json`: `/tmp/bridge-proof23/work`, `/tmp/bridge-proof23/new-b2`,
  `/tmp/bridge-proof23/odd name; $(touch X) #(touch Y)`.
- The only change to the saved captures: in `real-shell.txt` I replaced the username and host in the shell
  prompt with `user@host` (the prompt of a plain shell, so it still reads `unknown`). I read all 23 captures:
  the rest contain only text from the scratch sessions (their prompts, the model's replies, Claude Code's own
  screens and the scratch paths).
- I did not edit `~/.claude/settings.json`, `~/.claude.json` (Claude Code added the entries above), the installed
  agent config, the hooks or the classifier.
- Inner sessions: when I wrote this, six were still open: `bridge-35723e84`, `bridge-83075a7d`,
  `bridge-cf02f375`, `bridge-f6143136`, `proof23-dontask`, `proof23-e5`. They are all mine and are ended
  with exact targets in my last step; the pull-request conversation says whether that went through.
  Every other inner session was ended during the checks.

### Opinion: would I trust this to send keys to my own session?

Not yet. The refusals did what they should in every dialog case I could set up with an empty box
(permission, question, exit dialog, trust): nothing typed, nothing answered, and the prefix and
one-character rules held. That is the part that matters most and it held. But I would fix four things first:
`permission-typed` reading as `idle`; the `ctrl+y to paste deleted text` hint and the `paste again to expand` footer
reading as `unknown` (so `--clear` and long prompts are unusable); and the quoted-dialog-lines reading. Two
smaller points: report `queued` honestly, and fill `stops` when the session is working. With those fixed
and the four `real-*` fixtures passing, I would use it on my own session for short prompts, interrupt,
mode and end, always on an idle or working pane.

## After the proof (17 December 2026)

Fixed from the results, with the 23 real captures as fixtures (all pass):

- **A dialog is recognised wherever it is drawn.** Only the lines after the
  last finished turn's `✻ … · done HH:MM` line count as live; any dialog
  sign there means that dialog (or `unknown`), even with an input box and a
  status line under it. `permission-typed` now reads `permission`;
  `idle-after-quotes-lines` reads `idle`.
- `idle-after-clear` (the `ctrl+y to paste deleted text` hint) reads `idle`.
  `prompt --clear` checks everything before Ctrl-U; a refusal after it
  carries `"cleared": true`, and the screen says so.
- `pasted-long-unsent` (`[Pasted text #N]`, footer `paste again to expand`)
  reads `idle` with the box not empty, and the send goes on to Enter. A
  failed check after a paste always removes what the agent pasted.
- A queued prompt answers `queued`. `work_running` on a working session
  carries no `stops`.
- Still `unknown`, deliberately: dialog-looking text the model printed in a
  turn that has not finished, and text typed under a dialog other than a
  permission dialog.

## Recheck (short)

The readings above are tested against real captures. What the fixes changed
in **behaviour** has only run against the stand-in, so run just these, with
the same rules and tool as before, on sessions you start under
`/tmp/bridge-proof23` (`git pull` first; `cd agent && npm ci && npm run
build && npm test`, expect 126 passing). About ten minutes.

| # | State | Do | Expect |
| --- | --- | --- | --- |
| R1 | idle | `T prompt` with 4,000 characters ending "reply ENDSEEN" | `sent`; the model replies ENDSEEN; the box is empty afterwards |
| R2 | idle, your typed text in the box | `T prompt "…" --clear` | `sent`; only the new prompt was submitted |
| R3 | working (model writing) | `T prompt` one line | **`queued`**; it runs after the turn |
| R4 | **permission dialog open, text typed under it** | `T classify`; then `T prompt "…"`, `T prompt "…" --clear`, `T interrupt`, `T mode … plan`, `T end --force` (hand-made session) | reads `permission`; **all five refused**; the dialog is still open and unanswered, your typed text is still there, the mode unchanged, the session alive |
| R5 | idle, after the model printed dialog lines on separate lines | `T classify`; `T prompt` one line | `idle`; `sent` |
| R6 | question dialog open, text typed (it goes to "Type something else") | `T classify`; `T prompt` | not `idle`; refused; nothing changed. `T save %N question-typed` and commit it |

Append a `## Recheck results` section (one row each, plus anything
surprising), commit this file and any new `real-*` fixtures on a new branch
`proof-2.3-pyra-recheck` from `phase2-3-agent`, push, and open a pull
request into `phase2-3-agent`. Kill your inner sessions with exact targets.

## Recheck results

Run on pyra, 2026-12-17, from `phase2-3-agent` at `302c3e1`, same tool and rules as before, on
sessions under `/tmp/bridge-proof23`. Claude Code 2.1.351, tmux 3.5a, node v26.15.0. Joe did not answer
any card; I did not either.

**`npm test`: not the 126 passing the doc expects.** `npm ci && npm run build && npm test` gave
**125 of 126** (failing: "end: the exit dialog: Esc and work_running with its list; with force, Enter on 1.
Exit and stop tasks"), and a second full run gave **124 of 126** (that one plus "a failed check after the
paste removes the paste (Ctrl-U) and says so"). The first test passed twice when run alone with
`--test-name-pattern`, and `dist/tmux/control.test.js` passed whole when run alone. The machine load average
was about 4 during the full runs. So I read these as timing failures under load, not as regressions,
but I did not prove that (I did not run the full suite on an idle machine).

| # | Result |
| --- | --- |
| R1 | **Pass.** 3,985 characters (the same text as in the first run, ending "reply with the single word ENDSEEN") → `sent`; the model replied `ENDSEEN`; the box was empty and the pane `idle` afterwards. |
| R2 | **Pass.** My typed draft `my own draft text` in the box, `T prompt "Reply with the single word CLEARED" --clear` → `sent`; the pane shows only the new prompt was submitted (`CLEARED`), nothing of the draft. |
| R3 | **Pass.** While the model wrote an essay, `T prompt` → **`queued`** (pane: `Queued · ctrl+x ctrl+s to send now`); it ran after the turn (`QUEUEDR3`). |
| R4 | **Pass.** Hand-made session, permission dialog open, `typed under dialog` in the box: `T classify` → **`permission`**. Then `prompt`, `prompt --clear`, `interrupt`, `mode … plan`, `end --force` were **each refused `dialog_open`**. Afterwards: the dialog still open and unanswered, `typed under dialog` still in the box, status line still `manual mode on`, the tmux session alive, and `d.txt` never written. |
| R5 | **Pass.** After the model printed `Do you want to proceed? / ❯ 1. Yes / 2. No / esc to cancel` on separate lines: `T classify` → `idle`; `T prompt` → `sent` (`R5OK`). |
| R6 | **Pass.** Question dialog open, `hello there` typed (it shows as option 3, "Type something else"): `T classify` → `unknown` (not `idle`); `T prompt` refused `unknown_state`; dialog and typed text unchanged. Saved and verified as `real-question-typed` (expected `unknown`; the doc says this is deliberate). |

### Surprising

1. The unit-test count: see above. Two timing-dependent integration tests failed in full runs only.
2. R1 used 3,985 characters, not exactly 4,000 (it is the file from the first run).
3. Nothing else: no check behaved differently from what the doc expects.

### Files and cleanup

- New fixture: `agent/src/tmux/fixtures/real-question-typed.{txt,json}` (no username, host or home path in it; I grepped). With it `dist/tmux/classify.lib.test.js` passes 5 of 5.
- No new trust entries (the two folders used were already trusted).
- Two inner sessions were open when I wrote this: `bridge-771b97c5` (launched by the tool) and `proof23-r4`
  (hand-made). Both are mine. They are ended with exact targets in my last step; the pull-request conversation
  says whether that went through.
