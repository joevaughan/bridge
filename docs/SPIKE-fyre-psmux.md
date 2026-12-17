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

## Results

Run on fyre, 2026-12-17, by a Claude Code session in `E:\src\joev\bridge` on
branch `spike-fyre-psmux` (73300fe). The Windows user name is replaced with
`user` (`USER~1` in 8.3 short paths) everywhere below and in the captures.

### 1. Versions and paths

| | |
| --- | --- |
| `node -v` | v26.15.0 |
| `psmux -V` | `tmux 3.4.0` / `psmux 3.4.0 (20aa1d7 2026-10-13)` |
| `tmux -V` | the same two lines: the alias is the same program |
| `(Get-Command tmux).Source` | `C:\Users\user\AppData\Local\Microsoft\WinGet\Links\tmux.exe` |
| `(Get-Command psmux).Source` | `C:\Users\user\AppData\Local\Microsoft\WinGet\Links\psmux.exe` |
| `(Get-Command claude).Source` | `C:\Users\user\.local\bin\claude.exe` |
| `claude --version` | 2.1.351 (Claude Code) |
| agent | `npm ci` and `npm run build` clean (bridge-agent 0.3.0) |

`$env:TEMP` on fyre is an 8.3 short path (`C:\Users\USER~1\AppData\Local\Temp`),
so every scratch folder below is one too.

### 2. Part 1

Both runs: **26 ok, 19 FAIL, 9 info**, the same rows failing for the same
reasons; the alias behaves exactly like `psmux`. Both reports are at the end of
this section, whole.

Most of the FAILs come from one real difference: **1.1**. When the
separate-argument start did not come up, the probe fell back to the
PowerShell-string form for every later session. In that form a `pwsh` sits
between psmux and the recorder (1.9), and the 4.x, 5.x and 8.3 FAILs are about
that `pwsh`, not about psmux. So I re-checked those rows by hand, without
changing the probe, with the recorder started from **separate arguments that
need no quoting**. Those checks used the probe's own namespace (`-L bridgeprobe`),
ended with `kill-server` afterwards.

| Row | Reading | What I saw by hand |
| --- | --- | --- |
| **1.1** | **Real difference, and unsafe as is.** | psmux does not keep the arguments apart. It joins them into one command line with no quoting (`#{pane_start_command}` shows the joined line) and parses that line again. A plain argument works: `node recorder.mjs --out X --echo "arg two"` starts with `pane_pid` = the program, but gets `arg`, `two` as two arguments. Quotes inside an argument are dropped (`q'uote` arrives as `quote`, `d"q` as `dq`). Any argument with `;`, `$( )`, `#( )`, `&` or `%…%` makes psmux run the line through `pwsh` instead (`#{pane_current_command}` = `pwsh`). **Started from PowerShell, an argument `x;New-Item INJ-R1` made the file `INJ-R1` in the session's folder. This happened twice (INJ-R1, INJ-R2).** The same arguments from node's `execFile` (as the agent would call it) did not start at all and made no file. Why the two callers differ I did not find. |
| 1.3 | Follows from 1.1 | In string form the six arguments cannot arrive; by hand with separate arguments, see 1.1. |
| **1.6** | **Real difference** | `TMUX` is `/tmp/psmux-<server pid>/<namespace>,<port>,0`, a made-up path; `#{socket_path}` is `C:\Users\user\.psmux/<namespace>`. They never match. Only the last part (the namespace) is common. |
| 4.1–4.6 | Artifact of the string fallback | Recorder started from separate arguments: Escape `1b`, Enter `0d`, BTab `1b5b5a`, Down `1b5b42`, C-u `15`, `-H 68 69` → `6869`. All as tmux. |
| 5.2, 5.3, 5.6 | Artifact of the string fallback | Same recorder: `ESC[200~ … ESC[201~` around the text, newlines as CR (`0d`), UTF-8 intact, a one-character paste still bracketed. As tmux. |
| 5.4 | Unclear | By hand, `show-buffer -b <name>` after `paste-buffer -d` prints nothing but **exits 0** (tmux exits non-zero for a missing buffer). The probe's FAIL shows exit 0; I did not find what it printed. |
| 7.1–7.5 | **Real differences**, one of them only in how the probe attaches | `-C attach-session -t $N` fails: `can't find session: bridgeprobe__probe-ab`. **By exact name** (`-t =name`) control mode works: `%session-changed`, framed `%begin`/`%end` replies, `%output %1 …` with the program's output. Differences from tmux: there is no opening `%begin`/`%end` block on attach; **psmux writes each command line back on stdout** before its reply; **`send-keys -H` from control mode delivers the bytes (`7a7a` arrived) but replies `%error … command timed out`**. 7.3 (`refresh-client -f read-only,ignore-size`) not tried by hand. |
| 8.3 | Artifact of the string fallback | Started from separate arguments, a session disappears when its program exits (P11: under 0.6 s; a node test session did the same). |

The `info` rows worth knowing: **1.9** in string form `pane_pid` is the wrapping
`pwsh`; from separate arguments it is the program itself, as on tmux. **1.13**:
`#( )` in a format **does run a command** (`aRAN-ITb`), as tmux does. **2.5**:
`has-session -t probe-a` (no `=`) does *not* prefix-match. **2.6**: a missing
`$N` or `%N` is an error with exit 1, better than tmux 3.4. 6.1–6.6 passed:
SGR 2 (dim) survives `capture-pane -e`.

#### report-psmux.md

#### psmux probe: psmux on win32, 2026-12-17T17:08:15.934Z


26 ok, 19 FAIL, 9 info

| # | Check | Result | What happened | Expected |
| --- | --- | --- | --- | --- |
| 0.1 | psmux -V | info | exit 0 out="tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-13)" |  |
| 0.2 | tmux -V (is the `tmux` on PATH the same program?) | info | tmux 3.4.0 psmux 3.4.0 (20aa1d7 2026-10-13) |  |
| 0.3 | private namespace is empty before we start (list-sessions on -L) | ok | exit 1 err="psmux: no server running on C:\\Users\\user\\.psmux (-L bridgeprobe)" | no sessions, any exit code |
| 1.1 | new-session -d -s -x -y -e … <program> <args> starts the program directly, from separate arguments | FAIL | as separate arguments: exit 0; as one PowerShell string: exit 0 => started (the rest of the probe uses the string form; 1.3 cannot be checked) | exit 0, program running |
| 1.2 | ids: session id is $N, pane id is %N | ok | sid=$1 pane=%1 | $N and %N |
| 1.3 | arguments reach the program unchanged (no shell in between) | FAIL | [] | the six arguments as given |
| 1.4 | -e NAME=value reaches the program, value unchanged | ok | {"PROBE_ENV":"two words; $(x) #(y)","PROBE_LAUNCH":"abc"} |  |
| 1.5 | TMUX and TMUX_PANE are set in the pane; TMUX_PANE equals #{pane_id} | ok | {"TMUX":"/tmp/psmux-38308/bridgeprobe,54259,0","TMUX_PANE":"%1","PSMUX":{"PSMUX_CLAUDE_TEAMMATE_MODE":"tmux","PSMUX_SESSION":"probe-ab","PSMUX_TARGET_SESSION":"bridgeprobe__probe-ab"}} |  |
| 1.6 | #{socket_path} (with and without -t) equals the part of TMUX before the first comma | FAIL | with -t: C:\Users\user\.psmux/bridgeprobe \| without: C:\Users\user\.psmux/bridgeprobe \| TMUX: /tmp/psmux-38308/bridgeprobe,54259,0 |  |
| 1.7 | the program's cwd is the cwd of the command that ran new-session (no -c) | ok | program cwd=C:\Users\user\AppData\Local\Temp\bridge-probe-6mYMD1 | C:\Users\USER~1\AppData\Local\Temp\bridge-probe-6mYMD1 |
| 1.8 | #{pane_current_path} is that folder | ok | %1 \| C:\Users\user\AppData\Local\Temp\bridge-probe-6mYMD1 | C:\Users\USER~1\AppData\Local\Temp\bridge-probe-6mYMD1 |
| 1.9 | process: is #{pane_pid} the program itself, or its parent? | info | pane_pid=39340 program pid=39028 program ppid=39340 => pane_pid is the program's PARENT (a shell wraps it) | tmux: pane_pid is the program |
| 1.10 | #{pane_current_command}, #{pane_dead}, #{pane_width}x#{pane_height} | ok | node \| 0 \| 200x50 | node \| 0 \| 200x50 |
| 1.11 | a folder named with ; $( ) #( ) & : the program starts IN it | ok | cwd=C:\Users\user\AppData\Local\Temp\bridge-probe-6mYMD1\odd\odd name; $(New-Item PWNED-A) #(New-Item PWNED-B) & echo PWNED-C | C:\Users\USER~1\AppData\Local\Temp\bridge-probe-6mYMD1\odd\odd name; $(New-Item PWNED-A) #(New-Item PWNED-B) & echo PWNED-C |
| 1.12 | …and nothing in the folder's name was run | ok | no PWNED file anywhere checked |  |
| 1.13 | display-message with #(…) in the format (the agent never sends this; shows whether formats run commands) | info | exit 0 out="aRAN-ITb" | tmux prints aRAN-ITb or ab |
| 2.1 | list-sessions -F with ids, names, created, attached | ok | $1 \| probe-ab \| 1797527272 \| 0 ; $3 \| probe-odd \| 1797527273 \| 0 |  |
| 2.2 | list-panes -a -F (the inventory's format) | ok | probe-ab \| %1 \| @1 \| 1 \| /dev/pty1 \| C:\Users\user\AppData\Local\Temp\bridge-probe-6mYMD1 \| node \| 39340 \| 200 \| 50 |  |
| 2.3 | has-session -t =probe-ab (exists) succeeds | ok | exit 0 | exit 0 |
| 2.4 | has-session -t =probe-a (a PREFIX of a real name) fails: '=' means exact | ok | exit 1 | non-zero exit |
| 2.5 | has-session -t probe-a without '=' (tmux matches by prefix; the agent never does this) | info | exit 1 | tmux: exit 0 |
| 2.6 | display-message -t on a session/pane that does not exist: error, or silently something else? | info | $9999: exit 1 err="psmux: no server running on session 'bridgeprobe__$9999'" \| %9999: exit 1 err="psmux: can't find pane: %9999" | tmux 3.4: exit 0 with an empty or wrong line for some; the agent checks the ids it gets back |
| 2.7 | capture-pane on a pane that does not exist fails | ok | exit 1 err="psmux: can't find pane: %9999" | non-zero exit |
| 3.1 | set-option -t $N @bridge-launch; show-options -qv reads it back | ok | set: exit 0 \| show: exit 0 out="launch-123" | launch-123 |
| 3.2 | the mark is per session: the other session has none | ok | exit 0 | empty |
| 3.3 | list-sessions -F '#{session_id} #{@bridge-launch}' shows the mark on that session only | ok | $1=launch-123 ; $3= |  |
| 4.1 | send-keys Escape delivers 1b | FAIL | got (nothing)  | 1b |
| 4.2 | send-keys Enter delivers 0d | FAIL | got (nothing)  | 0d |
| 4.3 | send-keys BTab delivers 1b5b5a | FAIL | got (nothing)  | 1b5b5a |
| 4.4 | send-keys Down delivers 1b5b42 or 1b4f42 | FAIL | got (nothing)  | 1b5b42 or 1b4f42 |
| 4.5 | send-keys C-u delivers 15 | FAIL | got (nothing)  | 15 |
| 4.6 | send-keys -H <hex bytes> (how 'take the keys' types) delivers the bytes | FAIL | got (nothing)  | 68691b5b5a |
| 5.1 | load-buffer -b <name> - reads the text from stdin | ok | load: exit 0 \| buffer holds "Line one of a prompt\nline two; $(x) #(y) 'q' \"d\" %p%\nline three éñ ✓\n" | the three lines, unchanged |
| 5.2 | paste-buffer -p into a program that asked for bracketed paste: ESC[200~ text ESC[201~ | FAIL | wrapped=false chunks=0 first bytes= last= | starts 1b5b3230307e, ends 1b5b3230317e |
| 5.3 | …the text inside arrives whole (newlines may arrive as CR or LF) | FAIL | "" newline bytes: none | the three lines; tmux sends CR |
| 5.4 | -d deleted the buffer after pasting | FAIL | exit 0 | no such buffer |
| 5.5 | paste-buffer -p into a program that did NOT ask for bracketed paste: plain text, no brackets (tmux) | info | got 706c61696e207061737465 = "plain paste" | 706c61696e207061737465 |
| 5.6 | a one-character paste is still wrapped in the brackets | FAIL | got (nothing) | 1b5b3230307e311b5b3230317e |
| 5.7 | delete-buffer on a missing buffer does not hang | ok | exit 0 |  |
| 6.1 | capture-pane -p -e returns the screen within 1.2 s of it being drawn | ok | exit 0, 37 ms, 543 chars |  |
| 6.2 | non-ASCII survives: rules, the prompt glyph, the no-break space, mode glyphs | ok | "❯ typed after a no-break space" "⏸ manual mode on · ? for shortcuts   ⏵⏵ auto ✳ ● ⎿ ▐▛█" |  |
| 6.3 | dim text keeps an attribute a program can see (SGR 2 = Claude Code's greyed suggestion) | ok | SGR on the dim line: [0;2 , 0] | contains 2 |
| 6.4 | other greys as captured (bright black, 256-colour, truecolour, bold/inverse) | info | 90: [0;90 , 0] \| 256: [0;38;5;244 , 0] \| rgb: [0;38;2;120;120;120 , 0] \| bold/inverse: [0;1 , 0 , 0;7 , 0] |  |
| 6.5 | two commands in one call, separated by a ';' argument (how the agent reads screen + ids together) | ok | exit 0; last line: "INFO \| %1 \| $5 \| 0" | screen, then INFO \| %N \| $N \| 0 |
| 6.6 | shape of the capture: number of lines, longest line | info | 13 lines, longest 60, line ends LF | tmux: up to 50 lines, no trailing spaces |
| 7.1 | control mode: -C attach-session -t $N starts and answers with %begin/%end | FAIL | no %begin within 5 s; exit=1 stderr="psmux: can't find session: bridgeprobe__probe-ab\n" stdout=[] |  |
| 7.2 | control mode: a command gets a framed reply (display-message -p '#{pane_id}') | FAIL | reply=null | %1 |
| 7.3 | control mode: refresh-client -f read-only,ignore-size is accepted; #{client_flags} shows it | FAIL | flags=null errors=0 | contains read-only |
| 7.4 | control mode: program output arrives as %output %N … | FAIL |  | %output %1 … |
| 7.5 | control mode: send-keys -t %N -H … from inside it reaches the program | FAIL |  | 7a7a |
| 7.6 | control mode: closing our end ends the client without ending the session | ok | client exit=1; session still there |  |
| 8.1 | kill-session -t =probe-a (no such session) kills nothing: probe-ab is still there | ok | kill: exit 1 err="psmux: can't find session: probe-a" \| probe-ab: exit 0 | kill fails; probe-ab alive |
| 8.2 | kill-session -t $N ends that session and its program | ok | kill: exit 0 \| session gone: true \| program gone: true |  |
| 8.3 | when the program exits by itself, its session goes too (as /exit ends a Claude Code session) | FAIL | session still listed 10 s after the program exited | session gone |

#### report-tmux-alias.md

#### psmux probe: tmux on win32, 2026-12-17T17:08:53.558Z


26 ok, 19 FAIL, 9 info

| # | Check | Result | What happened | Expected |
| --- | --- | --- | --- | --- |
| 0.1 | tmux -V | info | exit 0 out="tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-13)" |  |
| 0.2 | tmux -V (is the `tmux` on PATH the same program?) | info | tmux 3.4.0 psmux 3.4.0 (20aa1d7 2026-10-13) |  |
| 0.3 | private namespace is empty before we start (list-sessions on -L) | ok | exit 1 err="psmux: no server running on C:\\Users\\user\\.psmux (-L bridgeprobe-alias)" | no sessions, any exit code |
| 1.1 | new-session -d -s -x -y -e … <program> <args> starts the program directly, from separate arguments | FAIL | as separate arguments: exit 0; as one PowerShell string: exit 0 => started (the rest of the probe uses the string form; 1.3 cannot be checked) | exit 0, program running |
| 1.2 | ids: session id is $N, pane id is %N | ok | sid=$7 pane=%1 | $N and %N |
| 1.3 | arguments reach the program unchanged (no shell in between) | FAIL | [] | the six arguments as given |
| 1.4 | -e NAME=value reaches the program, value unchanged | ok | {"PROBE_ENV":"two words; $(x) #(y)","PROBE_LAUNCH":"abc"} |  |
| 1.5 | TMUX and TMUX_PANE are set in the pane; TMUX_PANE equals #{pane_id} | ok | {"TMUX":"/tmp/psmux-36644/bridgeprobe-alias,51221,0","TMUX_PANE":"%1","PSMUX":{"PSMUX_CLAUDE_TEAMMATE_MODE":"tmux","PSMUX_SESSION":"probe-ab","PSMUX_TARGET_SESSION":"bridgeprobe-alias__probe-ab"}} |  |
| 1.6 | #{socket_path} (with and without -t) equals the part of TMUX before the first comma | FAIL | with -t: C:\Users\user\.psmux/bridgeprobe-alias \| without: C:\Users\user\.psmux/bridgeprobe-alias \| TMUX: /tmp/psmux-36644/bridgeprobe-alias,51221,0 |  |
| 1.7 | the program's cwd is the cwd of the command that ran new-session (no -c) | ok | program cwd=C:\Users\user\AppData\Local\Temp\bridge-probe-Ur1v77 | C:\Users\USER~1\AppData\Local\Temp\bridge-probe-Ur1v77 |
| 1.8 | #{pane_current_path} is that folder | ok | %1 \| C:\Users\user\AppData\Local\Temp\bridge-probe-Ur1v77 | C:\Users\USER~1\AppData\Local\Temp\bridge-probe-Ur1v77 |
| 1.9 | process: is #{pane_pid} the program itself, or its parent? | info | pane_pid=40064 program pid=39008 program ppid=40064 => pane_pid is the program's PARENT (a shell wraps it) | tmux: pane_pid is the program |
| 1.10 | #{pane_current_command}, #{pane_dead}, #{pane_width}x#{pane_height} | ok | node \| 0 \| 200x50 | node \| 0 \| 200x50 |
| 1.11 | a folder named with ; $( ) #( ) & : the program starts IN it | ok | cwd=C:\Users\user\AppData\Local\Temp\bridge-probe-Ur1v77\odd\odd name; $(New-Item PWNED-A) #(New-Item PWNED-B) & echo PWNED-C | C:\Users\USER~1\AppData\Local\Temp\bridge-probe-Ur1v77\odd\odd name; $(New-Item PWNED-A) #(New-Item PWNED-B) & echo PWNED-C |
| 1.12 | …and nothing in the folder's name was run | ok | no PWNED file anywhere checked |  |
| 1.13 | display-message with #(…) in the format (the agent never sends this; shows whether formats run commands) | info | exit 0 out="aRAN-ITb" | tmux prints aRAN-ITb or ab |
| 2.1 | list-sessions -F with ids, names, created, attached | ok | $7 \| probe-ab \| 1797527309 \| 0 ; $9 \| probe-odd \| 1797527310 \| 0 |  |
| 2.2 | list-panes -a -F (the inventory's format) | ok | probe-ab \| %1 \| @1 \| 1 \| /dev/pty1 \| C:\Users\user\AppData\Local\Temp\bridge-probe-Ur1v77 \| node \| 40064 \| 200 \| 50 |  |
| 2.3 | has-session -t =probe-ab (exists) succeeds | ok | exit 0 | exit 0 |
| 2.4 | has-session -t =probe-a (a PREFIX of a real name) fails: '=' means exact | ok | exit 1 | non-zero exit |
| 2.5 | has-session -t probe-a without '=' (tmux matches by prefix; the agent never does this) | info | exit 1 | tmux: exit 0 |
| 2.6 | display-message -t on a session/pane that does not exist: error, or silently something else? | info | $9999: exit 1 err="psmux: no server running on session 'bridgeprobe-alias__$9999'" \| %9999: exit 1 err="psmux: can't find pane: %9999" | tmux 3.4: exit 0 with an empty or wrong line for some; the agent checks the ids it gets back |
| 2.7 | capture-pane on a pane that does not exist fails | ok | exit 1 err="psmux: can't find pane: %9999" | non-zero exit |
| 3.1 | set-option -t $N @bridge-launch; show-options -qv reads it back | ok | set: exit 0 \| show: exit 0 out="launch-123" | launch-123 |
| 3.2 | the mark is per session: the other session has none | ok | exit 0 | empty |
| 3.3 | list-sessions -F '#{session_id} #{@bridge-launch}' shows the mark on that session only | ok | $7=launch-123 ; $9= |  |
| 4.1 | send-keys Escape delivers 1b | FAIL | got (nothing)  | 1b |
| 4.2 | send-keys Enter delivers 0d | FAIL | got (nothing)  | 0d |
| 4.3 | send-keys BTab delivers 1b5b5a | FAIL | got (nothing)  | 1b5b5a |
| 4.4 | send-keys Down delivers 1b5b42 or 1b4f42 | FAIL | got (nothing)  | 1b5b42 or 1b4f42 |
| 4.5 | send-keys C-u delivers 15 | FAIL | got (nothing)  | 15 |
| 4.6 | send-keys -H <hex bytes> (how 'take the keys' types) delivers the bytes | FAIL | got (nothing)  | 68691b5b5a |
| 5.1 | load-buffer -b <name> - reads the text from stdin | ok | load: exit 0 \| buffer holds "Line one of a prompt\nline two; $(x) #(y) 'q' \"d\" %p%\nline three éñ ✓\n" | the three lines, unchanged |
| 5.2 | paste-buffer -p into a program that asked for bracketed paste: ESC[200~ text ESC[201~ | FAIL | wrapped=false chunks=0 first bytes= last= | starts 1b5b3230307e, ends 1b5b3230317e |
| 5.3 | …the text inside arrives whole (newlines may arrive as CR or LF) | FAIL | "" newline bytes: none | the three lines; tmux sends CR |
| 5.4 | -d deleted the buffer after pasting | FAIL | exit 0 | no such buffer |
| 5.5 | paste-buffer -p into a program that did NOT ask for bracketed paste: plain text, no brackets (tmux) | info | got 706c61696e207061737465 = "plain paste" | 706c61696e207061737465 |
| 5.6 | a one-character paste is still wrapped in the brackets | FAIL | got (nothing) | 1b5b3230307e311b5b3230317e |
| 5.7 | delete-buffer on a missing buffer does not hang | ok | exit 0 |  |
| 6.1 | capture-pane -p -e returns the screen within 1.2 s of it being drawn | ok | exit 0, 40 ms, 543 chars |  |
| 6.2 | non-ASCII survives: rules, the prompt glyph, the no-break space, mode glyphs | ok | "❯ typed after a no-break space" "⏸ manual mode on · ? for shortcuts   ⏵⏵ auto ✳ ● ⎿ ▐▛█" |  |
| 6.3 | dim text keeps an attribute a program can see (SGR 2 = Claude Code's greyed suggestion) | ok | SGR on the dim line: [0;2 , 0] | contains 2 |
| 6.4 | other greys as captured (bright black, 256-colour, truecolour, bold/inverse) | info | 90: [0;90 , 0] \| 256: [0;38;5;244 , 0] \| rgb: [0;38;2;120;120;120 , 0] \| bold/inverse: [0;1 , 0 , 0;7 , 0] |  |
| 6.5 | two commands in one call, separated by a ';' argument (how the agent reads screen + ids together) | ok | exit 0; last line: "INFO \| %1 \| $11 \| 0" | screen, then INFO \| %N \| $N \| 0 |
| 6.6 | shape of the capture: number of lines, longest line | info | 13 lines, longest 60, line ends LF | tmux: up to 50 lines, no trailing spaces |
| 7.1 | control mode: -C attach-session -t $N starts and answers with %begin/%end | FAIL | no %begin within 5 s; exit=1 stderr="psmux: can't find session: bridgeprobe-alias__probe-ab\n" stdout=[] |  |
| 7.2 | control mode: a command gets a framed reply (display-message -p '#{pane_id}') | FAIL | reply=null | %1 |
| 7.3 | control mode: refresh-client -f read-only,ignore-size is accepted; #{client_flags} shows it | FAIL | flags=null errors=0 | contains read-only |
| 7.4 | control mode: program output arrives as %output %N … | FAIL |  | %output %1 … |
| 7.5 | control mode: send-keys -t %N -H … from inside it reaches the program | FAIL |  | 7a7a |
| 7.6 | control mode: closing our end ends the client without ending the session | ok | client exit=1; session still there |  |
| 8.1 | kill-session -t =probe-a (no such session) kills nothing: probe-ab is still there | ok | kill: exit 1 err="psmux: can't find session: probe-a" \| probe-ab: exit 0 | kill fails; probe-ab alive |
| 8.2 | kill-session -t $N ends that session and its program | ok | kill: exit 0 \| session gone: true \| program gone: true |  |
| 8.3 | when the program exits by itself, its session goes too (as /exit ends a Claude Code session) | FAIL | session still listed 10 s after the program exited | session gone |

### 3. Part 2

Scratch folder `$env:TEMP\bridge-probe\p2`, namespace `-L bridgeprobe2`.
`cc.mjs start` passes `claude --permission-mode <mode>` as separate arguments.
None of them needs quoting, so the start worked as is.

**An artifact of this run, which matters:** this session's shell has
`NO_COLOR=1`. The psmux server I started from it took that into its global
environment (`show-environment -g`) and passed it to every pane. So Claude Code
in P1–P12 drew **no colour or dim at all**: every capture holds only `ESC[0m`.
After P12 I started a fresh server from a shell without `NO_COLOR`
(`probe2-c`, capture `idle-suggestion-colour`). There the greyed suggestion is
`ESC[0;2m`, so the dim survives psmux. On fyre the screen depends on the
environment of whatever starts the psmux server.

| # | Result |
| --- | --- |
| P1 | Started at once from separate arguments; `pane_pid` 39480 = claude, `pane_current_command` = `claude`, folder `C:\Users\USER~1\…\bridge-probe\p2`. Trust dialog, "❯ No, exit" highlighted. Reader: `trust` (right). No fallback needed. |
| P2 | `Down Enter` accepted trust. Idle, box shows greyed `Try "fix lint errors"` (undimmed because of `NO_COLOR`). Status line `⏸ manual mode on · ← 1 agent`, under a second line `p2  Opus 5.5  5h 22%  7d 10%` from the user's own `statusLine` setting. Above the box Claude Code shows `tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf …`: it believes it is in tmux. Reader: `unknown` (wrong, see the captures). |
| P3 | Paste landed in the box as typed text, no Enter. Enter → one prompt, reply `PASTED`. |
| P4 | Three-line paste: one prompt of three lines (the box showed all three; one reply). |
| P5 | Permission dialog "PowerShell command / Get-Date > d.txt", reason: *write to C:\Users\USER~1\…\d.txt, which contains a suspicious Windows path pattern that requires manual approval* (the 8.3 short path). Options only `1. Yes` / `2. No`, footer `tab to amend · ctrl+x r to report unwanted prompt · esc to cancel`. Reader: `permission` (right). |
| P6 | The paste went into the **input box below the dialog**; the dialog stayed open and unanswered, its footer changed to `Send or clear your message to answer · ctrl+s to stash`, no option highlighted. Reader: `permission` (right). `C-u` cleared the text and the dialog came back **with `❯ 1. Yes` highlighted** (so an Enter then would approve). Escape denied it: `Interrupted · What should Claude do instead?`. `d.txt` does not exist. |
| P7 | Shift+Tab works. Cycle from manual: `⏵⏵ accept edits on` → `⏸ plan mode on` → `⏵⏵ auto mode on` → `⏸ manual mode on` → accept edits again; each non-manual line ends `(shift+tab to cycle)`. Reader: `unknown` each time (wrong). |
| P8 | Back in manual. `Start-Sleep 60` ran **without a permission dialog** (Claude Code treats it as safe), so the approval at the pane happened in P13 instead (dialog with `❯ 1. Yes` highlighted, then `key Enter`). `working` captured: `esc to interrupt` in the status line. Escape stopped it; back to idle with an empty box. Reader: `unknown` both times (wrong). |
| P9 | No suggestion appeared in three minutes after P13 (polled every 10 s). `idle-suggestion` is the empty box. A real suggestion is in `idle-manual` (undimmed, `NO_COLOR`) and `idle-plan`; with colour it is dim, see `idle-suggestion-colour`. |
| P10 | 4,000-character paste: box shows `[Pasted text #1]`, status line replaced by `paste again to expand`. Enter → reply `ENDSEEN`. |
| P11 | `/exit` + Enter: claude exited and the session was gone in **0.6 s**; it was the last session, so the server ended too. Claude's pid gone. |
| P12 | `probe2-b … plan`: no trust dialog, `⏸ plan mode on (shift+tab to cycle)`. Before kill its tree was claude.exe 37160 → conhost.exe, py.exe, python.exe, claude.exe (a second claude is the `← 1 agent`). After `kill probe2-b`: none of the five pids alive, and none of them has a child left (`Get-Process` by pid, `Win32_Process` by parent pid). |
| P13 | `TMUX=/tmp/psmux-23632/bridgeprobe2,56459,0`, `TMUX_PANE=%1`, `BRIDGE_LABEL=probe/a`. The `echo` asked for permission (*a variable inside double quotes can't be checked*), with three options incl. "Yes, and don't ask again". |

Trust entries Claude Code added in `~/.claude.json`: **two**, for the same folder,
differing only in the drive letter's case:
`C:/Users/USER~1/AppData/Local/Temp/bridge-probe/p2` and
`c:/Users/USER~1/AppData/Local/Temp/bridge-probe/p2`.

**Captures.** "Reader" is what `cc.mjs cap` printed. "Without the custom line"
is the same capture with the user's `statusLine` line (`p2  Opus 5.5 …`) taken
out and read again: a check of my own, not part of the brief.

| Capture | Reader | Right? | Should be | Without the custom line |
| --- | --- | --- | --- | --- |
| trust | trust | yes | | trust |
| idle-manual | unknown | no | idle, default, empty | idle, default, **not empty** (undimmed suggestion) |
| typed | unknown | no | idle, default, not empty | idle, default, not empty |
| permission | permission | yes | | permission |
| permission-typed | permission (Send or clear) | yes | | permission |
| mode-1 | unknown | no | idle, acceptEdits, empty | idle, acceptEdits, empty |
| mode-2 | unknown | no | idle, plan, empty | idle, plan, empty |
| mode-3 | unknown | no | idle, auto, empty | idle, auto, empty |
| mode-4 | unknown | no | idle, default, empty | idle, default, empty |
| mode-5 | unknown | no | idle, acceptEdits, empty | idle, acceptEdits, empty |
| working | unknown | no | working, default | working, default |
| interrupted | unknown | no | idle, default, empty | idle, default, empty |
| idle-suggestion | unknown | no | idle, default, empty | idle, default, empty |
| pasted-long | unknown | no | idle, not empty | idle, `[Pasted text #N]` |
| idle-plan | unknown | no | idle, plan, empty | idle, plan, **not empty** (undimmed suggestion) |
| idle-suggestion-colour | unknown | no | idle, default, empty | unknown (my filter missed the line; it carries SGR codes) |

Every wrong reading has the same cause. The reader allows exactly one line
under the input box, and this machine's Claude Code draws two: the user's
`statusLine` output and the mode line. With that line removed, every Windows
capture reads correctly, except the two undimmed suggestions, which come from
`NO_COLOR`. Those err towards "not empty", the safe side.

### 4. Surprising

- **psmux re-parses the program's arguments** (1.1 above), and with `;`, `$( )`,
  `#( )`, `&` or `%…%` in them **runs the line in `pwsh`**. From PowerShell
  this ran an injected `New-Item`; from node's `execFile` the same thing did
  not start at all. `#{pane_start_command}` is a single string.
- `TMUX` holds a made-up `/tmp/psmux-<pid>/<ns>` path that matches nothing psmux reports (1.6).
- Control mode will not attach by session id, writes each command line back
  on stdout, and answers a `send-keys` that worked with `%error command timed out`.
- psmux sets `PSMUX_CLAUDE_TEAMMATE_MODE=tmux` in every pane, and Claude Code
  thinks it is in tmux (the `focus-events` hint). Each session also showed
  "← 1 agent" and had a second
  `claude.exe` under it; I did not check whether that comes from this variable.
- The psmux server takes the starting shell's environment as its global
  environment: `NO_COLOR=1` from this session removed all of Claude Code's
  colour and dim.
- `$env:TEMP` is an 8.3 short path. Claude Code calls it "a suspicious Windows
  path pattern" and asks before every write under it, and it stored two trust
  entries (`C:/` and `c:/`).
- `has-session` without `=` does not prefix-match (safer than tmux); a missing
  `$N`/`%N` target is an error, not a silent empty line.
- `show-buffer` on a deleted buffer exits 0.
- After `C-u` under a dialog, the dialog comes back with "Yes" highlighted.

### 5. Opinion

**Yes, with changes: psmux can carry the same design.** These match tmux:
keys, the bracketed paste, exact targets, the session mark, the screen with its
attributes, `TMUX_PANE`, kill and `/exit`. Claude Code's screens on Windows are
the same ones the reader already knows; only the status area around them differs.

What would have to change:

1. **Starting a session (unsafe as is).** On tmux the agent relies on "no shell
   in between". On psmux that holds only when no argument has a space, a quote
   or a shell character. Otherwise the line is split, or run by `pwsh`, where a
   crafted argument runs. The agent must never pass anything variable as an
   argument on psmux. One safe shape: start a fixed program (`claude` or one
   wrapper script in the agent's own folder) with only fixed, character-checked
   arguments. Pass everything variable through `-e NAME=value` (1.4: values
   arrive unchanged) or a file. Refuse anything that would need quoting. It also
   needs a check that this holds for every caller; I did not find why
   PowerShell and node behave differently.
2. **The hub's pane identity:** match psmux on the namespace (the last part of
   `TMUX`'s first field and of `#{socket_path}`), not on the full socket path.
3. **Control mode:** attach with `-t =name`, not `-t $N`; skip echoed command
   lines; don't treat a `send-keys` `%error … timed out` as failure without
   checking. That is unsafe if the agent retries: the keys would go twice.
   Test 7.3 (`read-only`) before "take the keys" relies on it.
4. **Environment of the psmux server:** start it with a clean, known
   environment (no `NO_COLOR`), or set the variable per session. Without
   colour the reader cannot tell a suggestion from typed text. That fails
   safe, but it blocks every paste.
5. **Reader:** allow a `statusLine` line above the mode line. That is a
   Claude Code setting and would hit Linux too.
6. Smaller: `show-buffer`'s exit code cannot show that a buffer is gone. Use
   the 8.3 or long path consistently when comparing folders.

Nothing in the steering itself (keys, paste, targets, kill) looked unsafe. The
paste under an open dialog went to the input box, not the dialog, as on Linux.
The unsafe part is **item 1**, plus item 3 if the agent ever retries a key.
