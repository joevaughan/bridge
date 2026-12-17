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

test("classifier: only the bottom counts; the same dialog lines right above the box are a contradiction", () => {
  const idle = fs.readFileSync(path.join(FIXTURES, "idle-manual.txt"), "utf8").replace(/\n+$/, "").split("\n");
  const at = idle.findIndex((l) => stripSgr(l).startsWith("──"));
  const withDialog = [...idle.slice(0, at), " Do you want to proceed?", " ❯ 1. Yes", " esc to cancel", ...idle.slice(at)].join("\n");
  assert.equal(classifyPane(withDialog).state, "unknown");
  // Seven or more lines higher up, the same lines are transcript.
  const far = [...idle.slice(0, at), " Do you want to proceed?", " ❯ 1. Yes", " enter to confirm · esc to cancel", "", "", "", "", "", "", "", ...idle.slice(at)].join("\n");
  assert.equal(classifyPane(far).state, "idle");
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
