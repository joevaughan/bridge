# Runbook: pyra and feng (hooks for tmux sessions)

Run this once on **pyra** and once on **feng**. It makes Claude Code
sessions on that machine report to the hub. For the final check to pass,
finish `docs/RUNBOOK-fawkes.md` first.

| | pyra | feng |
| --- | --- | --- |
| `--host` value | `pyra` | `feng` |
| File changed | `~/.claude/settings.json` on pyra | `~/.claude/settings.json` on feng |

## 1. Get this repo (shell on the machine)

```sh
git clone https://github.com/joevaughan/bridge ~/src/bridge
cd ~/src/bridge/hooks
```

## 2. Store the token

The token is the contents of `/home/joev/sites/bridge/token` on fawkes.

```sh
printf '%s' '<TOKEN>' > ~/.bridge-token && chmod 600 ~/.bridge-token
```

## 3. Install (in `~/src/bridge/hooks`; use `--host feng` on feng)

```sh
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --dry-run
./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token
./install.sh status
```

- **File changed:** `~/.claude/settings.json` — eleven entries are added
  under its `hooks` key; nothing else is altered. The dry run prints the
  exact diff first.
- **Backup:** `~/.claude/settings.json.bridge-backup-<date>-<time>`.
- `status` should end with `reachable`.

## 4. Install the session helper

```sh
mkdir -p ~/.local/bin && install -m 755 bridge-session ~/.local/bin/
bridge-session --list
```

`~/.local/bin` must be on `PATH` (on feng, add
`export PATH="$HOME/.local/bin:$PATH"` to `~/.zprofile` if it is not).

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

In a session on the machine, ask for something that needs a permission and
leave the prompt unanswered. Within a few seconds
`http://fawkes.8ty20.net:8700/` shows an amber card with a
`tmux attach -t '<project>/<role>'` hint.

## Back out

```sh
cd ~/src/bridge/hooks && ./install.sh uninstall
```
