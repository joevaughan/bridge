# Probe on fyre: can psmux stand in for tmux?

A brief for a Claude Code session on **fyre** working in
`E:\src\joev\bridge`. It needs nobody at the Bridge. Part 1 is one command
and takes a minute. Part 2 drives a real Claude Code session and takes
about twenty minutes.

## Why

Bridge 2.3 starts and steers Claude Code sessions through tmux on pyra, feng
and fawkes. fyre has no tmux. It has **psmux**, which says it is fully
tmux-compatible and installs a `tmux` alias. If that holds for the commands
the Bridge host agent uses, fyre can run the same code as the other hosts
instead of a second implementation inside agent-shell.

"Compatible" has to mean more here than "the commands exist". The agent sends
keys to sessions nobody is watching, and what makes that safe on tmux was
measured, not assumed: a prompt goes in as a **bracketed paste**, never as
keys; sessions and panes are addressed **exactly**; a folder's name is never
run; the screen is read back with its attributes before every key. Each of
those was a place where real tmux had a surprise (`docs/SPIKE-2.3.md`,
`docs/PHASE2.md` section 19). psmux is a different program, so each is checked
again here, and so are Claude Code's own screens on Windows.

## Rules

- **Everything runs in a private psmux namespace** (`-L bridgeprobe` and
  `-L bridgeprobe2`; the tools add it themselves). Never run a psmux or tmux
  command without `-L` during this probe, and never touch sessions outside
  those namespaces. Joe uses psmux on this machine.
- Scratch folders only, under `$env:TEMP\bridge-probe`. Inner Claude Code
  sessions run only the harmless commands below.
- Joe's Bridge hooks are installed. The inner sessions and their permission
  dialogs will show on his Bridge. Tell him at the start not to answer those
  cards, and do not answer them yourself.
- Do not commit to `main`. Do not change `~/.claude/settings.json`,
  `~/.claude.json` or any psmux config. A trust entry Claude Code adds for a
  scratch folder is fine; list it.
- If a tool hangs, stop it and say which check it was on; that is a result.

## Set-up (PowerShell)

```
cd E:\src\joev\bridge
git fetch origin; git checkout spike-fyre-psmux; git pull
node -v; psmux -V; tmux -V; (Get-Command tmux).Source; (Get-Command psmux).Source; claude --version
cd agent; npm ci; npm run build; cd ..
```

Record all of those. (`agent` is built only so Part 2 can use the agent's own
screen reader.)

## Part 1: the mechanical checks (one command)

```
node spikes\fyre-psmux\probe.mjs --bin psmux
node spikes\fyre-psmux\probe.mjs --bin tmux --ns bridgeprobe-alias
```

The second run goes through the `tmux` alias, to see whether it behaves the
same. Each run prints one row per check (`ok`, `FAIL`, or `info`), writes
`report.md` and `report.json` into a new temp folder (it prints where), and
ends its private namespace. The same probe against real tmux 3.4 on Linux
gives 45 ok, 0 FAIL: `spikes/fyre-psmux/reference-tmux-3.4.md`. Put both
`report.md` files into the results **whole**.

What the rows are about, so a FAIL can be judged:

| Rows | What rests on them |
| --- | --- |
| 1.1 to 1.4 | Starting a session with the program and its arguments passed separately, with no shell in between. If psmux needs one command string, every argument has to be quoted for PowerShell: a different and riskier design. |
| 1.5, 1.6 | The reporting hook's two fields (`TMUX_PANE`, and the first part of `TMUX`), which tell the hub which pane a session is in. |
| 1.7, 1.8, 1.11, 1.12 | Starting in a folder without passing its name to psmux as an option, and nothing in a folder's name being run. |
| 1.9, 1.10 | How the agent can tell that a pane really holds Claude Code. |
| 2.3, 2.4, 8.1 | Exact targets. A prefix match killed one of Joe's sessions on pyra. |
| 2.6, 2.7 | What a missing target does. |
| 3.x | The mark on sessions the Bridge started (the only ones it may kill). |
| 4.x | Esc, Enter, Shift+Tab, Down, Ctrl-U arriving as the right bytes. |
| **5.x** | **The paste. Sending a prompt is only safe as a bracketed paste; 5.2 and 5.6 are the ones that decide.** |
| 6.x | Reading the screen back, including the dim attribute that tells Claude Code's greyed suggestion from typed text. |
| 7.x | Control mode, which the Bridge's Terminal view and "take the keys" use. |
| 8.x | Ending sessions. |

If the probe stops early or crashes, say what the last row was and paste the
error. Do not edit the probe to make a row pass; if a check is wrong for
Windows (a path comparison, a timing), say so and show the raw values.

## Part 2: real Claude Code through psmux

The helper (it adds `-L bridgeprobe2` itself; `C` below means
`node spikes\fyre-psmux\cc.mjs`):

```
C start probe2-<name> <folder> [manual|acceptEdits|plan|auto]
C list
C cap <%pane> <capture-name>      capture, save under spikes\fyre-psmux\captures\, and classify
C paste <%pane> "<text>"          bracketed paste, no Enter   (or @file for long text)
C key <%pane> Enter|Escape|BTab|Down|Up|C-u|Tab
C kill probe2-<name>
C kill-server
```

`C cap` prints the bottom of the pane and what the agent's reader made of it,
for example `{"state":"idle","mode":"default","inputEmpty":true,…}`. After
each capture, open its `.json` and set `"right"` to `true` or `false`
(compare with what the pane really shows), and `"should_be"` when false.
The reader was fixed against 24 real captures from Linux; whether it reads
Windows panes is exactly what is being measured, so a wrong reading is a
result, not something to work round.

To see a pane with your own eyes at any point:
`psmux -L bridgeprobe2 capture-pane -p -t %N` (exact pane id only).

Use a new folder: `mkdir $env:TEMP\bridge-probe\p2`.

| # | Do | Record |
| --- | --- | --- |
| P1 | `C start probe2-a <the new folder> manual` | Does Claude Code start? What do `C list` and `C cap %N trust` show? Expected reading: `trust`. If it does **not** start, record the exact error and what `(Get-Command claude).Source` is; then, from inside the folder, try it as one string, `psmux -L bridgeprobe2 new-session -d -s probe2-a -x 200 -y 50 "claude --permission-mode manual"`, say that you did, and carry on. |
| P2 | `C key %N Down Enter` (accept trust), then `C cap %N idle-manual` | Expected: `idle`, `default`, input empty. Is the status line `manual mode on`? |
| P3 | `C paste %N "Reply with the single word PASTED"`, then `C cap %N typed`, then `C key %N Enter` | Before Enter: `idle`, input **not** empty, the text in the box. After: the model replies PASTED, as one prompt. |
| P4 | A three-line paste (put three lines in a file and use `@file`), then Enter | One prompt of three lines, or three prompts? |
| P5 | Ask for a permission dialog: paste `Run this exact command: Get-Date > d.txt` and Enter. Then `C cap %N permission` | Expected: `permission`. What options does the dialog show on Windows? |
| P6 | With that dialog open: `C paste %N "typed under dialog"` (**no Enter**), then `C cap %N permission-typed` | Where did the text go? Is the dialog still open and unanswered? Expected reading: `permission`. Then `C key %N C-u` (does it clear the text and leave the dialog?), then `C key %N Escape` (denied?). `d.txt` must not exist. |
| P7 | Idle: `C key %N BTab`, `C cap %N mode-1`; repeat four times (`mode-2` …) | Does Shift+Tab change the mode on Windows? The cycle, and the status line for each. Does the reader name each mode? |
| P8 | Back in manual: paste `Run this exact command: Start-Sleep 60`, Enter, approve it at the pane with `C key %N Enter` only after `C cap` shows the dialog with "Yes" highlighted; then `C cap %N working` | Expected: `working`. Then `C key %N Escape` and `C cap %N interrupted`: stopped? Expected `idle`. |
| P9 | Wait at idle until Claude Code shows a greyed suggestion in the box (say how long, or that none came in three minutes); `C cap %N idle-suggestion` | Expected: `idle`, input **empty**. This is the dim-text check with the real thing. |
| P10 | A 4,000-character paste (`@file`; end it with "reply with the single word ENDSEEN"), `C cap %N pasted-long`, then Enter | Expected before Enter: `idle`, input not empty. After: ENDSEEN. |
| P11 | `C paste %N "/exit"`, `C key %N Enter` | Does Claude Code exit, and does the psmux session disappear (`C list`)? How long does it take? |
| P12 | `C start probe2-b <same folder> plan`, `C cap %N idle-plan`; then `C kill probe2-b` | Starts in plan mode, no trust dialog this time? After kill: session gone, no `claude`/`node` process left from it (say how you checked). |
| P13 | In any inner session before P11: ask Claude to print its environment variables `TMUX`, `TMUX_PANE` and `BRIDGE_LABEL` (for example `Run this exact command: echo "$env:TMUX | $env:TMUX_PANE | $env:BRIDGE_LABEL"`) | The three values. (These are what the Bridge's hooks would report.) |

If a step cannot be done as written, say why and do the nearest thing. Stop
and report rather than improvise if anything touches a session outside the
private namespaces.

## Results

Append a `## Results` section to this file with:

1. Versions and paths from the set-up.
2. Both Part 1 reports, whole, and a list of every FAIL with your reading of
   why (a real difference, or a check that is wrong for Windows).
3. Part 2: one row per step, and a table of the captures (name, what the
   reader said, right or wrong).
4. **Surprising**: anything psmux or Claude Code on Windows did that the
   brief did not expect.
5. Your opinion: could the Bridge host agent drive Claude Code through psmux
   on this machine as it does through tmux on Linux? What would have to
   change, and is any of it unsafe rather than merely different?

Commit this file, `spikes/fyre-psmux/captures/*` and the two `report.md`
files (as `spikes/fyre-psmux/report-psmux.md` and `report-tmux-alias.md`) on a
new branch `spike-fyre-psmux-results`, push, and open a pull request into
`main`. Read the captures once before committing: they must contain only
text from the scratch sessions (replace the Windows user name in any path
with `user`). End both private namespaces (`C kill-server`; the probe ends
its own) and say that you did. Give Joe the link.
