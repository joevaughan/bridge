# psmux probe: tmux on linux, 2026-12-17T16:58:26.533Z


45 ok, 0 FAIL, 9 info

| # | Check | Result | What happened | Expected |
| --- | --- | --- | --- | --- |
| 0.1 | tmux -V | info | exit 0 out="tmux 3.4" |  |
| 0.2 | tmux -V (is the `tmux` on PATH the same program?) | info | tmux 3.4 |  |
| 0.3 | private namespace is empty before we start (list-sessions on -L) | ok | exit 1 err="no server running on /tmp/tmux-0/bridgeprobe" | no sessions, any exit code |
| 1.1 | new-session -d -s -x -y -e … <program> <args> starts the program directly, from separate arguments | ok | exit 0 | exit 0, program running |
| 1.2 | ids: session id is $N, pane id is %N | ok | sid=$0 pane=%0 | $N and %N |
| 1.3 | arguments reach the program unchanged (no shell in between) | ok | ["arg with spaces","semi;colon","q'uote","$(dollar)","#(hash)","%percent%"] | the six arguments as given |
| 1.4 | -e NAME=value reaches the program, value unchanged | ok | {"PROBE_ENV":"two words; $(x) #(y)","PROBE_LAUNCH":"abc"} |  |
| 1.5 | TMUX and TMUX_PANE are set in the pane; TMUX_PANE equals #{pane_id} | ok | {"TMUX":"/tmp/tmux-0/bridgeprobe,1051,0","TMUX_PANE":"%0","PSMUX":{}} |  |
| 1.6 | #{socket_path} (with and without -t) equals the part of TMUX before the first comma | ok | with -t: /tmp/tmux-0/bridgeprobe \| without: /tmp/tmux-0/bridgeprobe \| TMUX: /tmp/tmux-0/bridgeprobe,1051,0 |  |
| 1.7 | the program's cwd is the cwd of the command that ran new-session (no -c) | ok | program cwd=<work> | <work> |
| 1.8 | #{pane_current_path} is that folder | ok | %0 \| <work> | <work> |
| 1.9 | process: is #{pane_pid} the program itself, or its parent? | info | pane_pid=1052 program pid=1052 program ppid=1051 => pane_pid IS the program (as tmux) | tmux: pane_pid is the program |
| 1.10 | #{pane_current_command}, #{pane_dead}, #{pane_width}x#{pane_height} | ok | node \| 0 \| 200x50 | node \| 0 \| 200x50 |
| 1.11 | a folder named with ; $( ) #( ) & : the program starts IN it | ok | cwd=<work>/odd/odd name; $(touch PWNED-A) #(touch PWNED-B) & touch PWNED-C | <work>/odd/odd name; $(touch PWNED-A) #(touch PWNED-B) & touch PWNED-C |
| 1.12 | …and nothing in the folder's name was run | ok | no PWNED file anywhere checked |  |
| 1.13 | display-message with #(…) in the format (the agent never sends this; shows whether formats run commands) | info | exit 0 out="ab" | tmux prints aRAN-ITb or ab |
| 2.1 | list-sessions -F with ids, names, created, attached | ok | $0 \| probe-ab \| 1797526695 \| 0 ; $1 \| probe-odd \| 1797526695 \| 0 |  |
| 2.2 | list-panes -a -F (the inventory's format) | ok | probe-ab \| %0 \| @0 \| 1 \| /dev/pts/0 \| <work> \| node \| 1052 \| 200 \| 50 |  |
| 2.3 | has-session -t =probe-ab (exists) succeeds | ok | exit 0 | exit 0 |
| 2.4 | has-session -t =probe-a (a PREFIX of a real name) fails: '=' means exact | ok | exit 1 err="can't find session: probe-a" | non-zero exit |
| 2.5 | has-session -t probe-a without '=' (tmux matches by prefix; the agent never does this) | info | exit 0 | tmux: exit 0 |
| 2.6 | display-message -t on a session/pane that does not exist: error, or silently something else? | info | $9999: exit 0 \| %9999: exit 0 out="~\|~" | tmux 3.4: exit 0 with an empty or wrong line for some; the agent checks the ids it gets back |
| 2.7 | capture-pane on a pane that does not exist fails | ok | exit 1 err="can't find pane: %9999" | non-zero exit |
| 3.1 | set-option -t $N @bridge-launch; show-options -qv reads it back | ok | set: exit 0 \| show: exit 0 out="launch-123" | launch-123 |
| 3.2 | the mark is per session: the other session has none | ok | exit 0 | empty |
| 3.3 | list-sessions -F '#{session_id} #{@bridge-launch}' shows the mark on that session only | ok | $0=launch-123 ; $1= |  |
| 4.1 | send-keys Escape delivers 1b | ok | got 1b  | 1b |
| 4.2 | send-keys Enter delivers 0d | ok | got 0d  | 0d |
| 4.3 | send-keys BTab delivers 1b5b5a | ok | got 1b5b5a  | 1b5b5a |
| 4.4 | send-keys Down delivers 1b5b42 or 1b4f42 | ok | got 1b5b42  | 1b5b42 or 1b4f42 |
| 4.5 | send-keys C-u delivers 15 | ok | got 15  | 15 |
| 4.6 | send-keys -H <hex bytes> (how 'take the keys' types) delivers the bytes | ok | got 68691b5b5a  | 68691b5b5a |
| 5.1 | load-buffer -b <name> - reads the text from stdin | ok | load: exit 0 \| buffer holds "Line one of a prompt\nline two; $(x) #(y) 'q' \"d\" %p%\nline three éñ ✓" | the three lines, unchanged |
| 5.2 | paste-buffer -p into a program that asked for bracketed paste: ESC[200~ text ESC[201~ | ok | wrapped=true chunks=1 first bytes=1b5b3230307e4c696e65206f last=c3b120e29c931b5b3230317e | starts 1b5b3230307e, ends 1b5b3230317e |
| 5.3 | …the text inside arrives whole (newlines may arrive as CR or LF) | ok | "Line one of a prompt\rline two; $(x) #(y) 'q' \"d\" %p%\rline three éñ ✓" newline bytes: CR | the three lines; tmux sends CR |
| 5.4 | -d deleted the buffer after pasting | ok | exit 1 err="no buffer bridge-probe-buf" | no such buffer |
| 5.5 | paste-buffer -p into a program that did NOT ask for bracketed paste: plain text, no brackets (tmux) | info | got 706c61696e207061737465 = "plain paste" | 706c61696e207061737465 |
| 5.6 | a one-character paste is still wrapped in the brackets | ok | got 1b5b3230307e311b5b3230317e | 1b5b3230307e311b5b3230317e |
| 5.7 | delete-buffer on a missing buffer does not hang | ok | exit 1 err="unknown buffer: no-such-buffer" |  |
| 6.1 | capture-pane -p -e returns the screen within 1.2 s of it being drawn | ok | exit 0, 5 ms, 507 chars |  |
| 6.2 | non-ASCII survives: rules, the prompt glyph, the no-break space, mode glyphs | ok | "❯ typed after a no-break space" "⏸ manual mode on · ? for shortcuts   ⏵⏵ auto ✳ ● ⎿ ▐▛█" |  |
| 6.3 | dim text keeps an attribute a program can see (SGR 2 = Claude Code's greyed suggestion) | ok | SGR on the dim line: [2 , 0] | contains 2 |
| 6.4 | other greys as captured (bright black, 256-colour, truecolour, bold/inverse) | info | 90: [90 , 39] \| 256: [38;5;244 , 39] \| rgb: [38;2;120;120;120 , 39] \| bold/inverse: [1 , 0 , 7 , 0] |  |
| 6.5 | two commands in one call, separated by a ';' argument (how the agent reads screen + ids together) | ok | exit 0; last line: "INFO \| %3 \| $3 \| 0" | screen, then INFO \| %N \| $N \| 0 |
| 6.6 | shape of the capture: number of lines, longest line | info | 13 lines, longest 60, line ends LF | tmux: up to 50 lines, no trailing spaces |
| 7.1 | control mode: -C attach-session -t $N starts and answers with %begin/%end | ok | first lines: ["%begin 1797526704 363 0","%end 1797526704 363 0","%session-changed $0 probe-ab"] |  |
| 7.2 | control mode: a command gets a framed reply (display-message -p '#{pane_id}') | ok | reply="%0" | %0 |
| 7.3 | control mode: refresh-client -f read-only,ignore-size is accepted; #{client_flags} shows it | ok | flags="attached,focused,control-mode,ignore-size,read-only" errors=0 | contains read-only |
| 7.4 | control mode: program output arrives as %output %N … | ok | %output %0 got 2 bytes\015\015\012 | %output %0 … |
| 7.5 | control mode: send-keys -t %N -H … from inside it reaches the program | ok | program got 7a7a | 7a7a |
| 7.6 | control mode: closing our end ends the client without ending the session | ok | client exit=0; session still there |  |
| 8.1 | kill-session -t =probe-a (no such session) kills nothing: probe-ab is still there | ok | kill: exit 1 err="can't find session: probe-a" \| probe-ab: exit 0 | kill fails; probe-ab alive |
| 8.2 | kill-session -t $N ends that session and its program | ok | kill: exit 0 \| session gone: true \| program gone: true |  |
| 8.3 | when the program exits by itself, its session goes too (as /exit ends a Claude Code session) | ok | session gone | session gone |
