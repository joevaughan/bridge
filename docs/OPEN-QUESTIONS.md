
## hooks

0. **RESOLVED 2026-12-16: the hooks are command hooks.** Claude Code 2.1.348 refuses `http` hooks to private (LAN) addresses ("HTTP hook blocked: … resolves to 192.168.8.12 (private/link-local address)"). Items 1, 3, 4 and 5 below were about `http` hooks: `SessionStart` is registered again, the token lives in `~/.bridge-token` (the settings file holds its path), and the allowlist keys are no longer touched.
1. **(Superseded by 0.) RESOLVED by lead: SessionStart is no longer registered (Phase 0).** Original note: SessionStart does not support http hooks. The hooks reference ("Prompt-based hooks", https://code.claude.com/docs/en/hooks#prompt-based-hooks) says `SessionStart` supports only `command` and `mcp_tool` hooks (and `Setup` only `command`). Contract 2 and the lead's decision say http for every event, so `bridge_hooks.py` writes an http `SessionStart` handler, which Claude Code is expected not to run (it may also draw a Settings Warning; not verified). Consequence: the hub never sees `SessionStart` (no `ready`, no `model`/`title` from it; sessions appear on their first other event). Options: accept it, or add one `command` hook for `SessionStart` only (needs `python3 -c` urllib POST of stdin, with the same headers/timeout 2). Not done, because "no command hooks" was a fixed decision.
2. **Code Mode PreToolUse timeout.** https://code.claude.com/docs/en/code-mode#tool-call-ran-after-a-hook-failed says that for tool calls made from code (Code Mode), a `PreToolUse` hook that times out is refused even without `onFailure`. Elsewhere timeouts are non-blocking. If Code Mode is used, a powered-off fawkes could block `AskUserQuestion`/`ExitPlanMode` calls after 2 s. Not verified.
3. **UserPromptSubmit timeout wording.** The hooks reference says a `UserPromptSubmit` http hook "that reaches its timeout is canceled"; unclear whether that cancels only the hook or the prompt. Timeout is 2 s; not verified.
4. **Contract 2 vs token storage.** The Bearer token is a literal in settings.json (as specified); alternative would be `Authorization: Bearer $BRIDGE_TOKEN` with `allowedEnvVars`, but that needs the variable in every session environment. Left as specified.
5. `uninstall` leaves any `allowedHttpHookUrls` / `httpHookAllowedEnvVars` entries it (or the user) added; it cannot tell whose they are.

## phase 1.1 hub

1. **Creation with a non-`ready` first event.** A session first seen records one `started` transition, whose `to_status` is whatever the first event produced (`working`, `done`, even `ended`); no second `working`/`finished` row follows. Literal reading of "one transition each time a status changes, including its creation". Same for revival after `ended`: one `started` (`from_status` `ended`), not `started` plus `working`.
2. **Registry strictness.** `version` must be `1` (absent or other = rejected); `workspaces` and `projects` must be lists (may be empty); workspace ids follow the project id pattern and must be unique; `colour` is kept as written (case not normalised); a `paths` entry needs at least one folder name (`/` alone is rejected, it would capture every session); host comparison ignores case. The spec only lists some of this.
3. **Case rule for paths.** PHASE1 1.2 does not say whose path decides "compared case-insensitively". Implemented: case-insensitive when the registry entry or the session's `cwd` looks like a Windows path (drive letter or `\`).
4. **Label match is exact** (`project` part of the label equals the id, case-sensitive); a label with an empty project part (`/role`) never matches.
5. **`registry` SSE event also fires when only `error` changes** (a rejected edit, a fetch failure, recovery), with the same data `{"loaded_at":…}` (unchanged then). The UI should refetch `/api/registry` on every `registry` event. Not sent on connect.
6. **`/api/timeline` parameters.** `before=0` is accepted (empty result); a repeated parameter, an empty value, a sign, a decimal or an exponent is 400. Items are ordered by id, which is arrival order; with `BRIDGE_ALLOW_BACKDATE` ids can disagree with `ts` unless events are sent oldest first (the demo does).
7. **Registry load at start.** A file is read before the hub listens; GitHub is fetched in the background, so the first seconds after a start can show every session as unregistered (an SSE `registry` + `state` follows).
8. **Dockerfile** assumes `ui/package.json`, `ui/package-lock.json` and `ui/.npmrc` exist (the Node policy requires the last); it was not built (no Docker daemon here).
9. **Phase 0 page under `/list/`** needed no change: its files are referenced relatively and its API calls are root-relative. The old root URLs (`/app.js`, `/style.css`) now 404.

## phase 1.1 ui

1. **Map `role="img"` with focusable nodes.** Done as briefed, but ARIA treats an `img`'s children as presentational, so some screen readers may not announce the node links inside it. `role="group"` with the same `aria-label` would expose them. Which do we want?
2. **Registry colours close to amber or the ok-green.** A project coloured e.g. `#F59E0B` or `#34D399` would blur "amber = waiting on you" and "green = all clear". Should registry validation reject or warn on hues near those two?
3. **Stale sessions in the right column.** PHASE1.md lists three lanes; stale sessions (open, no events for 12 h) are shown last in **Working**, muted and labelled `stale`, so they can be dismissed. There is no **Recently ended** lane on this screen (still on `/list/`).
4. **`+n` on satellites** is read as the overflow beyond the three drawn satellites (4 subagents: three dots and `+1`); the card row still says `+4 agents`.
5. **Cluster hosts** are the hosts of the project's open sessions (`paths` are not in `/api/registry`); a project with none shows `quiet`.
6. **Unsorted always reserves the last slot**, so unregistered sessions appearing never moves a project; the cost is an empty cell at the bottom right when there are none.
7. **Node order inside a cluster is role then id** (as briefed), so a blocking node can sit on the far side of its cluster and its tether crosses the cluster. Giving waiting sessions the YOU-facing slots would read better but move nodes when status changes.
8. **400 px**: the columns stack (cards first) and the map is shown as a scaled overview whose labels are too small to read. Alternatives: hide it below ~700 px, or let it scroll sideways at full size.
9. **Timeline window.** The UI fetches `/api/timeline?limit=200` at start and after every reconnect. The rule "show `working` only after `asked`/`finished`" needs the item before it, which may be older than the fetched 200 on a very busy hub; it is then hidden.
10. **Hub serving.** The build emits `favicon` and fonts under `dist/assets/`; the hub needs `font/woff2` and `image/svg+xml` MIME types there. All font subsets ship (~350 KB); the browser downloads only the Latin ones by `unicode-range`.

## phase 1.2 ui

1. **Host token note source.** The screen reads `token` from the SSE `state` event's `hosts` when present, and also polls `GET /api/hosts` (at start, after each reconnect, every 60 s) and merges the `token` per host. If the hub puts `token` in the state event's `hosts`, the poll is redundant and can go.
2. **401 when sign-in is off.** Any 401 redirects to `/auth/login`, except once `/api/me` has said `auth: none` (or 404): then the Phase 1.1 "needs ?token=" banner stays. On an older hub with `BRIDGE_READ_TOKEN` where `/api/me` itself answers 401, the browser would go to `/auth/login` (a 404 there) and not come back. Should the hub answer 404 for unknown `/api/*` before the read-token check?
3. **Loop guard scope.** The "redirected just now" mark is one sessionStorage key shared by `/` and `/list/`, cleared when `/api/me` succeeds on `/`. Blocked state on `/list/` is a banner line with a "Try again" link to `/auth/login?return=/list/` (the contract's `return=/` is used on `/`).
4. **Sign out failures.** A 401 on `POST /auth/logout` goes to `/auth/signed-out`; any other refusal (e.g. 403 on an Origin mismatch) leaves the person on the page with the button reading "Failed, retry". The `redirect` value is followed only if it is a same-site path or an http(s) URL.
5. **Sign out styling.** A quiet underlined mono label, not a pill, so the header still fits on one line at 1280 px with the name beside it.
6. **`/api/me` with `auth: host`** is treated like `none` (nothing shown). The name falls back to `username`, then `email`, when `name` is empty.
7. **Mock hub** now serves `hub/public` at `/list/` (was a text stub) and fakes sign-in per browser with `?auth=off|signedin|signedout|nohold` (cookie `auth`).

## phase 1.2 hub

1. **Library: `openid-client` 6.9.1** (plus `oauth4webapi` 3.8.9 and `jose` 6.3.1). Its default does NOT check the ID token's signature when the token comes straight from the token endpoint; the hub turns that on (`enableNonRepudiationChecks`), as section 6 asks. A test fails if it is removed.
2. **Signing algorithm.** Not forced to RS256 (an EC key also works), but it must be an asymmetric key published in the JWKS. Authentik signs with the client secret (HS256) when the provider has no signing key; such tokens are refused. The runbook should say: select a signing key on the Authentik provider.
3. **JWKS rotation** is the library's: keys cached 5 min; a token naming an unknown key triggers a refetch only once the cached set is at least 60 s old. A sign-in within a minute of the previous JWKS fetch with a brand-new key fails once ("try again").
4. **Discovery** must return an `issuer` equal to `OIDC_ISSUER` exactly (trailing slash included). Until it succeeds, `/auth/login` and `/auth/callback` answer 503 (`Retry-After: 30`); retries 1, 2, 5, 10, 30, then every 60 s; each distinct failure logged once.
5. **Pending flows are held in memory** (the contract allows a server-side row): lost on restart (the person clicks "try again"), capped at 1000. A second sign-in started in another tab replaces the first tab's flow cookie, so the first gets the 400 page.
6. **An open event stream counts as use** for the 7-day idle limit (the minute check touches `last_seen_at`), so an always-open Bridge screen is not signed out after 7 days; the 30-day absolute limit still applies. `/api/me` `expires_at` is the absolute end.
7. **Invalid `BRIDGE_HOST_TOKENS`** (short token, duplicate host or token, bad pair): in sign-in mode the hub fails closed (it is one of the section 5 settings). With sign-in on or off, host tokens are then not accepted at all and intake takes only `BRIDGE_TOKEN`, or nothing if that is unset. Intake is never opened by a typo.
8. **Host tokens with sign-in mode off** still bind intake to their host. `/api/hosts` gains `token` only when sign-in mode is on or `BRIDGE_HOST_TOKENS` is set, so 1.1 output is byte-for-byte unchanged otherwise. It also gains `shared_uses` (my reading of "each use is counted per host").
9. **A host token with no `X-Bridge-Host`** is 400 (the Phase 0 rule), not 403. A host token on `/auth/logout` is 403; on pages it counts as no session (redirect or 401).
10. **"Page"** for the sign-in redirect means `/`, `/list`, or any path ending in `/` or `.html`; other paths without a session get 401 (plain text).
11. **Wrong host name** also redirects `GET /auth/*` (so cookies are set on the `PUBLIC_URL` host). In fail-closed mode `/auth/*` answers 503 too.
12. **`return=`** also refuses `//` anywhere in the path, whitespace and control characters, and `/auth/...` (each becomes `/`), and the result is re-encoded by the URL parser.
13. **Caching in sign-in mode**: pages and everything else are `no-store`; content-hashed assets are `private, max-age=31536000, immutable` (instead of `public`, so a shared cache never keeps them).
14. Additions not in the contract: `/auth/login` while already signed in goes straight to `return`; if the ID token has neither `preferred_username` nor `email`, userinfo is fetched; a dismiss in sign-in mode is logged as `{"by":"page","user":"<username>"}`; when both a session cookie and a bearer token are sent, the session wins.
15. **Risk: end-session without `id_token_hint`.** Section 6 forbids storing it. Some providers, possibly Authentik, ignore `post_logout_redirect_uri` without it, so the person may stay on the provider's own signed-out page. Not checked against Authentik.
16. **Risk: `deploy/fawkes/bridge.yml` still requires `BRIDGE_TOKEN`** (`:?`). Retiring the shared token after every host has its own needs that line changed to `${BRIDGE_TOKEN:-}`. Left as is, because an unset shared token plus empty host tokens would open intake.
17. **`PUBLIC_URL` is matched strictly** (`new URL(v).origin === v`): upper-case letters or an explicit default port (`:443`) are refused as invalid.
18. `src/oidc-provider.ts` (the test provider) is compiled into `dist/` and so ships in the image, unused at run time.

## phase 1.2 integration

1. **Resolved (hub 16):** `deploy/fawkes/bridge.yml` no longer requires `BRIDGE_TOKEN`; it sets `BRIDGE_REQUIRE_TOKEN=1` instead, so the hub refuses every hook event when no token of either kind is configured rather than opening intake.
2. **Fixed in the screen:** signing out closed the event stream, and the 401 that followed sent the browser back to sign-in before the sign-out navigation finished; a provider that still knew the person signed them straight back in. Sign-out now suppresses that redirect. Found by running the real screen against the real hub and the dev provider; the mock hub did not show it.
