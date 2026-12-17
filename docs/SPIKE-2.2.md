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
