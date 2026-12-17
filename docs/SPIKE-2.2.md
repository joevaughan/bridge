# Spike for Bridge 2.2: a tool call that waits for a person

A brief for the Claude Code session on **pyra** that works in
`/home/joev/src/bridge`. It is self-contained, needs nobody at the Bridge,
changes nothing outside `/tmp/bridge-spike` and this file, and installs
nothing. Allow about an hour and a half, most of it waiting.

## Why

Bridge 2.2 gives every session two tools from a small MCP server: `report`
(tell the Bridge what was done, what is ready to review, what is blocked) and
`ask` (ask Joe something, with context, and **wait for his answer**). Joe's
decision is that an asking agent waits.

A wait can be minutes or hours. Claude Code's MCP reference (read 17 December
2026) says things that decide how `ask` must be built, and leaves others open:

- With no time-out set, a tool call may run about 28 hours. A per-server
  `timeout` (milliseconds) is a hard limit per call.
- There is an **idle time-out**, 30 minutes for stdio servers by default
  (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`).
- **A tool call in the main conversation that runs past two minutes moves to
  a background task** (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`; `0` turns that
  off). Esc ends a call Claude is waiting on.
- A stdio server gets `CLAUDE_PROJECT_DIR` in its environment. Nothing is
  said about the session id.

What is not said, and what this spike measures:

- (a) **What happens at two minutes**, in practice: what does the pane show,
  what does Claude do next, and when the call finally returns, does Claude
  get the result and act on it without anyone typing?
- (b) **The idle time-out**: does a silent call die at it, and do progress
  notifications keep it alive?
- (c) **Who is calling**: can the server tell which session a call belongs
  to (its environment, the call's `_meta`), and do the hook events for the
  call carry something that matches (`tool_use_id`)?
- (d) **Permission**: does the first use of the tool prompt, and does
  allowing `mcp__spike` in advance stop that?
- (e) **Subagents and several sessions**: can a subagent call it; does each
  session get its own server process?
- (f) Do the server's `instructions` reach the model?

## What you have

- `spikes/2.2/spike_mcp.py`: a minimal MCP server (stdio, standard library)
  with `wait(seconds, progress_every, label)` and `note(text)`. It logs its
  environment, pid and parent pid, and every message in full, to
  `/tmp/bridge-spike/mcp.log`. Read it first.
- `spikes/2.2/log_hook.py`: logs the whole hook input for `PreToolUse` and
  `PostToolUse` of the spike's tools to `/tmp/bridge-spike/hook22.log`.
- `spikes/2.2/make_config.sh [timeout-ms]`: writes
  `/tmp/bridge-spike/mcp.json` and `settings22.json` and empties both logs.

## How to run

As in the earlier spike, drive a **second** Claude Code in tmux:

```
spikes/2.2/make_config.sh
tmux new-session -d -s spike22 -x 140 -y 40 -c /tmp/bridge-spike/work \
  "claude --permission-mode manual --mcp-config /tmp/bridge-spike/mcp.json --settings /tmp/bridge-spike/settings22.json"
tmux send-keys -t spike22 'Call the spike server'"'"'s wait tool with seconds=20 and label=one, then tell me the exact text it returned.'
tmux send-keys -t spike22 Enter
```

- Check `claude --help` for the exact spelling of `--mcp-config` first, and
  `claude --version`. If the server does not connect, `/mcp` in the pane
  shows why; say what you had to change.
- Send text and Enter separately. New tmux session (or `/clear`) per
  experiment unless the experiment says otherwise. Kill sessions when done.
- To set an environment variable for the inner Claude Code, put it before
  `claude` in the tmux command.
- Record wall-clock times from the logs and from polling `capture-pane`.
  Keep the raw log lines that show each result.
- Joe's Bridge hooks (reporting and decide) are installed on pyra and will
  also run. A permission dialog for the spike tool will show as a card on
  his Bridge; that is harmless. Say if it interferes.

## Experiments

| # | Set-up | Do | Record |
| --- | --- | --- | --- |
| 1 | default | `wait` with seconds=20, label=one | **(d)** Does first use prompt for permission, and what does the dialog offer? After approving: the result text reaches Claude. **(c)** From `mcp.log`: the `ENV` line (anything naming the session?), `ppid`, and the full `tools/call` message, especially `_meta`. From `hook22.log`: the `PreToolUse` and `PostToolUse` inputs in full (`tool_name`, `tool_use_id`, `session_id`). Does anything in the call's `_meta` equal the hook's `tool_use_id`? |
| 2 | start with `--allowedTools mcp__spike` (check the flag's spelling) | `wait` seconds=10 | **(d)** No prompt? |
| 3 | default, tool pre-allowed | `wait` seconds=200, label=three, progress_every=0. Touch nothing. | **(a)** At about 120 s: what changes in the pane? Does Claude say or do anything while it waits (carry on, end its turn, sit there)? At 200 s when the tool returns: does Claude receive `SPIKE-RESULT-three` and report it **without any key press**? Exact timeline. |
| 4 | as 3, then at about 150 s (after it has gone to the background) | type and send: "What is 2+2?" | Can the session be used while the call is in the background? When the wait ends, does the result arrive and get reported? In what order? |
| 5 | `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` | `wait` seconds=200, label=five | **(a)** Does Claude now simply wait the whole time in the foreground? What does the pane show? Can a message be typed and queued meanwhile? |
| 6 | as 5 | `wait` seconds=120, label=six; press **Esc** at about 30 s | What does Claude see? Does the server get `notifications/cancelled` (log line)? Does the session carry on normally? |
| 7 | `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=60000` and `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` | `wait` seconds=150, label=seven, progress_every=0 | **(b)** Is the call ended at about 60 s? What does Claude see, and what does the server see (cancel? stdin closed? killed)? |
| 8 | as 7 | `wait` seconds=150, label=eight, progress_every=20 | **(b)** Does the call now survive to 150 s and return its result? |
| 9 | `make_config.sh 30000` (a 30 s per-server time-out), default otherwise | `wait` seconds=90, label=nine | What does Claude see at 30 s? What does the server see? Is the `timeout` field honoured from `--mcp-config`? |
| 10 | default, tool pre-allowed | "Use a subagent to call the spike server's wait tool with seconds=15 and label=ten, and report the text." | **(e)** Does the subagent have the tool? Do the hook inputs carry `agent_id`? Is it the same server process (pid) as the main agent's calls? |
| 11 | two inner sessions at once (`spike22a`, `spike22b`), each calls `note` | | **(e)** Two server processes or one? Different `ppid`? Is there anything in either process's environment or messages that tells the two sessions apart? |
| 12 | default | "What do the spike server's instructions say? Answer with the code only." | **(f)** Does Claude answer `SPIKE-INSTRUCTIONS-7Q4`? |
| 13 | default, tool pre-allowed, `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` | `wait` seconds=600, label=thirteen, progress_every=30. Leave it. | A ten-minute foreground wait with progress: does it complete and report? (Run this last, or alongside the write-up.) |

If an experiment cannot be run as written, say why and run the nearest thing
that answers its question.

## Report

Write the results into this file under a new heading `## Results`, commit on
a branch and open a pull request against `main` of `joevaughan/bridge` (docs
only; do not push to `main`). Include:

1. Claude Code version, and any flag spellings that differed from this brief.
2. A direct answer to each of (a) to (f), one or two sentences each, with
   the experiment numbers it rests on.
3. A table: experiment, what happened, the log lines that show it.
4. Anything surprising, anything you could not determine, and anything about
   driving through tmux that may have distorted a result.
5. Your opinion, separately from the observations: for an `ask` tool that
   must wait for a person for up to hours, which is better: let the call go
   to the background at two minutes, or turn that off and wait in the
   foreground? And how should the server learn which session is calling?

Do not change anything else in the repository.

## Results

Run on pyra on 17 December 2026, 09:50 to 10:03 local time. Each experiment
ran once. Experiments 3 to 9 and 13 ran at the same time, each in its own
tmux session with its own copy of the config and its own log directory
(`/tmp/bridge-spike/eN/`, selected through `SPIKE_MCP_LOG` and
`SPIKE_HOOK_LOG`, which the server and the hook both honoured).

### 1. Versions and flags

Claude Code **2.1.351**. `--mcp-config`, `--allowedTools` and `--settings`
were spelled as in the brief, and the server connected without changes. Every
inner session also used `--permission-mode manual` (see *Deviations*).

### 2. Direct answers

- **(a) What happens at two minutes?** At exactly 120 s the call moves to a
  background task. The tool result Claude gets is a text saying `MCP tool
  "spike/wait" is still running after 120s. It was moved to the background as
  task k0fqse4n1 and keeps running; you'll receive a notification with the
  result when it completes ... To stop it, use TaskStop`. The `PostToolUse`
  hook fires then, not at completion. Claude ends its turn ("I'll report its
  exact text when it finishes"), the pane footer shows `1 MCP task · ↓ to
  manage`, and the session stays usable (it answered "2+2" at 150 s). When the
  call finishes, a `<task-notification>` message carrying the result is added
  to the conversation, Claude wakes by itself and reports it, **with no key
  pressed** (3 s after the server's `wait DONE`). (Experiments 3, 4.)
- **(b) Idle time-out?** Yes. With `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=60000`
  a silent call was aborted at **90 s** (the error says `sent no response or
  progress for 90s; aborting`), not 60. The server was **not told**: no
  `notifications/cancelled`, no stdin close; it ran on and finished at 156 s.
  Progress notifications every 20 s kept a 150 s call alive, and every 30 s
  kept a 600 s call alive to the end. (Experiments 7, 8, 13.) A per-server
  `timeout` is a hard limit: 30000 ms ended a call at 30 s, the server got
  `notifications/cancelled` with `SdkError: Request timed out`, and Claude saw
  `MCP server "spike" tool "wait" timed out after 30s` and did not retry
  (experiment 9).
- **(c) Who is calling?** Yes, two ways. The server's environment has
  `CLAUDE_CODE_SESSION_ID`, equal to the hook input's `session_id`. And every
  `tools/call` has `_meta["claudecode/toolUseId"]`, equal to the hook's
  `tool_use_id`. A subagent's call carries the main session's id; only the hook
  events add `agent_id` and `agent_type`, which are not in the call's `_meta`
  (`_meta` holds only `toolUseId` and `progressToken`). A label set with
  `BRIDGE_LABEL=...` in the claude process's environment also reaches the
  server (extra check, `e14`). (Experiments 1, 10, 11.)
- **(d) Permission?** The first use prompts: `1. Yes`, `2. Yes, and don't ask
  again for spike — Wait commands in /tmp/bridge-spike/work`, `3. No`. The
  `PreToolUse` hook fires before the dialog, and the call reaches the server
  only after approval. With `--allowedTools mcp__spike` there was no prompt and
  the call reached the server about a second after the message was sent.
  (Experiments 1, 2.)
- **(e) Subagents and several sessions?** A subagent has the tool, and its
  call went to the **same server process** as the main agent's (one `START`
  line in that log). Each session has its **own server process**: two
  sessions gave different pids (637432, 637635), different parent pids (the
  two claude processes), different `CLAUDE_CODE_SESSION_ID` and different
  `CLAUDE_CODE_MESSAGING_SOCKET`. (Experiments 10, 11.)
- **(f) Do `instructions` reach the model?** Yes: it answered
  `SPIKE-INSTRUCTIONS-7Q4`. (Experiment 12.)

### 3. Experiments

| # | Set-up and what happened | Log lines |
| --- | --- | --- |
| 1 | Default. First use prompted (options above). Approved 09:50:23; `SPIKE-RESULT-one` reached Claude. Session id and tool_use_id match the hook's. | mcp: `ENV ... "CLAUDE_CODE_SESSION_ID": "4d995817-..."`, `tools/call ... "_meta": {"claudecode/toolUseId": "toolu_01TikEs...", "progressToken": 2}`. hook: `PreToolUse` 09:50:12 and `PostToolUse` 09:50:44, both `"session_id": "4d995817-..."`, `"tool_use_id": "toolu_01TikEs..."`, `duration_ms: 20031`, `"mcp_server": {"name": "spike", "source": "dynamic"}` |
| 2 | `--allowedTools mcp__spike`. No prompt; call reached the server 1 s after sending; result reported. | `09:51:11 RECV ... tools/call`, `09:51:22 wait DONE` |
| 3 | Pre-allowed, 200 s, no progress. At 120 s (09:53:42) moved to background, Claude ended its turn. At 09:55:02 the result came back as a `<task-notification>`, and Claude reported it at 09:55:05 with no key pressed. | mcp: `09:51:42 wait START`, `09:55:02 wait DONE`. hook: `09:53:42 PostToolUse duration_ms=120003 ... "moved to the background as task k0fqse4n1"`. transcript: `09:55:02.418Z <task-notification> ... completed ... SPIKE-RESULT-three`, `09:55:04.990Z` Claude reports |
| 4 | As 3, and "What is 2+2?" sent at 09:54:17 (call at 150 s, in the background). Claude answered `4` at once with `1 MCP task still running`. At 09:55:06 the task completed and Claude reported `SPIKE-RESULT-four`. Order: answer, then result. | pane: `● 4 ... 1 MCP task still running`, then `MCP task korrcpq6p (spike/wait) completed.` |
| 5 | `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`, 200 s. Stayed in the foreground (`Calling spike · 2m 0s…`). A message typed at 09:53:57 showed `Queued · ctrl+x ctrl+s to send now` and ran only after the call returned at 09:55:10; then Claude reported the text and answered `4`. | pane: `⎿ Queued · ctrl+x ctrl+s to send now` |
| 6 | As 5, 120 s, Esc at 30 s (09:52:24). Pane: `Interrupted · What should Claude do instead?`, `No result recorded for 1 call`. Server got a cancel. The session then answered "2+2" normally. | `09:52:24 RECV {"method": "notifications/cancelled", "params": {"requestId": 2, "reason": "AbortError: user-cancel"}}`, `wait CANCELLED id=2 after 31s` |
| 7 | `IDLE_TIMEOUT=60000`, `AUTO_BACKGROUND_MS=0`, 150 s silent. Aborted at 90 s. Claude relayed the error and did not retry. Server not told and finished at 156 s. | transcript: `09:51:58.9 tool_use`, `09:53:29.0 tool_result is_error: MCP server "spike" tool "wait" sent no response or progress for 90s; aborting.` mcp: no CANCEL; `09:54:29 wait DONE` |
| 8 | As 7, `progress_every=20`. Survived to 150 s; the pane showed `⎿ still waiting (3)`; Claude reported `SPIKE-RESULT-eight`. | `09:52:22 progress 1 sent` ... `09:54:22 progress 7 sent`, `09:54:32 wait DONE` |
| 9 | 30000 ms per-server `timeout` in `--mcp-config` (pre-allowed, see *Deviations*), 90 s. Honoured: stopped at 30 s. Claude: "timed out after 30s". | `09:52:36 RECV {"method": "notifications/cancelled", "params": {"requestId": 2, "reason": "SdkError: Request timed out"}}`, `wait CANCELLED id=2 after 30s` |
| 10 | Pre-allowed, a subagent called `wait` 15 s. Worked. One server process. Hook events carry `agent_id` and `agent_type`. Session id in the server env equals the hooks'. | hook: `PreToolUse ... "agent_id": "ad4f383fb79e32489", "agent_type": "general-purpose"`, `session_id` `f666b807-...` (same as the server's `CLAUDE_CODE_SESSION_ID`) |
| 11 | Two sessions, one `note` each. Two processes, different ppids and session ids, each reply correct (`noted: session-a`, `noted: session-b`). | `START ppid=637355` (pid 637432) and `START ppid=637544` (pid 637635); `CLAUDE_CODE_SESSION_ID` `9225b13b-...` and `8082bc4c-...` |
| 12 | Default. Answered `SPIKE-INSTRUCTIONS-7Q4`. | pane: `● SPIKE-INSTRUCTIONS-7Q4` |
| 13 | `AUTO_BACKGROUND_MS=0`, 600 s, progress every 30 s. Ran 10 min in the foreground (`Calling spike · 4m 37s…`), 20 progress messages, result reported. | `09:52:10 wait START`, `10:02:10 wait DONE`; hook `PostToolUse ... duration_ms=600427` only at the end |

### 4. Deviations, surprises and limits

- **Permission mode.** Every inner session used `--permission-mode manual`,
  because `~/.claude/settings.json` sets `defaultMode` to `auto` and the brief's
  command would then not show dialogs (as found in the 2.1 spike).
- **Pre-allowed in 3 to 13 (except 12).** Only experiment 1 was run with the
  default prompt; the rest used `--allowedTools mcp__spike`. That includes
  experiment 9, where the brief said "default otherwise".
- **Idle value.** I set 60000 ms and saw an abort at 90 s. I do not know if
  the 30 s extra is a polling interval, a floor, or something else; I did not
  try other values.
- **The hook fires at the background switch, not at completion.** The only
  `PostToolUse` for a call that ran 200 s arrived at 120 s and holds the
  "moved to the background" text. A consumer of hook events would see the tool
  as finished two minutes in. Whether another hook event fires when the
  background task completes was not checked (the spike hook only listens to
  `PreToolUse` and `PostToolUse`).
- **Silent aborts.** On the idle abort the server is not told at all, so it
  cannot know its answer will have nowhere to go.
- **Not tested:** the 28 hour limit; the default 30 minute idle time-out;
  whether the idle time-out also applies to a call that has gone to the
  background; stopping a background call (Esc, `TaskStop`) and whether the
  server is then sent a cancel; what happens to a backgrounded call if its
  session ends, is `/clear`ed or is resumed; two calls in flight at once;
  what a subagent's own call does at two minutes.
- **Driving through tmux.** Everything ran detached, so I cannot say how an
  attached terminal differs. Claude Code puts "suggested next prompt" text
  (for example `what did the wait tool return?`) in the input box; it is not
  sent, but pressing Enter on it would send it. Text and Enter were sent
  separately. Nine sessions ran at once without visible interference. Times
  have about 1 s resolution.
- **Joe's Bridge.** The reporting hooks and the decide hook ran for every
  inner session. Experiment 1's dialog would have shown as a card; I answered
  it at the terminal. I could not look at the screen, so I cannot say how many
  sessions it showed.

### 5. Opinion: background or foreground, and how to know the session

This is my reading, separate from the observations above.

**Let the call go to the background at two minutes, and keep the default.**
In the foreground (experiments 5, 13) the whole session is tied up for the
length of the wait: anything Joe types is queued, and Esc is the only way out,
which cancels the question. In the background (3, 4) Claude ends its turn, the
session stays usable, and the answer wakes Claude by itself with the result,
with no keypress. That is what an `ask` that may take hours needs. Two things
to design for: the model could carry on with other work while it waits (the
background message says "you can keep working in the meantime"), so the tool
description should say plainly to stop and wait for the answer; and the
`PostToolUse` at two minutes and Claude ending its turn will make the
session look idle and "done" to anything watching hooks, so the Bridge must
treat "has an `ask` outstanding" as its own state, taken from the server, not
from hook events. Either way the server should send a progress notification
every 30 s or so: it kept 10 minutes alive here and costs nothing, and without
it a silent call is aborted without the server being told.

**The server should learn its session from its own environment.** One server
process serves exactly one session (11) and `CLAUDE_CODE_SESSION_ID` equals
the hook input's `session_id` (1, 10, 11). Read it once at start-up; `BRIDGE_LABEL`
arrives the same way (e14). For a call from a subagent, join on
`_meta["claudecode/toolUseId"]` to the `PreToolUse` hook event, which carries
`agent_id` and `agent_type`. The brief says the MCP reference does not mention the session id, and I did not check
it for the `_meta` key, so either could change; the server should treat a missing value
as "unknown session" and fall back to `CLAUDE_PROJECT_DIR` and its parent pid
rather than fail.
