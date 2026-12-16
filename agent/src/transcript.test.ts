import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { findTranscript, readTranscript, simplifyLine, TEXT_MAX, TOOL_RESULT_MAX } from "./transcript";
import { tmpDir } from "./testkit";

const SID = "3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab";

// Hand-written lines in the shape Claude Code writes (field names and
// nesting as in real transcripts; the content is made up).
const base = { parentUuid: null, isSidechain: false, userType: "external", cwd: "/home/joe/src/bridge", sessionId: SID, version: "2.1.3", gitBranch: "main" };
const L = {
  summary: { type: "summary", summary: "Fix the flaky test", leafUuid: "u-9" },
  snapshot: { type: "file-history-snapshot", messageId: "m-0", snapshot: { trackedFileBackups: {} }, isSnapshotUpdate: false },
  user: { ...base, type: "user", uuid: "u-1", timestamp: "2026-12-16T10:00:00.000Z", message: { role: "user", content: "Why does the build fail?" } },
  assistant: {
    ...base,
    type: "assistant",
    uuid: "u-2",
    timestamp: "2026-12-16T10:00:05.000Z",
    requestId: "req_1",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [
        { type: "thinking", thinking: "secret reasoning", signature: "sig" },
        { type: "text", text: "Let me look." },
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm run build", description: "Build" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 20 },
    },
  },
  toolResult: {
    ...base,
    type: "user",
    uuid: "u-3",
    timestamp: "2026-12-16T10:00:09.000Z",
    message: { role: "user", content: [{ tool_use_id: "toolu_1", type: "tool_result", content: "error TS2304: Cannot find name 'x'.", is_error: true }] },
    toolUseResult: { stdout: "", stderr: "error", interrupted: false },
  },
  toolResultBlocks: {
    ...base,
    type: "user",
    uuid: "u-4",
    timestamp: "2026-12-16T10:00:10.000Z",
    message: {
      role: "user",
      content: [
        {
          tool_use_id: "toolu_1",
          type: "tool_result",
          content: [
            { type: "text", text: "line one" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } },
            { type: "text", text: "line two" },
          ],
        },
      ],
    },
  },
  image: { ...base, type: "user", uuid: "u-5", timestamp: "2026-12-16T10:01:00.000Z", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "see screenshot" }] } },
  system: { ...base, type: "system", subtype: "compact_boundary", content: "Conversation compacted", level: "info", timestamp: "2026-12-16T10:02:00.000Z", uuid: "u-6" },
  weird: { ...base, type: "assistant", timestamp: "2026-12-16T10:03:00.000Z", message: { role: "assistant", content: [{ type: "server_tool_use", id: "x", name: "web_search" }, 42] } },
};

test("transcript: simplifying the line shapes", () => {
  const tools = new Map<string, string>();
  assert.deepEqual(simplifyLine(JSON.stringify(L.summary), 1, tools), [{ i: 1, ts: null, role: "system", kind: "other", tool: null, text: "", truncated: false }]);
  assert.deepEqual(simplifyLine(JSON.stringify(L.user), 2, tools), [{ i: 2, ts: "2026-12-16T10:00:00.000Z", role: "user", kind: "text", tool: null, text: "Why does the build fail?", truncated: false }]);
  const a = simplifyLine(JSON.stringify(L.assistant), 3, tools);
  assert.deepEqual(
    a.map((x) => [x.role, x.kind, x.tool, x.text]),
    [
      ["assistant", "text", null, "Let me look."],
      ["assistant", "tool_use", "Bash", JSON.stringify({ command: "npm run build", description: "Build" })],
    ],
    "thinking dropped",
  );
  assert.ok(!JSON.stringify(a).includes("secret reasoning"));
  assert.deepEqual(
    simplifyLine(JSON.stringify(L.toolResult), 4, tools).map((x) => [x.role, x.kind, x.tool, x.text]),
    [["tool", "tool_result", "Bash", "error TS2304: Cannot find name 'x'."]],
  );
  assert.deepEqual(simplifyLine(JSON.stringify(L.toolResultBlocks), 5, tools)[0].text, "line one\nline two");
  assert.deepEqual(
    simplifyLine(JSON.stringify(L.image), 6, tools).map((x) => [x.kind, x.text]),
    [["text", "see screenshot"]],
    "image dropped",
  );
  assert.deepEqual(simplifyLine(JSON.stringify(L.system), 7, tools)[0], { i: 7, ts: "2026-12-16T10:02:00.000Z", role: "system", kind: "text", tool: null, text: "Conversation compacted", truncated: false });
  assert.deepEqual(
    simplifyLine(JSON.stringify(L.weird), 8, tools).map((x) => [x.role, x.kind, x.text]),
    [
      ["assistant", "other", ""],
      ["assistant", "other", ""],
    ],
  );
  for (const bad of ["not json", "[]", "null", "42", '{"type":"user"}', '{"type":"user","message":{"content":{}}}', '{"type":"assistant","message":"x"}'])
    for (const it of simplifyLine(bad, 9, tools)) {
      assert.equal(it.kind, "other", bad);
      assert.equal(it.text, "");
    }
});

test("transcript: text limits (4000, tool results 1500), surrogate pairs kept whole", () => {
  const tools = new Map<string, string>();
  const long = { type: "user", message: { role: "user", content: "x".repeat(TEXT_MAX + 10) } };
  const it = simplifyLine(JSON.stringify(long), 1, tools)[0];
  assert.equal(it.text.length, TEXT_MAX);
  assert.equal(it.truncated, true);
  const res = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "q", content: "y".repeat(5000) }] } };
  const r = simplifyLine(JSON.stringify(res), 2, tools)[0];
  assert.equal(r.text.length, TOOL_RESULT_MAX);
  assert.equal(r.truncated, true);
  const emoji = { type: "user", message: { role: "user", content: "a".repeat(TEXT_MAX - 1) + "😀" } };
  const e = simplifyLine(JSON.stringify(emoji), 3, tools)[0];
  assert.equal(e.text, "a".repeat(TEXT_MAX - 1));
});

function project(root: string, dir: string, lines: unknown[], id = SID): string {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  const f = path.join(root, dir, `${id}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  return f;
}

test("transcript: path rule (id pattern, ../, symlinks out of the root)", () => {
  const home = tmpDir();
  const root = path.join(home, ".claude", "projects");
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside, { recursive: true });
  project(root, "-home-joe-src-bridge", [L.user]);
  assert.ok(findTranscript(root, SID));
  for (const bad of ["../outside/x", "..", "a/b", "", "x".repeat(65), "1234567", SID + "/../" + SID, "zzzzzzzz", 12345678, null, "3f2a9c1e\n"])
    assert.equal(findTranscript(root, bad), null, String(bad));

  // A transcript that is a symlink to a file outside the root is refused.
  const OUT = "aaaaaaaa-0000-0000-0000-000000000000";
  fs.writeFileSync(path.join(outside, `${OUT}.jsonl`), JSON.stringify(L.user) + "\n");
  fs.mkdirSync(path.join(root, "-p2"));
  fs.symlinkSync(path.join(outside, `${OUT}.jsonl`), path.join(root, "-p2", `${OUT}.jsonl`));
  assert.equal(findTranscript(root, OUT), null);
  // So is a project folder that is a symlink to a folder outside.
  const OUT2 = "bbbbbbbb-0000-0000-0000-000000000000";
  fs.writeFileSync(path.join(outside, `${OUT2}.jsonl`), JSON.stringify(L.user) + "\n");
  fs.symlinkSync(outside, path.join(root, "-p3"));
  assert.equal(findTranscript(root, OUT2), null);
  assert.equal(readTranscript(root, OUT2, { after: null, limit: 10 }).found, false);
  // A symlink that stays inside the root is fine.
  const IN = "cccccccc-0000-0000-0000-000000000000";
  const real = project(root, "-p4", [L.user], IN);
  fs.mkdirSync(path.join(root, "-p5"));
  fs.symlinkSync(real, path.join(root, "-p5", `${IN}.jsonl`));
  assert.equal(findTranscript(root, IN), real);
  // A root that is itself a symlink is resolved first.
  const linkRoot = path.join(home, "projects-link");
  fs.symlinkSync(root, linkRoot);
  assert.equal(findTranscript(linkRoot, IN), fs.realpathSync(real));
  // A directory named like a transcript is not a file.
  const DIRID = "dddddddd-0000-0000-0000-000000000000";
  fs.mkdirSync(path.join(root, "-p6", `${DIRID}.jsonl`), { recursive: true });
  assert.equal(findTranscript(root, DIRID), null);
  fs.rmSync(home, { recursive: true });
});

test("transcript: paging forwards, tail, before; partial last line left out", () => {
  const root = tmpDir();
  const lines: unknown[] = [L.summary, L.snapshot, L.user, L.assistant, L.toolResult, "{broken json", L.system];
  const f = project(root, "-x", lines);
  const all = readTranscript(root, SID, { after: 0, limit: 200 });
  assert.equal(all.found, true);
  assert.deepEqual(
    all.items.map((x) => [x.i, x.kind]),
    [
      [1, "other"],
      [2, "other"],
      [3, "text"],
      [4, "text"],
      [4, "tool_use"],
      [5, "tool_result"],
      [6, "other"],
      [7, "text"],
    ],
  );
  assert.equal(all.next, 7);
  assert.equal(all.more, false);
  assert.equal(all.items[5].tool, "Bash");

  // Pages never split one line's items.
  const p1 = readTranscript(root, SID, { after: 2, limit: 2 });
  assert.deepEqual(
    p1.items.map((x) => x.i),
    [3],
  );
  assert.equal(p1.next, 3);
  assert.equal(p1.more, true);
  const p2 = readTranscript(root, SID, { after: 3, limit: 2 });
  assert.deepEqual(
    p2.items.map((x) => x.i),
    [4, 4],
  );

  // Tail: newest items; `first` lets the screen load earlier ones.
  const tail = readTranscript(root, SID, { after: null, limit: 2 });
  assert.deepEqual(
    tail.items.map((x) => x.i),
    [6, 7],
  );
  assert.equal(tail.next, 7);
  assert.equal(tail.first, 6);
  const earlier = readTranscript(root, SID, { after: null, before: 6, limit: 3 });
  assert.deepEqual(
    earlier.items.map((x) => [x.i, x.kind, x.tool]),
    [
      [4, "text", null],
      [4, "tool_use", "Bash"],
      [5, "tool_result", "Bash"],
    ],
    "tool names found when reading backwards",
  );

  // Nothing new yet; then a line being written (no newline) is not returned until complete.
  assert.deepEqual(readTranscript(root, SID, { after: 7, limit: 10 }).items, []);
  assert.equal(readTranscript(root, SID, { after: 7, limit: 10 }).next, 7);
  fs.appendFileSync(f, JSON.stringify(L.user).slice(0, 20));
  assert.deepEqual(readTranscript(root, SID, { after: 7, limit: 10 }).items, []);
  fs.appendFileSync(f, JSON.stringify(L.user).slice(20) + "\n");
  const fresh = readTranscript(root, SID, { after: 7, limit: 10 });
  assert.deepEqual(
    fresh.items.map((x) => [x.i, x.text]),
    [[8, "Why does the build fail?"]],
  );
  // A rewritten (shorter) file is re-indexed.
  fs.writeFileSync(f, JSON.stringify(L.system) + "\n");
  assert.deepEqual(
    readTranscript(root, SID, { after: 0, limit: 10 }).items.map((x) => x.text),
    ["Conversation compacted"],
  );
  assert.equal(readTranscript(root, "eeeeeeee-0000-0000-0000-000000000000", { after: null, limit: 10 }).found, false);
  fs.rmSync(root, { recursive: true });
});

test("transcript: at most 200 items and 256 KB per request", () => {
  const root = tmpDir();
  const many = Array.from({ length: 500 }, (_, k) => ({ type: "user", timestamp: "t", message: { role: "user", content: `m${k}` } }));
  project(root, "-m", many);
  const r = readTranscript(root, SID, { after: 0, limit: 1000 });
  assert.equal(r.items.length, 200);
  assert.equal(r.next, 200);
  const big = Array.from({ length: 300 }, () => ({ type: "user", message: { role: "user", content: "z".repeat(3900) } }));
  project(root, "-m", big);
  const b = readTranscript(root, SID, { after: 0, limit: 200 });
  assert.ok(Buffer.byteLength(JSON.stringify(b.items)) <= 256 * 1024);
  assert.ok(b.items.length < 200 && b.items.length > 30);
  const t = readTranscript(root, SID, { after: null, limit: 200 });
  assert.ok(Buffer.byteLength(JSON.stringify(t.items)) <= 256 * 1024);
  assert.equal(t.items[t.items.length - 1].i, 300);
  fs.rmSync(root, { recursive: true });
});
