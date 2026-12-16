# Runbook: pyra and feng (hooks for tmux sessions)

Run this once on **pyra** and once on **feng**. It makes Claude Code
sessions on that machine report to the hub. For the final check to pass,
finish `docs/RUNBOOK-fawkes.md` first.

| | pyra | feng |
| --- | --- | --- |
| `--host` value | `pyra` | `feng` |
| Files changed | `~/.claude/settings.json`, `~/.claude/bridge/` on pyra | `~/.claude/settings.json`, `~/.claude/bridge/` on feng |

## 0. Prerequisites (shell on the machine)

- **tmux.** pyra: `sudo apt install tmux`. feng: `brew install tmux`
  (macOS does not ship it).
- **Python 3.9+ at `/usr/bin/python3`.** The hooks run it on every event.
  Check with `/usr/bin/python3 --version`. On feng that path belongs to the
  Command Line Tools: if it opens an install dialog or fails, run
  `xcode-select --install`; their Python (3.9.6) is enough. A Homebrew
  Python alone is not: the installer would fall back to it, and its path
  can change when Homebrew upgrades it, which breaks the hooks.
- **`~/.local/bin` on `PATH`.** On feng, if it is not:

  ```sh
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile
  source ~/.zprofile
  ```

## 1. Get this repo

```sh
git clone https://github.com/joevaughan/bridge ~/src/bridge
cd ~/src/bridge/hooks
```

If the repo is private, git asks for GitHub credentials: run
`gh auth login` first, or use a personal access token as the password.

## 2. Store the token

The token is the contents of `/home/joev/sites/bridge/token` on fawkes.
Copy it over ssh, so it never appears in your shell history and the file
is private from the moment it is created:

```sh
(umask 077; ssh fawkes.8ty20.net 'cat /home/joev/sites/bridge/token' > ~/.bridge-token)
```

Keep this file where it is: the hooks read it on every event, so moving or
deleting it stops them all.

## 3. Install (in `~/src/bridge/hooks`; use `--host feng` on feng)

```sh
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --dry-run
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token
./install.sh status
```

- **Files changed:**
  - `~/.claude/settings.json`: twelve command-hook entries under its `hooks`
    key. No other setting changes, but the whole file is rewritten with
    2-space indentation (the backup keeps the original). The dry run prints
    the exact diff first. The settings file holds only the token file's path,
    never the token.
  - `~/.claude/bridge/bridge_post.py`: a copy of the hook script, so moving
    this checkout does not break the hooks. After pulling a new version of
    this repo, run `install` again to refresh the copy. Failures are logged
    next to it in `~/.claude/bridge/post.log`.
- **Backup:** `~/.claude/settings.json.bridge-backup-<date>-<time>`.
- `status` should show:
  - `runs:    /usr/bin/python3 …`. Any other Python means step 0 was not
    met: fix it and run `install` again.
  - `end-to-end: ok: hub accepted a test event (HTTP 200)`: it ran the
    installed hook exactly as Claude Code does. This one line proves Python,
    the script, the token and the network.
  - `hub …/healthz: reachable (HTTP 200)`.
  - No `PROBLEM:` lines and no `recent failures`. Otherwise see *If
    something is wrong* below.

Why command hooks: Claude Code refuses `http` hooks to LAN addresses such as
fawkes (`HTTP hook blocked: … private/link-local address`). See
`hooks/README.md`.

## 4. Install the session helper

```sh
mkdir -p ~/.local/bin && install -m 755 bridge-session ~/.local/bin/
bridge-session --list
```

`--list` prints the running `project/role` sessions, or
"no project/role tmux sessions running". "command not found" means
`~/.local/bin` is not on `PATH` (step 0).

## 5. Start labelled sessions

```sh
bridge-session tintean lead-dev ~/src/tintean
bridge-session tintean lead-dev ~/src/tintean -- --model opus   # extra claude args after --
```

This creates (or re-attaches to) a tmux session named `tintean/lead-dev`
and starts `claude` in it with the label set. Project and role must be
lower-case letters, digits and hyphens.

Sessions already running pick the hooks up without a restart and appear at
their next prompt or tool call, but have no label until they are restarted
through `bridge-session`; until then the page names them after their working
folder. New sessions appear as soon as they start.

## 6. Check

In a labelled session on the machine, ask for something that always needs
a permission, such as a Bash command that is not on your allow list (an
allowed or auto-approved action shows no prompt), and leave the prompt
unanswered. Within a few seconds `http://fawkes.8ty20.net:8700/` shows an
amber card with a `tmux attach -t '<project>/<role>'` hint.

**feng only: check from inside tmux too.** macOS grants Local Network
access per app, and processes in a detached tmux session have been reported
to lose it even when your terminal app has it. Then `status` passes in a
normal window while the hooks, which run inside tmux, fail. In the labelled
tmux session, open a second window (`C-b c`) and run:

```sh
~/src/bridge/hooks/install.sh status
```

The `end-to-end` line must say `ok` here as well. If it says
`No route to host`, see the Local Network row below. (Checked on feng on
2026-12-16: `ok` inside tmux too, and a labelled session's events reached
the hub. Keep the check: a macOS update or a different terminal app could
change this.)

## If something is wrong

| Symptom | Cause and fix |
| --- | --- |
| `bridge-session: tmux is not installed` | Install tmux (step 0). |
| `bridge-session: command not found` | `~/.local/bin` is not on `PATH` (step 0); open a new shell after changing `~/.zprofile`. |
| `install.sh: Python 3 not found on PATH` | Install Python 3.9+ (step 0). |
| feng: `end-to-end: failed: URLError: [Errno 65] No route to host` (and `healthz … unreachable`), but `curl http://fawkes.8ty20.net:8700/healthz` works from another machine | macOS is blocking LAN access for your terminal app. Allow it in System Settings → Privacy & Security → Local Network, then run `status` again. If it fails only inside tmux, see the feng check in step 6. |
| `status`: `PROBLEM: Python not found` or `script not found` | `/usr/bin/python3` went away or `~/.claude/bridge/` was deleted. Run step 3 again. |
| `status`: `runs:` shows a Python other than `/usr/bin/python3` | `/usr/bin/python3` did not work at install time, so the installer fell back to the one that ran it. Meet step 0, then run step 3 again. |
| `status`: `end-to-end: failed: FileNotFoundError …` | `~/.bridge-token` was moved or deleted. Repeat step 2. |
| `status`: `end-to-end: failed: HTTP 401` | The token in `~/.bridge-token` does not match the hub's `BRIDGE_TOKEN`. Repeat step 2, then step 3. |
| `status`: `end-to-end: failed: HTTP 400 (… hub older than this script?)` | The hub on fawkes predates `BridgePing`. Redeploy the `bridge` project in Arcane (see the end of `docs/RUNBOOK-fawkes.md`). Real events still get through. |
| `status` shows `recent failures` | The hooks failed at those times (the reason is on each line, times in UTC). Old lines stay until the log is cut down, and `install` does not clear it, so check the timestamps. Once the cause is fixed, clear it with `rm ~/.claude/bridge/post.log` and run `status` again. |
| The hub page shows this host as last heard long ago | No hook has reached the hub since then. Run `status`. |

**Away from the LAN** (for example feng on another network): sessions keep
working, but each hook waits up to its 1–2 s timeout while fawkes cannot be
reached. See *Cost* in `hooks/README.md`. Even when fawkes is reachable,
every event (including every tool call) starts a short Python process,
which costs tens of milliseconds.

## Back out

```sh
cd ~/src/bridge/hooks && ./install.sh uninstall
```

This removes the hooks and the script copy and log in `~/.claude/bridge/`.
To remove everything, also delete `~/.bridge-token` and
`~/.local/bin/bridge-session`.
