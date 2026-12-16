# Brief for the Claude Code session on fyre: Bridge increment 1.4

You are being asked to build the agent-shell side of Bridge increment 1.4.
This brief is self-contained. Read it all, then read the contract it points
to, before changing anything.

## What the Bridge is, in five lines

- A hub (container on fawkes, `https://bridge.8ty20.net`) that shows every
  Claude Code session on every host on one screen, behind Authentik sign-in.
- Each host has a small **agent** that dials out to the hub and gives it an
  inventory, session transcripts, and session terminals you can watch and,
  after a deliberate "take the keys", type into.
- On pyra, feng and fawkes the agent is a daemon and terminals are tmux
  sessions. That is done and working.
- **fyre has no tmux.** agent-shell already owns a real terminal for its Chat
  tab (Electron 45, `@lydell/node-pty`, xterm 6). So on fyre, agent-shell is
  the terminal host and carries the agent inside it.
- You are building that: the last piece of Phase 1.

## Where things are on fyre

| Thing | Path |
| --- | --- |
| The Bridge repository (`joevaughan/bridge`) | `E:\src\joev\bridge` |
| The contract | `E:\src\joev\bridge\docs\PHASE1.md`, the part headed "Increment 1.4" (sections 15 to 18). Sections 11 to 14 (increment 1.3) explain the agent, the wire protocol and the rules it inherits. |
| The agent library | `E:\src\joev\bridge\agent` (TypeScript; `npm ci && npm run build` gives `dist/`) |
| agent-shell (`joevaughan/agent-core`) | `C:\Users\joev.8TY20\my-agent\agent-shell` |
| The active profile | `C:\Users\joev.8TY20\my-agent\agent-shell\profiles\sara.json` (its `"bridge"` object already holds `url`, `enabled`, `token`) |
| This host's Bridge token | already in the profile's `bridge.token`, and in `%USERPROFILE%\.bridge-token`. Never print it, log it, or commit it. |

Before starting: `git pull` in `E:\src\joev\bridge` and make sure the branch
that contains sections 15 and 16 is merged to `main` (the library entry
`bridge-agent` and `runProviderConformance` must exist in `agent/src`). If
they do not exist yet, stop and say so.

## What to build

Section 17 of the contract is the specification. In short:

1. **A Bridge tab** in agent-shell showing `https://bridge.8ty20.net`, with
   its own persistent sign-in, locked down (navigation only to the Bridge and
   the listed sign-in origins; everything else to the system browser; sandbox,
   context isolation, no Node integration, permissions denied).
2. **Session terminals**: agent-shell can start further Claude Code sessions,
   each in a terminal it owns, labelled `project/role`; the existing Chat
   session becomes one of them.
3. **The embedded agent**: `createAgent` from the `bridge-agent` library, with
   a `TerminalProvider` you write over agent-shell's terminals.

How it looks and how it is structured inside agent-shell is yours to decide,
within the app's existing conventions (read `README.md`, `main.js`,
`supervisor.js`, `bridge.js`, `ui/` first). Joe is a visual thinker and cares
that this app does not look like a boring dashboard; the Bridge screen itself
sets the visual tone.

## Things you must get right

- **The label is the link.** The hub attaches a terminal to a session when
  the terminal's name equals the session's label. The hooks send the label
  from the environment of the `claude` process; see how `bridge-session.ps1`
  in `E:\src\joev\bridge\hooks` sets it, and do the same when you spawn a
  session. Check on the hub (`/api/sessions`, as a signed-in person, or the
  screen) that a session you started carries the label you gave it.
- **Watching must never disturb the terminal.** No resize, no input, no
  focus change. Only keys mode writes to the pty.
- **Resize from the Bridge**: declined while that terminal is visible in
  agent-shell (report the real size through `onSize`), applied otherwise.
- **Snapshot**: `snapshot()` must return bytes that repaint the current
  screen from a blank terminal. A raw replay of everything ever printed is
  not acceptable for a long session; keep a terminal model per session (for
  example `@xterm/headless` with its serialize addon) or an equivalent.
  **Timing rule, stricter than it sounds:** every byte you pass to `onData`
  after `snapshot()` is *called* is sent after the snapshot, so it must not
  already be in the snapshot. Take the picture at the moment of the call
  (serialise synchronously), or hold output back until it is taken. Getting
  this wrong loses or doubles output silently.
- **The provider interface is documented in the library's README**
  (`E:\src\joev\bridge\agent\README.md`, "Writing a provider"), including the
  optional members (`available`, `version`, `onSnapshot`) and the time limits
  the agent applies to your provider (10 s for `open` plus first snapshot,
  `list`, `setMode`). That README is the reference; the contract is the intent.
- **The library runs in Electron's main process, on Electron's Node.** It has
  no native modules. Report `process.versions.node` and
  `process.versions.electron` in your write-up. Pass
  `runtime: { name: "electron", version: process.versions.electron }`.
- **Installing the library.** Build a tarball from the Bridge checkout
  (`npm pack` in `E:\src\joev\bridge\agent`, after `npm ci && npm run build`;
  it produces `bridge-agent-0.2.0.tgz`, about 50 KB, `dist/` only)
  and install agent-shell against that file (for example
  `vendor/bridge-agent-0.2.0.tgz` referenced as a `file:` dependency).
  Building it needs the system Node (26.15.0 on fyre, which `engine-strict`
  in that folder requires); running it inside Electron does not.
  The package's `engines` field asks for Node 26 because of the daemon; it
  does not apply to the library, and agent-shell must not set
  `engine-strict`. Make sure the packaged app (`electron-builder`, asar)
  still loads it.
- **Secrets.** The token comes from the profile and is passed to the library
  as a function. It must not appear in logs, in the renderer, in the Bridge
  tab's environment, or in the repository.
- **The Bridge tab is untrusted web content** as far as agent-shell is
  concerned: it gets no preload API, no IPC, no access to the token. It signs
  in through Authentik like any browser.
- **Off by default, like Phase 0.** With `bridge.enabled` false, or the new
  profile keys absent, agent-shell behaves exactly as it does today.
- **Do not change the hub, the wire protocol or the library** to make
  something fit. If the contract or the library is wrong or missing
  something, write down exactly what and why (see "Report back"), and work
  around it only where that is safe.

## Prove it on fyre

1. agent-shell's existing tests still pass, plus your new ones.
2. **The conformance harness**: write a test that starts one of your
   terminals running a plain echo (a tiny Node script that writes back what
   it reads), and runs `runProviderConformance(provider, { name })` from the
   library against your real provider. Every check must pass on Windows.
   The harness ends the terminal by typing Ctrl-D (byte 0x04) to check that
   exit is reported: make the echo script exit when it reads that byte, or
   pass your own `end` function in the options.
   Known gap: nothing in the library has run on Windows on a real machine
   yet. Its tests pass on Windows in CI (GitHub's `windows-latest`), but you
   are the first real Windows host. Expect to find something, and report it.
3. By hand, with agent-shell running:
   - `https://bridge.8ty20.net/api/hosts` (signed in) shows fyre with
     `"agent":{"connected":true, …, "terminal_kind":"shell"}`.
   - A session started from agent-shell appears on the map with the label
     you gave it, and its card has **Terminal** and **Transcript**.
   - From a browser on **another machine**: Terminal opens as Watching and
     shows the session; typing does nothing; the terminal in agent-shell is
     not resized. **Take the keys**: typing arrives. **Release**: it stops.
   - The Bridge tab signs in, stays signed in after a relaunch, and a link to
     any other site opens in the system browser.
   - Quitting agent-shell ends the sessions it started and the agent's
     connection (fyre shows `connected:false` within a minute).
4. The packaged build (`npm run pack` or `dist`) starts and connects.

## Report back

Open a pull request on `joevaughan/agent-core` (do not push to its `main`).
In its description, say plainly:

- what you ran on fyre and what each check showed (paste the conformance
  result);
- what you did **not** run or could not verify;
- every place the contract or the library did not fit, with what you did;
- the Node and Electron versions the library ran on;
- anything Joe has to do by hand (profile keys to add, with the exact file
  and where in it).

If something in this brief conflicts with what you find in the code, the code
and Joe win: stop and ask him.
