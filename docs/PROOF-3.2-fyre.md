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
