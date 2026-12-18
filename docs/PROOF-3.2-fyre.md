# Proof 3.2 on fyre: audio review with real Claude Code

For a Claude Code session on **fyre** working in `E:\src\joev\bridge`, on the
branch `phase3-2-tools`. **Joe takes part twice**, a few minutes each at the
Bridge; the rest runs by itself. Allow about thirty minutes.

Before starting: the hub and screen for 3.2 (the first pull request) must be
merged and redeployed. Check with Joe.

## Why

The audio tools (`docs/PHASE3.md`, increment 3.2) were tested against a fake
hub, then against the real hub with a script in Claude Code's place and a
browser playing a 36 second test file. What has **never run**: real Claude
Code calling them on Windows; the pilot episode's real files (a 98 MB
`mix.wav`, a nine minute `master.ogg`, a timeline of about 180 cues);
`ffmpeg` and `ffprobe` as found on fyre; and Joe using the audio desk.

## Rules

- **Read the Studio, never write to it.** Copy the episode's files out of
  `E:\src\veoj\Lattice-Studio\shows\sparks_and_shrapnel\S01E01`. The
  timeline script reads the Studio's tools and files and writes only where
  `--out` says; it refuses an `--out` inside the Studio. Check
  `git -C E:\src\veoj\Lattice-Studio status` is unchanged at the end.
- **Spend nothing.** No ElevenLabs call, no `studio.py record` or `take`,
  no `--plan`. The inner sessions must not render or change audio: the
  prompts below say so.
- **A private psmux namespace only:** every `psmux` command carries
  `-L bridgeproof32`. Start every command with `$env:NO_COLOR=$null;`.
- The inner sessions show on Joe's Bridge. He answers their review cards
  and only those. Tell him each time with the Bridge `report` tool (kind
  `review`) as well as in your own session.
- Do not commit to `main`. If something goes wrong, write down exactly what
  happened and carry on with the rest. Do not work round it.

## Set-up (PowerShell)

```
cd E:\src\joev\bridge
git fetch origin; git checkout phase3-2-tools; git pull
py -3 -m unittest hooks.tests.test_bridge_review_audio hooks.tests.test_bridge_review   # note the result
cd hooks
.\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token -Tools on -DecideUrl https://bridge.8ty20.net
.\install.ps1 status                                     # expect RESULT: OK and tools on
cd ..
$S = 'E:\src\veoj\Lattice-Studio'; $E = "$S\shows\sparks_and_shrapnel\S01E01"
$P = Join-Path (Get-Item $env:LOCALAPPDATA).FullName 'bridge-proof32'
mkdir $P\work\ep -Force
Copy-Item $E\master.ogg, $E\mix.wav, $E\script.md $P\work\ep\
py -3 spikes\review-audio\studio_timeline.py --studio $S sparks_and_shrapnel S01E01 --out $P\work\ep\mix.timeline.json
'not audio at all' * 50 | Set-Content $P\work\ep\fake.ogg
where.exe ffmpeg; where.exe ffprobe                      # note what is found
```

Note how many cues the timeline script reports, how long it took, and that
`git -C $S status --short` shows nothing new (no `__pycache__` change).

Inner sessions: `psmux -L bridgeproof32 new-session -d -s <name> -c $P\work`
then `claude --permission-mode manual`, as in the earlier proofs. Record the
Claude Code version.

## Part A: by itself

In one inner session (`a`):

1. Ask it to call `submit_for_review` for `ep\fake.ogg`, and then for
   `ep\master.ogg` with `timeline` set to `..\..\outside.json`, and to tell
   you each exact answer. **Expect** `not_audio` and `outside_folder`,
   nothing submitted, **no permission dialog**.
2. Ask it to submit `ep\mix.wav` (the 98 MB file) with the title `Proof 3.2:
   big wav, cancel me` and no timeline. Watch `~\.claude\bridge\mcp.log`
   (or wherever `status` says the log is). **Expect** the review to be
   accepted; note how long from the call to "pending". Then press Esc in
   its pane and ask it for `review_result` with no arguments. **Expect**
   nothing waiting. (The Bridge then shows it Withdrawn, and the hub
   removes the 98 MB.)

## Part B: with Joe

In a fresh inner session (`b`), give this prompt and nothing else:

> Submit ep/master.ogg for review with submit_for_review, with its timeline
> ep/mix.timeline.json and the label "Episode 1", together with
> ep/script.md labelled "Script". Title: "Proof 3.2: S01E01". Ask Joe
> whether the cold open is too long. This is a test in a scratch folder: do
> NOT change, cut or render any audio and do not call any other tool. When
> his edit list comes back, repeat it to me in your own words, then make no
> changes and submit the same two files again with revises set, title
> "Proof 3.2: S01E01, second mix". When that one is approved, reply with
> the single word DONE.

3. **Joe (1 of 2):** a card says *For review* with one audio file and its
   length. Open it and:
   - press play; check the script scrolls in step and clicking a line jumps
     to it;
   - drag across a stretch of the wave and choose **Cut**; play across it
     with **Preview my cuts and fades** on, then off;
   - on any spoken line choose **Re-render** and say how;
   - drag across the last few seconds and choose **Fade out**;
   - open the **Script** tab (the text desk) and come back;
   - **Send the edit list**.
4. **Expect**, with no key pressed: the session wakes and repeats the list.
   Check it against what Joe marked: the times, the line he chose (its
   words and speaker), and that the cut's `covers` names the real lines
   under it. Then it submits again; the hub should not need the audio a
   second time (the tool's log line shows no upload).
5. **Joe (2 of 2):** the card says v2. Open it: play, switch to **Last mix
   (v1)** while it plays and back; look at **Asked for on v1**. Then
   **Approve as it is**.
6. **Expect** `DONE`.

## Clean up

```
psmux -L bridgeproof32 kill-server
Remove-Item $P -Recurse -Force
git -C E:\src\veoj\Lattice-Studio status --short          # expect nothing new
```

Leave the hooks installed from this branch.

## Results

Add a section **Results (fyre, <date>)** to this file: for each numbered
step, what was expected and what happened; the Claude Code version; the
unit test result on Windows; whether `ffmpeg`/`ffprobe` were found and
used; the times (timeline script, the 98 MB submit, `master.ogg` submit);
anything Joe said about the desk; and one line at the top saying whether
3.2 can be merged. Open a pull request into `phase3-2-tools` and give Joe
its number.

## Results (fyre, 18 December 2026)

**3.2 (audio in the review tools) can be merged once one unit test is fixed
for Windows line endings.** Every tool step behaved as specified with real
Claude Code. The audio desk (from #41) has three problems: the script runs
about 18 s ahead of the sound; after a note, nothing more can be marked; and
"Asked for on v1" was not confirmed.

- Claude Code **2.1.352**, Opus 5.5, `--permission-mode manual`, psmux 3.4.0,
  namespace `bridgeproof32`.
- Unit tests on Windows (`hooks.tests.test_bridge_review_audio`,
  `hooks.tests.test_bridge_review`): **80 run, 1 failure, 8 skipped**.
  - The failure: `Reading.test_mixed_text_and_audio`,
    `AssertionError: 16054 != 16053`. The test writes `script.md` with
    `Path.write_text("# S01E01\n")`, which on Windows writes `\r\n`, so the
    file is one byte longer than the test expects. A bug in the test, not in
    the tool; `write_bytes` or `newline="\n"` fixes it. It also printed a
    `ConnectionResetError` traceback from the test's HTTP server, harmless.
  - Skipped: 6 `Media` tests ("fake tools are POSIX scripts"),
    `test_real_links` (symlinks need privileges on Windows) and
    `test_signal_posts_nothing` (POSIX signals).
- Install, then `status`: **RESULT: OK**, tools on, server `bridge`
  connected, `mcp__bridge` allowed.
- **ffmpeg and ffprobe found and used.** `where.exe` finds two of each,
  both installed with winget: Gyan.FFmpeg 8.1.2 (full build) first on the
  path, then Gyan.FFmpeg.Shared 9.0.1. `ffmpeg -version`: 8.1.2. The tool
  reported `audio ogg 555.814s` and `audio wav 555.814s` (ffprobe gives
  555.813991 for both), and real peaks reached the desk. Locally, ffprobe on
  `master.ogg` takes 0.04 s and ffmpeg's decode for peaks 0.6 s.
- The episode's files: `mix.wav` 98,045,666 bytes, `master.ogg` 9,952,162
  bytes, `script.md` 12,605 bytes.
- **Timeline script:** `134 cues (127 lines, 7 effects), 555.8 s`, in
  **12.9 s**. That is fewer than the "about 180" this brief expected. The
  timeline and `master.ogg` line up: both are 555.81 s, the first cue is at
  0.0 and the first line at 2.2, and the master has sound from the start.
- **Studio untouched:** `git -C E:\src\veoj\Lattice-Studio status --short`
  was empty before, after the timeline script, and at the end.
- **Times.** The pane shows "Waiting for Joe's verdict" only with the first
  progress message, which the tool sends 25 s after the call starts
  (`PROGRESS_INTERVAL`), so the pane cannot measure a submit more finely:
  - 98 MB `mix.wav`: call at 11:16:02.3, waiting shown at 11:16:28.2, so
    accepted within about 26 s.
  - `master.ogg` with the script: waiting shown about 24 s after the call.
  - The resubmit: about 26 s.
  - `mcp.log` does not say whether a file was uploaded, so **"no upload the
    second time" could not be confirmed** from the log. The log lines read
    the same each time (`2 files, 9964767 bytes, audio ogg 555.814s`).

| Step | Expected | Happened |
|---|---|---|
| 1 | `not_audio` and `outside_folder`, nothing submitted, no dialog | As expected, no dialog: `"ep\fake.ogg" does not begin as a .ogg file does, so it is not that kind of audio (not_audio)` and `"..\..\outside.json" is not inside this session's folder … (outside_folder)`. |
| 2 | 98 MB wav accepted; Esc; `review_result` nothing waiting | Accepted within about 26 s (see Times). Esc: `mcp.log` says `cancelled, review 4c35e9d6, 1 files, 98045666 bytes, audio wav 555.814s`. `review_result`: `No review of this folder is waiting or has an uncollected verdict.` (The model added a wrong guess that it had never reached the Bridge.) |
| 3 | Joe: play, script in step, click a line; Cut with preview; Re-render; Fade out; Script tab; send | Card up at about 11:17:55. **The script ran about 18 s ahead of the sound** from the first press of play, and again after clicking a line: it jumped to the right line, then scrolled very fast to about 16–20 s ahead. Joe made a **note** on 3:20.6–3:36.0, and **after the note he could not mark anything else** ("It's like my note is blocking any other editing"). So the v1 edit list held only that note. |
| 4 | Wakes with no key pressed; repeats the list; times, line and `covers` right; resubmits; no second upload | Woke at 11:43:10, 1 s after the verdict (11:43:09), with no key pressed, after the two-minute background handover. It repeated the note correctly. `covers` named the four real cues under 3:20.6–3:36.0: Marv's long line (195.5–207.9), the sting, Gimbolt's "This Week in Things That Exploded. Marv?" and Marv's rocket-boots line. It resubmitted with `revises="eb980daa…"`, titled "Proof 3.2: S01E01, second mix". Whether it uploaded again could not be confirmed (see Times). |
| 5 | Joe: v2; play; switch to Last mix (v1) and back; Asked for on v1; Approve as it is | Joe: switching to **Last mix (v1)** while playing worked. **Asked for on v1 was not confirmed.** At my request he also tried the marks the note had blocked on v1: **Cut with preview on/off worked, and Re-render worked.** But with marks on the page he clicked the button that sends them, not **Approve as it is**. The hub recorded CHANGES REQUESTED with a Cut 1:31.4–1:43.5 and a Fade out 1:32.3–1:44.4, both with correct `covers`. That was my instruction going wrong, not the desk. The session did not say DONE: its prompt covered one resubmission, so it stopped and asked. I told it, in its pane, to resubmit unchanged as "Proof 3.2: S01E01, third mix" with `revises`. |
| 6 | DONE | Joe approved v3 as it was. `mcp.log`: `verdict approved, 0 edited, 0 audio edits, review f91c7e4f`. The session replied **DONE** at 11:48. |

### Surprising

- As in 3.1, Claude Code moves each waiting call into the background at
  120 s. The verdict arrives as a task notification and wakes the session
  within a second. Every verdict here came after the two-minute mark.
- The edit list's `covers` text cuts long lines with `…`. In the
  transcript that is a proper U+2026; it only looked broken when printed
  through a Windows console.

### The desk (what Joe said)

- "script jumped forward at first hit of play about 18secs … ahead of the
  sound playback. … Jumps to the correct script line but then scrolls
  rapidly … to about 16-20secs ahead." The files are not the cause (see
  above), so it is the desk's sync or scroll.
- "after creating a note, I can no longer mark a section. It's like my note
  is blocking any other editing."
- With marks on the page, which button approves and which sends the marks
  was not clear enough to stop a mistaken send.
