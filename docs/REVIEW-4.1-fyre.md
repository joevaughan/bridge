# Review of the fyre side of 4.1, and what to change

For the Claude Code session on fyre. `agent-core` pull request 8
(agent-shell 0.3.0) and `backtalk-local` pull request 1 were merged before
review. This is the review, done on 18 December 2026 against commits
`5ffe914` and `8ef8c20`, and the brief for the follow-up: one pull request
in each repository. Do not switch `bridge.allow.chat_steer`,
`bridge.speak_up` or `voice_say` on for daily use until the two serious
points are fixed.

What was checked and is sound: the text rules (`checkText`), the paste in
chunks, Enter as one separate write with no retry, `busy` taken before any
wait, `clear` ignored, `session.end` and `session.mode` refused, the
switches needing exactly `true`, Esc only while working with the 3 s gap,
the spoken sentence never reading detail, prompt or title, the folding and
reconnect behaviour, and `voice_say`'s parsing, cap, stale rule and thread
use. Tests as merged pass here: agent-shell 86, backtalk 13.

## The two open points from pull request 8: settled on the hub

Both are in the Bridge repository on `main` once the pull request carrying
this file is merged and the hub is redeployed.

1. **How the hub learns the Chat session can be typed into.** Not by
   setting `TMUX`. The hook now also accepts a pane declared by the
   program that hosts the session, in three variables of its own, used
   only when real tmux or psmux is absent:

   | Variable | Value for the Chat session |
   | --- | --- |
   | `BRIDGE_PANE` | `%0` |
   | `BRIDGE_PANE_SOCKET` | `/agent-shell/chat` |
   | `BRIDGE_PANE_SESSION` | `agent-shell-chat` |

   These are `CHAT_REF`. Set them in the Chat pty's environment in
   `startChatSession` (where `BRIDGE_LABEL` is set), only when
   `bridge.allow.chat_steer` is exactly `true`. Do not set them for voice
   or for "+ Session" terminals. The hub then holds that pane for the Chat
   session and relays `session.prompt` and `session.interrupt` with those
   three fields, as it does for psmux. The hooks on fyre must be
   reinstalled from `main` for this (Joe does that).

2. **Which kind of need.** A host token's session list and event stream
   now carry `bridge_need` on a session that needs Joe for a Bridge reason:
   `"question"` (a pending `ask`), `"review"` (a pending review) or
   `"blocked"` (an unread blocked report). One word, no text. Use it for
   "has a question for you", "has something to review" and "is blocked";
   keep "needs you" when the field is absent (an older hub).

Also new: every `session.prompt`, `session.interrupt`, `session.end` and
`session.mode` request from the hub now carries `session_id`, the Claude
Code session the hub means. See serious point 2.

## Serious: fix before the switches go on

1. **Joe's own typing can be sent with the controller's prompt**
   (`chat-steer.js`, the prompt path, about lines 172 to 191).
   - The "box is empty" look reads the headless model, which is filled
     asynchronously and can be behind the pty; keys Joe has just pressed,
     or presses during the 300 ms pause, are not seen.
   - After the pause the code checks only that the box is not empty, not
     that it holds the paste and nothing else.
   - Failure: Joe types "can you" as a Bridge message arrives; Enter sends
     his words and the message as one prompt.
   - Wanted: before each look, wait until the model has caught up with the
     pty. After the paste, require the box to hold exactly the text sent
     (or exactly one pasted-text placeholder when Claude Code folds it),
     and nothing before or after it; otherwise remove what was pasted and
     answer `state_changed`. While the operation runs, hold Joe's
     keystrokes to the Chat pty and release them, in order, when it ends
     (after the Enter, or after the clean-up). Tests for: typing just
     before, during the pause, and a box that does not match.

2. **A prompt meant for another session can be typed into the Chat**
   (`chat-steer.js`, `isChat`).
   - A request is matched to the Chat by the pane fields alone, and pane
     fields come from a process's environment. A session on fyre started
     with the Chat's three values would be given the Chat's identity by
     the hub, and any prompt sent to it, by Joe or by the controller,
     would be typed into the controller's own Chat. That also gets round
     the rule that the controller cannot prompt its own session.
   - Wanted: `isChat` also requires `req.session_id` to equal the Chat's
     own session id (the one in `.active_session`, the id agent-shell
     started or resumed the Chat with). A request with the Chat's pane
     fields and another id, or none, is answered `not_found` and nothing
     is written. Tests for both.

## Should fix in the same pull requests

3. **Clean-up after a paste that did not land** (`chat-steer.js`): Ctrl-U
   clears one line. A multi-line paste shown in full is only partly
   removed, and Joe's next Enter sends the rest; it also wipes anything
   Joe typed. With point 1 done (keys held, box verified) the clean-up
   only ever removes the controller's own text: make it remove all of it
   (check the box is empty afterwards; if it cannot be emptied, answer
   `unknown_state` so the Bridge says to look at it).

4. **A session can choose words that are spoken** (`speak-up.js`, where
   the project name is read). `project_name` falls back to the session's
   label or the last folder of its cwd when the session is not in the
   registry, and both are set by the session. Say the project only when
   `project_id` is set (a registry project); otherwise "A session on
   <host>". Cap the spoken name at 40 characters and letters, digits,
   spaces, `&`, `'` and `-` only.

5. **The sentence can be heard as Joe** (`backtalk-local`). With barge-in
   the microphone listens while backtalk speaks, and a spoken sentence can
   be transcribed as Joe's speech and start a turn with the controller's
   tools. While a `.voice_say` sentence is being spoken, and for one
   second after, drop what the microphone hears, barge-in or not. The talk
   key still interrupts it.

6. **Who can ask backtalk to speak** (`voice_say.py`): any process running
   as Joe can write the request file. Keep it, and limit it: letters,
   digits, spaces and `. , ' & -` only (drop anything else), still 200
   characters. Say in the README that this is the accepted limit.

## Minor

- `chat-steer.js`: the second "last look" has no wait before it, so it
  reads the same screen twice.
- `chat-steer.js` `captureScreen`: reads from `viewportY`; use `baseY` so
  a scrolled model cannot give old rows.
- Interrupt: Joe's own Esc is not counted in the 3 s rule. With keys held
  during an operation (point 1) and the model caught up before the look,
  say in a comment what remains possible.
- `speak-up.js` `writeRequest`: on Windows a rename over a file backtalk
  has open fails; the sentence is lost, the temporary file stays, and the
  one-a-minute clock has already been started. Retry briefly, remove the
  temporary file on failure, and start the clock only when the write
  succeeded.
- `voice_say.py`: the remove is check-then-act and can delete a newer
  request (compare `ts` again under the same read, or rename to a private
  name before reading); a `ts` in the future is never stale (treat more
  than 10 s ahead as invalid).
- `combineOps`: with chat steer on and psmux steer off, the host reports
  `steer` and psmux sessions show steer controls that answer
  `not_allowed`. Acceptable; say so in the README.
- Export `classifyPane`, `checkText` and `pasteChunks` from `bridge-agent`
  is the Bridge's to do, not yours; loading by path stays for now.
- The earlier `backtalk-local` commit `084572e` says a fixed "you may be
  signed out" line when a turn ends in error. Check that an interrupted
  turn does not end that way and speak it wrongly.

## After the fixes: the live check (short)

With both pull requests merged, agent-shell rebuilt and installed, and in
the profile `bridge.allow.chat_steer` and `bridge.speak_up` set to `true`,
`"voice_say": true` in `backtalk.json`, and both pieces restarted:

1. On the Bridge, the Controller panel's Chat tab shows a box to type in.
   Send "Reply with the single word: ready". It shows Delivered, then
   Working, then the reply.
2. Type half a sentence in the Chat tab and leave it; send a message from
   the Bridge. It is refused ("something is typed in the agent's Chat
   box") and your half sentence is untouched.
3. Send a long message (2,000 characters, several lines): it arrives whole,
   once.
4. While a long reply is being written, press Stop on the Bridge: the turn
   is interrupted.
5. From a session on pyra, have an agent ask a question through the
   Bridge. Within a minute backtalk says "<Project> on pyra has a question
   for you." and nothing more; nothing is added to the conversation.
6. Tray: mute spoken Bridge alerts; repeat 5; silence.

Write the results in the pull request. Never print, log or commit a token.
