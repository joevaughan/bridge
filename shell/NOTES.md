# agent-shell: Bridge Phase 0 notes

Branch `bridge-phase0` of `joevaughan/agent-core`, one commit (`b35af8d`) on top of `main` (`0eea6e4`). Pushed to GitHub; no pull request yet.
`agent-shell-bridge.patch` is `git diff --binary main...bridge-phase0`. I applied it to a fresh clone of `main`, the PNG/ICO bytes came out identical, and the tests pass there.

## What changed, file by file

| File | Change |
| --- | --- |
| `agent-shell/bridge.js` (new) | Has no `require('electron')`. It contains: an SSE client over `http`/`https`; a push parser that handles frames split across chunks, `:` heartbeats and CRLF/LF/CR line endings; reconnect forever with exponential backoff (1 s doubling to a 30 s cap, ±20 % jitter, reset after a state event parses); a 60 s no-data timeout that also covers a connect that hangs; the pure `reduce(prev, state)`; and string helpers (`tooltipSuffix`, `menuItem`, `notificationTitle/Body`, `summaryTitle/Body`, `hubPageUrl`). The API is `start({ url, token, onState, onStatus, log, timing }) -> { stop() }`. |
| `agent-shell/main.js` | `Notification` is added to the electron import, and `require('./bridge')`. `trayIconPath(name = 'icon')` and `trayImage(name)` take an optional variant name, and the default behaviour is unchanged. `buildTrayMenu` adds `...bridgeMenuItems()` at the top, which is empty when the Bridge is off. A new "the Bridge" block after `createTray` holds `bridgeConfig`, `bridgeLog` (writes `[bridge]` lines to `supervisor.log`), `openBridgePage`, `bridgeMenuItems`, `applyBridgeView`, `bridgeNotify` and `startBridge`. `startBridge()` is called after the control channel starts and before the pieces start, so after the tray exists. `before-quit` stops the client. |
| `agent-shell/build/make-icon.py` | `draw(size, badge=False)` gets an amber `#FBBF24` dot on a dark halo in the lower right. New `draw_dot(32)` draws the taskbar overlay. The downsampling code moved into `downsample()` without any change in behaviour, so `icon.png` and `icon.ico` come out the same as before. The script also writes `icon.badge.png` (512), `icon.badge.ico` (16–64) and `icon.overlay.png` (32). |
| `agent-shell/build/icon.badge.{png,ico}`, `icon.overlay.png` | These are new and committed. |
| `agent-shell/test/bridge.test.js` (new) | 18 `node:test` cases, run against an in-process fake hub. |
| `agent-shell/package.json` | Adds `"test": "node --test \"test/*.test.js\""`. There was no `test` script before. No other script changed. |
| `agent-shell/README.md` | New "Bridge" section: what it does, the profile key, that it needs the hub, that a change needs a restart, and that the installed app needs a rebuild and reinstall. |
| `agent-shell/BUILD.md` | One line: `npm run icon` now also writes the badge variants. |
| `agent-shell/profiles/work.example.json` | Adds `bridge` (disabled) and `_bridge_note`. |

`profile.js` is untouched. Unknown keys already pass straight through `loadProfile`, and `saveProfile` merges at the top level, so a settings save keeps `bridge`. `profiles/sara.json` and `profiles/active` are not touched.

## Design decisions

- **Counts are computed from `sessions`, excluding `stale: true`.** The hub's numbers are used only if a payload has no `sessions` array. This means the badge and the notifications always agree on what "blocking" means.
- **Notification rules (in the reducer).**
  - A session that newly enters `needs_permission` or `needs_input` gets one notification.
  - Moving from `needs_permission` to `needs_input` counts as the same wait and does not notify again.
  - A session that leaves blocking and then blocks again notifies again.
  - The very first state (`prev == null`) gives one summary, e.g. "3 sessions are waiting on you", with up to three names in the body. With nothing blocking there is no summary.
  - The snapshot is kept across reconnects. After a hub outage, sessions that started blocking during the outage notify one by one; this is not a second summary.
- **The state callback runs before the status change**, so the tray never shows a momentary "all clear" between "connecting" and the real counts.
- **An unreachable hub clears the badge, overlay and dock count**, because the last count can no longer be trusted. The tooltip and menu say "unreachable" instead.
- **Logging happens once per status change** ("connected to …" or "unreachable (reason); retrying quietly"). One malformed frame is logged once. Handlers that throw are caught and logged.
- **Menu.** "Bridge: N waiting…" opens the page. I also made "Bridge: N finished…" (yourTurn > 0, nothing blocking) clickable; this goes slightly beyond the spec. "all clear", "unreachable" and "connecting…" are disabled.
- **Tooltip while nothing is blocking but sessions have finished** reads `Sara — nothing blocking (2 finished)`, rather than "all clear".
- **Badge by platform.**
  - Windows: `win.setOverlayIcon`, refreshed on every update while blocking so the description carries the current count, and cleared on the falling edge.
  - macOS: `app.dock.setBadge`, guarded on `app.dock`.
  - Linux: `app.setBadgeCount`. It is not used on Windows, where it does nothing.
- **AppUserModelID.** On Windows, a packaged build calls `app.setAppUserModelId(build.appId)` when the Bridge starts, because toasts need an AUMID that matches a Start-menu shortcut. This is not done when running unpackaged. See the open questions.
- **Restart required.** The `bridge` key is read once at launch, and the README says so. `close_to_tray` can be read live because it is a single boolean. A network client is not worth rebuilding in place.
- **Packaging glob.** The files are named `icon.badge.*` and `icon.overlay.*`, and `build/icon.*` matches all three because `*` spans the dots and there is no `/`. `icon-badge.png` would not match. `bridge.js` is covered by `*.js`. `test/` is deliberately not covered, because `*.js` does not cross a `/`. The paths resolve from `__dirname` exactly the way `trayIconPath` does. `require('./package.json')` works inside asar because electron-builder always packs `package.json`.
- **PNGs.** Pillow 13 is importable here, but I did not use it: `make-icon.py` stays stdlib-only, writing zlib + struct by hand as before. Pillow was used only to check sizes and pixel colours and to view a preview.

## Verified here

- `node --test 'agent-shell/test/*.test.js'` (from the repo root): 18 pass, 0 fail, about 1.3 s. I ran it 8 times in a row with no flakes. `npm test` from `agent-shell` runs the same thing. Note that `node --test agent-shell/test/` (a bare directory) fails on Node 22 with MODULE_NOT_FOUND, which is why the command uses a glob.
- `node --check` passes for `main.js`, `bridge.js` and `test/bridge.test.js`. `py_compile` passes for `make-icon.py`. `work.example.json` parses.
- I loaded `main.js` against a **fake `electron` module** in a throwaway harness that is not committed. Results:
  - With the Bridge off (no key, `enabled: false`, or no url) there were 0 Electron calls.
  - With it on, against a fake hub, the tooltip, image swap, menu labels, overlay set and clear, AUMID, the first-connect summary, one notification for a newly blocking session, notification click (shows the window and opens the page) and the switch to "unreachable" all happened in the right order on win32, darwin and linux code paths.

## Not verified (needs real Electron on a real desktop)

- **Tray rendering.** I don't know how `icon.badge.ico` looks in the Windows tray at 100/125/150 % DPI, whether `tray.setImage` with an .ico swaps cleanly, or how the 22 pt resize of `icon.badge.png` looks in the macOS menu bar.
- **Overlay icon.** That `setOverlayIcon` shows the 32 px dot legibly on the taskbar button, and clears with `(null, '')`.
- **Notifications.**
  - That Windows toasts appear at all from the packaged NSIS install with the AUMID set.
  - That the click handler fires from the toast and from Action Center.
  - That focus assist or "Do not disturb" behaves sensibly.
  - That macOS asks for notification permission and shows the toasts.
  - The portable `.exe` has no Start-menu shortcut, so toasts will probably **not** appear there.
- **Packaging.** I did not run `npm run dist` (no `npm install` here). That the three files end up inside `app.asar` is reasoned from the glob, not observed. It relies on the same mechanism that already ships `build/icon.ico`.
- **Dock badge** on macOS and `setBadgeCount` on Linux, which only works under Unity-style launchers.
- **Behaviour against the real hub**, including proxies and Windows Defender Firewall prompting for outbound traffic (it shouldn't, since the connection is outbound).

## Manual test checklist (Windows, fyre)

1. In `agent-core\agent-shell`: run `npm test`. Expect 18 passing tests.
2. In `agent-core\agent-shell`: run `npm run icon`, then `npm run dist`, then install `dist\Agent Shell Setup *.exe`.
3. Check the files are packed. In `%LOCALAPPDATA%\Programs\Agent Shell\resources`, run `npx asar list app.asar | findstr icon`. Expect `\build\icon.badge.ico`, `\build\icon.badge.png` and `\build\icon.overlay.png`.
4. **Off by default.** Leave `profiles\sara.json` without a `bridge` key and start the shell. The tray tooltip should be just `Sara`, the menu should be `Show Sara` / `Quit Sara`, and there should be no `[bridge]` lines in `agent-shell\runtime\logs\supervisor.log`.
5. Add the key. In `agent-core\agent-shell\profiles\sara.json`, add at the top level: `"bridge": { "url": "http://fawkes.8ty20.net:8700", "enabled": true, "token": null }`. Quit the shell from the tray and start it again.
6. With the hub up and nothing waiting:
   - Tooltip reads `Sara — all clear`.
   - First menu item is a greyed `Bridge: all clear`.
   - Log has `[bridge] connected to …`.
7. **Already waiting at launch.** Leave two sessions at a permission prompt, then restart the shell.
   - Expect exactly one toast: "2 sessions are waiting on you".
   - The tray icon has an amber dot.
   - The taskbar button has an amber overlay.
   - Tooltip reads `Sara — 2 waiting on you`.
8. **Newly blocking.** In a working session, trigger a permission prompt (for example a Bash command that isn't allowlisted).
   - Within about 6 s, expect one toast titled `<project> · <role> (<host>) needs you`, with the command as the body.
   - No second toast while it keeps waiting.
9. **Clicking.**
   - Click the toast: the shell window comes forward and the hub page opens in the browser.
   - Click `Bridge: N waiting…` in the tray menu: the page opens.
10. **Clearing.** Answer every prompt. The amber dot and overlay disappear and the tooltip goes back to all clear or "nothing blocking (N finished)".
11. **Re-block.** Make the same session ask again. Expect a new toast.
12. **Hub outage.**
    - Stop the hub stack in Arcane. Within about 60 s at most (immediately if the TCP connection drops), the tooltip reads `Sara — Bridge unreachable`, the menu shows a greyed `Bridge: unreachable`, the badge is cleared, and the log has one `unreachable` line, not one per retry.
    - The Chat tab and the other tabs are unaffected.
    - Start the hub again. Within about 30 s the shell reconnects by itself and logs `connected`.
13. **Close to tray.** With `ui.close_to_tray` true, hide the window and trigger a prompt. Clicking the toast should restore the window.
14. **Clean quit.** Quit from the tray. Nothing should be left running; check Task Manager for no `Agent Shell` processes.
15. (Optional) Test the portable `.exe` separately. The expectation is a tray badge but probably no toasts (see Not verified).

## Open questions

1. **Committed images vs the gitignore convention.** `build/icon.png` and `icon.ico` are gitignored and regenerated by `npm run icon`. I committed the badge files because the brief asked for it; `.gitignore` does not cover them. Should they be ignored too, for consistency? In either case the tray only exists if `icon.ico` has been generated.
2. **AUMID.** Setting it on Windows for packaged builds is standard Electron advice, but it is new behaviour for this app. Please confirm on fyre that taskbar pinning and grouping are unchanged.
3. **Read token on the page.** If the hub sets `BRIDGE_READ_TOKEN`, the menu and notification open `<url>/` without `?token=`, so the browser needs the cookie already set. Should the shell append the token? I did not, because that would put the token in browser history.
4. **No live reload.** Changing `bridge` needs a restart, which is acceptable per the brief and documented in the README.
