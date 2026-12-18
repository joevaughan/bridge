# Runbook: turning the controller on (4.1)

Each step says where it happens. Nothing here is needed for the rest of the
Bridge to keep working: until step 2 the controller is off and nothing of it
shows. The contract is `docs/PHASE4.md`.

Order: merge and deploy the hub (step 1), give it the controller's token
(step 2), put the token and the tools on fyre (step 3), reinstall the tools
on the other hosts (step 4). The agent-shell side (chat from the Bridge,
speaking up) is separate work by the fyre session
(`docs/HANDOFF-4.1-fyre.md`); steps 1 to 4 do not wait for it.

## 1. Merge and deploy (GitHub, then Arcane)

1. **GitHub, `joevaughan/portainer-stacks`, Pull requests:** merge the pull
   request "fawkes/bridge: pass the controller settings through".
2. **GitHub, `joevaughan/bridge`, Pull requests:** merge the hub and screen
   pull request for 4.1, then the tools pull request for 4.1.
3. **GitHub, `joevaughan/bridge`, Actions:** wait for `hub image` on `main`
   to go green.
4. **Arcane (`https://arcane.8ty20.net`), environment fawkes, project
   bridge:** sync the git sync (so the stack file has the new variables),
   then redeploy. The Bridge looks exactly as before: the controller is
   still off.

## 2. Give the hub the controller's token (shell on fawkes, then Arcane)

1. **Shell on fawkes:**

   ```
   cd /home/joev/sites/bridge
   (umask 077; printf '%s' "$(openssl rand -hex 32)" > token-controller)
   cat token-controller
   ```

   The last line prints the token. Treat it as a secret. It must not be the
   same as any host's token (a fresh one never is).

2. **Arcane, environment fawkes, project bridge, environment variables.**
   Add:

   | Variable | Value |
   | --- | --- |
   | `BRIDGE_CONTROLLER_TOKEN` | the token printed above |
   | `BRIDGE_CONTROLLER_HOST` | `fyre` |

   Redeploy the project.

3. **Check (browser, `https://bridge.8ty20.net`):** a **Controller** chip
   appears in the top bar and reads **away**. If it does not appear:
   Arcane, project bridge, container logs, look for a line starting
   `config: controller off:`; it says which variable is wrong.

## 3. The token and the tools on fyre (PowerShell on fyre)

1. **The token file.** In PowerShell on fyre, paste the token when asked
   (it is not echoed and not kept in history):

   ```powershell
   $t = Read-Host -AsSecureString "Controller token"
   [IO.File]::WriteAllText("$HOME\.bridge-controller-token", [Net.NetworkCredential]::new('', $t).Password)
   ```

2. **The tools, for the agent's folder only.** In the `hooks` folder of
   your bridge clone on fyre (`E:\src\joev\bridge\hooks`), after `git pull`
   on `main`:

   ```powershell
   .\install.ps1 controller install -Dir C:\Users\joev.8TY20\my-agent -Allow all --host fyre --url https://bridge.8ty20.net --token-file $HOME\.bridge-controller-token
   .\install.ps1 controller status
   ```

   `-Allow` says which of the tools the agent may use without Claude Code
   asking first (by voice the question is asked aloud, and it shows on the
   Bridge as a permission card):

   | `-Allow` | Runs without asking | Asks each time |
   | --- | --- | --- |
   | `all` | everything: reading, starting sessions, prompting, interrupting, answering | nothing |
   | `reads` (the default) | reading the Bridge | starting, prompting, interrupting, answering |
   | `none` | nothing | everything |

   `all` is what was decided for 4.1 (18 December 2026). It is written to
   `C:\Users\joev.8TY20\my-agent\.claude\settings.local.json` and affects
   no other folder. Run the install line again with another value to
   change it.

   `status` should say the token file is readable, the hub answers, the
   tools are registered for `C:\Users\joev.8TY20\my-agent` and for no other
   folder, and which tools run without asking.

3. **Restart the agent's Chat session** in agent-shell: type `/exit` in
   the Chat tab, then press Enter in the ended tab to start it again (so
   Claude Code loads the new tools and settings). Restart the Voice piece
   too if it is running.

4. **Check.** In the Chat tab, ask: "What needs me on the Bridge?" It
   should answer from `bridge_status`. On the Bridge, the Controller chip
   now reads **ready** and the agent's own card carries a **Controller**
   mark.

## 4. Reinstall the tools on every host (each host)

The `ask` tool changed so that an agent is told when an answer came from the
controller and not from you. Until a host is reinstalled, its agents see
such an answer labelled as yours.

- **pyra, feng, fawkes** (shell, in `~/src/bridge/hooks`, after `git pull`),
  with the host's own name:

  ```
  ./install.sh install --host <host> --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --tools on --decide-url https://bridge.8ty20.net
  ```

- **fyre** (PowerShell, in `E:\src\joev\bridge\hooks`):

  ```powershell
  .\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token -Tools on -DecideUrl https://bridge.8ty20.net
  ```

## Stopping it

- **For now:** the Pause switch in the Controller panel on the Bridge. The
  controller can still read and you can still talk to it; it cannot start,
  prompt, interrupt or answer.
- **Altogether:** Arcane, project bridge, environment variables: empty
  `BRIDGE_CONTROLLER_TOKEN`, redeploy. On fyre:
  `.\install.ps1 controller uninstall` in `E:\src\joev\bridge\hooks`.

## If something is wrong

| What you see | Cause and fix |
| --- | --- |
| No Controller chip | The hub has no valid controller settings. Container log line `config: controller off: …` names the fault (step 2). |
| Chip stays **away** | The agent's session has not said hello: the tools are not registered for the agent's folder, the Chat session was not restarted, or the token file does not match (`controller status`, step 3). |
| The agent says the controller is switched off on the hub | Step 2 not done, or the hub was not redeployed. |
| The agent says its token was not accepted | The token file on fyre and `BRIDGE_CONTROLLER_TOKEN` differ. Repeat step 3.1 with the token from step 2.1. |
| Chat panel says the Bridge can't type into the controller's session yet | The agent-shell side is not installed yet (`docs/HANDOFF-4.1-fyre.md`). The tools still work by voice and in the Chat tab. |
| Other sessions on fyre have the Bridge's controller tools | They were registered at user scope by hand. `claude mcp remove --scope user bridge-control`, then step 3.2 again. |
