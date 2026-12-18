#!/usr/bin/env python3
"""Write the Bridge timeline (docs/PHASE3.md, section 9.1) for a Lattice Studio episode.

    python studio_timeline.py --studio E:\\src\\veoj\\Lattice-Studio sparks_and_shrapnel S01E01 --out timeline.json

Reads only. It imports the Studio's own tools/studio.py and asks its mix planner
where every spoken line and every effect file lands in the mix, which is what
`studio.py mix` does before it renders. Nothing in the Studio folder is written.
The planner measures each take with ffmpeg, so this takes about as long as a
dry run of the mix.

The times are those of mix.wav; master.ogg is the same audio at another level,
so they hold for it too.

This exists for the Bridge's proof of 3.2. The lasting home for it is inside
studio.py itself (docs/HANDOFF-3.2-lattice-studio.md).
"""
import argparse
import importlib.util
import json
import os
import sys


def load_studio(root):
    os.environ["STUDIO_ROOT"] = root
    spec = importlib.util.spec_from_file_location("studio", os.path.join(root, "tools", "studio.py"))
    mod = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True  # no __pycache__ in the Studio folder
    spec.loader.exec_module(mod)
    return mod


def build(studio, show, ep):
    """[cue] in order of time, from the planner's placed files."""
    spec, placed, _events, total, missing = studio.mix_plan(show, ep)
    if missing:
        raise SystemExit("%d lines have no take yet; the first: %s" % (len(missing), missing[0]))
    # The planner appends in script order: one entry per spoken line that has a
    # take, one per cue part that plays a file. Walk the script the same way.
    lines = iter([t for t in studio.line_takes(show, ep) if os.path.exists(t[3])])
    effects = []
    cues = spec.get("cues", {})
    for item in studio.parse_script(show, ep):
        if item[0] != "sfx":
            continue
        cue = cues.get(item[1])
        for part in (cue if isinstance(cue, list) else [cue] if cue else []):
            if not part.get("skip") and "file" in part:
                effects.append(item[1])
    effects = iter(effects)
    out, seen = [], {}
    for entry in placed:
        f, start, length, bus = entry[0], float(entry[1]), float(entry[3]), entry[4]
        cue = {"start": round(start, 3), "end": round(start + max(length, 0.05), 3)}
        if bus == "speech":
            speaker, text, _req, take = next(lines)
            if os.path.normcase(take) != os.path.normcase(f):
                raise SystemExit("the planner's order and the script's differ at %r: studio.py has changed, update this script" % text[:40])
            base = os.path.splitext(os.path.basename(take))[0]
            seen[base] = seen.get(base, 0) + 1
            cue.update(id=base if seen[base] == 1 else "%s-%d" % (base, seen[base]), kind="line", who=speaker, text=text[:2000])
        else:
            cue.update(kind="sfx", text=next(effects)[:2000])
        out.append(cue)
    out.sort(key=lambda c: (c["start"], c["end"]))
    return out, total


def main(argv):
    p = argparse.ArgumentParser(description="Write the Bridge timeline for a Lattice Studio episode. Reads only.")
    p.add_argument("--studio", required=True, help="the Lattice-Studio folder")
    p.add_argument("show")
    p.add_argument("ep")
    p.add_argument("--out", required=True, help="where to write the timeline (not inside the Studio folder)")
    a = p.parse_args(argv)
    root = os.path.abspath(a.studio)
    out = os.path.abspath(a.out)
    if os.path.normcase(out).startswith(os.path.normcase(root) + os.sep):
        raise SystemExit("--out is inside the Studio folder; this script writes nothing there")
    cues, total = build(load_studio(root), a.show, a.ep)
    with open(out, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(cues, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    spoken = sum(1 for c in cues if c["kind"] == "line")
    print("%d cues (%d lines, %d effects), %.1f s, written to %s" % (len(cues), spoken, len(cues) - spoken, total, out))


if __name__ == "__main__":
    main(sys.argv[1:])
