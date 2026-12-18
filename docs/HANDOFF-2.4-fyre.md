# Brief for the Claude Code session on fyre: agent-shell gets start and steer (Bridge 2.4)

You are being asked to make the agent-shell change that turns on starting
and steering Claude Code sessions on fyre from the Bridge. It is small: the
operations are already built and proven; agent-shell only has to carry them.
This brief is self-contained. Read it all before changing anything.

## Where this stands

- The Bridge (`https://bridge.8ty20.net`) can start a Claude Code session on
  a host and steer it from a card (send a prompt, interrupt, end, change
  mode). On pyra, feng and fawkes that goes through tmux and has been in use
  since 17 December.
- fyre has no tmux; it has **psmux**. `bridge-agent` 0.4.0 runs the same
  operations on psmux. That was proven on this machine with real Claude Code
  (`docs/PROOF-2.4-fyre.md` in the Bridge repository, both result sections).
- fyre's one connection to the hub is held by **agent-shell**, which embeds
  the agent library with its own terminal provider for its own terminals
  (`bridge-embed.js`, `bridge-provider.js`, built in increment 1.4). A second
  agent under the host name `fyre` would knock that connection off. So the
  psmux operations have to run **inside agent-shell**, beside its terminals.

## Where things are on fyre

| Thing | Path |
| --- | --- |
| The Bridge repository (`joevaughan/bridge`) | `E:\src\joev\bridge` (use `main`, after pull request 31 is merged; check `agent\package.json` says `0.4.0`) |
| The contract | `E:\src\joev\bridge\docs\PHASE2.md`: "Increment 2.3" (sections 12 to 19) for what the operations are, "Increment 2.4" (sections 20 to 23) for psmux |
| The library and its API notes | `E:\src\joev\bridge\agent`; `README.md`, "Writing a provider": `createSessionOps` and `withSessionOps` |
| agent-shell (`joevaughan/agent-core`) | `C:\Users\joev.8TY20\my-agent\agent-shell` |
| The active profile | `C:\Users\joev.8TY20\my-agent\agent-shell\profiles\sara.json`, its `"bridge"` object. It holds this host's token: never print, log or commit it. |
| How 1.4 vendored the library | `agent-shell\vendor\bridge-agent-0.2.0.tgz` and the dependency on it in `agent-shell\package.json`; `docs\HANDOFF-1.4-fyre.md` in the Bridge repository is the earlier brief |

## What to build

1. **Vendor the new library.** In `E:\src\joev\bridge\agent`: `npm ci`,
   `npm run build`, `npm run test:lib` (expect all passing), `npm pack`. Put
   `bridge-agent-0.4.0.tgz` in `agent-shell\vendor\`, point the dependency at
   it, remove the old tarball, reinstall. Confirm nothing else in agent-shell
   breaks on the new version (the `TerminalProvider` interface is unchanged;
   run agent-shell's own tests and the library's conformance harness against
   `bridge-provider.js` as 1.4 did).
2. **Profile settings**, all optional, all off unless set. In the profile's
   `bridge` object:
   ```json
   "allow":  { "transcripts": true, "terminals": true, "keys": true, "launch": true, "steer": true },
   "psmux":  { "bin": "psmux" },
   "launch": { "roots": ["E:\\src", "C:\\Users\\joev.8TY20"], "claude": "claude" },
   "steer":  { "modes": ["default", "acceptEdits", "plan", "auto"] }
   ```
   `allow.launch` and `allow.steer` default to **false** (unlike the three
   older switches, which default to true): they must be `=== true`. `launch`
   and `steer` are passed to the library as they are; it validates them
   (drive paths only, no UNC, `bypassPermissions`/`dontAsk` refused) and
   throws a `ConfigError` with a message meant to be shown. `psmux.bin`
   defaults to `psmux`; `psmux.args` is not offered (the user's own, default
   namespace is the point: those are the sessions to steer).
3. **Wire it in `bridge-embed.js`.** When either switch is on, call
   `createSessionOps({ bin, launch, steer })` before `createAgent`:
   - `ops: null` → log the `reason` (psmux missing or older than 3.4.0) and
     start the agent exactly as today, without the operations.
   - a `ConfigError` → log its message; start as today.
   - otherwise pass `terminals: withSessionOps(provider, r.ops)` and the
     `allow` object including `launch` and `steer`; log `r.launchOff` if set.
   `createSessionOps` is asynchronous and `start()` is synchronous today:
   keep `start()`'s contract for its callers (returns at once with a
   `stop()`), and make `stop()` safe when called before the agent exists.
   Nothing about the Bridge tab, the tray, or agent-shell's own terminals
   changes.
4. **Do not start a psmux server from a process that has `NO_COLOR` set.**
   psmux keeps the environment of whatever started each session's server;
   with `NO_COLOR` Claude Code's greyed suggestion reads as typed text and
   prompts are refused. The library strips `PSMUX_*` from the environment it
   gives psmux; check whether agent-shell's own environment can carry
   `NO_COLOR` (it can when agent-shell is started from a Claude Code tool
   shell during development) and, if so, remove it from `process.env` in the
   main process before the operations are created, and say that you did.
5. **Show the state.** Wherever agent-shell already shows the Bridge agent's
   state (the log, the Bridge tab's status), say whether start and steer are
   on, off, or unavailable and why (the reasons above), in one line.
6. **Tests** in agent-shell's own style for: the settings (defaults off;
   `true` only), each branch in 3, `stop()` before the agent exists, and that
   the token never appears in a log line. A fake `createSessionOps` is fine.
7. **Version** 0.2.0, the README section on the Bridge updated (what the two
   switches do, that only psmux sessions can be started or steered, that the
   Bridge's Terminal view is still only for agent-shell's own terminals),
   and a pull request in `joevaughan/agent-core`. Do not merge it. Do not
   edit the active profile yourself: give Joe the exact lines to add to the
   `bridge` object in `profiles\sara.json`.

## Things you must get right

- **Nothing changes for a profile without the new switches.** The `hello`
  the embedded agent sends must be byte-identical to 0.1.10's in that case.
- **The host decides.** The switches live in the profile on this machine,
  not anywhere the hub can reach.
- **No second agent.** One `createAgent`, one connection.
- Do not add a namespace (`-L`) for normal running. The proof used a private
  one so it could not touch Joe's sessions; the real thing must see them.
- agent-shell must keep starting, and keep its connection, when psmux is not
  installed, is too old, or stops working later.

## Check it for real (after building, before the pull request)

With a build of agent-shell running from your branch, and the two switches
set **in a copy of the profile used only for this run** (not the active
one), signed in to the Bridge tab:

1. The Bridge's **New session** form offers fyre. Start a session in a
   scratch folder under one of the roots; answer the trust card; send it a
   prompt from its card; change its mode; end it. Each should behave as on
   the tmux hosts. `psmux ls` shows the `bridge-…` session while it lives.
2. A Claude Code session you start by hand in psmux in another scratch
   folder appears as a card with a prompt box after its first activity (the
   hooks on fyre must be the current ones: `.\install.ps1 status` in
   `E:\src\joev\bridge\hooks`; if `bridge_post.py` there is older than the
   repository's, tell Joe rather than reinstalling yourself). Send it a
   prompt from the card.
3. With two or three such sessions alive, a prompt from each card reaches
   only its own session.
4. Turn `allow.steer` off in the copy and restart: the prompt boxes go; a
   request made anyway is refused by the agent.

If you cannot sign in to the Bridge tab or reach the hub, do steps 1 to 3
as far as the agent's log shows the operations arriving, and say exactly
what you could not see. Do not answer permission cards from other sessions
on Joe's Bridge.

## Report

In the pull request description: what you built, the tests and their
counts, what you checked for real and what you could not, the lines for
Joe's profile, and anything in the library or this brief that was wrong.
Give Joe the link.
