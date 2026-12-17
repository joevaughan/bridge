# Proof 2.2 on pyra: the Bridge tools with real Claude Code

For the Claude Code session on pyra. Run this from the branch
`phase2-2-tools` of `joevaughan/bridge`, **after** the hub and screen pull
request for 2.2 is merged and the hub on fawkes has been redeployed.

Everything else about 2.2 has been tested off-host: the MCP server over real
stdio against a fake hub (60 tests), the hub (219 tests), the screen (198),
and all three together (real hub, real `bridge_mcp.py`, the built screen in
headless Chromium). This proof covers only what needs real Claude Code and
could not be measured in the spike (`docs/SPIKE-2.2.md`). Keep it to the six
checks below. Do not repeat the spike.

## Rules

- Do not commit to `main`. Write results to a new branch and open a pull
  request (see *Results*).
- Never print or write down the contents of `~/.bridge-token`.
- Inner sessions run in tmux, each with `--permission-mode manual`
  (pyra's default mode is `auto`), in a scratch folder under `/tmp`.
- **Joe answers on the Bridge** (`https://bridge.8ty20.net`) in checks 2, 3
  and 4. Tell him in plain words, each time, which card to answer and when
  ("answer now" or "wait until I say, about five minutes"). Everything else
  you do yourself.

## Set-up

1. `git fetch origin && git checkout phase2-2-tools && git pull`
2. `python3 -m unittest discover -s hooks/tests` (expect 186, all passing).
3. In `hooks/`, with pyra's normal install arguments:
   `./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token --tools on --decide-url https://bridge.8ty20.net --dry-run`
   Read what it would do, then run the same without `--dry-run`.
4. `./install.sh status` (expect tools on, and the server known to
   Claude Code), and `claude mcp get bridge`.
5. Record: Claude Code version, and the `mcp__bridge` line in
   `permissions.allow` of `~/.claude/settings.json`.

## Checks

For each: what you did, what happened, and the matching lines of
`mcp.log` (beside the installed `bridge_mcp.py`; it holds no text).

1. **Reports, no dialog.** In a new inner session, ask Claude to send one
   Bridge report of each kind (done, review, blocked, progress), the
   review one with an artifact path. Expect: no permission dialog; four
   "Reported to the Bridge." results. Ask Joe to confirm they show under
   the right session on the Bridge (one sentence from him is enough).
2. **A question answered within two minutes.** Ask Claude to use the
   Bridge `ask` tool with two options, then continue with a trivial step
   that depends on the answer (for example, write the chosen word to a
   file). Joe answers at once. Expect: Claude gets the answer in the same
   turn and does the step.
3. **A question answered after five minutes.** The same, but Joe waits
   until you tell him (after about five minutes). Expect: at two minutes
   the call moves to the background and Claude ends its turn **without
   doing the dependent step**; after the answer, Claude wakes with no key
   pressed and does it. Record whether Claude did anything while waiting.
   Record also whether the card stayed on the Bridge the whole time (Joe
   can say).
4. **A subagent asks.** Ask Claude to have a subagent use the Bridge
   `ask` tool. Joe answers after the two-minute mark. Expect: the card
   says it is from a subagent; the subagent gets the answer. Record what
   the main agent did meanwhile.
5. **The session closes while a question waits.** Ask a question, wait
   for the two-minute switch, then end the inner session (`/exit`, or
   kill the tmux session if that does not end it). Expect: `mcp.log` shows
   the question going; the server process is gone (`pgrep -f
   bridge_mcp.py` shows none for that session). Ask Joe whether the card
   cleared.
6. **Tools off.** The install command from set-up step 3 with `--tools off`, then a new
   inner session: ask Claude which Bridge tools it has. Expect: none.
   `claude mcp get bridge` no longer finds the server, and `mcp__bridge`
   is gone from `permissions.allow`. Then turn tools back on
   (`--tools on`) and leave them on.

If a check cannot be run as written, say why and what you did instead.

## Results

Append a `## Results` section to this file with: versions, the six checks,
anything surprising, and your opinion on whether the wording of the tool
descriptions and instructions made Claude behave as intended (stop and
wait after `ask`; reports at sensible moments). Commit only this file on a
new branch `proof-2.2-pyra-results` (from `phase2-2-tools`), push, and open
a pull request **into `phase2-2-tools`**. Give Joe the link.
