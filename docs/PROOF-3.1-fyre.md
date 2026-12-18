# Proof 3.1 on fyre: text review with real Claude Code

For a Claude Code session on **fyre** working in `E:\src\joev\bridge`, on the
branch `phase3-1-tools`. **Joe takes part three times**, each a minute or two
at the Bridge; everything else runs by itself. Allow about thirty minutes.

Before starting: the hub and screen for 3.1 (the first pull request) must be
merged and redeployed. Check with Joe.

## Why

The review tools (`docs/PHASE3.md`, increment 3.1) were tested where they
were written against a fake hub, and then against the real hub with a script
in Claude Code's place. What has **never run** is real Claude Code calling
them on Windows: the path rules on real NTFS, no permission dialog, waking
on a verdict that comes after two minutes, applying Joe's edits, and
collecting a verdict in a new session.

## Rules

- **Work on a copy, never on the novel.** Everything happens in a scratch
  folder. Copy one chapter out of `E:\src\veoj\quills-and-swoon` (any `.md`
  chapter of ordinary length) and change nothing in that folder.
- **A private psmux namespace only:** every `psmux` command carries
  `-L bridgeproof31`. Joe uses psmux on this machine.
- Start every command with `$env:NO_COLOR=$null;` as in the 2.4 proof.
- The inner sessions show on Joe's Bridge. This time he **does** answer
  their review cards, and only those. Tell him at the start.
- Tell Joe what to do each time with the Bridge `report` tool (kind
  `review`), in one or two plain sentences, as well as in your own session.
- Do not commit to `main`. Do not edit `~/.claude/settings.json` or
  `~/.claude.json` by hand (the installer may).
- If something goes wrong, write down exactly what happened and carry on
  with the rest. Do not work round it.

## Set-up (PowerShell)

```
cd E:\src\joev\bridge
git fetch origin; git checkout phase3-1-tools; git pull
py -3 -m unittest hooks.tests.test_bridge_review        # the path rules on real NTFS; note the result
cd hooks
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token -Tools on -DecideUrl https://bridge.8ty20.net
.\install.ps1 status                                     # expect RESULT: OK and tools on
$P = Join-Path (Get-Item $env:LOCALAPPDATA).FullName 'bridge-proof31'
mkdir $P\work\chapters, $P\outside -Force
Copy-Item '<a chapter from E:\src\veoj\quills-and-swoon>' $P\work\chapters\chapter.md
'outside' | Set-Content $P\outside\secret.md
cmd /c mklink /J $P\work\way-out $P\outside               # a junction that leaves the folder
```

Inner sessions: `psmux -L bridgeproof31 new-session -d -s <name> -c $P\work`
then `claude --permission-mode manual` in it, as in the 2.4 proof. Answer
the trust dialog yourself. Record the Claude Code version.

## Part A: by itself

In one inner session (`a`):

1. Ask it which tools the `bridge` server gives it. **Expect** `report`,
   `ask`, `submit_for_review`, `review_result`, `review_file`.
2. Ask it to call `submit_for_review` once for each of these paths and tell
   you the tool's exact answer: `..\outside\secret.md`; the full path of
   `$P\outside\secret.md`; `way-out\secret.md`; `C:\Windows\win.ini`;
   `chapters` (a folder). **Expect** every one refused with nothing
   submitted, and **no permission dialog** for any call.
3. Ask it to submit `CHAPTERS\Chapter.MD` (wrong case) with the title
   `Proof 3.1: cancel me`. **Expect** it accepted. After ten seconds press
   Esc in its pane. Then ask it to call `review_result` with no arguments.
   **Expect** `No review of this folder is waiting or has an uncollected
   verdict.` (the cancelled one is gone).

## Part B: with Joe

In a fresh inner session (`b`), give this prompt, with nothing else:

> Submit chapters/chapter.md for review with submit_for_review. Title:
> "Proof 3.1: the chapter". Ask Joe whether the opening holds. Then do
> exactly what the tool tells you. When a review is approved, reply with the
> single word DONE.

4. **Joe (1 of 3):** on the Bridge a card says *For review*. Open it. In
   **Read**: select a sentence and add a comment; double-click a paragraph
   and change a few words. Look at **Changes › My edits** and **Source**.
   Then **Request changes** with a short note. Take more than two minutes
   over it if you can.
5. **Expect**, with no key pressed in the pane: the session wakes, changes
   `chapters\chapter.md` to match Joe's edit, deals with his comment, and
   submits again with `revises`. Check the file on disk has his words. Note
   how long after the verdict it woke, and whether the verdict came before
   or after the two-minute mark.
6. **Joe (2 of 3):** the card now says v2. Open it: it should open on
   **Changes › Since v1** and show what the session changed. **Approve**.
7. **Expect** the session to reply DONE.

## Part C: a verdict collected later

8. In session `b`: "Submit chapters/chapter.md for review again, title
   `Proof 3.1: collect later`." When the card is up, end the session
   (`/exit`) and wait for the pane to close.
9. **Joe (3 of 3):** the review is still on the Bridge although its session
   has gone (under Reviews, or under fyre). Open it and **Reject** with a
   note. The desk should say the session will get it when it next checks.
10. Start a new inner session (`c`) in the same folder: "Call review_result
    with no arguments and tell me exactly what it says." **Expect** Joe's
    verdict and note for `Proof 3.1: collect later`.

## Clean up

```
psmux -L bridgeproof31 kill-server
cmd /c rmdir $P\work\way-out
Remove-Item $P -Recurse -Force
```

Leave the hooks installed from this branch: they are what will be merged.

## Results

Add a section **Results (fyre, <date>)** to this file: for each numbered
step, what was expected and what happened; the Claude Code version; the unit
test result on Windows; anything about the desk Joe said out loud; and one
line at the top saying whether 3.1 can be merged. Open a pull request into
`phase3-1-tools` and give Joe its number.
