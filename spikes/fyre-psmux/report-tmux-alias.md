# psmux probe: tmux on win32, 2026-12-17T17:08:53.558Z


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
