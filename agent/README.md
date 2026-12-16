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

## Tests

`npm test` builds and runs unit tests plus integration tests against real
tmux, each on a private server (`tmux -L <unique> -f /dev/null`) that is
killed afterwards. They are skipped with a message when tmux is missing.
