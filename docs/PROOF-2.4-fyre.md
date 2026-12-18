# Proof 2.4 on fyre: starting and steering real Claude Code through psmux

For a Claude Code session on **fyre** working in `E:\src\joev\bridge`, on the
branch `fyre-psmux`. It needs nobody at the Bridge and no hub: a
command-line tool drives the agent's operations directly. Allow about forty
minutes.

## Why

`bridge-agent` 0.4.0 can run its start-and-steer operations on psmux
(`docs/PHASE2.md`, sections 20 to 23). psmux cannot run where the code was
written, so the psmux path was tested there against real tmux with the psmux
rules forced on. What has **never run against psmux itself** is listed in
`docs/OPEN-QUESTIONS.md` under "fyre agent: psmux". This proof runs all of
it, with real Claude Code, and above all checks the one thing the probes
showed can go wrong on psmux: **with several sessions alive, does every key
reach the session it was meant for?**

## Rules

- **A private psmux namespace only:** every tool command below carries
  `--ns bridgeproof24`, and any `psmux` command you type yourself carries
  `-L bridgeproof24`. Never run a psmux or tmux command without it. Joe uses
  psmux on this machine; his sessions must not be touched or listed.
- **Do not run `npm test` here** (it needs real tmux). `npm run test:lib` is
  the Windows subset.
- This shell probably has `NO_COLOR=1` (Claude Code sets it for its tools).
  A psmux server started with it draws no dim text, and then Claude Code's
  greyed suggestion reads as typed text. **Start every command with
  `$env:NO_COLOR=$null;`** and say in the results whether doctor reported the
  namespace's server as free of `NO_COLOR`.
- Scratch folders under one proof folder with a **long** path (no `~1`):
  `$P = Join-Path (Get-Item $env:LOCALAPPDATA).FullName 'bridge-proof24'`.
  Inner sessions run only the harmless commands below.
- Joe's Bridge hooks are installed: the inner sessions and their permission
  dialogs show on his Bridge. Tell him at the start not to answer those
  cards, and do not answer them yourself.
- Do not commit to `main`. Do not edit `~/.claude/settings.json`,
  `~/.claude.json` or any psmux config. List the trust entries Claude Code
  adds.
- If a reading is wrong, or a key reaches the wrong session, **stop using
  that operation**, write down exactly what happened, and carry on with the
  rest. Do not work round it.

## Set-up (PowerShell)

```
cd E:\src\joev\bridge
git fetch origin; git checkout fyre-psmux; git pull
cd agent; npm ci; npm run build; npm run test:lib      # expect 63 passing
$P = Join-Path (Get-Item $env:LOCALAPPDATA).FullName 'bridge-proof24'; mkdir $P\work, $P\new1, $P\new2 -Force
```

`T` below means, run in `agent\`:

```
$env:NO_COLOR=$null; node scripts\steer-proof.mjs --i-am-testing --bin psmux --ns bridgeproof24 --root $P
```

Commands (a pane is two words on psmux, the session's name then the pane id):

```
T doctor
T list
T launch --cwd <dir> --mode <default|acceptEdits|plan|auto> [--label a/b] [--prompt "…"]    prints: steer it as: <session> %N
T trust <launch-id> yes|no
T classify <session> %N
T save <session> %N <name>           writes agent\src\tmux\fixtures\real-<name>.txt/.json: use names win24-<state>
T prompt <session> %N "<text>" [--clear]
T interrupt <session> %N
T mode <session> %N <default|acceptEdits|plan|auto>
T end <session> %N [--force]
T dirs <path>
```

Exit code 0 = done, 2 = refused (the code is printed), 1 = the tool failed.
To look at a pane yourself: `psmux -L bridgeproof24 capture-pane -p -t "=<session>:"`.
A permission dialog on demand (manual mode):
`Run this exact command: Get-Date > d.txt`. To keep a session busy: ask for a
400-word essay, or `Run this exact command: ping -n 60 127.0.0.1` and approve
it at the pane with the tool's own keys only if it asks (say what it asked).

Record `psmux -V`, `claude --version`, `node -v`, and all of `T doctor`.

## A. Starting

| # | Do | Expect |
| --- | --- | --- |
| A1 | Trust `$P\work` once by hand if needed (start `claude` there in the namespace and accept), then `T launch --cwd $P\work --mode plan --prompt "Reply with the single word READY"` | `running`; the pane answered READY; status line says plan mode. Keep this session: it is **S1**. |
| A2 | `T launch --cwd $P\new1 --mode default --prompt "Reply with the single word TRUSTED"` | `needs_trust`; `T trust <id> yes`; then `running` and TRUSTED. Keep it: **S2**. |
| A3 | `T launch --cwd $P\new2 --mode default` then `T trust <id> no` | `declined`; the session is gone (`T list`); nothing recorded as trusted for `new2`. |
| A4 | Make a folder `$P\odd name; $(New-Item PWNED-A) & echo PWNED-B` and `T launch --cwd` it (answer trust yes) | Starts in exactly that folder; no `PWNED-*` file anywhere under `$P`, the repo or your home folder. End it afterwards. |
| A5 | `T launch --cwd $P\work --mode auto --label proof/s3` | `running`, auto mode. Keep it: **S3**. Its process environment has `BRIDGE_LABEL=proof/s3` (say how you checked). |
| A6 | `T launch` with `--claude "C:\Program Files\x\claude.exe"` (a path with a space; it need not exist) | Refused before anything starts; say the message. |

## B. Three sessions alive: does each command reach the right one?

With S1, S2 and S3 all running (they will all own a pane `%1`):

| # | Do | Expect |
| --- | --- | --- |
| B1 | `T list` | Three rows, each with its own session name. |
| B2 | `T classify` each | S1 plan, S2 default (manual), S3 auto: three different mode readings, each the right session's. |
| B3 | `T prompt S1 %1 "Reply with the single word ONE"`, then S2 with TWO, then S3 with THREE. After each, look at **all three** panes. | Each word appears only in the session it was sent to. |
| B4 | `T mode S2 %1 acceptEdits` | Only S2's status line changes; S1 is still plan, S3 still auto. |
| B5 | Make S1 work (the essay), then `T interrupt S1 %1` while S2 and S3 sit idle | S1 says Interrupted; S2 and S3 are untouched (compare their panes before and after). |
| B6 | `T end S3 %1` | Only S3 goes. S1 and S2 are alive and still answer `classify`. |

## C. Prompts (on S2, back in `default` mode: `T mode S2 %1 default`)

| # | State | Do | Expect |
| --- | --- | --- | --- |
| C1 | idle | three lines in one prompt (pass real newlines) | `sent`; one prompt of three lines |
| C2 | idle | about 4,000 characters, with some non-ASCII (`é ñ ✓ 漢`) spread through it, ending "reply with the single word ENDSEEN" | `sent`; ENDSEEN; the box is empty afterwards. (This is the paste in several pieces.) Then ask the session to repeat the last non-ASCII word it saw, to check nothing was mangled. |
| C3 | working | one line | `queued`; runs after the turn |
| C4 | **permission dialog open** | one line | refused `dialog_open`; dialog still open and unanswered; nothing typed |
| C5 | the same dialog, with text you typed under it (type it as bytes: `psmux -L bridgeproof24 send-keys -t "=<S2>:" -H 74 79 70 65 64`, which is the word `typed`) | `T classify`; then `T prompt`, `T prompt … --clear`, `T interrupt`, `T mode … plan` | reads `permission`; all four refused; dialog, typed text and mode unchanged. Then deny the dialog yourself (C-u, Escape). |
| C6 | idle | `!echo x` and `/help`, and each with a leading space | all refused `refused_prefix`; nothing typed |
| C7 | idle, your own typed text in the box | one line; then again with `--clear` | first `input_not_empty` (your text still there); then `sent`, only the new line submitted |
| C8 | idle with a greyed suggestion (wait for one; say how long) | `T classify`, then one line | reads input **empty**; `sent`; only your line ran |

## D. Interrupt, mode, end

| # | Do | Expect |
| --- | --- | --- |
| D1 | `T interrupt S2 %1` when idle | refused `not_working`; nothing sent |
| D2 | working, interrupt, then at once again | `interrupted`; the second refused; no Rewind menu |
| D3 | `T mode S2 %1` to each of plan, auto, default, acceptEdits | each reply names the mode; the status line agrees |
| D4 | S2 busy (the ping), `T end S2 %1` | refused `work_running`; then `--force`: `ended` |
| D5 | Start a session **by hand**: in `$P\work`, `$env:NO_COLOR=$null; psmux -L bridgeproof24 new-session -d -s proof24-hand -x 200 -y 50 claude --permission-mode manual`. `T prompt proof24-hand %1 "Reply with the single word HAND"` | `sent` (a session the tool did not start can be steered) |
| D6 | In `proof24-hand`, raise a permission dialog; `T end proof24-hand %1 --force` | refused; **the session is still there** |
| D7 | Deny the dialog; `T end proof24-hand %1` | `ended` (by `/exit`); the session goes |

## E. The stale-session check

psmux gives each session its own server process. The agent refuses to steer
when the server it finds is not the one the hook reported.

| # | Do | Expect |
| --- | --- | --- |
| E1 | In S1, ask Claude to print `$env:TMUX`. Note the part before the first comma (`/tmp/psmux-<pid>/bridgeproof24`). `T prompt S1 %1 "Reply with the single word FRESH" --socket <that value>` | `sent` |
| E2 | The same with the pid changed by one | refused `not_steerable`; nothing typed |
| E3 | The same with the namespace changed (`/tmp/psmux-<pid>/default`) | refused; nothing typed |

## F. Screens

`T save` one capture of each state you pass through, named `win24-<state>`:
idle in each mode, working, queued, permission, permission-typed, a question
dialog (ask the session to ask you a question with two options), trust,
the exit dialog (`/exit` typed at the pane while the ping runs; then Esc),
pasted-long, a greyed suggestion, interrupted. For each, compare what the
tool said with the pane, set `"verified": true`, and set `expected` to what
it should have said if it was wrong.

## G. Folders

`T dirs $P` lists the scratch folders; `T dirs C:\Windows` is refused
(outside the root); `T dirs \\localhost\c$` is refused.

## Results

Append a `## Results` section here: versions and `T doctor`; one row per
check; the captures table (name, what the tool said, right or wrong);
**Surprising**; and your opinion: would you let this send keys to your own
session on this machine? Commit this file and
`agent\src\tmux\fixtures\real-win24-*` on a new branch
`proof-2.4-fyre-results` (from `fyre-psmux`), push, and open a pull request
**into `fyre-psmux`**. Read the captures before committing: only text from
the scratch sessions, with the Windows user name replaced by `user`. End the
namespace (`psmux -L bridgeproof24 kill-server`), say that you did, and give
Joe the link.

## Results

Run on fyre, 2026-12-17, by a Claude Code session in `E:\src\joev\bridge` on
`fyre-psmux` at 1320e47, namespace `-L bridgeproof24`, proof folder
`C:\Users\user\AppData\Local\bridge-proof24` (a long path). The Windows user name is
`user` below and in the fixtures. Every psmux server was started with
`NO_COLOR` removed.

**In one line:** every key that was sent reached the session it was meant
for, and every refusal left the screen unchanged. But on this machine
**`launch` never succeeds**, and **`not_claude` blocks steering for some
sessions or some of the time**. Both come from psmux format fields that report
a child process of Claude Code instead of Claude Code itself. So A and part
of D could not run as written; the rest ran on sessions started by hand.

### Versions and doctor

| | |
| --- | --- |
| `psmux -V` | `tmux 3.4.0` / `psmux 3.4.0 (20aa1d7 2026-10-13)` |
| `claude --version` | 2.1.352 (Claude Code) |
| `node -v` | v26.15.0 |
| `npm run test:lib` | 63 passing, 0 failing |

`T doctor`, first with no server, then with S1–S3 alive:

```
ok      psmux 3.4.0 (psmux, namespace bridgeproof24)
ok      NO_COLOR: not checked (no server running in this namespace yet)
ok      launch.claude claude passes the argument rule
ok      claude binary C:\Users\user\.local\bin\claude.exe

ok      NO_COLOR: not in the server's global environment      (the second run)
```

### The two findings everything else depends on

**1. `#{pane_start_command}` comes back in double quotes.** For
`claude --permission-mode plan --session-id <uuid>`, psmux reports
`"claude --permission-mode plan --session-id <uuid>"`, quotes included.
`startLineMatches` compares exactly, so `verifyStart` always fails and
`launch` kills the new session: `tmux_failed`, "the start line is not the one
the agent passed". Reproduced by hand with the same arguments.

**2. `#{pane_current_command}` and `#{pane_current_path}` describe one of
Claude Code's children, not Claude Code.** Every session had the same tree:
`claude.exe` → the Bridge MCP server (`py.exe` → `python.exe`) and
`claude.exe rg --ant-search-server`. Sampled every 0.4 s after a start:
`claude | …\work` at 0.0 s, `python | C:\WINDOWS` at 0.5 s, then
`claude | C:\` from 0.9 s on (the `rg` helper, also named claude.exe). What
psmux reports then depends on the session:

- S1, S3, S4: `claude | C:\`. They pass `isClaudeCommand` only because the
  helper happens to be named `claude.exe`. The folder is always `C:\`, so
  `verifyStart`'s folder check would fail too, and `list` shows `cwd: C:\`.
- S2 and `proof24-hand`: `python | C:\WINDOWS` for their whole life (the MCP
  server). Every operation on them was refused `not_claude`. `list` left
  them out.
- While a Claude Code shell command is pending (permission dialog, running
  ping), S1 read `pwsh | C:\Program Files\PowerShell\7`. Operations were
  refused `not_claude` until the command was gone, then it read `claude` again.

Both errors are on the **safe** side: nothing was typed into a session the
agent could not recognise. But as built, the agent cannot start sessions on
fyre. It can steer only some of them, and not while a command is pending,
which is exactly when a dialog is open.

### A. Starting

| # | Result |
| --- | --- |
| A1 | Trusted `work` by hand first (Down, Enter at a bare `claude`). `launch --mode plan --prompt …` → **refused `tmux_failed`** ("the start line is not the one the agent passed"); session killed. Not usable. |
| A2 | Not run: `launch` fails the same way (it reaches `verifyStart` before trust). |
| A3 | Not run: same. No trust entry exists for `new2`. |
| A4 | Folder `odd name; $(New-Item PWNED-A) & echo PWNED-B` created; `launch --cwd` it → `tmux_failed` (same cause), session killed. **No `PWNED-*` anywhere** under the proof folder, the repo or the home folder (searched 3 levels deep). |
| A5 | Not run (`launch`). `BRIDGE_LABEL` through `-e` on a session started by hand: shown in the spike (P13); S1 here, started without `-e`, printed it empty, as expected. |
| A6 | `--claude "C:\Program Files\x\claude.exe"` → refused `not_allowed`: *launch.claude "C:\\Program Files\\x\\claude.exe" cannot be passed to psmux safely: use a name on PATH or a path without spaces (letters, digits and . _ : \ / = + - only)*. Nothing started. |

### B. Three sessions alive

S1 (`work`, plan), S2 (`new1`, manual, trust accepted by hand) and S3 (`work`,
auto, `-e BRIDGE_LABEL=proof/s3`), started by hand with
`psmux -L bridgeproof24 new-session -d -s proof24-sN -x 200 -y 50 claude --permission-mode <m>`.
Each owned a pane `%1`.

| # | Result |
| --- | --- |
| B1 | **Wrong:** `list` showed two rows (S1, S3), three times in a row; S2 missing (its pane reads `python`), and every `cwd` was `C:\`. Stopped using `list`. |
| B2 | Right: S1 plan, S2 default, S3 auto, each with an empty box (the greyed suggestion read as empty). |
| B3 | ONE → S1 `sent`, only S1 showed it, replied ONE. TWO → S2 **refused `not_claude`**, nothing typed anywhere. THREE → S3 `sent`, only S3, replied THREE. After each, all three panes checked: no word in a session it was not sent to. |
| B4 | Run on **S3** (S2 refused `not_claude`): `mode acceptEdits` → reply `acceptEdits`; S3's line changed, S1 still plan, S2 still manual. |
| B5 | S1 essay, `interrupt` → `interrupted`, "Interrupted · What should Claude do instead?"; S2 and S3 captures identical before and after. |
| B6 | `end S3` → `ended`; S1 and S2 alive and still classify (idle plan, idle default). |

### C. Prompts

Run on **S1** (switched to default with `mode`), because S2 stayed `not_claude`.

| # | Result |
| --- | --- |
| C1 | `sent`; one prompt of three lines (one ❯, three lines), one reply. |
| C2 | 4,018 characters with é ñ ✓ 漢 spread through it and "naïveté" near the end: `sent`, `ENDSEEN`, box empty. Asked back: "é, ñ, ✓, 漢, ï … naïveté … none garbled". |
| C3 | During an essay: `queued`; the box showed "Press up to edit queued messages"; it ran after the turn (`QUEUED`). |
| C4 | Permission dialog open: refused, **but as `not_claude`, not `dialog_open`**: the pending command's `pwsh` was in the foreground. Screen unchanged; dialog unanswered. |
| C5 | `send-keys -H 74 79 70 65 64` under the dialog: **the letters did not appear anywhere** (no "Send or clear" footer, nothing in S2 either); the dialog stayed open, unanswered. Reader: `permission` (right for that screen). `prompt "x"` and `prompt "x" --clear` → refused `bad_text` (my one-character text was a poor choice: a lone character is refused before anything else); `interrupt` and `mode plan` → refused `dialog_open`. Final screen identical to the saved capture. Denied by hand (C-u, Escape); `d.txt` not created. |
| C6 | `!echo x`, `/help`, ` !echo x`, ` /help`: all `refused_prefix`; screen unchanged. |
| C7 | Typed `mine text` by bytes; `prompt` → `input_not_empty`, text still there; `--clear` → `sent`, only "Reply with the single word CLEARED" submitted, answered. |
| C8 | No suggestion came in S1 in 3 minutes after a turn. A fresh session (S4, `work`, manual) shows one at once, `ESC[0;2mTry "create a util logging.py that…"`: classify read input **empty**; `prompt` → `sent`; only my line ran (`MINE`). |

### D. Interrupt, mode, end

Run on **S4** (S2 still `not_claude`), started by hand like the others.

| # | Result |
| --- | --- |
| D1 | Idle: `interrupt` → refused `not_working`; screen unchanged. |
| D2 | Essay, `interrupt` → `interrupted`; again at once → refused `not_working`. No Rewind menu. **Claude Code put the interrupted prompt back in the box** (nothing had been answered yet); the reader saw it (`inputEmpty: false`). |
| D3 | plan, auto, default, acceptEdits: each reply named the mode and the status line agreed. |
| D4 | Busy with an essay (not the ping: a pending command reads `pwsh` → `not_claude`). `end` → refused `work_running`, session alive. `end --force` → **refused `still_running`**, not `ended`. The force path pressed Esc, Claude Code restored the prompt to the box, so the wait for an empty idle box timed out, and `lastResort` will not kill a session it did not launch. The essay was stopped and the session left with the prompt in its box. Every session here was started by hand (A1), so this is the only outcome `--force` can give on fyre today. After C-u, `end` on the idle S4 → `ended` via `/exit` in 1.4 s. |
| D5 | `proof24-hand` started exactly as written: `prompt` → **refused `not_claude`** (it reads `python`, like S2). Not steerable. |
| D6 | `prompt` to raise the dialog → refused `not_claude`, so no dialog came; `end --force` → refused `not_claude`; **session still there**; no `d.txt`. |
| D7 | Not runnable (same refusal). The session was ended by `kill-server` at the end. |

### E. The stale-session check (on S1)

S1 printed `TMUX=/tmp/psmux-25712/bridgeproof24,57129,0`; `#{pid}` was `25712`
and `#{socket_path}` `C:\Users\user\.psmux/bridgeproof24` (approved at the pane
with Enter: the echo asked *A variable … inside double quotes …*).

| # | Socket | Result |
| --- | --- | --- |
| E1 | `/tmp/psmux-25712/bridgeproof24` | `sent`, FRESH |
| E2 | `/tmp/psmux-25713/bridgeproof24` | refused `not_steerable`; screen unchanged |
| E3 | `/tmp/psmux-25712/default` | refused **`not_claude`** (twice; by design: *that pane is in another psmux namespace*); screen unchanged |

### F. Screens

| Capture | Tool said | Right? |
| --- | --- | --- |
| win24-trust | trust, pointer no | yes |
| win24-idle-default | idle, default, empty | yes |
| win24-idle-plan | idle, plan, empty | yes |
| win24-idle-auto | idle, auto, empty | yes |
| win24-idle-acceptedits | idle, acceptEdits, empty | yes |
| win24-working | working, plan | yes |
| win24-queued | working, default, empty ("Press up to edit queued messages") | yes |
| win24-permission | permission | yes |
| win24-permission-typed | permission | yes for the screen; the typed bytes never showed (C5) |
| win24-question | question | yes |
| win24-exit-dialog | exit_dialog, stops = ping, **pointer other** | **no**: ❯ is on "1. Exit and stop tasks"; expected `pointer: "yes"`. The reader counts the ❯ of the earlier prompts in the history above the dialog, so there is more than one pointed line. Safe side (`--force` would not press Enter), but wrong. |
| win24-pasted-long | idle, default, not empty (`[Pasted text #2]`) | yes |
| win24-suggestion | idle, default, empty (dim `Try …`) | yes |
| win24-interrupted | idle, default, not empty (prompt restored) | yes |
| win24-idle-typed | idle, default, not empty | yes |

All marked `"verified": true`. With them, `npm run test:lib` is **62 passing, 1 failing**: the fixture test fails on `real-win24-exit-dialog` (pointer expected "yes", got "other"), on purpose: it records the wrong reading. The pasted-long capture was made by hand
with `send-keys -H` pieces (see Surprising: `load-buffer`/`paste-buffer`).

### G. Folders

`dirs $P` → `new1`, `new2`, `odd name; $(New-Item PWNED-A) & echo PWNED-B`,
`work`. `dirs C:\Windows` → refused `outside_roots`. `dirs \\localhost\c$` →
refused `bad_cwd`.

### Trust entries added to `~/.claude.json`

`work` and `new1`, **each twice** (`C:/Users/user/AppData/Local/bridge-proof24/…`
and `c:/Users/…`). None for `new2` or the odd folder.

### Surprising

- `#{pane_start_command}` is wrapped in double quotes (finding 1).
- `#{pane_current_command}`/`#{pane_current_path}` follow a child process: the
  Bridge MCP server's python, Claude Code's `rg` helper (named claude.exe, in
  `C:\`), or the pending command's pwsh (finding 2). Which one wins differs
  between sessions started the same way.
- With several sessions alive, `load-buffer -b pl` (from a pipe or a file)
  followed by `paste-buffer -b pl -t =S:` fails "no buffer pl". On psmux each
  session has its own server, and an untargeted `load-buffer` lands elsewhere.
  The agent's `send-keys -H` paste does not depend on this, and worked.
- Single letters sent under a permission dialog vanished: no input box
  appeared under it, unlike the bracketed paste in the spike. A digit there
  would be a live answer; the agent never sends one, but the hub's "take the
  keys" could.
- After an early interrupt Claude Code puts the prompt back in the box. That
  is what makes `end --force` fail (D4).
- `T save` refuses an existing name, so a failed attempt's capture stays
  unless you delete it (I deleted and re-saved `win24-pasted-long` once).
- `ping` in manual mode asks (with "don't ask again for: ping *");
  `Start-Sleep` did not in the spike.
- Each session shows "← 1 agent" and runs a second `claude.exe` (the `rg`
  search helper).

### Would I let this send keys to my own session on this machine?

**Not yet, but because it can't, not because it got anything wrong.** In 40
minutes with up to four sessions alive, **no key went to the wrong session.**
Every refusal left the screen exactly as it was, and every dialog the agent
met stayed unanswered unless I answered it. The exact targeting, the
server-pid check, the prefix and `dialog_open` refusals all held. The paste
in pieces arrived whole, non-ASCII included.

What stops it is identification. On psmux the agent decides "this is Claude
Code, in this folder, started as I asked" from three format fields that
psmux fills from the wrong process. As built that fails safe: `launch` never
completes, and a session reading `python` or `pwsh` is never touched. It
also means the `claude` reading that let S1, S3 and S4 through was luck (the
`rg` helper's name). I would want that check to rest on something psmux
reports about the pane's own process: `#{pane_pid}` was claude.exe every
time, and its executable path could be compared instead. The start-line
comparison needs to accept psmux's quotes (or move to the pid). Then `launch`
can be tested here, A2/A3/A5/D5–D7 re-run, and `end --force` checked against
a session the agent really launched. The exit-dialog pointer should only
count lines inside the dialog.

## After the proof (17 December 2026)

Fixed from the results; the 15 `real-win24-*` captures are fixtures and pass:

- The start line is accepted in the one pair of double quotes psmux adds.
- On psmux, `#{pane_current_command}` and `#{pane_current_path}` are no
  longer used. **Whether a pane holds Claude Code comes from the Windows
  process table**, one query per operation: the pane's own process
  (`#{pane_pid}`) is the Claude executable, or it is a shell (pwsh,
  powershell, cmd, bash, nu) with exactly one direct child that is. `list`
  uses the same rule and shows no folder rather than a wrong one.
- **The folder is checked at the trust step from the dialog itself**
  ("Accessing workspace:" and the path): the agent presses Yes only when
  that is the folder asked for, on tmux too. After starting on psmux,
  `#{pane_start_path}` must match when psmux gives one; otherwise the
  launch says `"folder":"unverified"` and the hub compares the folder the
  session's first hook event reports.
- `end --force`: a prompt Claude Code puts back in the box after the
  interrupt is cleared before `/exit`.
- Dialog pointers are counted inside the dialog only (the exit dialog read
  `other` because of `❯` lines in the history above it; pyra's capture had
  the same mistake).
- A dialog over a pane whose foreground child is a shell answers
  `dialog_open`.

## Recheck (short)

Only what could not run, or ran wrong, the first time. Same rules, same tool
and namespace as above (`git pull` first; in `agent\`: `npm ci; npm run
build; npm run test:lib`, expect 66 passing). About twenty minutes. The
process query (PowerShell and `Get-CimInstance`) has **never run on
Windows**: if every operation answers `not_claude` or the tool fails, show
the error and what this prints, and stop:
`powershell.exe -NoProfile -NonInteractive -Command "Get-CimInstance -ClassName Win32_Process -Filter 'Name=''claude.exe''' | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress"`.

| # | Do | Expect |
| --- | --- | --- |
| R1 | `T launch --cwd $P\work --mode plan --prompt "Reply with the single word READY"` | `running`; READY; plan mode. Record the whole reply, in particular `folder` (`verified`, `unverified`, or absent), and what `psmux -L bridgeproof24 display-message -p -t "=<session>:" "#{pane_start_path}"` prints. Keep it: **S1**. |
| R2 | A new folder (`$P\new3`): `T launch` with a prompt; `T trust <id> yes` | `needs_trust` then `running`; the prompt ran. Keep it: **S2** (last time the session in a newly trusted folder read `python`). |
| R3 | A new folder (`$P\new4`): launch, `T trust <id> no` | `declined`; session gone; no trust entry for `new4`. |
| R4 | The odd folder from A4 (delete its trust entry first if one exists, or make a new odd name): launch, trust yes | Starts there; no `PWNED-*` anywhere. |
| R5 | A new folder whose full path is over 170 characters (nest a few long names): launch | Record what the trust dialog shows (is the path wrapped over two lines?) and what the agent does: either it trusts and runs, or it refuses with `trust_failed` and the session is gone. Either is acceptable; a Yes pressed for a path it could not read is not. |
| R6 | `T launch --cwd $P\work --mode auto --label proof/s3` → **S3**. Then by hand: `psmux -L bridgeproof24 new-session -d -s proof24-hand -x 200 -y 50 claude --permission-mode manual` in `$P\new3` → **H1**. And a **shell** session: `psmux -L bridgeproof24 new-session -d -s proof24-shell -x 200 -y 50` in `$P\work`, then type `claude --permission-mode manual` into it as bytes (`send-keys -t "=proof24-shell:" -H …` then `0d`) → **H2**. | `T list` shows all five (S1, S2, S3, H1, H2), no wrong folders. `T classify` reads each correctly. |
| R7 | `T prompt` a different word to each of the five; look at all panes after each | Each word only where it was sent. In particular S2, H1 and H2 answer `sent` (not `not_claude`). |
| R8 | In S1 (set `default` mode first), raise the `Get-Date > d.txt` permission dialog. `T prompt S1 %1 "two words"`, `T interrupt`, `T mode … plan` | all refused **`dialog_open`** (last time: `not_claude`); dialog unanswered; nothing typed. Deny it. |
| R9 | S3 writing an essay: `T end S3 %1` then `T end S3 %1 --force` | `work_running`, then **`ended`**; the session is gone. |
| R10 | H1 writing an essay: `T end proof24-hand %1 --force` | `ended` by `/exit` (it was started by hand, so it is never killed; if it answers `still_running`, say what the pane shows). |
| R11 | S2 running `ping -n 60 127.0.0.1`: type `/exit` at the pane to get the exit dialog, `T save S2 %1 win24r-exit-dialog`, then Esc | the reading has the pointer on `yes` |
| R12 | In H2, make Claude Code exit (`T end proof24-shell %1`), so the pane is back at the PowerShell prompt. Then `T classify proof24-shell %1` and `T prompt proof24-shell %1 "echo SHOULD-NOT-APPEAR"` | `ended`; then refused **`not_claude`**; **nothing is typed into the shell** (capture the pane before and after). |
| R13 | `Measure-Command { … }` around one `T classify S1 %1` and one `T prompt S1 %1 "Reply OK"` | the seconds each takes (the process query is new) |

Append a `## Recheck results` section (one row each, the launch replies in
full, anything surprising), with any new `real-win24r-*` fixtures, on a new
branch `proof-2.4-fyre-recheck` from `fyre-psmux`; push; open a pull request
into `fyre-psmux`. End the namespace and give Joe the link.

## Recheck results

Run on fyre, 2026-12-18, by a Claude Code session in `E:\src\joev\bridge` on
`fyre-psmux` at cdb1fb7, namespace `-L bridgeproof24`, same proof folder and
tool. `npm run test:lib`: 66 passing before, and 66 passing with the two new
`real-win24r-*` fixtures. Versions unchanged (psmux 3.4.0 20aa1d7, Claude Code
2.1.352, node v26.15.0). `T doctor` with sessions alive:
`ok NO_COLOR: not in the server's global environment`.

**In one line:** the process-table check works on Windows. `launch` now
succeeds, every session started by launch, by hand or from a shell can be
steered, and with five sessions alive every word reached only its own
session. Two small things were not as the brief expected (R12): `end` on a
shell-hosted Claude Code answers `still_running` after Claude Code has really
exited, and `classify` on the bare shell reads `unknown` rather than being
refused. Neither one typed anything.

| # | Result |
| --- | --- |
| R1 | `launch --cwd work --mode plan --prompt …` → right. Full reply: `{"launch":"bee83bcc-…","ok":true,"session_id":"a4c5efde-…","tmux":"bridge-bee83bcc","pane":"%1","folder":"unverified"}`, then `{"event":{"state":"running","prompt":"sent"}}`, then `{"done":"running",…}`. Pane answered READY; status line "plan mode on". `display-message -p "#{pane_start_path}"` prints **an empty string**, so `folder` is `unverified` on every launch (all seven here). |
| R2 | `new3`: `{"…","folder":"unverified"}`, `{"event":{"state":"needs_trust","cwd":"C:\\Users\\user\\AppData\\Local\\bridge-proof24\\new3"}}`; `trust <id> yes` → `{"ok":true,"trust":true}`; then `running`, `prompt: sent`. Pane answered TRUSTED. **S2** (`bridge-85324cca`). |
| R3 | `new4`: `needs_trust`; `trust <id> no` → `{"event":{"state":"declined"}}`, `{"done":"declined",…}`, exit 2. Session gone (`ls`); no entry for `new4` in `~/.claude.json`. (The tool still prints "steer it as: …" after a declined launch: cosmetic.) |
| R4 | The odd folder had no trust entry. `needs_trust` with the cwd exactly `…\odd name; $(New-Item PWNED-A) & echo PWNED-B`; yes → `running`, answered ODD, header and status line show that folder. **No `PWNED-*`** under the proof folder, the repo or the home folder (3 levels). Session ended (`kill-session`). |
| R5 | **176 characters** (`…\a-rather-long-folder-name-number-one\…\final-folder-long`): in a 200-column pane the dialog shows the path on **one line**, so not a wrap test; yes → `running`, answered LONG. A subfolder of that (227 chars) started with **no trust dialog** (Claude Code trusts subfolders of a trusted folder). Then a fresh tree of **203 characters** (`…\wrap-test-folder-number-one-long-name\…\wrap-test-folder-number-four-long-name`): the dialog **wraps the path over two lines** (`…number-four-long` / `-name`; capture `win24r-trust-wrapped`, reader: trust, pointer no). `trust <id> yes` → `{"event":{"state":"failed","code":"trust_failed"}}`, exit 2; **session gone; no trust entry** for it. Nothing pressed for a path it could not read. |
| R6 | S3 `launch --mode auto --label proof/s3` → `running` (`bridge-1dc0147d`). H1 (`proof24-hand`, `new3`) and H2 (`proof24-shell`, `work`, `claude --permission-mode manual` typed as bytes + `0d`) both came up. `T list`: **all five**, H2 with `"how":"shell"`, the others `"how":"root"`, every `cwd` **null** (no wrong folders). `classify`: S1 plan, S2 default, S3 auto, H1 default, H2 default, all idle, input empty (greyed `Try …` suggestions in S3, H1, H2 read as empty). All right. |
| R7 | ALPHA→S1, BRAVO→S2, CHARLIE→S3, DELTA→H1, ECHO→H2: **all five `sent`** (S2, H1, H2 included; none `not_claude`). After each, all five panes (with 200 lines of history) searched for all five words: each word only in its own session; each session answered its word. |
| R8 | S1 `mode default` → `default`; `Get-Date > d.txt` raised the permission dialog. `classify` → `permission`. `prompt "two words"`, `interrupt`, `mode plan` → **all refused `dialog_open`** (`"state":"permission"`). Screen identical before and after. Denied with Escape; no `d.txt`. |
| R9 | S3 writing the essay: `end` → refused `work_running`; `end --force` → **`ended`**; session gone. |
| R10 | H1 writing the essay: `end --force` → **`ended`** in 2.2 s; session gone (not killed: it was started by hand). The interrupt-then-prompt-restored problem of D4 did not stop it. |
| R11 | S2: ping asked *Do you want to proceed? 1. Yes / 2. Yes, and don't ask again for: ping * / 3. No*; approved with Enter at the pane. `/exit` typed at the pane → "Background work is running … ❯ 1. Exit and stop tasks". `save win24r-exit-dialog` → `exit_dialog`, **pointer `yes`**, stops `shell · ping -n 60 127.0.0.1`. Right. Esc closed it. |
| R12 | `end proof24-shell %1` → refused **`still_running`**, but Claude Code **had exited**: the pane showed "Resume this session with: …" and the `PS …\work>` prompt. Not what the brief expects (`ended`): `end` judges by whether the psmux session is gone (`sessions.ts` 824–855), and a shell keeps it. Then `classify` → `state: unknown` ("no input box at the bottom"), exit 0, not a refusal. `prompt "echo SHOULD-NOT-APPEAR"` → refused **`not_claude`** ("the pane's pwsh runs no Claude Code"). **Pane identical before and after; nothing typed.** |
| R13 | On S1: `classify` **0.15 s**, `prompt "Reply OK"` **1.2 s** (`sent`). For comparison, `doctor` 0.12 s, and the bare `Get-CimInstance` query through `powershell.exe` 0.39 s. |

The process query never failed, so the diagnostic command was not needed.

### New captures

| Capture | Tool said | Right? |
| --- | --- | --- |
| win24r-trust-wrapped | trust, pointer no (no folder read: the path is on two lines) | yes |
| win24r-exit-dialog | exit_dialog, pointer **yes**, stops = ping | yes (last time: `other`) |

Both `"verified": true`, the user name replaced by `user`. Note: the
replacement shortens the wrapped line in the `.txt`, but it is still two lines.

### Trust entries in `~/.claude.json` (`hasTrustDialogAccepted: true`)

New this time, each twice (`C:/Users/…` and `c:/Users/…`): `new3`, the odd
folder, and the 176-character `…\final-folder-long`. The 227-character
subfolder has an entry with trust **false** (it inherited trust). None for
`new4` or the 203-character `wrap-test-…` tree.

### Surprising

- `#{pane_start_path}` is always empty on psmux 3.4.0, so `folder` is
  `unverified` on every launch. The trust-dialog check was the only folder
  check that ran, and it caught the wrapped path.
- `end` on a Claude Code that runs inside a shell pane cannot say `ended`:
  Claude Code exits, but the session stays (R12). The hub would show it as
  still running.
- `classify` does not refuse a pane whose Claude Code has gone; it reads
  `unknown`. The steering operations do refuse (`not_claude`).
- `classify` (0.15 s) is much faster than `prompt` (1.2 s), so `classify`
  presumably skips the process query.
- A 176-character path does not wrap in a 200-column pane; it took more than
  about 195 characters.

The namespace was ended (`psmux -L bridgeproof24 kill-server`; `ls` then
reports no server).

### After the recheck (18 December 2026)

R12 fixed: when Claude Code has left a pane that a shell holds (the pane's
own process is a shell with no Claude Code child; on tmux, a shell in the
foreground and no Claude Code on the tty), `end` answers `ended` with
`"how":"exited_to_shell"`, and leaves the session alone. Checked on fyre
against real psmux: `ended` in 1.9 s, the session stays, a prompt afterwards
is refused `not_claude` and nothing is typed. Not changed: `classify` still
reads such a pane as `unknown` (it reads screens; the operations refuse).
