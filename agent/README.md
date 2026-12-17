# bridge-agent

The Bridge host agent: a small daemon for Linux and macOS developer machines.
It dials out to the hub (`<url>/agent`, WebSocket, subprotocol
`bridge-agent.v1`), reports which tmux sessions and Claude Code processes
exist, serves simplified transcripts, and relays terminals of **existing**
tmux sessions through tmux control mode. It opens no listening port and has
no way to run a command chosen by the hub. Contract: `docs/PHASE1.md`,
section 11.

Needs Node >= 26.15.0 (`engine-strict`), tmux >= 3.2 for terminals. Runtime
dependency: `ws` only. No native modules.

## Build and check (on the host, in this repository's `agent/` folder)

```sh
cd <repo>/agent
npm ci
npm run build
node dist/main.js doctor --offline
```

`doctor` prints one `ok` / `PROBLEM` line per check and ends with
`doctor: all good` or `doctor: N problem(s)` (exit 0 or 1). Its terminal round
trip creates a throwaway tmux session `bridge-doctor-<pid>` on your normal
tmux server, types into it through the agent's own terminal code, resizes it,
and always removes it; it never touches any other session.

## Configure (on the host)

File `~/.config/bridge-agent/config.json`, mode 600:

```json
{
  "url": "wss://bridge.8ty20.net",
  "host": "pyra",
  "token_file": "~/.bridge-token",
  "allow": { "transcripts": true, "terminals": true, "keys": true }
}
```

- `url`: `wss://` only; `ws://` is accepted for `localhost` / `127.0.0.1` only.
- `host`: this host's name as the hub knows it.
- `token_file` (default `~/.bridge-token`): this host's own token from
  `BRIDGE_HOST_TOKENS` on the hub, one line, mode 600. Read again at every
  connection attempt; never logged or printed.
- `allow`: the host's own switch. `terminals: false` stops terminals whatever
  the hub asks; `keys: false` allows watching only. Unknown keys are refused
  (so a typo cannot leave terminals on).

Then `node dist/main.js doctor` (without `--offline`) also checks that the hub
is reachable and accepts the token.

## Install as a service (on the host)

```sh
<repo>/agent/install.sh install --dry-run   # show what would be written
<repo>/agent/install.sh install
<repo>/agent/install.sh status              # state + the log since it last started
<repo>/agent/install.sh uninstall
```

- Linux: systemd user unit `~/.config/systemd/user/bridge-agent.service`
  (`Restart=always`, `RestartSec=5`). If lingering is off, the script prints
  the one command that turns it on (`sudo loginctl enable-linger <you>`).
  Logs: `journalctl --user -u bridge-agent.service`.
- macOS: LaunchAgent `~/Library/LaunchAgents/net.8ty20.bridge-agent.plist`
  (`KeepAlive`). Logs: `~/Library/Logs/bridge-agent.log`.

Both run `<node> <repo>/agent/dist/main.js run` with the absolute path of the
Node that ran the installer (or `$NODE`), and a `PATH` with the folders where
`node`, `tmux` and `claude` were found at install time. After upgrading Node or
moving the repository, run `install.sh install` again.

## How terminals work (tmux control mode)

`tmux -C attach-session -t <$id>` over pipes, no pty. The session is chosen
by name from the agent's own latest inventory (whole-string match) and
attached by its id; tmux is always spawned with an argv array, never a shell.

- **Watch** (default): client flags `read-only,ignore-size`, and the client
  never sends a size, so tmux never counts it when sizing the window. Input
  is dropped. The terminal is shown at the pane's real size (`term.opened`
  carries it; `term.size` reports changes).
- **Keys**: `read-only` cleared; `ignore-size` cleared only when a resize is
  asked for while in keys mode. Input is sent with `send-keys -H`, at most
  4096 bytes per frame. Releasing the keys restores both flags.

## Starting and steering sessions (2.3)

Off unless the host's config sets `allow.launch` / `allow.steer` (see
`docs/RUNBOOK-agent.md`). The operations are `req` frames on the agent
socket: `session.launch`, `launch.trust`, `fs.dirs`, `session.prompt`,
`session.interrupt`, `session.end`, `session.mode` (`docs/PHASE2.md`
section 14). The rules this code holds:

- **It reads before every key.** `src/tmux/classify.ts` classifies the pane
  from `capture-pane -p -e` (anchored on the bottom of the screen; strict;
  `unknown` refuses). Text is sent as a bracketed paste from a uniquely named
  buffer loaded on stdin, never as raw keys; Enter is its own call after a
  re-read.
- **Exact tmux targets only** (`%N`, `$N`, `=name`): every tmux call goes
  through `runTmux`, which refuses anything else (tmux matches bare names
  by prefix). No shell anywhere; `new-session` execs `claude` directly, and the
  folder is given as tmux's working directory, not `-c` (tmux expands
  formats in `-c`, so `#(…)` in a folder name would run).
- **It kills only its own sessions**: those with the session option
  `@bridge-launch`.

**Pane fixtures.** `src/tmux/fixtures/<name>.txt` is a `capture-pane -p -e`
dump; `<name>.json` says what it must classify as (`state`, and any of
`mode`, `inputEmpty`, `inputText`, `pointer`, `stops`, `queued`). The
existing ones are reconstructed from `docs/SPIKE-2.3.md`. To add a real one:

```sh
tmux capture-pane -p -e -t %N > src/tmux/fixtures/real-idle-pyra.txt
echo '{"state":"idle","mode":"default","inputEmpty":true}' > src/tmux/fixtures/real-idle-pyra.json
npm test
```

**The proof tool.** `scripts/steer-proof.mjs` (after `npm ci && npm run build`)
runs these operations directly against the default tmux server, with no hub
or daemon, and saves real captures as `real-<name>` fixtures (`"verified":
false` until someone checks them and sets it to true). Usage is in its header.
It needs `--i-am-testing`, because it sends keys to real sessions.

**Providers.** `TerminalProvider.sessions` (a `SessionOps`) is optional; a
provider without it never gets the `launch`/`steer` caps and those ops answer
`not_allowed`. `TmuxProvider` has it.

## The library (for embedders such as agent-shell)

The same package is also a library: `require("bridge-agent")` gives
`dist/embed.js` (types in `dist/embed.d.ts`). It runs on **Node 22 and
later** and on **Windows** (it is tested on Node 22, 24 and 26, and on
Windows in CI), has no native modules, and depends on `ws` only. Loading it
loads no tmux code; that happens only when `TmuxProvider` is used.

### Installing it (in the embedding project)

Build a tarball from this folder, then install the embedding project against
that file:

```sh
cd <repo>/agent
npm ci && npm run build
npm pack                      # writes bridge-agent-<version>.tgz here
# in the embedding project, e.g. agent-shell:
#   copy the .tgz to vendor/ and add to package.json:
#   "dependencies": { "bridge-agent": "file:vendor/bridge-agent-0.1.0.tgz" }
```

The tarball holds `dist/` (JavaScript and `.d.ts`), `package.json` and this
README, and no tests or sources. Its `engines` field says `node >=26.15.0`:
that is the **daemon's** floor (the Node policy for hosts that run
`dist/main.js`). It does not apply to the library, which runs on the Node an
app such as Electron carries. npm only warns about `engines` unless the
installing project sets `engine-strict`, so the embedding project must not
set it.

### Using it

```ts
import { createAgent, type TerminalProvider } from "bridge-agent";

const agent = createAgent({
  url: "wss://bridge.8ty20.net",          // wss, or ws:// for localhost/127.0.0.1 only
  host: "fyre",
  token: () => readTokenSomehow(),         // called at every connection attempt; string or Promise<string>
  allow: { transcripts: true, terminals: true, keys: true },
  terminals: myProvider,                   // a TerminalProvider, or null for none
  transcripts: { projectsRoot },           // or false; default ~/.claude/projects (%USERPROFILE%\.claude\projects)
  runtime: { name: "electron", version: process.versions.electron },
  log: (line) => console.log(line),        // one line per state change; never secrets, terminal bytes or transcript text
});
agent.start();                             // connects, reconnects with back-off 1, 2, 5, 10, 30, then 60 s
agent.on("state", (s) => {});              // { connected, since, lastError }
await agent.stop();                        // closes every terminal handle, then the socket
```

`createAgent` throws (a `ConfigError`) for a `url` that is not `wss://` (or
`ws://` to localhost), a host name that is not simple, or a `token` that is
not a function. A failing or odd token function is retried; what it throws
is never logged. Claude process discovery runs on Linux and macOS only; on
Windows the inventory's `claude` list is empty.

## Writing a provider

A provider is where terminals come from. The daemon uses `TmuxProvider`;
agent-shell writes its own over the terminals it owns.

```ts
interface TerminalProvider {
  readonly kind: string;                                // "tmux", "shell", ... (sent as terminal_kind)
  list(): Promise<TerminalInfo[]>;                      // what exists now; feeds the inventory
  open(name: string, size: { cols: number; rows: number }): Promise<TerminalHandle>;
  available?(): Promise<boolean>;                       // optional: false = no terminals this connection
  version?(): Promise<string | null>;                   // optional: sent as `tmux` in hello when kind is "tmux"
}
interface TerminalInfo {
  name: string;                                         // the hub links it to a session whose label equals it
  id: string;
  created?: string | null;                              // ISO time
  attached: number;                                     // local viewers, 0 if unknown
  panes: { id: string; active: boolean; cwd: string | null; command: string | null;
           pid: number | null; tty?: string | null; cols: number; rows: number; window?: string | null }[];
}
interface TerminalHandle {
  readonly pane: string;                                // 1 to 32 characters
  readonly cols: number;                                // the real size now, 1..10000
  readonly rows: number;
  snapshot(): Promise<Uint8Array>;                      // repaints the current screen from a blank terminal
  onData(cb: (bytes: Uint8Array) => void): void;        // output from now on, in order
  onSize(cb: (cols: number, rows: number) => void): void;
  onExit(cb: (reason: string) => void): void;           // one lower-case word, e.g. "session_ended"
  setMode(mode: "watch" | "keys"): Promise<"watch" | "keys">;   // answers the mode now in force
  input(bytes: Uint8Array): void;                       // called only in keys mode
  resize(cols: number, rows: number): void;             // only in keys mode; may decline and say so through onSize
  close(): void;                                        // idempotent; releases everything
  onSnapshot?(cb: (bytes: Uint8Array) => void): void;   // optional: a repaint the provider made by itself
}
```

**Rules your provider must meet**

- Watching must not resize or disturb the real terminal: a handle starts in
  watch mode, and `open`'s `size` is only a hint (report the real size).
- `snapshot()`: every byte passed to `onData` **after `snapshot()` is called**
  is sent after the snapshot, so it must not already be in it. Take the
  picture when called (e.g. serialise a headless terminal model
  synchronously), or hold output until it is taken. A full repaint is fine.
- `close()` leaves nothing running that the provider started for the viewer,
  and nothing reaches the handle's callbacks after it.
- `open` may reject with an `Error` whose `code` is one of `no_such_session`,
  `not_allowed`, `too_many`, `tmux_failed`, `bad_request`, `not_found`; its
  message (first 200 characters) goes to the hub. Any other failure is
  reported as `tmux_failed`.

**Rules the agent enforces around any provider** (you cannot get these
wrong): a name is opened only if it is in the latest `list()`; `input` and
`resize` are never called outside keys mode; with `allow.keys: false`
`setMode("keys")` is never called; at most 4 handles are open; every handle
is closed when the socket drops or the agent stops; output above 1 MB queued
for a slow hub is dropped and a fresh `snapshot()` sent. `open` plus the first
`snapshot()` must finish within 10 s (else `term.error` `tmux_failed`, and a
handle that arrives later is closed); `list`, `setMode` and later snapshots
get 10 s each. A provider that throws, answers `setMode("keys")` with
anything but `"keys"`, reports sizes outside 1..10000, a bad pane id, or a
snapshot that is not a `Uint8Array` is treated as having failed that step;
exit reasons are reduced to one lower-case word. Entries of `list()` the hub
would refuse are dropped.

**Checking a provider: the conformance harness**

Start a terminal running a plain echo of its input (`cat` on Unix; elsewhere a
tiny Node script that writes back what it reads and exits when it reads byte
0x04), then:

```ts
import { runProviderConformance } from "bridge-agent";

const result = await runProviderConformance(provider, { name: "my-echo-terminal" });
// { ok: boolean, checks: { name, ok, detail }[] }
// Options: end?: () => void | Promise<void>   ends the terminal for the exit check
//                                             (default: types ^D, byte 0x04, in keys mode)
//          timeoutMs?: number                 longest wait for one thing (default 5000)
```

Checks, in order: listing; open and snapshot; output arrives; input in keys
mode comes back; size reported; watch does not change the size; resize in
keys mode is applied or declined through `onSize`; close is idempotent (and
a closed handle receives nothing while another handle types); exit is
reported when the terminal ends. The last check ends the terminal. It needs
no test framework and never throws; assert on `result.ok` in your own test
and print `result.checks` when it fails. `TmuxProvider` passes it in this
repository's tests.

**Adding session operations to your provider (psmux on Windows, 0.4.0)**

A provider gets the launch and steer caps from its `sessions` (a
`SessionOps`). agent-shell keeps its own terminals and adds the psmux
operations (docs/PHASE2.md section 21) beside them:

```ts
import { createAgent, createSessionOps, withSessionOps } from "bridge-agent";

const r = await createSessionOps({
  bin: "psmux",                       // the multiplexer: name on PATH or a path
  args: ["-L", "bridge"],             // optional: before every subcommand (a namespace)
  launch: { roots: ["E:\\src"], claude: "claude" },   // config.json's `launch` object, same rules
  steer: { modes: ["default", "plan"] },              // config.json's `steer` object
});
// r: { ops: SessionOps, flavour: "psmux" | "tmux", version: string | null, launchOff: string | null }
//  | { ops: null, reason: string }          (missing, or psmux older than 3.4.0 / tmux older than 3.2)
// Rejects with ConfigError for bad settings (UNC roots, bypassPermissions, ...).
if (r.ops) {
  if (r.launchOff) log(r.launchOff);   // e.g. launch.claude has a space: launching off, steering on
  const agent = createAgent({ ..., terminals: withSessionOps(myProvider, r.ops), allow: { launch: true, steer: true } });
}
```

- `createSessionOps(options: SessionOpsOptions): Promise<SessionOpsResult>`
  loads the session code on first call (the entry itself loads none). It
  runs `<bin> -V` once: a line beginning `psmux ` makes everything follow
  section 21 (panes addressed as `=S:.%N`, steering needs the hook's
  `session`, prompts typed as `send-keys -H` bytes, only token arguments at
  start). On psmux, `launch.claude` must be a name on PATH or a path
  without spaces (letters, digits and `. _ : \ / = + -`); otherwise `launchOff`
  says why and launching is not advertised.
- `withSessionOps(terminals: TerminalProvider, ops: SessionOps): TerminalProvider`
  returns a provider with `terminals`' kind, `list`, `open`, `available` and
  `version`, and `ops` as its `sessions`. The agent then advertises
  `terminals`/`keys` from `terminals.available()`, and `launch`/`steer` from
  `ops.launchInfo()`/`ops.canSteer()`, each only when the host's `allow`
  switches are on. `hello.terminal_kind` is `terminals.kind`.
- The daemon's own `TmuxProvider` reports `available() === false` for psmux:
  the Bridge's Terminal view of psmux sessions is not part of 0.4.0.
- The psmux server keeps the environment of whatever started it. Start it
  from a shell without `NO_COLOR`, or Claude Code's greyed suggestions read
  as typed text and prompts are refused `input_not_empty` (fails safe).
  `node scripts/steer-proof.mjs --i-am-testing --bin psmux --ns <ns> doctor` checks.

## Tests

`npm test` builds and runs unit tests plus integration tests against real
tmux, each on a private server (`tmux -L <unique> -f /dev/null`) that is
killed afterwards. They are skipped with a message when tmux is missing.
The 2.3 tests drive a stand-in for Claude Code (`src/testkit-standin.ts`)
that draws each pane state, enables bracketed paste and records every byte
it receives; refusals are checked to have sent it zero bytes.

Files named `*.lib.test.ts` are the **library subset**: no tmux, no POSIX
tools, safe on Windows and on Node 22/24. After a build with Node 26, run
them on any Node with `npm run test:lib` or
`node --test --test-concurrency=1 "dist/**/*.lib.test.js"`.
