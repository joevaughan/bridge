# Spike 4.1 on fyre: results

The spike from `docs/HANDOFF-4.1-fyre.md` (step 1), run on fyre on
18 December 2026. Nothing that ships was changed. A scratch MCP server was
registered for the spike and removed at the end. One live setting was
changed on Joe's instruction, `permission_mode` in `backtalk.json` (see Q2).

**Versions:**
- Claude Code 2.1.352, the CLI that Chat runs.
- claude-agent-sdk 0.2.151 (Python 3.12.14) in backtalk's venv. It bundles
  Claude Code **2.1.258**, and voice runs that bundled CLI, not the one on
  the path.
- agent-shell 0.2.1, installed and running.
- backtalk-local at `8894b98`.

**The scratch server:** a 30-line Python stdio server with one tool, `ping`,
which answers `pong`. It logs each start and call, with pid and cwd, to a
file. Registered with
`claude mcp add-json --scope local spike41 '{"type":"stdio","command":"py","args":["-3","…/spike41.py"]}'`
run in `C:\Users\joev.8TY20\my-agent`. Removed afterwards with
`claude mcp remove spike41 --scope local`. `~/.claude.json` no longer names
it.

## Summary for the build

1. **Local scope is keyed by the git root, not by the folder.** A
   `--scope local` registration made in the agent root is stored under
   `projects["C:/Users/joev.8TY20/my-agent"]`. Chat and voice see it, and
   so does a session in any folder of the same git repository
   (`agent-shell`, `agent-shell\test`). A session in `backtalk` (a nested
   repository of its own) does not see it, nor does any session outside
   the tree. That is "the agent only" as long as nobody works in
   agent-core's own folders with Claude Code. Joe does do that, in the Chat
   session itself, but that is the same agent.
2. **Voice needs no change to see the tool.** backtalk's SDK client runs
   with `cwd` = the agent root, and the bundled CLI loads user and local MCP
   configuration. It already runs the user-scope `bridge` server today.
3. **`pty_write` does not submit a long prompt.** One HTTP write of text
   plus `\r` reaches the pty as a single chunk. Claude Code treats a long
   chunk as a paste, so the `\r` becomes part of the text, not Enter:
   - 49 characters submitted at once; 189 characters stayed in the input
     box.
   - A later short write (one space plus `\r`) sent the whole box. Claude
     Code noted "Removed 1 invisible character from your prompt".
   - So `session.prompt` for Chat must write the text and the Enter
     separately, the Enter after a short pause, as the psmux operations do.
   - A prompt typed while a turn runs is queued, not lost or merged: it
     runs as its own turn afterwards. `busy` is therefore not needed for
     correctness, though it may still be wanted (see Q3).
4. **Hook events for Chat and voice both reach the hub under the one
   session id** (`c38ce6df…`, the shared thread), with the prompt text and
   the last assistant message. Voice turns are indistinguishable from typed
   ones on the hub.
5. **There is no way to make backtalk say a sentence without a model
   turn.** The smallest way is a request file on backtalk's signal bus,
   with the speaking check inside backtalk (see Q4).
6. **Permissions (changed during the spike on Joe's instruction):** voice
   ran with `bypassPermissions`, so the spoken gate was never used. It now
   runs in `ask`. In `ask`, only tools **not** on Claude Code's allow list
   are asked aloud. If the 4.1 installer puts `mcp__bridge-control` on the
   allow list the way it does `mcp__bridge`, voice will run the controls
   unasked. For the build: put the read tools on the allow list, and leave
   the ones that start, prompt, interrupt or answer off it.

## Q1. Tools for the agent only

`claude mcp list` in each folder, then a real session in each folder
(`claude -p --model haiku --output-format stream-json --verbose`, reading
`mcp_servers` and `tools` from the `init` message):

| Folder | git root | `spike41` |
|---|---|---|
| `C:\Users\joev.8TY20\my-agent` (the agent root) | itself | **connected**, `mcp__spike41__ping` listed |
| `my-agent\agent-shell` | `my-agent` | **connected**, listed |
| `my-agent\agent-shell\test` | `my-agent` | listed (`mcp list`) |
| `my-agent\backtalk` | `my-agent\backtalk` (own repository) | not present |
| `E:\src\joev\bridge` | itself | not present |
| `E:\src` | none | not present |

**The Chat session after a restart.** Joe restarted the Chat tab (`/exit`
in the tab, then Enter starts it again with `--resume c38ce6df…`). The
scratch server started with it, and asked through `pty_write` the Chat
session listed `mcp__spike41__ping` and called it: `pong`, logged at
13:01:33. Typing `/restart` into the tab does not restart it ("Unknown
command"): the restart is `/exit`, then Enter in the dead tab.

## Q2. Voice

**It sees the tool with no change.** Running voice processes, read from the
process table:
- backtalk's SDK `claude.exe` (2.1.258) is started with
  `--permission-prompt-tool stdio --permission-mode <mode>
  --resume=<the Chat session's id> --add-dir …sara-vault`, and no
  `--setting-sources` or `--mcp-config`, so the CLI's default sources
  apply.
- It already has a child `bridge_mcp.py`, the user-scope `bridge` server.
- Its `cwd` is `agent_dir` = the agent root (`brain.py`, `ClaudeAgentOptions(cwd=CFG["agent_dir"])`).

**A probe built like `brain.py`'s client.** The same venv and SDK,
`cwd` = the agent root, a fresh session, `can_use_tool` recording what it
is asked. Asked to call `mcp__spike41__ping` and then
`mcp__bridge__review_result`:
- **`default` (backtalk's "ask"):** both servers connected and both tools
  called. `can_use_tool` was asked about `mcp__spike41__ping` only.
  `mcp__bridge__review_result` was not asked, because `mcp__bridge` is
  allowed in settings by the Bridge installer.
- **`bypassPermissions` (Joe's setting at the time):** both called,
  `can_use_tool` never asked. The SDK warns `CanUseToolShadowedWarning`.

**Live, after the change to `ask`.** Joe restarted the voice piece, and
the SDK CLI came back with `--permission-mode default`. He said "Spike test:
call the ping tool from the spike41 server":
1. The first try was transcribed as "paint", and the agent said there is no
   such tool.
2. On the second try backtalk **asked aloud**; Joe said yes; `ping` ran
   (15:03:47) and voice said "pong".
3. The same permission request **also reached the Bridge** as `asked`
   (15:03:40, `mcp__spike41__ping`), through the installed
   PermissionRequest hook. The spoken yes answered it first.

**Smallest change in `backtalk-local`:** none is needed for the tool to be
present. What Joe would accept is a question of the allow list (Summary,
item 6). Reads on the allow list pass silently. Anything that starts,
prompts, interrupts or answers is off it, so it is asked aloud in `ask`
and shows on the Bridge as a permission card. Passing
`mcp_servers=` built from one entry in `backtalk.json` is possible but not
needed. It would also put a second copy of the server into the voice
process beside the one from local scope, so do not do both.

## Q3. Hook events for a typed prompt and a voice turn

Typed through `control.js` (`POST 127.0.0.1:8796 {"a":"pty_write","text":…}`)
into the live Chat session. Read back on the hub with `/api/timeline` and
`/api/sessions`:

| Prompt | What happened | On the hub (session `c38ce6df…`, `agent-shell/chat`) |
|---|---|---|
| 49 chars, "reply ALPHA" | submitted at once, answered in 2 s | `working` with the prompt text (14:52:55), `finished` with "ALPHA" (14:52:57) |
| 189 chars, "reply BRAVO" | **stayed in the input box** (watched for about 5 min) until a one-space write sent it | `working` with the full prompt text (14:58:44), `finished` "BRAVO" (14:58:45) |
| First run: 220 chars, then 92 chars 4 s later | both sat in the box as one paste; they went in together as one message about a minute later, with nobody at the keyboard (cause not found) | `working` with the merged text (13:00:44), `finished` (13:01:34) |
| "write 250 words … CHARLIE", then 3 s later, while it ran, "reply DELTA" | DELTA was **queued** (transcript: `queue-operation enqueue` at 14:59:07.9, `dequeue` after CHARLIE's Stop) and ran as its own turn | CHARLIE: `working` and `finished` on the timeline. DELTA: no new timeline items, but its UserPromptSubmit and Stop did arrive. The session record has `last_prompt` "Spike 4.1: reply DELTA." and `detail` "DELTA", and the transcript shows its Stop hook ran (`stop_hook_summary`, `bridge_post.py`, 164 ms). The timeline only records status changes, and the queued turn went from done to done. |

Voice turns:
- They reach the hub under the **same session id**, with the transcribed
  text as the prompt and the reply as `finished`.
- backtalk's warm-up query ("Warmup ping - reply with the single word:
  ready") also shows as a turn every time voice starts.
- A spoken permission ask also shows as `asked` on the Bridge (Q2).

## Q4. One sentence, no model turn

**Nothing today.** There are three ways into backtalk, and none of them
speaks a given sentence:
- **stdin.** agent-shell's supervisor starts backtalk with stdin
  `'ignore'` (`supervisor.js:310`). backtalk's own stdin reader
  (`_typed_reader*`, `main.py`) turns each line into a **turn**: the same
  pipeline as speech, or a console phrase. It never says the line as given.
- **The signal bus** (`signals.py`) is outbound: `.voice_state`,
  `.voice_waveform`, `.voice_direction`, `.voice_reply_done` and others are
  written by backtalk for faces and the shell to read. backtalk reads none
  of them.
- **The socket near the end of `main.py`** (`_claim_single_instance`) is a
  single-instance lock. It binds and listens on 127.0.0.1 and never
  accepts or reads anything.

`Mouth.say(text)` (`mouth.py:393`) queues sentences for speech and needs no
model. The gap is only a way in.

**Smallest way: a `.voice_say` request file on the bus.**
- agent-shell writes `{"ts": …, "text": "…"}` to `<signals_dir>/.voice_say`.
  This mirrors `.voice_direction`, which flows the other way.
- backtalk polls it (or watches it) on a small thread. On a new `ts` it
  calls `mouth.say(text)` once the moment is free.
- It needs no change to the supervisor's stdio, and none to what a typed
  line means.

**Who is speaking has to be decided inside backtalk.** From outside,
`.voice_state` cannot tell Joe talking from backtalk waiting for him: both
are `listening`. Holding the talk key writes it (`main.py:1068`), and so
does waiting for a spoken permission answer (`main.py:251`). In open-mic
mode `listening` is also the resting state. Inside backtalk, "the moment is
free" means:
- not `mouth.speaking`;
- the talk key is not held (`_MIC["btn"]`);
- no open-mic capture in progress;
- no spoken permission or confirm pending (`_PERM["fut"]`,
  `_CONFIRM["verb"]`);
- no turn running (`signals` has a live `hold`).

The sentence waits until then. Folding and the one-a-minute rule stay in
agent-shell, which writes the file.

## Left as found, or not

- `backtalk.json`: `"permission_mode"` changed from `"bypassPermissions"`
  to `"ask"`, on Joe's instruction. The file is gitignored, and agent-shell's
  profile merge does not touch this key, so it stays. A backup of the
  previous file was kept outside the repositories.
- The scratch registration is removed. The running Chat and voice
  processes keep `spike41` until their next restart; it only answers
  `pong`.
- Test turns are in Joe's shared Chat and voice thread: the merged first
  prompt, ALPHA, BRAVO, CHARLIE, DELTA, and Joe's spoken spike turns.
  Each headless check (`claude -p` in five folders and the two SDK probes)
  also made a short session that showed on the Bridge.
