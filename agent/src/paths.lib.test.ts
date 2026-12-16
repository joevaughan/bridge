// Config and transcript path rules, including Windows paths. Runs on every
// platform (the library subset).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkUrl, expandHome, looseMode, parseConfig } from "./config";
import { claudeProcs } from "./procs";
import { defaultProjectsRoot, findTranscript, isInside, readTranscript } from "./transcript";
import { parseNodeVersion } from "./meta";
import { tmpDir } from "./testkit";

const SID = "3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab";

test("paths: containment with Windows rules (path.win32), on any platform", () => {
  const w = path.win32;
  const root = "C:\\Users\\joe\\.claude\\projects";
  assert.equal(isInside(root, "C:\\Users\\joe\\.claude\\projects\\-C-src\\x.jsonl", w), true);
  assert.equal(isInside(root, "c:\\users\\JOE\\.claude\\projects\\p\\x.jsonl", w), true, "case-insensitive");
  assert.equal(isInside(root, root, w), false);
  assert.equal(isInside(root, "C:\\Users\\joe\\.claude\\projects-evil\\x.jsonl", w), false);
  assert.equal(isInside(root, "C:\\Users\\joe\\.claude\\x.jsonl", w), false);
  assert.equal(isInside(root, "C:\\Users\\joe\\.claude\\projects\\..\\secret.jsonl", w), false);
  assert.equal(isInside(root, "D:\\Users\\joe\\.claude\\projects\\p\\x.jsonl", w), false, "another drive");
  assert.equal(isInside(root, "\\\\server\\share\\x.jsonl", w), false, "UNC path");
  const p = path.posix;
  assert.equal(isInside("/home/joe/.claude/projects", "/home/joe/.claude/projects/p/x.jsonl", p), true);
  assert.equal(isInside("/home/joe/.claude/projects", "/home/joe/.claude/projects2/x.jsonl", p), false);
  assert.equal(isInside("/home/joe/.claude/projects", "/home/joe/.claude/projects/..x/y", p), true, "a folder named ..x is inside");
});

test("paths: defaults come from the home folder (USERPROFILE on Windows)", () => {
  assert.equal(defaultProjectsRoot(), path.join(os.homedir(), ".claude", "projects"));
  assert.equal(expandHome("~/t"), path.join(os.homedir(), "t"));
  assert.equal(expandHome("~\\t", "win32"), path.join(os.homedir(), "t"));
  assert.equal(expandHome("~\\t", "linux"), "~\\t");
  const tokenFile = process.platform === "win32" ? "C:\\Users\\joe\\.bridge-token" : "/home/joe/.bridge-token";
  assert.equal(parseConfig(JSON.stringify({ url: "wss://b.example", host: "fyre", token_file: tokenFile })).tokenFile, tokenFile);
  assert.equal(checkUrl("ws://localhost:1"), "ws://localhost:1");
});

test("paths: Windows specifics: no Claude process discovery, no token mode check", async () => {
  assert.deepEqual(await claudeProcs("win32"), []);
  const d = tmpDir();
  const f = path.join(d, "tok");
  fs.writeFileSync(f, "x");
  if (process.platform !== "win32") fs.chmodSync(f, 0o644);
  assert.equal(looseMode(f, "win32"), null);
  fs.rmSync(d, { recursive: true });
  assert.equal(parseNodeVersion("v22.12.0\n"), "22.12.0");
  assert.equal(parseNodeVersion("v26.15.0-nightly2026"), "26.15.0-nightly2026");
  assert.equal(parseNodeVersion("bash: node: not found"), null);
  assert.equal(parseNodeVersion(null), null);
});

/** A link that works without privileges on Windows: a junction for folders; files may need Developer Mode. */
function link(target: string, at: string, dir: boolean): boolean {
  try {
    fs.symlinkSync(target, at, dir ? "junction" : "file");
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM" && process.platform === "win32") return false;
    throw e;
  }
}

test("paths: transcripts are found only inside the projects folder, after resolving links", () => {
  const home = tmpDir();
  const root = path.join(home, ".claude", "projects");
  const outside = path.join(home, "outside");
  fs.mkdirSync(path.join(root, "-C-src-bridge"), { recursive: true });
  fs.mkdirSync(outside);
  const line = JSON.stringify({ type: "user", timestamp: "t", message: { role: "user", content: "hello" } }) + "\n";
  fs.writeFileSync(path.join(root, "-C-src-bridge", `${SID}.jsonl`), line);
  assert.ok(findTranscript(root, SID));
  assert.equal(readTranscript(root, SID, { after: null, limit: 5 }).items[0].text, "hello");
  for (const bad of ["..\\..\\x", "../x", "a\\b", "C:\\x", SID + "\\..", "", "zzzzzzzz"]) assert.equal(findTranscript(root, bad), null, bad);
  // A project folder that links (junction on Windows) to a folder outside is refused.
  const OUT = "bbbbbbbb-0000-0000-0000-000000000000";
  fs.writeFileSync(path.join(outside, `${OUT}.jsonl`), line);
  if (link(outside, path.join(root, "-linked"), true)) assert.equal(findTranscript(root, OUT), null);
  // A transcript file that links outside is refused (skipped where file links need privileges).
  const OUT2 = "cccccccc-0000-0000-0000-000000000000";
  fs.writeFileSync(path.join(outside, `${OUT2}.jsonl`), line);
  fs.mkdirSync(path.join(root, "-p2"));
  if (link(path.join(outside, `${OUT2}.jsonl`), path.join(root, "-p2", `${OUT2}.jsonl`), false)) assert.equal(findTranscript(root, OUT2), null);
  fs.rmSync(home, { recursive: true, force: true });
});
