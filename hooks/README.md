# Bridge hooks (per host)

Every Claude Code session reports its lifecycle to the collector at
`http://fawkes.8ty20.net:8700/hooks/claude`. The reporting is done by **command hooks** in the
**user** settings file: each runs a small stdlib Python script, `bridge_post.py`, which POSTs the
hook's input JSON to the collector.

| Host | OS | Settings file that is changed | Script and log |
| --- | --- | --- | --- |
| fyre | Windows 11 | `C:\Users\joev.8TY20\.claude\settings.json` | `C:\Users\joev.8TY20\.claude\bridge\` |
| pyra | Debian 13 | `~/.claude/settings.json` | `~/.claude/bridge/` |
| feng | macOS | `~/.claude/settings.json` | `~/.claude/bridge/` |

What is in this directory: `bridge_hooks.py` (installer, Python 3.9+, stdlib only),
`bridge_post.py` (the hook script the installer copies into place), `install.sh` / `install.ps1`
(wrappers), `bridge-session` / `bridge-session.ps1` (label helpers), `example-settings.json`
(generated output), `tests/`.

The installer needs the **intake token** (the hub's `BRIDGE_TOKEN`) in a file, e.g.
`~/.bridge-token`. The hooks read it from that file at run time: the settings file holds only the
file's path, never the token.

## Why command hooks, not HTTP hooks

Claude Code refuses `type: "http"` hooks whose host resolves to a private (LAN) address:
`HTTP hook blocked: fawkes.8ty20.net resolves to 192.168.8.12 (private/link-local address).
Loopback (127.0.0.1, ::1) is allowed for local dev.` (seen with Claude Code 2.1.348; not described
in the public docs, and no setting to allow it was found). Command hooks are not subject to it.
`install` replaces the `type: "http"` handlers older versions wrote, in place.

## What gets installed

`install` does two things:

1. Copies `bridge_post.py` to `bridge/bridge_post.py` next to the settings file (only if it
   differs). The hooks run **that copy**, so moving, deleting or switching this checkout does not
   affect them. Re-run `install` after pulling a new version.
2. Adds one handler to each of twelve events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`
   (matcher `AskUserQuestion|ExitPlanMode`), `PermissionRequest`, `PostToolUse`,
   `PostToolUseFailure`, `PermissionDenied`, `Notification`, `Stop`, `SubagentStart`,
   `SubagentStop`, `SessionEnd`.

Each handler is in **exec form** (`command` plus `args`, no shell, so nothing to quote). From
`example-settings.json`:

```json
{
  "type": "command",
  "command": "/usr/bin/python3",
  "args": [
    "/home/joev/.claude/bridge/bridge_post.py",
    "--host", "pyra",
    "--url", "http://fawkes.8ty20.net:8700/hooks/claude",
    "--token-file", "/home/joev/.bridge-token",
    "--timeout", "2"
  ],
  "timeout": 5
}
```

**Which Python runs the hooks.** The installer picks the first one that runs and is 3.9+, most
upgrade-proof first: on Windows the `py` launcher (`C:\Windows\py.exe -3`, whose path does not
change when Python is upgraded); on Linux and macOS `/usr/bin/python3`; otherwise the Python running
the installer. `--python PATH` overrides the choice.

**What the script sends.** The hook's stdin JSON, unchanged, with `Authorization: Bearer <token>`,
`X-Bridge-Host: <host>` and `X-Bridge-Label: $BRIDGE_LABEL` (empty when unset). It never prints
anything and always exits 0, so it cannot block, change or add to what Claude Code does.

**Timeouts.** The POST times out after 1 s for `PostToolUse`, `PostToolUseFailure`, `SubagentStart`,
`SubagentStop`, and 2 s for the rest; each hook's own `timeout` is 3 s more, for Python to start.
The hooks are **synchronous on purpose**: the hub applies events in the order they arrive, and
`async: true` hooks run as independent background processes that could arrive out of order (a late
`PostToolUse` after `Stop` would show a finished session as working again).

**Failures** (hub down, wrong token, timeout) are appended to `bridge/post.log` next to the script:
UTC time, event name, reason; never the token. The log is kept under 64 KB. `status` shows the last
three lines.

Merge rules: every other key and every hook that is not ours is kept, in order. "Ours" = a
`type: command` handler that runs `bridge_post.py` with `--host`, or (from older versions) a
`type: http` handler whose URL path ends `/hooks/claude` with an `X-Bridge-Host` header. Re-running
`install` replaces ours in place (a second run is byte-identical and writes nothing). Before any
write the old file is copied to `settings.json.bridge-backup-YYYYMMDD-HHMMSS` next to it (newest 5
kept). A file that is not valid JSON is refused (exit 2), untouched. The file is rewritten with
2-space indentation, so a differently formatted file is reformatted on first install (the backup
keeps the original). `allowedHttpHookUrls` / `httpHookAllowedEnvVars` are never touched: they do
not apply to command hooks.

## fyre (Windows, PowerShell)

Run on fyre, in the repo checkout (`hooks\` directory):

```powershell
ssh joev@fawkes.8ty20.net cat /home/joev/sites/bridge/token | Set-Content -NoNewline $HOME\.bridge-token
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token --dry-run
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token
.\install.ps1 status
```

If script execution is blocked: `powershell -ExecutionPolicy Bypass -File .\install.ps1 ...`.
Or call Python directly: `py -3 bridge_hooks.py install ...`.
Remove: `.\install.ps1 uninstall`.

Labelled sessions on fyre (sets `BRIDGE_LABEL`, tab title, cwd, then runs `claude`):

```powershell
.\bridge-session.ps1 -Project tintean -Role dev -Directory C:\src\tintean
.\bridge-session.ps1 tintean dev C:\src\tintean -ClaudeArgs '--model','opus'
```

Extra claude arguments are passed only through the explicit `-ClaudeArgs` parameter (a quoted,
comma-separated string array); no `--` separator is used or needed.

## pyra (Debian 13) and feng (macOS)

Run on the machine itself, in the repo checkout (`hooks/`):

```sh
(umask 077; ssh fawkes.8ty20.net 'cat /home/joev/sites/bridge/token' > ~/.bridge-token)
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --dry-run
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token
./install.sh status
```

Use `--host feng` on feng. Remove: `./install.sh uninstall`.

Labelled sessions (tmux session `<project>/<role>`, `BRIDGE_LABEL` set, `claude` started):

```sh
install -m 755 bridge-session ~/.local/bin/        # once
bridge-session tintean dev ~/src/tintean -- --model opus
bridge-session --list
```

If the tmux session already exists it is attached (or `switch-client` inside tmux).
Without a terminal (for example from an ssh command with no tty) it creates the session and
prints `tmux attach -t <name>`. Names must match `[a-z0-9][a-z0-9-]*` (tmux rewrites `.` and `:`).
Sessions started without `bridge-session` have no `BRIDGE_LABEL`; the hub then labels them by
the working directory name.

## Check and remove

- `status` (any host) shows whether the hooks are installed, the host, URL and token file (or the
  last 4 characters of an inline token), and the command the hooks run. Then it checks, in order:
  - that the Python and the script copy exist (`PROBLEM: … run install again` if not);
  - **end to end**: it runs the installed hook exactly as Claude Code does, with `--check`, which
    sends a `BridgePing` event. `end-to-end: ok: hub accepted a test event (HTTP 200)` proves the
    Python, the script, the token and the network all work. A ping updates the host's "last heard"
    time on the page and creates no session. `HTTP 401` means the token does not match the hub's
    `BRIDGE_TOKEN`; `HTTP 400` means the hub is older than `BridgePing`;
  - `GET <url>/healthz` with a 2 s timeout (reachable / unreachable): tells a network problem from
    a token problem;
  - the last three lines of `bridge/post.log`, if any.
  `--url` overrides the URL for the health check.
- `uninstall` removes only our handlers and prunes groups, event arrays and the `hooks` object that
  that removal emptied; then it deletes `bridge/bridge_post.py` and `bridge/post.log` (and the
  folder, if nothing else is in it). The token file is left alone.
- `--dry-run` on install/uninstall prints a unified diff (tokens masked) and writes nothing.
- Exit codes: 0 ok, 1 usage error, 2 refused.

The page on the hub also shows, per host, how long ago it was last heard from (any event or
`BridgePing`), so a host whose hooks stopped working is visible there without running `status`.

## Cost

Measured on fyre (Windows 11, Python 3.14 through `py -3`): about **160 ms per hook** with the hub
up, almost all of it Python starting. With the hub unreachable a hook costs its POST timeout plus
that (about 2.15 s for a 2 s timeout when packets are dropped; much less when the connection is
refused). Failures are non-blocking: "Non-blocking error: your hook exits with any other code, or
fails in some other way … The action proceeds" (https://code.claude.com/docs/en/hooks), and the
script exits 0 anyway. Hooks for one event run in parallel with each other.

## Documentation answers (checked 2026-12-16)

- **Running sessions pick up hook changes** without a restart: "Claude Code watches your settings
  files and reloads them when they change"
  (https://code.claude.com/docs/en/settings#when-edits-take-effect). Seen on fyre: a running
  session started reporting at its next event. The **label** (`BRIDGE_LABEL`) comes from the
  session's environment, so a running session has no label until restarted through
  `bridge-session`.
- **Exec form:** with `args`, "`command` is resolved as an executable and spawned directly with
  `args` as the argument vector, with no shell involved"; on Windows `command` must be a real
  `.exe` (`py.exe` and `python.exe` are). https://code.claude.com/docs/en/hooks
- **stdout:** on `UserPromptSubmit` and `SessionStart`, plain stdout is added to Claude's context;
  the script prints nothing.
- **SessionStart** supports `command` hooks (not `http`), so sessions now appear at launch.
- **SessionEnd** hooks have a 1.5 s default budget, raised by a hook's own `timeout`.
- **PreToolUse matcher** `AskUserQuestion|ExitPlanMode`: plain names separated by `|` are an
  exact-string list.
- **Environment:** a hook process inherits the session's environment (so `BRIDGE_LABEL` reaches
  the script), unless `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` strips variables.

## Known limits

- In Code Mode a `PreToolUse` hook that times out is refused
  (https://code.claude.com/docs/en/code-mode#tool-call-ran-after-a-hook-failed). This can only affect
  `AskUserQuestion` / `ExitPlanMode` calls made from code while fawkes is unreachable.
- With `--token` instead of `--token-file`, the token is written into the settings file and is
  visible in the process list while a hook runs. Use `--token-file`.
- The interactive workspace-trust dialog holds back hooks until it is accepted (Claude Code
  behaviour), so a session in an untrusted folder reports nothing until then.

## What this does NOT do

- It never answers, approves or denies a permission prompt, and never blocks anything: the script
  prints nothing, always exits 0, and `onFailure` is never set.
- It does not change project settings, `~/.claude.json`, managed settings, or any file other than
  the settings file and its `bridge/` folder.
- It does not label sessions by itself (use `bridge-session`) and does not start the hub.
- The token file is not encrypted; keep it private (the pyra/feng command creates it `0600`).

## Tests

```sh
cd hooks
python3 -m unittest discover -s tests -v      # installer and hook script, 53 tests
bash tests/test_bridge_session.sh             # bridge-session against a real tmux + fake claude
```

The hook-script tests run the generated handler the way Claude Code does (`command` + `args`, JSON
on stdin) against a local fake hub.
