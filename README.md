# The Bridge

One place to see every Claude Code session across fyre, pyra and feng, and
which of them are waiting on you. Design: see `docs/CONTRACT.md` for the
Phase 0 interface.

**Phase 0 (this repo today):** no session waits unnoticed.

| Part | Where it runs | What it does |
| --- | --- | --- |
| `hub/` | fawkes, one container, port 8700 | Receives hook events, tracks session state, serves the waiting page and an event stream |
| `hooks/` | fyre, pyra, feng | Adds command hooks to the user's Claude Code settings that report to the hub; `bridge-session` gives a session its `project/role` label |
| `shell/` | agent-shell on fyre | Notes and patch for the tray badge and notification; the same change is the `bridge-phase0` branch of `joevaughan/agent-core` |
| `deploy/fawkes/bridge.yml` | `joevaughan/portainer-stacks` | Compose file for Arcane |

## Roll-out, split by machine

Each runbook is self-contained and says exactly which system and file every
step touches, so it can be handed to the session that lives on that machine.

| Order | Runbook | Machine | What it does |
| --- | --- | --- | --- |
| 1 | `docs/RUNBOOK-fawkes.md` | fawkes + Arcane | Brings the hub up and verifies it |
| 2 | `docs/RUNBOOK-fyre.md` | fyre | Part A: agent-shell badge. Part B: hooks for sessions on fyre |
| 2 | `docs/RUNBOOK-pyra-feng.md` | pyra, feng | Hooks and the `bridge-session` helper for tmux sessions |

The fawkes runbook comes first only so that the checks in the others pass;
installing hooks or the badge before the hub is up harms nothing.

The intake token is generated on fawkes and kept in
`/home/joev/sites/bridge/token` there. The other runbooks need its value.

## Known limits of Phase 0

- **It reports; it does not answer.** Prompts are still answered in the
  terminal or through Remote Control. Answering from the Bridge is Phase 2.
- **A card lingers while an approved tool runs.** Claude Code fires no hook
  when a permission is granted, so the card clears when the tool completes.
- **Each hook costs about 160 ms** (measured on fyre), mostly Python
  starting. The hooks are command hooks because Claude Code blocks HTTP hooks
  to LAN addresses.
- **If fawkes is powered off** each hook waits for its timeout (1 s on tool
  events, 2 s otherwise) and then carries on. `uninstall` removes the hooks.
- **The page and read API are open on the LAN.** Set `BRIDGE_READ_TOKEN` on
  the hub to require a token. Authentik sign-in arrives in Phase 4.
- **The intake token is stored in clear text** in each host's
  `~/.bridge-token` (the settings file holds only its path).

## What has and has not been tested

Tested in the build workspace: hub unit and integration tests (61), installer
and hook-script tests (53), `bridge-session` against a real tmux (19 checks), the agent-shell
bridge module (18 tests), the installer's generated hook config replayed
against a running hub, the shell module following the running hub's event
stream, and the page rendered at 1440 px and 400 px.

Tested on fyre (2026-12-16): real Claude Code sessions firing the command
hooks into the live hub, and `install.ps1` under PowerShell 7.

Tested on fawkes (2026-12-16): the CI-built image deployed through Arcane,
the runbook checks, a redeploy that kept existing sessions, and `BridgePing`
updating `/api/hosts`.

Tested on pyra and feng (2026-12-16): real Claude Code sessions, with
`bridge-session` labels, reporting to the live hub.

Not tested: the Docker image build outside CI;
Windows PowerShell 5.1; Electron's tray, overlay and notifications on Windows.
