# Runbook: pyra and feng (hooks for tmux sessions)

Run this once on **pyra** and once on **feng**. It makes Claude Code
sessions on that machine report to the hub. For the final check to pass,
finish `docs/RUNBOOK-fawkes.md` first.

| | pyra | feng |
| --- | --- | --- |
| `--host` value | `pyra` | `feng` |
| File changed | `~/.claude/settings.json` on pyra | `~/.claude/settings.json` on feng |

## 0. Prerequisites (shell on the machine)

- **tmux.** pyra: `sudo apt install tmux`. feng: `brew install tmux`
  (macOS does not ship it).
- **Python 3.9+** on `PATH` as `python3`. Check with `python3 --version`.
  On feng, if that opens an "install command line developer tools" dialog,
  accept it: the Command Line Tools Python (3.9.6) is enough.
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

## 3. Install (in `~/src/bridge/hooks`; use `--host feng` on feng)

```sh
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --dry-run
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token
./install.sh status
```

- **File changed:** `~/.claude/settings.json` — eleven entries are added
  under its `hooks` key. No other setting changes, but the whole file is
  rewritten with 2-space indentation (the backup keeps the original), and if
  `allowedHttpHookUrls` / `httpHookAllowedEnvVars` exist the hub URL and
  `BRIDGE_LABEL` are added to them. The dry run prints the exact diff first.
- **Backup:** `~/.claude/settings.json.bridge-backup-<date>-<time>`.
- The last line of `status` should say `reachable (HTTP 200)`. If it says
  `unreachable (...)`, see *If something is wrong* below.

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

Sessions already running pick the hooks up without a restart, but have no
label until they are restarted through `bridge-session`; until then the page
names them after their working folder.

## 6. Check

In a labelled session on the machine, ask for something that always needs
a permission, such as a Bash command that is not on your allow list (an
allowed or auto-approved action shows no prompt), and leave the prompt
unanswered. Within a few seconds `http://fawkes.8ty20.net:8700/` shows an
amber card with a `tmux attach -t '<project>/<role>'` hint.

## If something is wrong

| Symptom | Cause and fix |
| --- | --- |
| `bridge-session: tmux is not installed` | Install tmux (step 0). |
| `bridge-session: command not found` | `~/.local/bin` is not on `PATH` (step 0); open a new shell after changing `~/.zprofile`. |
| `install.sh: Python 3 not found on PATH` | Install Python 3.9+ (step 0). |
| feng: `status` says `unreachable`, but `curl http://fawkes.8ty20.net:8700/healthz` works from another machine | macOS may be blocking LAN access for your terminal app. Allow it in System Settings → Privacy & Security → Local Network, then run `status` again. |
| `status` says `reachable`, but no card ever appears | Most likely the token in `~/.bridge-token` does not match the hub's `BRIDGE_TOKEN` (`/healthz` does not check the token, so `status` cannot catch this). Repeat step 2, then step 3. |

**Away from the LAN** (for example feng on another network): sessions keep
working, but each hook can add up to its 1–2 s timeout while fawkes cannot
be reached. See *Cost when the collector is down* in `hooks/README.md`.

## Back out

```sh
cd ~/src/bridge/hooks && ./install.sh uninstall
```

This removes only the hooks. To remove everything, also delete
`~/.bridge-token` and `~/.local/bin/bridge-session`.
