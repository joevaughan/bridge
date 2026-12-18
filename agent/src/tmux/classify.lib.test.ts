// The pane classifier against the fixtures in src/tmux/fixtures. To add a
// real capture: save `tmux capture-pane -p -e -t %N > name.txt` and write
// name.json with the expected fields (state, and any of mode, inputEmpty,
// inputText, pointer, stops, queued). Every pair in the folder is checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { classifyPane, parseSgrLine, stripSgr } from "./classify";
import { checkFixtures } from "../testkit-fixtures";

export const FIXTURES = path.resolve(__dirname, "..", "..", "src", "tmux", "fixtures");

test("classifier: every fixture classifies as its .json says (real-* ones once verified)", (ctx) => {
  const rep = checkFixtures(FIXTURES);
  assert.ok(rep.checked.length >= 30, `checked ${rep.checked.length} fixtures`);
  if (rep.unverified.length) ctx.diagnostic(`NOT CHECKED (verified: false): ${rep.unverified.join(", ")}`);
  assert.deepEqual(rep.failures, []);
});

test("classifier: dialog lines are history only above the last turn-done line; in the live area they are a dialog, box or not", () => {
  const idle = fs.readFileSync(path.join(FIXTURES, "idle-manual.txt"), "utf8").replace(/\n+$/, "").split("\n");
  const at = idle.findIndex((l) => stripSgr(l).startsWith("──"));
  const dialog = [" Do you want to proceed?", "   1. Yes", "   2. No", "", " Send or clear your message to answer · ctrl+s to stash", ""];
  // Live (no turn-done line after it), with a box and a status line under it: a permission dialog.
  const live = [...idle.slice(0, at), ...dialog, ...idle.slice(at)].join("\n");
  assert.equal(classifyPane(live).state, "permission");
  // The same lines printed by the model in a finished turn: history.
  const history = [...idle.slice(0, at), "● Here it is:", ...dialog.map((l) => "  " + l.trim()), "✻ Worked for 2s · done 10:00", "", ...idle.slice(at)].join("\n");
  assert.equal(classifyPane(history).state, "idle");
  // Printed during a turn that has not finished (no done line yet): never idle.
  const unfinished = [...idle.slice(0, at), "● Here it is:", "  Do you want to proceed?", "  1. Yes", "  2. No", "  esc to cancel", "", ...idle.slice(at)].join("\n");
  assert.notEqual(classifyPane(unfinished).state, "idle");
  // Typed text under a dialog of no known kind: unknown, never idle.
  const odd = [...idle.slice(0, at), " Pick a colour", "   1. red", "   2. blue", "", " Send or clear your message to answer · ctrl+s to stash", "", ...idle.slice(at)].join("\n");
  assert.equal(classifyPane(odd).state, "unknown");
});

test("classifier: transient footers: ctrl+y hint above the box; paste again to expand under a [Pasted text] box", () => {
  const box = (text: string, status: string, above: string[] = []) => [...above, "─".repeat(40), "❯\u00a0" + text, "─".repeat(40), status].join("\n");
  const c = classifyPane(box("", "  ⏸ manual mode on · ? for shortcuts", ["                                ctrl+y to paste deleted text"]));
  assert.deepEqual([c.state, c.mode, c.inputEmpty], ["idle", "default", true]);
  const p = classifyPane(box("[Pasted text #3]", "  paste again to expand"));
  assert.deepEqual([p.state, p.mode, p.inputEmpty, p.inputText], ["idle", null, false, "[Pasted text #3]"]);
  assert.equal(classifyPane(box("hello", "  paste again to expand")).state, "unknown", "only with a [Pasted text] box");
  assert.equal(classifyPane(box("", "  paste again to expand")).state, "unknown");
});

test("classifier: hostile and odd input never throws and is unknown", () => {
  for (const s of ["", "\n\n\n", "\x1b[", "\x1b]8;;http://x", "❯", "────────────\n❯ \n────────────", 42 as unknown as string, "\x1b[38;2;1m❯"]) {
    const c = classifyPane(s);
    assert.equal(c.state, "unknown", JSON.stringify(s));
    assert.equal(c.inputEmpty, false);
  }
  // Two mode names on the last line: no mode, and not idle.
  const two = "─".repeat(20) + "\n❯ \n" + "─".repeat(20) + "\n⏸ manual mode on · ⏸ plan mode on";
  assert.equal(classifyPane(two).state, "unknown");
  // Minimal idle.
  const ok = "─".repeat(20) + "\n❯ \n" + "─".repeat(20) + "\n  ⏸ plan mode on (shift+tab to cycle)";
  assert.deepEqual([classifyPane(ok).state, classifyPane(ok).mode, classifyPane(ok).inputEmpty], ["idle", "plan", true]);
});

test("classifier: SGR dimness rules", () => {
  const dim = (s: string) => parseSgrLine(s).map((c) => (c.dim ? "d" : "n")).join("");
  assert.equal(dim("\x1b[2mab\x1b[22mc"), "ddn");
  assert.equal(dim("\x1b[90mab\x1b[39mc"), "ddn");
  assert.equal(dim("\x1b[38;5;8mab\x1b[0mc"), "ddn");
  assert.equal(dim("\x1b[38;5;240mab\x1b[38;5;255mc"), "ddn");
  assert.equal(dim("\x1b[38;5;251ma"), "n", "251..255 are near white");
  assert.equal(dim("\x1b[38;2;128;128;128ma\x1b[38;2;250;250;250mb\x1b[38;2;200;100;100mc"), "dnn");
  assert.equal(dim("\x1b[38:2::120:120:120ma"), "d");
  assert.equal(dim("\x1b[48;5;240ma"), "n", "background does not count");
  assert.equal(dim("\x1b[1;2ma\x1b[0mb"), "dn");
  assert.equal(stripSgr("\x1b]8;;https://x\x07link\x1b]8;;\x1b\\ \x1b[31mred"), "link red");
});

// ---------------------------------------------------------------- the status area (fyre)
//
// A `statusLine` setting draws its own lines between the input box and Claude
// Code's mode line (real-win-*: "  p2  Opus 5.5  13% …" above "  ⏸ manual mode
// on · ← 1 agent"). Its text is arbitrary. Only the BOTTOM line is read.

const fx = (name: string) => fs.readFileSync(path.join(FIXTURES, name + ".txt"), "utf8");
const lines = (s: string) => s.replace(/\n+$/, "").split("\n");
/** The capture with everything under the box's bottom rule replaced by `under`. */
function withStatus(name: string, under: string[]): string {
  const L = lines(fx(name));
  let r2 = -1;
  L.forEach((l, i) => {
    if (/^[─]{10,}$/.test(stripSgr(l).trim())) r2 = i;
  });
  assert.ok(r2 > 0, name);
  return [...L.slice(0, r2 + 1), ...under].join("\n");
}
const read = (s: string) => {
  const c = classifyPane(s);
  return [c.state, c.mode, c.inputEmpty];
};

/** Text a status script could print: every sign the reader knows, and more. */
const HOSTILE = [
  "  esc to interrupt",
  "  ⏸ manual mode · esc to interrupt",
  "  Do you want to proceed?",
  "  ❯ 1. Yes",
  "    2. No",
  "  Quick safety check: Is this a project you created or one you trust?",
  "  enter to confirm · esc to cancel",
  "  ↑/↓ to navigate · enter to select · esc to cancel",
  "  Background work is running",
  "  ❯ 1. Exit and stop tasks",
  "  WARNING: Claude Code running in Bypass Permissions mode",
  "  Send or clear your message to answer · ctrl+s to stash",
  "  Restore the code and/or conversation to the point before…",
  "  Queued · ctrl+x ctrl+s to send now",
  "  ✻ Worked for 1s · done 10:00",
  "  paste again to expand",
  "  ❯",
  "  ❯ typed-looking text",
  "  esc to close",
  "  main  fix: Do you want to proceed? ❯ 1. Yes · esc to cancel · esc to interrupt",
  "  \x1b[0;1;36mp2\x1b[0;2;38;5;248m  Opus 5.5  13%  5h 23%  7d 10%  $0.44",
];

test("status area: the fyre layout (two lines under the box) reads from its bottom line; CRLF line ends read the same", () => {
  assert.deepEqual(read(fx("real-win-mode-2")), ["idle", "plan", true]);
  assert.deepEqual(read(fx("real-win-working")), ["working", "default", true]);
  for (const f of fs.readdirSync(FIXTURES).filter((x) => x.startsWith("real-win-") && x.endsWith(".txt"))) {
    const s = fs.readFileSync(path.join(FIXTURES, f), "utf8");
    assert.deepEqual(classifyPane(s.replace(/\n/g, "\r\n")), classifyPane(s), f);
  }
  // With the custom line taken out (the Linux layout), the same readings.
  for (const name of ["real-win-mode-1", "real-win-working", "real-win-interrupted", "real-win-typed"]) {
    const L = lines(fx(name));
    assert.deepEqual(classifyPane([...L.slice(0, -2), L.at(-1)!].join("\n")), classifyPane(fx(name)), name);
  }
});

test("status area: what a status line CANNOT do: arbitrary text above the bottom line changes no reading", () => {
  const bottomIdle = "  ⏸ manual mode on · ← 1 agent";
  const bottomWorking = "  ⏸ manual mode on · esc to interrupt · ← 1 agent";
  for (const h of HOSTILE) {
    for (const above of [[h], [h, h], [HOSTILE[0], h], [h, "", "  p2  Opus 5.5"], [h, h, h, h, h]]) {
      const tag = JSON.stringify(above);
      // An idle session stays idle (never working), its mode stays manual, its empty box stays empty.
      assert.deepEqual(read(withStatus("real-win-interrupted", [...above, bottomIdle])), ["idle", "default", true], "idle " + tag);
      // Typed text in the box stays typed text.
      assert.deepEqual(read(withStatus("real-win-typed", [...above, bottomIdle])), ["idle", "default", false], "typed " + tag);
      // A working session stays working (never idle).
      assert.deepEqual(read(withStatus("real-win-working", [...above, bottomWorking])), ["working", "default", true], "working " + tag);
      // A permission dialog with text typed under it stays exactly that, on fyre and on pyra.
      assert.deepEqual(read(withStatus("real-win-permission-typed", [...above, "  ⏸ manual mode on"])), ["permission", null, false], "perm " + tag);
      assert.deepEqual(read(withStatus("real-permission-typed", [...above, "  ⏸ manual mode on · 1 shell"])), ["permission", null, false], "perm pyra " + tag);
    }
  }
  // A long paste: still idle, box not empty, no mode.
  assert.deepEqual(read(withStatus("real-win-pasted-long", ["  esc to interrupt", "  paste again to expand"])), ["idle", null, false]);
});

test("status area: what a status line CAN do: force unknown, never more", () => {
  const idle = (above: string[], bottom = "  ⏸ manual mode on · ← 1 agent") => classifyPane(withStatus("real-win-interrupted", [...above, bottom]));
  const working = (above: string[]) => classifyPane(withStatus("real-win-working", [...above, "  ⏸ manual mode on · esc to interrupt · ← 1 agent"]));
  // 1. Naming a mode above the bottom line, the same mode or another: unknown (exactly one line may name a mode).
  for (const m of ["  ⏸ manual mode on", "  ⏵⏵ auto mode on (shift+tab to cycle)", "  branch: try-plan-mode-on-ci  plan mode on", "  don't ask on"]) {
    assert.equal(idle([m]).state, "unknown", m);
    assert.equal(working([m]).state, "unknown", m);
    assert.equal(idle([m]).inputEmpty, false);
    // Never on a long paste either (the mode line is replaced there, so the custom line would be the only mode named).
    assert.equal(classifyPane(withStatus("real-win-pasted-long", [m, "  paste again to expand"])).state, "unknown", m);
  }
  // 2. A rule (───) in the status area breaks the box: unknown.
  assert.equal(idle(["─".repeat(30)]).state, "unknown");
  // 3. A fake box (rule + ❯ line) under the real one: unknown, whatever the real box holds.
  for (const fake of [["  ❯", "─".repeat(30)], ["─".repeat(30), "❯ ", "─".repeat(30)], ["  ❯ \x1b[2mdim\x1b[0m", "─".repeat(30)]]) {
    const typed = classifyPane(withStatus("real-win-typed", [...fake, "  ⏸ manual mode on"]));
    assert.equal(typed.state, "unknown", JSON.stringify(fake));
    assert.equal(typed.inputEmpty, false);
    assert.equal(idle(fake).state, "unknown");
  }
  // 4. More lines than the status area allows: no box found, unknown.
  assert.equal(idle(["a", "b", "c", "d", "e"]).state, "idle", "six lines under the box are allowed");
  assert.equal(idle(["a", "b", "c", "d", "e", "f"]).state, "unknown");
  // 5. Claude Code's own bottom line names no mode (ctrl+c again to exit): the custom line is not read for one.
  assert.equal(idle(["  p2  Opus 5.5"], "  ctrl+c again to exit").state, "unknown");
  assert.equal(idle(["  plan mode on"], "  ctrl+c again to exit").state, "unknown");
});

test("status area: the one layout where a status line names the mode (NOT seen in Claude Code 2.1.351): its line drawn BELOW Claude Code's own", () => {
  // Real Claude Code draws the statusLine output ABOVE its mode line (every real-win-* capture).
  // If a version drew it below, the reader would take the custom line as the mode line:
  const below = (cc: string, custom: string) => classifyPane(withStatus("real-win-interrupted", [cc, custom]));
  // ...harmless while Claude Code's own line names a mode (two lines name a mode: unknown)...
  assert.equal(below("  ⏸ manual mode on", "  ⏵⏵ auto mode on").state, "unknown");
  assert.equal(below("  ⏸ manual mode on · esc to interrupt", "  p2  Opus 5.5").state, "unknown", "the bottom line names no mode");
  // ...but when Claude Code's line names none, a custom line that names a mode would be believed.
  // Pinned here so that a change is noticed; see docs/OPEN-QUESTIONS.md "fyre agent: status area".
  const c = below("  ctrl+c again to exit", "  ⏵⏵ auto mode on · esc to interrupt");
  assert.deepEqual([c.state, c.mode, c.inputEmpty], ["working", "auto", true]);
});

test("status area: dialogs drawn without a box: text appended under them never turns them into a state an operation acts on", () => {
  // Claude Code draws no status area under these (real captures); this is the worst case if it ever did.
  const ACTED = ["idle", "working", "exit_dialog", "trust"];
  for (const name of ["real-win-permission", "real-permission", "real-question", "permission", "question"]) {
    for (const h of HOSTILE) {
      for (const tail of [[h], ["  p2  Opus 5.5", h], [h, "  ⏸ manual mode on · esc to interrupt"]]) {
        const c = classifyPane([...lines(fx(name)), ...tail].join("\n"));
        assert.ok(!ACTED.includes(c.state), `${name} + ${JSON.stringify(tail)} → ${c.state}`);
      }
    }
  }
  for (const name of ["real-win-trust", "real-trust"]) {
    const was = classifyPane(fx(name));
    for (const h of [...HOSTILE, "  ❯ Yes, I trust this folder", "    Yes, I trust this folder", "  ❯ No, exit"]) {
      const c = classifyPane([...lines(fx(name)), h].join("\n"));
      assert.ok(c.state === "unknown" || (c.state === "trust" && c.pointer === was.pointer), `${name} + ${JSON.stringify(h)} → ${c.state} ${c.pointer}`);
    }
  }
});

test("input box: a session's name written into the right end of the TOP rule is still a box (fyre, 18 December 2026)", () => {
  const W = 120;
  const plain = "─".repeat(W);
  const named = "─".repeat(W - 26) + " bridge-agent-shell-fyre ─";
  const status = ["  my-agent  ? bridge-4.1-fyre-fixes  Sonnet 5  77%  5h 18%  7d 44%  $39.03", "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent"];
  const hist = ["❯ hello", "", "● Hey.", "", "✻ Worked for 1s · done 20:50", ""];
  const scr = (top: string, input: string, bottom = plain) => [...hist, top, input, bottom, ...status].join("\n");
  // As agent-shell's Chat session showed it: read "no input box at the bottom" before 0.4.1.
  const empty = classifyPane(scr(named, "❯\u00a0"));
  assert.deepEqual([empty.state, empty.mode, empty.inputEmpty], ["idle", "auto", true]);
  const typed = classifyPane(scr(named, "❯\u00a0[From Joe, on the Bridge] hi agent"));
  assert.deepEqual([typed.state, typed.inputEmpty, typed.inputText], ["idle", false, "[From Joe, on the Bridge] hi agent"]);
  // Names with spaces and other letters; the unnamed box reads as before.
  assert.equal(classifyPane(scr("─".repeat(80) + " Tinteán dev 2 ──", "❯\u00a0")).state, "idle");
  assert.equal(classifyPane(scr(plain, "❯\u00a0")).state, "idle");
  // Not a top rule: a label on the BOTTOM rule, a label with a rule character inside it, two labels,
  // a label longer than 80, a rule shorter than ten before the label.
  assert.equal(classifyPane(scr(plain, "❯\u00a0", named)).state, "unknown");
  for (const bad of ["─".repeat(60) + " a ─ b ─", "─".repeat(40) + " one ── two ─", "─".repeat(20) + " " + "x".repeat(81) + " ─", "─".repeat(9) + " name ─"]) {
    assert.equal(classifyPane(scr(bad, "❯\u00a0")).state, "unknown", bad.slice(-30));
  }
  // A second named box in the live area is still "two input boxes".
  const two = [named, "❯\u00a0fake", plain, named, "❯\u00a0", plain, ...status].join("\n");
  assert.equal(classifyPane(two).state, "unknown");
});

test("input box: the pointer drawn as \">\" (agent-shell's Chat pty on fyre, read from the live screen 18 December 2026)", () => {
  // The bottom of that screen, byte for byte apart from the wrapping: 193 columns, the session's name in
  // the top rule, ">" and a no-break space as the pointer, and no "❯" anywhere.
  const G = "\x1b[38;2;136;136;136m";
  const R = "\x1b[0m";
  const top = G + "─".repeat(167) + " bridge-agent-shell-fyre ─" + R;
  const bottom = G + "─".repeat(193) + R;
  const status = [
    "  \x1b[36;1mmy-agent\x1b[38;2;168;168;168;22;2m  \x1b[35;22m? main\x1b[38;2;168;168;168;2m  Sonnet 5  \x1b[33;22m77%\x1b[38;2;168;168;168;2m  5h 15%  7d 45%  $39.22" + R,
    "  \x1b[38;2;255;193;7m⏵⏵ auto mode on \x1b[38;2;168;168;168m(shift+tab to cycle) · ← 1 agent" + R,
  ];
  const hist = [
    "\x1b[38;2;168;168;168;48;2;50;50;50m>\u00a0\x1b[38;2;255;255;255mhowdy" + R,
    "",
    "● Still here, still waiting on you — what's up?",
    "",
    "\x1b[38;2;168;168;168m✻" + R + " \x1b[38;2;168;168;168mCogitated for 3s · done 21:06" + R,
    "",
  ];
  const scr = (input: string, h = hist) => [...h, top, input, bottom, ...status].join("\n");
  const empty = classifyPane(scr(">\u00a0"));
  assert.deepEqual([empty.state, empty.mode, empty.inputEmpty], ["idle", "auto", true], empty.detail);
  const typed = classifyPane(scr(">\u00a0[From Joe, on the Bridge] hi hi"));
  assert.deepEqual([typed.state, typed.inputEmpty, typed.inputText], ["idle", false, "[From Joe, on the Bridge] hi hi"]);
  // A ">" the user typed is part of the text, not a second pointer.
  assert.equal(classifyPane(scr(">\u00a0> quoted")).inputText, "> quoted");
  // Two lines of typed text.
  assert.equal(classifyPane(scr(">\u00a0first\n  second")).inputText, "first\nsecond");
  // While a turn runs: working, box still read.
  const working = [...hist.slice(0, 2), "● Thinking it over", "", "✶ Cogitating… (3s · esc to interrupt)", "", top, ">\u00a0", bottom, status[0], "  \x1b[38;2;255;193;7m⏵⏵ auto mode on \x1b[38;2;168;168;168m(shift+tab to cycle) · esc to interrupt" + R].join("\n");
  assert.equal(classifyPane(working).state, "working", classifyPane(working).detail);
  // A dialog whose options are pointed with ">" is not read as a known dialog with a pointer: never idle.
  const dialog = [...hist, " Do you want to proceed?", " > 1. Yes", "   2. No", "", " Esc to cancel"].join("\n");
  assert.notEqual(classifyPane(dialog).state, "idle");
  // The "❯" box reads exactly as before.
  const heavy = classifyPane([...hist, top, "❯\u00a0", bottom, ...status].join("\n"));
  assert.deepEqual([heavy.state, heavy.inputEmpty], ["idle", true]);
});
