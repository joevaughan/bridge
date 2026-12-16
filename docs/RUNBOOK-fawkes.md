# Runbook: fawkes (the hub)

Everything in this file happens on **fawkes**, in **Arcane**, or in a browser.
Nothing here touches fyre, pyra or feng. When it is done, the hub is running
and showing "All clear"; the other runbooks then point machines at it.

Already in place before you start (done from the build workspace):

- GitHub repo `joevaughan/bridge` holds the code. Its workflow
  `.github/workflows/hub-image.yml` publishes
  `ghcr.io/joevaughan/bridge-hub:latest` on every push to `main` that touches `hub/`.
- GitHub repo `joevaughan/portainer-stacks` holds the stack file at
  `fawkes/bridge.yml`.

## 1. Confirm the image exists (GitHub, in a browser)

- **Where:** `https://github.com/joevaughan/bridge/actions`
- Expect a green run named **hub image**. If it is red, open it: the failing
  step is either *Test* (a code problem) or the push to ghcr.io (permissions).
- **Where:** `https://github.com/joevaughan?tab=packages` — expect a package
  named `bridge-hub`. It is private by default.

## 2. Prepare the data folder and the token (shell on fawkes)

```sh
mkdir -p /home/joev/sites/bridge/data
id -u joev; id -g joev                      # note both numbers
umask 077
openssl rand -hex 24 > /home/joev/sites/bridge/token
cat /home/joev/sites/bridge/token           # the intake token
```

The token is needed again in step 3 here, and in the fyre and pyra/feng
runbooks. `/home/joev/sites/bridge/token` on fawkes is the one place it is kept.

## 3. Create the project (Arcane UI)

- **Where:** `https://arcane.8ty20.net`, environment **fawkes**.
- Add a GitOps sync configured like the existing **glances** sync:

  | Setting | Value |
  | --- | --- |
  | Repository | Github Stacks (`joevaughan/portainer-stacks`) |
  | Branch | `main` |
  | Compose path | `fawkes/bridge.yml` |
  | Project name | `bridge` |
  | Mode | deploy |
  | Auto-sync | on |

  If Auto-sync is off (it is on fawkes today), a change to `fawkes/bridge.yml`
  reaches Arcane only when you run the sync by hand, and reaches the container
  only when the project is then redeployed.

- **Where:** the `bridge` project's environment variables in Arcane. Set:

  | Variable | Value |
  | --- | --- |
  | `BRIDGE_TOKEN` | contents of `/home/joev/sites/bridge/token` |
  | `BRIDGE_UID` | first number from step 2 (omit if 1000) |
  | `BRIDGE_GID` | second number from step 2 (omit if 1000) |

- Deploy the project. Arcane pulls `ghcr.io/joevaughan/bridge-hub:latest`
  with its stored ghcr.io credential.

## 4. Verify (shell on fawkes)

```sh
curl -s http://localhost:8700/healthz                       # {"ok":true}
T=$(cat /home/joev/sites/bridge/token)

# intake accepts the token and answers with an EMPTY body
curl -s -o /dev/null -w '%{http_code} %{size_download}\n' -X POST http://localhost:8700/hooks/claude \
  -H "Authorization: Bearer $T" -H 'X-Bridge-Host: fawkes' -H 'X-Bridge-Label: bridge/smoke-test' \
  -H 'Content-Type: application/json' \
  -d '{"session_id":"smoke-1","cwd":"/tmp","hook_event_name":"Stop","last_assistant_message":"Smoke test from the fawkes runbook."}'
# expect: 200 0

# a wrong token is refused
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:8700/hooks/claude \
  -H 'Authorization: Bearer wrong' -H 'X-Bridge-Host: fawkes' -d '{}'
# expect: 401

curl -s http://localhost:8700/api/waiting                   # yourTurn is 1: the smoke-test card

# the end-to-end ping that `bridge_hooks.py status` sends: no session, updates hosts
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:8700/hooks/claude \
  -H "Authorization: Bearer $T" -H 'X-Bridge-Host: fawkes' -H 'Content-Type: application/json' \
  -d '{"hook_event_name":"BridgePing"}'
# expect: 200
curl -s http://localhost:8700/api/hosts                     # lists fawkes, last_kind "ping"

# end the smoke-test session so the page is clean
curl -s -o /dev/null -X POST http://localhost:8700/hooks/claude \
  -H "Authorization: Bearer $T" -H 'X-Bridge-Host: fawkes' -H 'Content-Type: application/json' \
  -d '{"session_id":"smoke-1","cwd":"/tmp","hook_event_name":"SessionEnd","reason":"other"}'
ls -l /home/joev/sites/bridge/data                          # bridge.db exists, owned by joev
```

Then, from any machine on the LAN, open `http://fawkes.8ty20.net:8700/`.
Expect the Bridge page with "All clear. Nothing is waiting on you." (the
smoke-test session shows under *Recently ended* for 30 minutes).

## Phase 1.1: connect the project registry

Do this after `joevaughan/bridge` PR #2 and `joevaughan/portainer-stacks` PR #1 are merged.

1. **Create the token (browser, GitHub).**
   - **Where:** `https://github.com/settings/personal-access-tokens/new`
   - Token name `bridge-registry-read`; resource owner `joevaughan`;
     Repository access: **Only select repositories** → `joevaughan/bridge-registry`;
     Repository permissions: **Contents: Read-only** (Metadata is added by itself). Nothing else.
   - Copy the token; GitHub shows it once.

2. **Give it to the hub (Arcane UI).**
   - **Where:** `https://arcane.8ty20.net`, environment **fawkes**, project **bridge**,
     the project's environment variables (the same place `BRIDGE_TOKEN` is set). Add:

     | Variable | Value |
     | --- | --- |
     | `REGISTRY_REPO` | `joevaughan/bridge-registry` |
     | `REGISTRY_TOKEN` | the token from step 1 |

   - Redeploy the project.

3. **Verify (any browser on the LAN).**
   - `http://fawkes.8ty20.net:8700/api/registry` shows `"error": null` and ten projects.
   - `http://fawkes.8ty20.net:8700/` shows the map with a cluster per project;
     `http://fawkes.8ty20.net:8700/list/` is the Phase 0 page.

The hub re-reads the registry every five minutes, so a later edit to
`registry.yaml` in `joevaughan/bridge-registry` needs no redeploy. A bad edit
keeps the last good registry and shows the reason under `error`.

## If something is wrong

| Symptom | Cause and fix |
| --- | --- |
| Arcane cannot pull the image | The `bridge-hub` package is private and Arcane's ghcr.io token lacks `read:packages`, or the workflow has not run. Check step 1; then either widen the token or make the package public on its GitHub package settings page. |
| Container restarts; log says it cannot open `/data/bridge.db` | `/home/joev/sites/bridge/data` is not owned by the UID/GID the container runs as. Set `BRIDGE_UID` / `BRIDGE_GID` in the Arcane project to the numbers from step 2 and redeploy. |
| Compose error "set BRIDGE_TOKEN in the Arcane project environment" | The variable is missing from the project environment (step 3). |
| Port 8700 already in use | Change the left-hand port in `fawkes/bridge.yml` in `joevaughan/portainer-stacks`, and use the same port in the `--url` of the other runbooks. |

## Updating later

A push to `main` in `joevaughan/bridge` that touches `hub/` publishes a new
`:latest`. Arcane's image-update check on fawkes then shows the `bridge`
project as having an update; redeploy it there. State survives in
`/home/joev/sites/bridge/data/bridge.db`.

Redeploy promptly after a hub change that the hooks depend on. Until the hub
is redeployed, `bridge_hooks.py status` on the other machines can report
`end-to-end: failed: HTTP 400 (… hub older than this script?)`: the running hub
predates `BridgePing`. Real hook events still get through. After a redeploy,
`curl -s http://localhost:8700/api/hosts` answering (not 404) confirms the
new hub is running.
