# Runbook: turning on sign-in (Phase 1.2)

Sign-in is **off until step 5**. Steps 1 to 4 prepare everything and can be done
in any session; each leaves the Bridge working as before. Do them in order.

Every step says which system it happens on.

**A setting only takes effect in a new container.** Two things that look like
they apply a change, and do not:

- **Syncing** the `bridge` git sync in Arcane only refreshes the stack file.
- **Redeploy** can leave the old container running when Arcane sees nothing to
  change.

After every "redeploy" below, look at the container on the project page: its
"Up" time must have restarted from zero. If it has not, use **Down**, then
**Up**. And after a sync, check the project's environment variables are still
all there before redeploying.

Before you start: `joevaughan/bridge` PR for increment 1.2 and the matching
`joevaughan/portainer-stacks` PR are merged. Then, in Arcane
(`https://arcane.8ty20.net`, environment **fawkes**): run the `bridge` git sync
once so the new stack file is pulled (it does not sync by itself), and
redeploy project **bridge** so the container is recreated from it on today's image.

---

## 1. Give the Bridge an HTTPS address (DNS, then Nginx Proxy Manager on ember)

1. **DNS (AD DNS on ad1).** Add `bridge.8ty20.net` pointing at ember, the same
   way `homepage.8ty20.net` is defined. From a shell on **fawkes**:

   ```
   samba-tool dns query ad1 8ty20.net homepage ALL -U administrator   # see how homepage is defined
   samba-tool dns add   ad1 8ty20.net bridge CNAME ember.8ty20.net -U administrator
   ```

   (If `homepage` is an A record, add an A record with ember's address instead.)

2. **Proxy host (Nginx Proxy Manager UI on ember).**
   - **Where:** NPM admin UI → **Hosts → Proxy Hosts → Add Proxy Host**.
   - **Details** tab: Domain Names `bridge.8ty20.net`; Scheme `http`;
     Forward Hostname `fawkes.8ty20.net`; Forward Port `8700`;
     **Block Common Exploits** on; **Websockets Support** on (not needed yet;
     the terminals in a later increment use it).
     Access List: the same internal-only list `arcane.8ty20.net` uses.
   - **SSL** tab: the `8ty20.net` Let's Encrypt certificate; **Force SSL** on;
     **HTTP/2 Support** on. Leave HSTS off here; the hub sends that header itself.
   - **Advanced** tab: leave empty. The hub already tells nginx not to buffer
     its event stream and sends a heartbeat every 20 seconds.

3. **Firewall (UniFi, ragefire).** ember (DMZ) must reach `fawkes:8700` (LAN),
   as it already does for `fawkes:1337` (Homepage). Copy that rule for port 8700.

4. **Check (browser on the LAN).** `https://bridge.8ty20.net/` shows the map,
   and the "live" dot in the header stays green for more than a minute.
   Sign-in is still off at this point.

## 2. Create the application in Authentik (Authentik admin UI)

- **Where:** `https://authentik.8ty20.net/if/admin/` → **Applications →
  Applications → Create with Provider**.
- **Application:** Name `The Bridge`; Slug `bridge`.
- **Provider type:** OAuth2/OpenID Connect.
- **Provider settings:**

  | Field | Value |
  | --- | --- |
  | Authorization flow | your usual explicit or implicit consent flow |
  | Client type | Confidential |
  | Redirect URIs | **Strict** `https://bridge.8ty20.net/auth/callback` |
  | Signing Key | `authentik Self-signed Certificate` (any key; it must not be empty, or tokens are signed with the client secret and the hub refuses them) |
  | Encryption Key | leave empty |
  | Scopes (Advanced protocol settings) | `openid`, `profile`, `email` (the defaults) |
  | Subject mode | leave the default |
  | Issuer mode | "Each provider has a different issuer" (the default) |

  Do not leave Redirect URIs empty: Authentik would then save whichever URL is
  used first.
- **Bindings:** bind the application to your own user (or a group you are in),
  so nobody else can even complete the Authentik side. The hub keeps its own
  allow-list as well (step 5).
- Copy the **Client ID** and **Client Secret**.
- **Check (browser):**
  `https://authentik.8ty20.net/application/o/bridge/.well-known/openid-configuration`
  returns JSON whose `issuer` is `https://authentik.8ty20.net/application/o/bridge/`.

## 3. Give every host its own token (shell on fawkes, then Arcane)

1. **Make the tokens (shell on fawkes).**

   ```
   cd /home/joev/sites/bridge
   (umask 077; for h in fyre pyra feng fawkes; do printf '%s' "$(openssl rand -hex 32)" > token-$h; done)
   printf 'fyre=%s,pyra=%s,feng=%s,fawkes=%s\n' "$(cat token-fyre)" "$(cat token-pyra)" "$(cat token-feng)" "$(cat token-fawkes)"
   ```

   The last line prints the value for the next step. Treat it as a secret.

2. **Tell the hub (Arcane UI).**
   - **Where:** `https://arcane.8ty20.net`, environment **fawkes**, project
     **bridge**, the project's environment variables. Add:

     | Variable | Value |
     | --- | --- |
     | `BRIDGE_HOST_TOKENS` | the line printed above |

     Leave `BRIDGE_TOKEN` as it is for now. Redeploy the project.

## 4. Move each host to its own token (each host in turn)

The hooks read the token file on every event, so replacing the file is enough;
nothing needs reinstalling and running sessions pick it up.

- **pyra and feng (shell on that host):**

  ```
  (umask 077; ssh fawkes.8ty20.net "cat /home/joev/sites/bridge/token-$(hostname -s)" > ~/.bridge-token)
  ```

  (If `hostname -s` does not print `pyra` / `feng`, type the name instead.)

- **fawkes (shell on fawkes):**

  ```
  (umask 077; cp /home/joev/sites/bridge/token-fawkes ~/.bridge-token)
  ```

- **fyre, hooks (PowerShell on fyre):**

  ```
  ssh joev@fawkes.8ty20.net cat /home/joev/sites/bridge/token-fyre | Set-Content -NoNewline $HOME\.bridge-token
  ```

- **fyre, agent-shell (file on fyre).**
  - **Where:** `C:\Users\joev.8TY20\my-agent\agent-shell\profiles\sara.json`, the `"bridge"`
    object. Set `"token"` to the contents of `$HOME\.bridge-token`
    (it is `null` today):

    ```
    "bridge": { "url": "http://fawkes.8ty20.net:8700", "enabled": true, "token": "<fyre's token>" }
    ```

  - Quit and relaunch agent-shell (the setting is read once at launch).

- **Check (browser):** `https://bridge.8ty20.net/api/hosts` shows
  `"token":"own"` for each host once that host has sent an event (start or
  prompt any session there). A host still showing `"shared"` has not been
  switched.

## 5. Turn sign-in on (Arcane UI)

- **Where:** `https://arcane.8ty20.net`, environment **fawkes**, project
  **bridge**, the project's environment variables. Add:

  | Variable | Value |
  | --- | --- |
  | `PUBLIC_URL` | `https://bridge.8ty20.net` |
  | `OIDC_ISSUER` | `https://authentik.8ty20.net/application/o/bridge/` |
  | `OIDC_CLIENT_ID` | from step 2 |
  | `OIDC_CLIENT_SECRET` | from step 2 |
  | `OIDC_ALLOWED_USERS` | your Authentik username, e.g. `joev` |

  Redeploy the project.

  Use the username, not the email address: the hub accepts an email only when
  Authentik marks it verified, which recent Authentik versions do not do by default.

- **Check:**
  1. `https://bridge.8ty20.net/` sends you to Authentik and back, and your
     name appears at the top right of the map.
  2. A private window on `https://bridge.8ty20.net/api/sessions` shows
     `{"error":"unauthorized",…}`.
  3. `http://fawkes.8ty20.net:8700/` redirects to `https://bridge.8ty20.net/`.
  4. The agent-shell tray tooltip on fyre still shows the waiting count
     (not "Bridge unreachable").
  5. Start a session on any host: it appears on the map.

## 6. Retire the shared token (Arcane UI)

When `https://bridge.8ty20.net/api/hosts` shows `"token":"own"` for all four hosts:

- **Where:** Arcane, project **bridge**, environment variables: delete
  `BRIDGE_TOKEN`. Redeploy.
- **Shell on fawkes:** `rm /home/joev/sites/bridge/token` (the old shared token).

---

## If something is wrong

| Symptom | Cause and fix |
| --- | --- |
| Every page says `503` with a reason naming a variable | Sign-in is on but that variable is missing or malformed in Arcane (step 5). Hooks keep working meanwhile. |
| Authentik shows "Redirect URI Error" | The provider's Redirect URI is not exactly `https://bridge.8ty20.net/auth/callback` (step 2), or `PUBLIC_URL` differs from the address in the browser. |
| Back from Authentik to a page saying the account is not allowed | Your username is not in `OIDC_ALLOWED_USERS`. The hub log line for the refusal names the username it saw. |
| Back from Authentik to a "sign-in failed, try again" page every time; the hub log says `sign-in: callback refused: …` | Most often the provider has no Signing Key (step 2), so Authentik signs with the client secret and the hub refuses the token. Otherwise the log line gives the reason. |
| `/auth/login` answers `503` saying the provider has not been reached | The `bridge` container cannot reach `authentik.8ty20.net` (DNS or firewall from fawkes). The hub retries by itself. |
| Map loads, "live" dot goes grey every minute | The proxy is buffering or timing out the event stream; check the NPM proxy host has nothing in **Advanced** that turns buffering on. |
| A host's sessions stop appearing; its `post.log` shows HTTP 401 or 403 | 401: the token file does not match `BRIDGE_HOST_TOKENS`. 403: the token belongs to a different host name than the `--host` the hooks were installed with. Repeat step 4 for that host. |
| agent-shell tray says "Bridge unreachable" after step 5 | `agent-shell\profiles\sara.json` has no token, or agent-shell was not relaunched (step 4). |

## Good to know

- **Sign out** ends the Bridge session and then hands you to Authentik's own
  sign-out. Authentik may keep you on its page rather than returning you to the
  Bridge; that is expected.
- **Signing in again** after that goes through Authentik as usual. If you only
  close the tab, you stay signed in for up to 30 days.
- **The hub log** (Arcane, project **bridge**, container logs) has one line per
  sign-in, sign-out and refusal, with the username and never a secret.

## Rolling back

- **Sign-in off:** Arcane, project **bridge**, environment variables: delete
  `OIDC_ISSUER` (leave the rest), redeploy. The hub is then open on the LAN
  exactly as before step 5. Host tokens keep working either way.
- **Locked out with no working Authentik:** the same; sign-in depends on
  Authentik, turning it off does not.
