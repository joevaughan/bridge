# Runbook: fyre (agent-shell and this machine's sessions)

Everything in this file happens on **fyre** (Windows). It has two
independent parts:

- **Part A — agent-shell:** the tray badge and the notification.
- **Part B — hooks:** make Claude Code sessions started on fyre report to the hub.

Neither part can block or break a session if the hub is not up yet: the
shell shows "Bridge unreachable" and the hooks fail quietly. At worst each
hooked event waits its 1–2 s timeout while fawkes is powered off (a refused
connection fails at once). For the checks at the
end of each part to pass, finish `docs/RUNBOOK-fawkes.md` first.

Paths used below:

| What | Where on fyre |
| --- | --- |
| agent-shell working copy (git repo `joevaughan/agent-core`) | `C:\Users\joev.8TY20\my-agent` |
| The shell app inside it | `C:\Users\joev.8TY20\my-agent\agent-shell` |
| Active profile | `C:\Users\joev.8TY20\my-agent\agent-shell\profiles\sara.json` |
| Claude Code user settings | `C:\Users\joev.8TY20\.claude\settings.json` |
| A checkout of this repo (you choose) | e.g. `E:\src\joev\bridge` |

## Part A — agent-shell badge

The change is on the branch `bridge-phase0` of `joevaughan/agent-core`
(one commit, `b35af8d`, on top of `main`; pushed, no pull request yet).

### A1. Get the code (PowerShell, in `C:\Users\joev.8TY20\my-agent`)

```powershell
cd C:\Users\joev.8TY20\my-agent
git status                        # expect a clean tree on main; commit or stash anything pending first
git fetch origin
git switch bridge-phase0          # try the branch as it is
```

To make it permanent, open a pull request from `bridge-phase0` and merge
it on GitHub (`gh pr create -R joevaughan/agent-core --head bridge-phase0`),
then `git switch main; git pull`.

Files the branch adds or changes, all under `agent-shell\`: `bridge.js`
(new), `main.js`, `build\make-icon.py`, `build\icon.badge.png`,
`build\icon.badge.ico`, `build\icon.overlay.png`, `test\bridge.test.js`
(new), `package.json` (a `test` script), `README.md`, `BUILD.md`,
`profiles\work.example.json`. It does not touch `profiles\sara.json`.

### A2. Run the tests (PowerShell, in `C:\Users\joev.8TY20\my-agent\agent-shell`)

```powershell
cd C:\Users\joev.8TY20\my-agent\agent-shell
npm test                          # expect 18 passing
```

### A3. Turn it on (edit one file)

- **File:** `C:\Users\joev.8TY20\my-agent\agent-shell\profiles\sara.json`
- **Where in the file:** at the top level of the JSON object, directly after
  the `"_ui_note": …` line (so the `ui` block keeps its note next to it). Add:

```json
"bridge": {
  "url": "http://fawkes.8ty20.net:8700",
  "enabled": true,
  "token": null
},
```

The trailing comma is right there because more keys follow; if you put the
block last in the object instead, drop it (and add a comma after the key
before it). `token` stays `null` unless the hub is given a `BRIDGE_READ_TOKEN`.
The key is read once at launch, so restart the shell after changing it.

### A4. Try it from source, then build (same folder)

```powershell
npm run icon                      # regenerates build\icon.* including the badge variants
npm start                         # run from source for a first look
```

When it behaves, build and reinstall, because the installed app is what the
Start menu launches:

```powershell
npm run dist
# then run  dist\Agent Shell Setup <version>.exe
```

### A5. Check

With the hub up and nothing waiting: the tray tooltip reads
`Sara — all clear`, and the first tray-menu item is a greyed
`Bridge: all clear`. The log
`C:\Users\joev.8TY20\my-agent\agent-shell\runtime\logs\supervisor.log`
has a line `[bridge] connected to …` (the file is created on the first
write, so it may not exist before this run).

Check the badge files were packed into the installed app:

```powershell
cd "$env:LOCALAPPDATA\Programs\Agent Shell\resources"
npx asar list app.asar | findstr icon   # expect \build\icon.badge.ico, \build\icon.badge.png, \build\icon.overlay.png
```

The full 15-step checklist (toast on a new prompt, overlay on the taskbar
button, behaviour during a hub outage, close-to-tray) is in
`shell/NOTES.md` in this repo. Two things there need your eye because they
could not be exercised off-machine: that Windows toasts appear and are
clickable, and that taskbar pinning and grouping are unchanged now that the
packaged app sets its AppUserModelID.

### A6. Back out

Set `"enabled": false` in `sara.json` and restart the shell; or
`git switch main` in `C:\Users\joev.8TY20\my-agent` and rebuild.

## Part B — hooks for sessions on fyre

### B1. Get this repo (PowerShell)

If `E:\src\joev\bridge` already exists, update it:

```powershell
cd E:\src\joev\bridge
git pull
cd hooks
```

Otherwise clone it:

```powershell
git clone https://github.com/joevaughan/bridge E:\src\joev\bridge
cd E:\src\joev\bridge\hooks
```

### B2. Store the token (PowerShell)

The token is the contents of `/home/joev/sites/bridge/token` on fawkes.
Copy it over ssh so it never appears on the command line (and so never in
PSReadLine's history):

```powershell
ssh joev@fawkes.8ty20.net cat /home/joev/sites/bridge/token | Set-Content -NoNewline $HOME\.bridge-token
(Get-Item $HOME\.bridge-token).Length   # expect 48 (24 random bytes as hex)
```

### B3. Install (PowerShell, in `E:\src\joev\bridge\hooks`)

```powershell
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token --dry-run
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token
.\install.ps1 status
```

- **File changed:** `C:\Users\joev.8TY20\.claude\settings.json` — eleven
  entries are added under its `hooks` key. No other setting changes, but the
  whole file is rewritten with 2-space indentation, and if
  `allowedHttpHookUrls` / `httpHookAllowedEnvVars` exist the hub URL and
  `BRIDGE_LABEL` are added to them (neither exists on fyre today). The dry
  run prints the exact diff first.
- **Backup:** `settings.json.bridge-backup-<date>-<time>` in the same folder.
- If PowerShell blocks the script:
  `powershell -ExecutionPolicy Bypass -File .\install.ps1 …`, or call
  Python directly: `py -3 bridge_hooks.py install …`.
- The last line of `status` should say `reachable (HTTP 200)`. If it says
  `unreachable (...)`, see *If something is wrong* below.

The PowerShell wrappers were written for Windows PowerShell 5.1 but could
not be run in the build workspace. If `install.ps1` misbehaves, the
`py -3 bridge_hooks.py …` form does the same thing and is tested.

### B4. Start labelled sessions

Sessions already running pick the hooks up without a restart, and appear on
the page named after their working folder. They show up at their next
prompt or tool call, not straight away, because there is no `SessionStart`
hook. To give a session a
`project/role` name, start it with:

```powershell
E:\src\joev\bridge\hooks\bridge-session.ps1 -Project lattice -Role dev -Directory E:\src\veoj\Lattice
E:\src\joev\bridge\hooks\bridge-session.ps1 -Project quills-and-swoon -Role editor -Directory E:\src\veoj\quills-and-swoon
```

Extra arguments for `claude` go through `-ClaudeArgs '--model','opus'`.
Project and role must be lower-case letters, digits and hyphens.

### B5. Check

Claude Code on fyre runs in auto mode (`permissions.defaultMode: "auto"`),
so most actions do not stop for a permission prompt. To make a session
wait, ask it: "Before you do anything else, ask me a multiple-choice
question with AskUserQuestion." Leave the question unanswered. Within a
few seconds
`http://fawkes.8ty20.net:8700/` shows an amber card for it, and (with
Part A done) the shell raises one notification.

### If something is wrong

| Symptom | Cause and fix |
| --- | --- |
| `install.ps1` is blocked by execution policy | `powershell -ExecutionPolicy Bypass -File .\install.ps1 …`, or `py -3 bridge_hooks.py …` (B3). |
| `install.ps1: Python 3 not found` | Install Python 3.9+ so that `py -3` or `python` works. |
| `status` says `unreachable (...)` | Check the hub from fyre: `curl.exe http://fawkes.8ty20.net:8700/healthz` should print `{"ok":true}`. If it does not, see the troubleshooting table in `docs/RUNBOOK-fawkes.md`. |
| `status` says `reachable`, but no card ever appears | Most likely the token in `$HOME\.bridge-token` does not match the hub's `BRIDGE_TOKEN` (`/healthz` does not check the token, so `status` cannot catch this). Repeat B2, then B3. |
| Cards appear but the shell shows `Bridge unreachable` | Check `"url"` in the `bridge` block of `sara.json` (A3) and restart the shell. |

**Away from the LAN:** sessions keep working, but each hook can add up to
its 1–2 s timeout while fawkes cannot be reached. See *Cost when the
collector is down* in `hooks/README.md`.

### B6. Back out

```powershell
cd E:\src\joev\bridge\hooks
.\install.ps1 uninstall
Remove-Item $HOME\.bridge-token
```

This removes the hooks and the token. To remove the badge too, see A6.
