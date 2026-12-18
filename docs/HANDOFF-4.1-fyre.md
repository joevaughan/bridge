# Brief for the Claude Code session on fyre: the agent becomes the Bridge's controller (4.1)

You are being asked to do the fyre side of Bridge increment 4.1: Joe's own
agent in agent-shell gets the Bridge's controls. There are two steps: a
short **spike** (measure four things, change nothing that ships), then the
**build** in `agent-core` and `backtalk-local`. **The spike is done**
(`docs\SPIKE-4.1-fyre.md`); step 1 is kept below for the record. **Do step
2, the build, now.** This brief is self-contained. Read it all before
changing anything.

## Where this stands

- The Bridge can start and steer sessions on every host, agents can ask and
  report through it, and Joe reviews text and audio on it. All of that is
  driven by Joe on the Bridge's screen.
- 4.1 adds a second actor, the **controller**: Joe's existing agent in
  agent-shell. It gets tools to read the Bridge and to start sessions,
  prompt and interrupt them and answer agents' questions. It cannot approve
  permissions. Joe talks to it by voice, in the Chat tab, and from a chat
  panel on the Bridge. It speaks up when something needs him.
- The contract is `docs\PHASE4.md` in the Bridge repository. Section 7 is
  your part. Sections 3 to 5 say what the hub and the tool server do; they
  are built, merged and running, and are not yours.

## Where things are on fyre

| Thing | Path |
| --- | --- |
| The Bridge repository (`joevaughan/bridge`) | `E:\src\joev\bridge`, branch `main` (this brief, the contract, the spike results and the tool server are all there) |
| The contract | `E:\src\joev\bridge\docs\PHASE4.md` |
| The agent root | `C:\Users\joev.8TY20\my-agent` (`joevaughan/agent-core`) |
| agent-shell | `C:\Users\joev.8TY20\my-agent\agent-shell` (`main.js`, `control.js`, `bridge.js`, `bridge-embed.js`, `bridge-provider.js`, `sessions.js`) |
| Voice | `C:\Users\joev.8TY20\my-agent\backtalk` (upstream `jaredrhod/backtalk`, Joe's fork `joevaughan/backtalk-local`); the SDK client is in `backtalk\brain.py` |
| The active profile | `agent-shell\profiles\sara.json`, its `"bridge"` object. It holds this host's token: never print, log or commit it. |
| The controller's token (after Joe creates it) | `%USERPROFILE%\.bridge-controller-token`. Never print, log or commit it. |

## What is known already (read from the code, 18 December 2026)

- The agent is the real `claude` CLI in a pty (the Chat session,
  `startChatSession` in `main.js`). Voice is backtalk, a second process
  with its own Agent SDK client (`ClaudeAgentOptions` in `brain.py`, no
  `mcp_servers` and no `setting_sources` passed) that resumes the same
  session id from `backtalk\.active_session`.
- Addons are scripts. Nothing in agent-shell loads an MCP server.
- `control.js` can type into the Chat pty (`pty_write`) and read its screen.
- The embedded Bridge agent offers the Chat session as a watch and keys
  terminal. Start and steer are psmux only: the Chat session does not
  answer `session.prompt` or `session.interrupt`.
- `bridge.js` already reads the hub's event stream and raises
  notifications, with duplicates removed in `bridge.reduce`.
- Nothing can make the agent say a sentence unasked.

## Step 1: the spike

Change nothing that ships. Use a scratch MCP server (a twenty-line stdio
server with one tool `ping` is enough) and remove its registration
afterwards. Write the results as `docs\SPIKE-4.1-fyre.md` in the Bridge
repository on a branch `spike-4.1-fyre-results` and open a pull request
into `phase4-1-hub`. Say what you ran and what you saw, with versions
(Claude Code, claude-agent-sdk, agent-shell).

1. **Tools for the agent only.** In the agent root, register the scratch
   server with `claude mcp add-json --scope local`. Does the Chat session
   list its tool after a restart of that session? Does a Claude Code
   session started in another folder on fyre (for example a psmux session
   in `E:\src`) not see it? Does a session started in a subfolder of the
   agent root see it?
2. **Voice.** Does backtalk's SDK client see the same tool with no change?
   If not: what is the smallest change in `backtalk-local` that gives it
   exactly that server (for example passing `mcp_servers` built from one
   entry in `backtalk.json`), and does a tool call then pass through
   backtalk's spoken permission gate in a way Joe would accept (he should
   not be asked aloud for every read of the Bridge)? Report; do not ship it.
3. **Hook events for a typed prompt.** With the Bridge hooks installed as
   they are, type a prompt into the Chat pty through `control.js`
   (`pty_write`). Do `UserPromptSubmit` (with the prompt text) and `Stop`
   (with `last_assistant_message`) reach the hub for the Chat session's id?
   Check on the Bridge's timeline for that session. Do the same for a turn
   taken by voice: do its events reach the hub, and under which session id?
   What happens to a prompt typed while a turn is running?
4. **One sentence, no model turn.** Can agent-shell make backtalk speak a
   given sentence through `Mouth.say` without a turn of the model? Look at
   what the supervisor gives backtalk on stdin, the signal bus in
   `signals.py`, and what the socket near the end of `main.py` is for. If there is no way
   today, describe the smallest one (for example a `say` line on an
   existing channel), and how backtalk tells whether Joe or the agent is
   speaking at that moment.

## Step 2: the build

4.1 is merged and deployed (18 December 2026): the hub has the controller
on, the tools are registered for the agent root on fyre, and the Chat
session is marked as the controller's on the Bridge. The spike's results
(`docs\SPIKE-4.1-fyre.md`) settled the open points; this step is written
from them.

Two pull requests for review: one in `agent-core` (items 1, 2 and the
agent-shell half of 3), one in `backtalk-local` (the backtalk half of 3).
Everything off unless switched on in the profile or `backtalk.json`.

1. **The tools.** Nothing to build. The local-scope registration made by
   the Bridge's installer is seen by the Chat session and by voice, and by
   no session outside the agent's git repository. Do not also pass
   `mcp_servers` in backtalk: that would start a second copy. Which of the
   tools run without asking is set by the installer's `--allow` (it writes
   the agent root's `.claude\settings.local.json`); it is Joe's choice and
   not part of this build.
2. **Chat from the Bridge** (`agent-core`). Profile switch
   `bridge.allow.chat_steer`, on only if exactly `true`. With it on, the
   Chat session reports `steer` to the hub and answers:
   - `session.prompt`: write the text to the pty, then, after a short pause
     as the psmux operations do, write Enter **as its own write**. The spike
     showed that text and `\r` in one write are taken as a paste once the
     text is long, and the prompt then sits in the input box unsent. A
     prompt of 8,000 characters must go in whole and be submitted once.
     Check the input box is empty before writing (something half typed by
     Joe must not be sent with it): if it is not, refuse with the library's
     `busy` code and write nothing.
   - A prompt that arrives while a turn runs is written all the same:
     Claude Code queues it and runs it as its own turn, and the hub is
     built for that (it waits for the prompt to be taken up).
   - `session.interrupt`: Esc, with the library's `too_soon` rule.
   - `session.end` and `session.mode` stay refused for the Chat session.
   Use the library's own operation interface (`withSessionOps` and the
   provider) so the hub sees no difference from a psmux session.
3. **Speaking up.**
   - `backtalk-local`: a `.voice_say` request file on the signal bus, as
     the spike describes: `{"ts","text"}` written by agent-shell; backtalk
     says the text once with `Mouth.say` when the moment is free, decided
     inside backtalk (not speaking, talk key not held, no open-mic capture
     in progress, no spoken permission or confirm pending, no turn
     running). A request older than two minutes when the moment comes is
     dropped, not spoken late. No model turn, nothing added to the
     conversation. Text is capped at 200 characters and spoken as given.
     Off unless `"voice_say": true` in `backtalk.json`.
   - `agent-core`: built on `bridge.reduce`, which already knows when
     something starts to need Joe. The sentences and rules are the
     contract's, section 7, third item, exactly: made from the kind, the
     project and the host only, never an agent's words; one a minute, later
     ones folded into a count; nothing for what he has already seen on the
     Bridge; a mute switch in the tray, remembered; pausing the controller
     does not silence it. agent-shell writes the request file and never
     speaks itself. Profile switch `bridge.speak_up`, on only if exactly
     `true`. With voice off, today's notification and badge are all there
     is.
4. **Tests** for what can be tested without Electron or a microphone: the
   speak-up decisions and folding, the steer answers (including the two
   writes and the refusal on a non-empty box), and backtalk's free-moment
   decision and stale-request rule.

Known and accepted, not to be fixed here: voice and Chat are two processes
on one session id, so a voice turn that ends between a Bridge chat message
being taken up and its reply could be shown as the reply; and backtalk's
warm-up query shows on the Bridge as a turn each time voice starts.

## Rules

- Never print, log or commit a token. Do not put the controller's token in
  the profile: it stays in its own file.
- Do not change the hub, the tool server or the hooks; if the contract is
  wrong or unclear, say so in your pull request and stop on that point.
- Do not widen what the controller can do. If something seems to need the
  controller to approve, end, change mode or trust, it is out of 4.1.
