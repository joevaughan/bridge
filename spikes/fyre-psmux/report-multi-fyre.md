# psmux multi-session probe on fyre, 17 December 2026

psmux 3.4.0 (20aa1d7 2026-10-13), Windows, node v26.15.0. Run by Joe in PowerShell; the Windows user name is replaced with `user`.

```
probe-multi: bin=psmux -L bridgeprobe3 work=C:\Users\USER~1\AppData\Local\Temp\bp3-ksS12f win32 node v26.15.0
M0    version
      -> tmux 3.4.0 / psmux 3.4.0 (20aa1d7 2026-10-13)
M0.s  all three programs started
      -> m-a:yes pid 37424 m-b:yes pid 38480 m-c:yes pid 41028
M1    ids per session (list-panes -t =S:)  name: session window pane index pane_pid=program? command
      -> m-a: $43 @1 %1 0.0 pane_pid=program node
         m-b: $44 @1 %1 0.0 pane_pid=program node
         m-c: $45 @1 %1 0.0 pane_pid=program node
M1.u  are pane ids unique across the three sessions? (tmux: yes)
      -> NO: %1 %1 %1
M1.a  list-panes -a (does it list all three sessions?)
      -> m-a $43 @1 %1
         m-b $44 @1 %1
         m-c $45 @1 %1
M1.l  list-sessions -F
      -> m-a $43 ; m-b $44 ; m-c $45
M2    environment inside each pane
      -> m-a: TMUX=/tmp/psmux-39272/bridgeprobe3,62332,0 TMUX_PANE=%1 PSMUX_SESSION=m-a PSMUX_TARGET_SESSION=bridgeprobe3__m-a
         m-b: TMUX=/tmp/psmux-34368/bridgeprobe3,62336,0 TMUX_PANE=%1 PSMUX_SESSION=m-b PSMUX_TARGET_SESSION=bridgeprobe3__m-b
         m-c: TMUX=/tmp/psmux-41196/bridgeprobe3,62341,0 TMUX_PANE=%1 PSMUX_SESSION=m-c PSMUX_TARGET_SESSION=bridgeprobe3__m-c
M2.m-a #{socket_path} and #{pid} asked of =m-a:
      -> C:\Users\user\.psmux/bridgeprobe3 | 39272
M2.m-b #{socket_path} and #{pid} asked of =m-b:
      -> C:\Users\user\.psmux/bridgeprobe3 | 34368
M2.m-c #{socket_path} and #{pid} asked of =m-c:
      -> C:\Users\user\.psmux/bridgeprobe3 | 41196
M3.a  bare pane id of m-a: send-keys -t %1 -H 61
      -> exit 0 -> received by: m-c:61
M3.b  bare pane id of m-b: send-keys -t %1 -H 62
      -> exit 0 -> received by: m-c:62
M3.c  bare pane id of m-c: send-keys -t %1 -H 63
      -> exit 0 -> received by: m-c:63
M4.m-a exact session, active pane: send-keys -t =m-a: -H 64
      -> exit 0 -> received by: m-a:64
M4.m-b exact session, active pane: send-keys -t =m-b: -H 64
      -> exit 0 -> received by: m-b:64
M4.m-c exact session, active pane: send-keys -t =m-c: -H 64
      -> exit 0 -> received by: m-c:64
M5.1  session + pane id: send-keys -t =m-b:%1 -H 65
      -> exit 1 err="psmux: can't find window: %1" -> received by: nobody
M5.2  session + .pane id: send-keys -t =m-b:.%1 -H 66
      -> exit 0 -> received by: m-b:66
M5.3  session + window.pane index: send-keys -t =m-b:0.0 -H 67
      -> exit 0 -> received by: m-b:67
M5.4  session + window id + pane id: send-keys -t =m-b:@1.%1 -H 68
      -> exit 0 -> received by: m-b:68
M5.5  session id alone: send-keys -t $44 -H 69
      -> exit 0 -> received by: m-b:69
M5.6  session id + ':': send-keys -t $44: -H 6a
      -> exit 0 -> received by: m-b:6a
M5.7  session name without '=': send-keys -t m-b: -H 6b
      -> exit 0 -> received by: m-b:6b
M5.8  a session that does not exist: send-keys -t =m-zz: -H 6c
      -> exit 1 err="psmux: no server running on session 'bridgeprobe3__m-zz'" -> received by: nobody
M6.1  capture-pane -p -t =m-a:: whose screen?
      -> m-a
M6.2  capture-pane -p -t =m-b:: whose screen?
      -> m-b
M6.3  capture-pane -p -t =m-c:: whose screen?
      -> m-c
M6.4  capture-pane -p -t %1: whose screen?
      -> m-c
M6.5  capture-pane -p -t =m-b:0.0: whose screen?
      -> m-b
M7.1  display-message -p -t =m-a:: which session answers?
      -> m-a | %1 | 37424
M7.2  display-message -p -t =m-b:: which session answers?
      -> m-b | %1 | 38480
M7.3  display-message -p -t %1: which session answers?
      -> m-c | %1 | 41028
M8.m-a load-buffer (no target) then paste-buffer -p -d -t =m-a:
      -> load exit 0 | paste exit 1 err="psmux: no buffer bp3" -> received by: nobody
M8.m-b load-buffer (no target) then paste-buffer -p -d -t =m-b:
      -> load exit 0 | paste exit 1 err="psmux: no buffer bp3" -> received by: nobody
M8.m-c load-buffer (no target) then paste-buffer -p -d -t =m-c:
      -> load exit 0 | paste exit 0 -> received by: m-c:"\u001b[200~PASTE-m-c\u001b[201~"
M8.e  the same for m-b with PSMUX_TARGET_SESSION set for load-buffer
      -> load exit 0  | paste exit 1 err="psmux: no buffer bp3t" -> received by: nobody
M8.l  list-buffers afterwards
      -> bp3t: 11 bytes: "PASTE-ENV-b"
M9    set-option -t =m-b: @bp3 mark-b (exit 0); set-option -t $45 @bp3 mark-c (exit 0); then show-options -qv -t =S: @bp3
      -> m-a: "" m-b: "mark-b" m-c: "mark-c" (expected: a empty, b mark-b, c mark-c)
M9.l  list-sessions -F '#{session_name} #{@bp3}'
      -> m-a= ; m-b=mark-b ; m-c=mark-c
M10   kill-session -t =m-b (exit 0)
      -> m-a: session alive, program alive ; m-b: session gone, program gone ; m-c: session alive, program alive (expected: only m-b gone)
M11   after that, bare pane id of m-a again: send-keys -t %1 -H 6d
      -> exit 0 -> received by: m-c:6d

cleanup: kill-server on -L bridgeprobe3: exit 0
```
