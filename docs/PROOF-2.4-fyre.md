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
cd agent; npm ci; npm run build; npm run test:lib      # expect 62 passing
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
