# For the Lattice Studio session: episodes through the Bridge's review desk

A note for the Claude Code session that works in `E:\src\veoj\Lattice-Studio`.
Nothing here is Bridge code; it is what the Studio needs so that Joe can
review an episode on the Bridge instead of opening the folder. Do it when Joe
asks, in the Studio's own way and under its own rules.

## What the Bridge now offers

With the Bridge tools on (they are, on fyre), your session has
`submit_for_review`. Since 3.2 it takes audio as well as text:

```
submit_for_review(
  title = "Sparks & Shrapnel S01E01, mix 3",
  ask   = "Is the cold open too long? Does the hum swell land?",
  files = [ {"path": "shows/sparks_and_shrapnel/S01E01/master.ogg",
             "label": "Episode 1",
             "timeline": "shows/sparks_and_shrapnel/S01E01/mix.timeline.json"},
            {"path": "shows/sparks_and_shrapnel/S01E01/script.md", "label": "Script"} ],
  revises = "<id of the review of the mix before, if any>" )
```

Then stop and wait, as the tool says. Joe listens on the Bridge with the
script moving in step, marks stretches, and sends back an **edit list**.
Submit `master.ogg` (10 MB), not `mix.wav` (98 MB): the times are the same.

## 1. Write the timeline when you mix

`mix_plan` in `tools/studio.py` already decides where every line and effect
lands. The desk needs that written down beside the mix, in this shape
(`docs/PHASE3.md` of the Bridge, section 9.1):

```json
[{"id": "1289311686b586e5", "start": 361.2, "end": 364.9, "kind": "line",
  "who": "Gimbolt", "text": "[wearily] It is a very good drawing of a sword, Marv."},
 {"start": 21.0, "end": 25.1, "kind": "sfx", "text": "THEME STING: brass, gears, one enormous anvil hit."}]
```

- One cue per spoken line: `id` is the take's hash (the file name in
  `takes/` without `.wav`; add `-2`, `-3` if the same take plays twice),
  `start` is where the planner places it, `end` is `start` plus its sounding
  length, `who` the speaker, `text` what the voice model was given.
- One cue per effect file a cue plays: `kind` `sfx`, `text` the `[SFX]` line.
- Seconds from the start of the mix. At most 2,000 cues.

Suggested: have `cmd_mix` write `mix.timeline.json` next to `mix.wav` every
time it mixes, so the two can never disagree. The Bridge repository has a
read-only script that derives the same thing from outside
(`spikes/review-audio/studio_timeline.py`); it shows the mapping, but the
lasting home is `studio.py`.

## 2. What comes back, and what to do with it

The tool's result lists what Joe asked for, in order of time, for example:

```
1. 0:21.0 to 0:25.1 (4.1 s) CUT: Trim the sting, it runs long
   covers: [sfx] THEME STING: brass, gears, one enormous anvil hit.
2. line at 6:01.2 (Gimbolt, id 1289311686b586e5) RE-RENDER: more weary. He has seen this sword before.
   the line: "[cheerfully] It is a very good drawing of a sword, Marv."
3. 8:40.0 to 8:52.0 (12.0 s) FADE OUT
4. 3:05.0 to 3:35.0 (30.0 s) NOTE: The tangent repeats itself
```

and the same as one line of JSON. How each maps onto the Studio:

| He asked | In the Studio |
| --- | --- |
| **Re-render** a line | Change that line's delivery tag or wording in `script.md` as he says; the request's hash changes, so `record` plans a new take. His request on the Bridge is Joe asking for that line himself |
| **Cut** a stretch | Remove or shorten what the stretch covers: lines in `script.md`, a pacing mark, an effect's `length` or a `pause` in `mix.json` |
| **Fade** in or out | A level change on the layers or the effect in `mix.json` |
| **Note** | Read it and decide; ask him through the Bridge if it is not clear |

He heard the cuts and fades as a preview in his browser. Nothing was
rendered: the new mix is yours to make. Then `mix`, `master`, and submit
again with `revises` set to the review's id. The desk will let him switch
between the two mixes at the same line (that is what the `id`s are for).

## 3. Rules that do not change

The Studio's own: the season sheet, `--plan`, Joe approving spend, the
Codex reviews before any credits are spent. A re-render Joe asked for on the
desk is a request from Joe for those lines; anything beyond them is not.
