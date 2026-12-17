# Runbook: the host agent (Phase 1.3, with 2.3 start and steer)

The agent is a small background program on **pyra**, **feng** and **fawkes**.
It dials out to the hub; nothing listens on the host. It gives the Bridge:
what is running on the host, session transcripts, and session terminals.

Do one host completely, check it on the screen, then do the next.
Every step says which system it happens on.

## Before you start (once)

1. **Merged and deployed.** The `joevaughan/bridge` pull request for increment
   1.3 is merged **and its image has finished building** (GitHub →
   `joevaughan/bridge` → Actions → "hub image": the run for the merge is
   green; it takes about two minutes). Only then, in Arcane
   (`https://arcane.8ty20.net`, environment **fawkes**, project **bridge**):
   pull the image and redeploy. Check the container's image was created after
   the merge. A redeploy during those two minutes restarts the old version.
2. **Sign-in is on.** A private window on
   `https://bridge.8ty20.net/api/sessions` shows `"error":"unauthorized"`.
   Terminals and transcripts do not exist on a hub without sign-in.
3. **WebSockets through the proxy.**
   - **Where:** Nginx Proxy Manager admin UI on ember → **Hosts → Proxy Hosts**
     → `bridge.8ty20.net` → **Edit** → **Details** tab.
   - **Check:** **Websockets Support** is on. Save.
4. **Each host has its own token** in `~/.bridge-token` (done in the sign-in
   runbook). The agent uses the same file.

## Per host: pyra, fawkes (Linux) and feng (macOS)

All of these are typed in a shell **on that host**.

### 1. Get the code and build

```
cd ~/src/bridge
git pull
cd agent
npm ci
npm run build
```

### 2. Self-test without the hub

```
node dist/main.js doctor --offline
```

Expect `ok` lines for node, tmux and claude, and
`ok terminal round trip: … hello echoed, resized …, closed`. The two
`PROBLEM` lines about the config and token are expected at this point,
because the config does not exist yet.

If tmux is reported older than 3.2, or the round trip is a `PROBLEM`, stop
and send me the output.

### 3. Write the config

First line: set the name to `pyra`, `fawkes` or `feng`, whichever host you
are on. The rest is pasted as it is.

```
H=pyra
mkdir -p ~/.config/bridge-agent
(umask 077; printf '{"url":"wss://bridge.8ty20.net","host":"%s","token_file":"~/.bridge-token","allow":{"transcripts":true,"terminals":true,"keys":true}}\n' "$H" > ~/.config/bridge-agent/config.json)
node dist/main.js check-config
```

The config is written on one line on purpose: pasted indentation can arrive
as non-breaking spaces, which look right and are not valid JSON (this
happened on feng). The last command must print `ok config … (host <this host>, …)`.

- **File:** `~/.config/bridge-agent/config.json` on that host.
- `"host"` must be exactly the name the hooks on that host use.

### 4. Self-test with the hub

```
node dist/main.js doctor
```

The last line must be `doctor: all good`. It now also checks that the hub is
reachable through `wss://bridge.8ty20.net` and accepts this host's token.

| If it says | Then |
| --- | --- |
| `hub …: token refused (HTTP 401)` | The hub is still the version before 1.3 (see "Before you start", step 1), or the token in `~/.bridge-token` is not in `BRIDGE_HOST_TOKENS`. |
| `hub …: token refused (HTTP 403)` | `"host"` in the config is not this host's name (the `ok config …` line shows what it is), or the token belongs to another host. |
| `hub …: HTTP 400 on upgrade`, `HTTP 404 on upgrade` or another HTTP number | The proxy is not passing WebSockets (step 3 of "Before you start"), or the hub container is older than 1.3. |
| `hub …:` followed by a connection error or a time-out | DNS or network from this host to `bridge.8ty20.net`. On **feng**, see the note below. |

**feng only.** macOS can block a program's access to the local network until
you allow it (System Settings → Privacy & Security → Local Network). `doctor`
run from your terminal uses the terminal app's permission; the background
service in step 5 runs as `node` and may be asked separately, or blocked
without a prompt. After step 5, if `./install.sh status` shows
`No route to host` or repeated connection failures on feng, allow `node` in
that settings pane and run `./install.sh install` again. I have not been able
to try this on a Mac.

### 5. Install the service

```
./install.sh install --dry-run     # shows the service file, writes nothing
./install.sh install
./install.sh status
```

- **Linux (pyra, fawkes):** writes `~/.config/systemd/user/bridge-agent.service`.
  If the script prints a `sudo loginctl enable-linger …` command, run it once:
  without it the agent stops when you log out of that host.
- **macOS (feng):** writes `~/Library/LaunchAgents/net.8ty20.bridge-agent.plist`.
- `status` should show the service running and a log line
  `connected to hub as HOSTNAME`.

### 6. Check on the screen (browser, signed in)

1. `https://bridge.8ty20.net/api/hosts`: that host has
   `"agent":{"connected":true,…}` with its Node, tmux and Claude versions.
2. `https://bridge.8ty20.net/`: a session on that host that runs inside tmux
   now has **Terminal** and **Transcript** buttons on its card.
3. Click **Terminal**. It opens as **Watching**: you see the session, and
   typing does nothing. Your real terminal on the host is not resized.
4. Click **Take the keys**. The header turns amber. Type something harmless;
   it appears in the session. Click **Release**.
5. Click **Transcript** on the same card: the conversation appears.

A session that was **not** started inside tmux gets **Transcript** only:
there is no terminal for the agent to attach to. Start sessions with
`bridge-session` (see the host runbooks) to get both.

## Starting and steering sessions (2.3, agent 0.3.0)

Off until you turn it on, per host and per power. With both off the agent
behaves exactly as before.

### 1. Update the agent

**On that host** (pyra, feng, fawkes), in a shell:

```
cd ~/src/bridge && git pull && cd agent && npm ci && npm run build
```

### 2. Turn the powers on

- **Where:** `~/.config/bridge-agent/config.json` on that host.
- **What:** in the `"allow"` object add `"launch":true` and/or `"steer":true`.
  Optionally add, at the top level, `"launch":{…}` and `"steer":{…}`:

```
"launch": { "roots": ["/home/joe/src"], "modes": ["default","acceptEdits","plan","auto"], "max": 8, "claude": "claude" },
"steer":  { "modes": ["default","acceptEdits","plan","auto"] }
```

  - `launch.roots`: the Bridge may start a session only in one of these
    folders or below (default `["/"]`, any folder). Absolute paths, or `~/…`.
  - `launch.modes` / `steer.modes`: the modes the Bridge may start or set.
    `bypassPermissions` and `dontAsk` are refused: the config is rejected
    with a message saying why.
  - `launch.max`: how many Bridge-started sessions may be alive at once (1 to 64).
  - `launch.claude`: the Claude Code command, a name looked up on `PATH` or
    an absolute path.
  - Write the file on one line, as in step 3 of the per-host part above.
- **Check:** `node dist/main.js check-config` prints
  `ok config … (host <host>, …; launch on, steer on)`.

### 3. Self-test

```
node dist/main.js doctor --offline
```

With launch or steer on, doctor adds `launch/steer: tmux … has new-session -e`,
`launch: claude binary …`, `launch: roots …` and `steer: modes …` lines.
It never starts a Claude Code session.

### 4. Restart the agent

```
./install.sh install
```

`https://bridge.8ty20.net/api/hosts` (signed in) then shows that host with
`"can":{"launch":true,"steer":true}`.

### Good to know (2.3)

- **Steering needs the reporting hook** that sends the session's tmux pane
  (section 15 of `docs/PHASE2.md`); a session started outside tmux cannot be
  steered.
- **The agent refuses rather than guesses.** It reads the session's screen
  before every key. If a dialog is open, or the screen is not one it
  recognises, it does nothing and the screen says why.
- **It never kills a session you started by hand**, even with "force". A
  session it started itself is marked in tmux (option `@bridge-launch`).
- **A new folder asks "trust this folder?"** on the screen before anything
  runs. Unanswered for 10 minutes, the session is closed.
- To turn the powers off: set them to `false` (or remove them) in the same
  file and run `./install.sh install`.

## What gets recorded

- Every terminal open, key-take, release and close, with your username, the
  host and the tmux session: `https://bridge.8ty20.net/api/terminal-log`.
- What you type, what the terminal shows, and transcript text are **never**
  logged or stored, on the hub or by the agent.

## Turning things off on one host

- **Where:** `~/.config/bridge-agent/config.json` on that host, the `"allow"` object.
- `"keys": false` : the Bridge can watch that host's sessions but never type.
- `"terminals": false` : no terminals at all for that host.
- `"transcripts": false` : no transcripts for that host.
- Then restart the agent: `~/src/bridge/agent/install.sh install`.

This is the host's own switch: the hub cannot override it.

## Updating later

```
cd ~/src/bridge && git pull && cd agent && npm ci && npm run build && ./install.sh install
```

Also run this after upgrading Node on the host: the service file holds the
absolute path of the Node it was installed with.

## Removing

```
~/src/bridge/agent/install.sh uninstall
rm -r ~/.config/bridge-agent
```

## Good to know

- **Deploying the hub closes open terminals.** Every merge to `main` that
  touches `hub/` restarts the hub; open terminal drawers say so and offer
  **Reconnect**.
- **Taking the keys resizes the tmux window** to fit the drawer while you
  have them. Watching never does.
- **fyre** is not covered here: its terminals come in 1.4 through agent-shell.
