# Bridge hooks (per host)

Every Claude Code session reports its lifecycle to the collector at
`http://fawkes.8ty20.net:8700/hooks/claude` through **HTTP hooks** installed in the
**user** settings file. Nothing else on the machine is changed.

| Host | OS | Settings file that is changed |
| --- | --- | --- |
| fyre | Windows 11 | `C:\Users\joev.8TY20\.claude\settings.json` |
| pyra | Debian 13 | `~/.claude/settings.json` (`/home/<user>/.claude/settings.json`) |
| feng | macOS | `~/.claude/settings.json` (`/Users/<user>/.claude/settings.json`) |

What is in this directory: `bridge_hooks.py` (installer, Python 3.9+, stdlib only),
`install.sh` / `install.ps1` (wrappers), `bridge-session` / `bridge-session.ps1`
(label helpers), `example-settings.json` (generated output), `tests/`.

The installer needs the **intake token** (the hub's `BRIDGE_TOKEN`). Put it in a file
so it does not land in shell history, e.g. `~/.bridge-token`, one line.

## What gets added

Eleven events each get one handler. Example, from `example-settings.json`
(`SessionStart` shown; the others differ only in the event name, the timeout and, for
`PreToolUse`, a `matcher`):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion|ExitPlanMode",
        "hooks": [
          {
            "type": "http",
            "url": "http://fawkes.8ty20.net:8700/hooks/claude",
            "timeout": 2,
            "headers": {
              "Authorization": "Bearer <token>",
              "X-Bridge-Host": "pyra",
              "X-Bridge-Label": "$BRIDGE_LABEL"
            },
            "allowedEnvVars": ["BRIDGE_LABEL"]
          }
        ]
      }
    ]
  }
}
```

Timeouts: 1 s for `PostToolUse`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`;
2 s for `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`,
`PermissionDenied`, `Notification`, `Stop`, `SessionEnd`. No `onFailure`, no `async`.
The token is stored in clear text in that file (file mode is kept; a new file is 0600).

Merge rules: every other key and every hook that is not ours is kept, in order. "Ours" =
`type: http`, URL path ending `/hooks/claude`, and an `X-Bridge-Host` header. Re-running
`install` replaces ours in place (second run is byte-identical and writes nothing).
Before any write the old file is copied to `settings.json.bridge-backup-YYYYMMDD-HHMMSS`
next to it (newest 5 kept). A file that is not valid JSON is refused (exit 2), untouched.
The file is rewritten with 2-space indentation, so a differently formatted file is
reformatted on first install (the backup keeps the original).

## fyre (Windows, PowerShell)

Run on fyre, in the repo checkout (`hooks\` directory):

```powershell
ssh joev@fawkes.8ty20.net cat /home/joev/sites/bridge/token | Set-Content -NoNewline $HOME\.bridge-token
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token --dry-run
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token
.\install.ps1 status
```

Changed: `C:\Users\joev.8TY20\.claude\settings.json` (added: the `hooks` entries above).
If script execution is blocked: `powershell -ExecutionPolicy Bypass -File .\install.ps1 ...`.
Or call Python directly: `py -3 bridge_hooks.py install ...`.
Remove: `.\install.ps1 uninstall`.

Labelled sessions on fyre (sets `BRIDGE_LABEL`, tab title, cwd, then runs `claude`):

```powershell
.\bridge-session.ps1 -Project tintean -Role dev -Directory C:\src\tintean
.\bridge-session.ps1 tintean dev C:\src\tintean -ClaudeArgs '--model','opus'
```

Extra claude arguments are passed only through the explicit `-ClaudeArgs` parameter (a quoted,
comma-separated string array); no `--` separator is used or needed. Not tested here: no PowerShell was available.

## pyra (Debian 13) and feng (macOS)

Run on the machine itself, in the repo checkout (`hooks/`):

```sh
printf '%s' '<TOKEN>' > ~/.bridge-token && chmod 600 ~/.bridge-token
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --dry-run
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token
./install.sh status
```

Use `--host feng` on feng. Changed: `~/.claude/settings.json` on that machine. Remove:
`./install.sh uninstall`.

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

- `status` (any host): says whether the hooks are installed, host, URL, **last 4 characters
  of the token only**, and does `GET <url>/healthz` with a 2 s timeout (reachable / unreachable).
  `--url` overrides the URL to check.
- `uninstall` removes only our handlers and prunes groups, event arrays and the `hooks` object that
  that removal emptied. It does not touch `allowedHttpHookUrls` / `httpHookAllowedEnvVars` entries.
- `--dry-run` on install/uninstall prints a unified diff and writes nothing.
- Exit codes: 0 ok, 1 usage error, 2 refused.

## Cost when the collector is down

Documented: connection failure, non-2xx and timeout are non-blocking errors, so the action
goes ahead ("On most events, when a hook fails or times out, Claude Code still carries out the
action", https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails). Each hook
therefore adds at most its `timeout`: 1 s or 2 s. A refused connection (host up, port closed)
fails at once; a powered-off host that drops packets costs the full timeout per hook. Hooks for
one event run in parallel with each other. Not measured against a live Claude Code session.

## Documentation answers (checked 2026-12-16)

**(a) Does a running session pick up hook changes?** Yes, normally, without a restart.
"Claude Code watches your settings files and reloads them when they change, so it applies most
edits to the running session without a restart, including edits to `permissions`, `hooks`..."
(https://code.claude.com/docs/en/settings#when-edits-take-effect). The hooks reference says the
same ("normally picked up automatically by the file watcher"); it describes `/hooks` as a
read-only browser, and the pages read do not mention a review step. Note the **label** is the
`BRIDGE_LABEL` environment variable, which is read from the session's environment, so an already
running session has no label until it is restarted through `bridge-session`.
Source: https://code.claude.com/docs/en/hooks

**(b) PreToolUse matcher for two tools:** `"matcher": "AskUserQuestion|ExitPlanMode"`. Plain
names separated by `|` (or `,`, optional spaces) are an exact-string list, no regex needed; any
other characters make it a regular expression.
https://code.claude.com/docs/en/hooks (Matcher patterns), https://code.claude.com/docs/en/hooks-guide#filter-hooks-with-matchers

**(c) PostToolUseFailure and PermissionDenied:** both accept `http` hooks (the docs list them
among the events that support all five hook types) and both take a matcher on the tool name; we
register them without a matcher. `PermissionRequest`, `Notification`, `SessionEnd`, `SubagentStart`,
`SubagentStop`, `UserPromptSubmit`, `Stop`, `PreToolUse`, `PostToolUse` accept `http` too.
**Exception: `SessionStart` supports only `command` and `mcp_tool` hooks, not `http`** (see Known limits). https://code.claude.com/docs/en/hooks#prompt-based-hooks

**(d) `allowedHttpHookUrls`:** array of URL patterns with `*` as a wildcard, e.g.
`["https://hooks.example.com/*", "http://localhost:*"]`; hostname matching is case-insensitive;
arrays merge across settings files; unset means any URL is allowed. `httpHookAllowedEnvVars`
limits which env vars may be interpolated into headers. The installer adds the exact hook URL
(skipped if an existing pattern already matches) and `BRIDGE_LABEL`, only when those keys exist.
https://code.claude.com/docs/en/settings-reference#allowedhttphookurls and
https://code.claude.com/docs/en/hooks#limit-http-hooks

## Known limits

- `SessionStart` is **not registered**: it supports only `command` and `mcp_tool` hooks
  (https://code.claude.com/docs/en/hooks#prompt-based-hooks). Sessions therefore appear on the hub
  at their first prompt or tool event, not at launch. `install` also removes any Bridge handler an
  older version left under `SessionStart` (non-Bridge SessionStart hooks are untouched).
- In Code Mode a `PreToolUse` hook that times out is refused
  (https://code.claude.com/docs/en/code-mode#tool-call-ran-after-a-hook-failed). This can only affect
  `AskUserQuestion` / `ExitPlanMode` calls made from code while the collector host is powered off.
- A running session picks up the hooks without a restart
  (https://code.claude.com/docs/en/settings#when-edits-take-effect) but has no label until it is
  started through `bridge-session`.

## What this does NOT do

- It never answers, approves or denies a permission prompt, and never blocks anything: every hook
  returns nothing to Claude Code (the hub answers `200` with an empty body) and `onFailure` is never set.
- It does not change project settings, `~/.claude.json`, managed settings or any other file.
- It does not label sessions by itself (use `bridge-session`) and does not start the hub.
- It does not run any command on the machine: all hooks are HTTP POSTs of the hook input JSON.
- The token is not encrypted at rest; keep the settings file private.

## Tests

```sh
cd hooks
python3 -m unittest discover -s tests -v      # installer, 38 tests
bash tests/test_bridge_session.sh             # bridge-session against a real tmux + fake claude
```
