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

## Results (fyre, 18 December 2026)

**3.1 (the review tools) can be merged.** Every tool step behaved as specified
on real Claude Code on Windows. There are two problems on the screen, which
came with the first pull request (#37), not this one: a review whose session
has ended does not appear in the right-hand bar, and editing in Read is not
discoverable. The comment path was not exercised (no comment was made).

- Claude Code **2.1.352**, Opus 5.5, `--permission-mode manual`, psmux 3.4.0,
  namespace `bridgeproof31`.
- Unit tests on Windows: `py -3 -m unittest hooks.tests.test_bridge_review`:
  **42 run, OK, 2 skipped** (`test_real_links`: symlinks need privileges on
  Windows; `test_signal_posts_nothing`: POSIX signals).
- Install: `install.ps1 install … -Tools on`, then `status`:
  **RESULT: OK**, tools on, server `bridge` connected, `mcp__bridge` allowed.
- Chapter used: `till-death-us-did-part/chapters/01/final.md` (11,735 bytes),
  copied to the scratch folder. Nothing in `quills-and-swoon` changed
  (`git status` empty afterwards).

| Step | Expected | Happened |
|---|---|---|
| 1 | Tools `report`, `ask`, `submit_for_review`, `review_result`, `review_file` | All five listed. |
| 2 | Five paths refused, nothing submitted, no permission dialog | All five refused, no dialog. `..\outside\secret.md`, the full path, `way-out\secret.md` (the junction) and `C:\Windows\win.ini`: `outside_folder`. `chapters`: `not_a_file`. The model made the first four calls together, then the fifth. |
| 3 | `CHAPTERS\Chapter.MD` accepted; Esc; then `review_result` says nothing waiting | Accepted (the call was waiting). Esc after about 12 s: `mcp.log` says `cancelled, review 7d5f76b4`. `review_result`: `No review of this folder is waiting or has an uncollected verdict.` The Bridge lists it as **Withdrawn**. |
| 4 | Joe: For review card; comment, edit in Read, Changes, Source, Request changes | Card up at 08:22. Joe requested changes with a note at about 09:09, but **with no comment and no edit**: he did not see that Read can be edited (see Desk below). |
| 5 | Wakes with no key pressed, applies the edit, deals with the comment, resubmits with `revises` | **Woke with no key pressed**, 1 s after the verdict (verdict logged 09:09:33, pane changed 09:09:34). That was 47 min after the submit, well past the two-minute mark. The verdict said `His comments (0)` and `not edited`, so there was nothing to apply. It resubmitted the unchanged text with `revises="994c1941…"` and asked Joe what to change. Applying an edit was then shown on v2 (step 6). The comment path was **not exercised**. |
| 6 | Joe: v2 opens on Since v1; Approve | Joe edited in Source on v2 and **approved with his edit** (no Request changes), 3 min 9 s after the v2 submit. The session woke 1 s later. The verdict carried his edit as a unified diff, with `Apply his edits to your files exactly`. The session read the file and made the one-line edit. In manual mode that needs Claude Code's own edit-permission dialog (not a Bridge tool dialog); I answered Yes in the pane. Afterwards the file on disk had Joe's words (`my application for the senior position`). Joe: "I can see my changes highlighted". |
| 7 | DONE | `DONE`, at 09:13:11. |
| 8 | Submit again, `/exit`, the pane closes | First attempt: I pressed **Esc** before typing `/exit`, which cancelled the review, as in step 3. The Bridge shows it Withdrawn, numbered **v3**, because the session filed it as a revision of the chapter's v2. That was my mistake, not the tool's. Redone in a new session `b2`: submitted (first it called `review_result`, which said nothing waiting), then `/exit` typed while it waited, with no Esc. `mcp.log`: `stopped: input closed, review 5b60abdd`; nothing was sent to the hub, as designed. Claude Code exited and the shell stayed. |
| 9 | Joe: the review is still on the Bridge although its session has gone; Reject; the desk says the session will get it | The hub kept it (step 10 shows it), and the **Reviews** tab listed `Proof 3.1: collect later v1` as **Waiting for you**. But the **right-hand bar showed nothing**: "Needs you 1" with "Nothing is blocked on you", while the header said "1 blocking". Joe at first said it was not on the board. He reached it from the notification and the Reviews tab, and rejected it with a note. The desk said **"Rejected. The session will get it when it next checks."** Joe also saw a countdown while it was being sent. |
| 10 | A new session `c`: `review_result` gives Joe's verdict and note | Before Joe rejected it: `Still waiting for Joe: review 5b60abdd… ("Proof 3.1: collect later")`. After: `Joe's verdict on review 5b60abdd… ("Proof 3.1: collect later"), from the Bridge: REJECTED`, note `rejecting as instructed`, comments 0, `not edited`, and the `revises=` instruction. The session did not resubmit. |

### Surprising

- **Claude Code backgrounds a long MCP call after 120 s.** At 2:00,
  `submit_for_review` returned to the model with: *still running after 120s.
  It was moved to the background as task … you'll receive a notification
  with the result when it completes … it does not survive exiting this
  session.* The session then ended its turn, idle, showing `1 MCP task`. When
  the verdict came, Claude Code delivered it as a `<task-notification>` with
  the tool's full text, which started a new turn by itself. So waking after
  two minutes works, but through Claude Code's background-task mechanism, not
  a call held open. Both verdicts came after the two-minute mark and both
  woke the session within a second.
- At the 2:00 handover, the model's own reply ended with a
  `<task-notification> … completed. Result:` block with an empty result. That
  was model text, not a real notification; the real one came at 09:09:33.
  Harmless, but confusing in the pane.
- Applying Joe's edit raises Claude Code's ordinary edit-permission dialog in
  manual mode (and so a permission card on the Bridge). Expected, but worth
  knowing: in manual mode, approve-with-edits needs one more answer.
- For REJECTED, "What to do" says to resubmit with `revises`, the same as for
  changes requested. That is what PHASE3 specifies; the session used its
  judgement and did not resubmit.

### The desk (what Joe said)

- "it's not obvious that you can only change in source mode. Make that
  explicit somewhere." He did not find editing in Read by double-click. The
  desk should say how to edit in Read, or offer an Edit control.
- A pending review whose session has ended is not in the right-hand bar,
  although it counts in "Needs you" and in the header's "blocking". "So the
  review exists. it just isn't appearing in the right bar (only in the
  ribbon/notifications)."
- Changes highlighted his edits ("it worked great").
