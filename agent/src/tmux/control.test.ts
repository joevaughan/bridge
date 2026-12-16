import { test } from "node:test";
import assert from "node:assert/strict";
import { ControlParser, decodeOctal, type ControlEvent } from "./control";
import { exitReason } from "./client";
import { parseTmuxVersion, tmuxSupported } from "./runner";

function parse(chunks: (string | Buffer)[]): ControlEvent[] {
  const evs: ControlEvent[] = [];
  const p = new ControlParser((e) => evs.push(e));
  for (const c of chunks) p.push(typeof c === "string" ? Buffer.from(c, "latin1") : c);
  return evs;
}

test("control: octal escapes decode to bytes; UTF-8 passes through", () => {
  // As tmux 3.4 printed it for "\x01\x02€\\\r\n" written by `cat`.
  const line = Buffer.concat([Buffer.from("\\001\\002"), Buffer.from("€"), Buffer.from("\\134\\015\\012")]);
  assert.deepEqual(decodeOctal(line), Buffer.concat([Buffer.from([1, 2]), Buffer.from("€"), Buffer.from("\\\r\n")]));
  // A backslash not followed by three octal digits stays as is.
  assert.deepEqual(decodeOctal(Buffer.from("a\\9b\\01")), Buffer.from("a\\9b\\01"));
  assert.deepEqual(decodeOctal(Buffer.from("\\033[0m")), Buffer.from("\x1b[0m"));
});

test("control: %output lines, split across chunks at any byte", () => {
  const full = "%output %0 hello\\015\\012\n%output %12 x\\134y\n";
  for (let cut = 0; cut <= full.length; cut++) {
    const evs = parse([full.slice(0, cut), full.slice(cut)]);
    assert.deepEqual(evs, [
      { type: "output", pane: "%0", data: Buffer.from("hello\r\n") },
      { type: "output", pane: "%12", data: Buffer.from("x\\y") },
    ]);
  }
});

test("control: %begin/%end and %error blocks with raw body lines", () => {
  const evs = parse([
    "%begin 1797435813 271 0\n%end 1797435813 271 0\n%session-changed $0 s1\n",
    "%begin 1797435814 279 1\n80x24 attached,focused\n%end 1797435814 279 1\n",
    "%begin 1797435816 283 1\nparse error: unknown command: bogus-command\n%error 1797435816 283 1\n",
  ]);
  assert.equal(evs.length, 4);
  assert.deepEqual(evs[0], { type: "reply", reply: { ok: true, lines: [], flags: 0 } });
  assert.deepEqual(evs[1], { type: "notification", name: "session-changed", args: "$0 s1" });
  assert.deepEqual(evs[2], { type: "reply", reply: { ok: true, lines: [Buffer.from("80x24 attached,focused")], flags: 1 } });
  assert.equal(evs[3].type === "reply" && evs[3].reply.ok, false);
});

test("control: a body line that looks like a guard does not end the block", () => {
  // capture-pane of a pane showing "%end 1 2 1" must not cut the reply short.
  const evs = parse(["%begin 100 7 1\n%end 1 2 1\n%output %0 fake\n\n%end 100 7 1\n%output %0 real\n"]);
  assert.equal(evs.length, 2);
  assert.ok(evs[0].type === "reply");
  if (evs[0].type === "reply") assert.deepEqual(evs[0].reply.lines.map(String), ["%end 1 2 1", "%output %0 fake", ""]);
  assert.deepEqual(evs[1], { type: "output", pane: "%0", data: Buffer.from("real") });
});

test("control: notifications interleave with replies; %exit; extended output", () => {
  const evs = parse([
    "%layout-change @0 b25d,80x24,0,0,0 b25d,80x24,0,0,0 *\n%begin 5 6 1\n%end 5 6 1\n",
    "%extended-output %3 120 : ab\\033c\n%sessions-changed\n%exit\n",
  ]);
  assert.deepEqual(
    evs.map((e) => e.type),
    ["notification", "reply", "output", "notification", "exit"],
  );
  assert.deepEqual(evs[2], { type: "output", pane: "%3", data: Buffer.from("ab\x1bc") });
  assert.deepEqual(evs[4], { type: "exit", reason: "" });
  assert.deepEqual(parse(["%exit server exited\n"]), [{ type: "exit", reason: "server exited" }]);
});

test("control: byte-at-a-time feeding gives the same events", () => {
  const s = Buffer.from("%begin 1 2 1\nline €\n%end 1 2 1\n%output %1 \\033[31mred€\n");
  const evs: ControlEvent[] = [];
  const p = new ControlParser((e) => evs.push(e));
  for (const b of s) p.push(Buffer.from([b]));
  assert.equal(evs.length, 2);
  assert.ok(evs[0].type === "reply" && evs[0].reply.lines[0].toString() === "line €");
  assert.deepEqual(evs[1], { type: "output", pane: "%1", data: Buffer.from("\x1b[31mred€") });
});

test("tmux version parsing and the 3.2 floor", () => {
  assert.equal(parseTmuxVersion("tmux 3.4\n"), "3.4");
  assert.equal(parseTmuxVersion("tmux 3.3a"), "3.3a");
  assert.equal(parseTmuxVersion("tmux next-3.6"), "next-3.6");
  assert.equal(parseTmuxVersion("garbage"), null);
  for (const v of ["3.2", "3.2a", "3.3a", "3.4", "3.5a", "4.0", "next-3.6", "master", "3.2-rc3"]) assert.equal(tmuxSupported(v), true, v);
  for (const v of ["3.1c", "3.1", "2.9a", "3.0a", "1.8", null]) assert.equal(tmuxSupported(v), false, String(v));
});

test("exit reasons are one lower-case word", () => {
  assert.equal(exitReason(""), "session_ended");
  assert.equal(exitReason("server exited"), "server_exited");
  assert.equal(exitReason("too far behind"), "too_far_behind");
  assert.equal(exitReason("detached (from session work)"), "detached_from_session_work");
});
