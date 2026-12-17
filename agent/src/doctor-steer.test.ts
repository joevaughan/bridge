// doctor with launch and steer on: reports them, checks tmux and the configured claude, starts no Claude session.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { doctor } from "./doctor";
import { PrivateTmux, TMUX_MISSING, tmpDir } from "./testkit";
import { Standin } from "./testkit-steer";

test("doctor: launch/steer lines; a missing claude binary and root are problems; no session is started", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  const s = new Standin();
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, "tok"), "x", { mode: 0o600 });
    // doctor's own "claude --version" line uses this one; launch.claude (the stand-in) must never be run.
    const versionOnly = path.join(dir, "claude-version");
    fs.writeFileSync(versionOnly, '#!/bin/sh\necho "2.1.351 (Claude Code)"\n', { mode: 0o755 });
    const write = (launch: Record<string, unknown>) =>
      fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ url: "wss://b.example", host: "pyra", token_file: path.join(dir, "tok"), allow: { launch: true, steer: true }, launch, steer: { modes: ["plan"] } }));
    write({ roots: [dir], claude: s.claude, modes: ["default", "plan"] });
    let lines: string[] = [];
    await doctor({ configPath: path.join(dir, "c.json"), offline: true, tmux: t.tmux, claudeBin: versionOnly, out: (l) => lines.push(l) });
    const pick = (re: RegExp) => lines.find((l) => re.test(l)) ?? "";
    assert.match(pick(/ config /), /\(host pyra, wss:\/\/b\.example; launch on, steer on\)$/);
    assert.match(pick(/launch\/steer:/), /^ok {6}launch\/steer: tmux \S+ has new-session -e/);
    assert.equal(pick(/launch: claude binary/), `ok      launch: claude binary ${s.claude}`);
    assert.match(pick(/launch: roots/), /^ok {6}launch: roots .*; modes default, plan; at most 8 sessions$/);
    assert.equal(pick(/steer: modes/), "ok      steer: modes plan");
    assert.deepEqual(fs.readdirSync(s.dir).filter((f) => f !== "bin"), [], "the stand-in was never started");
    write({ roots: [path.join(dir, "nope")], claude: "/nonexistent/claude" });
    lines = [];
    const code = await doctor({ configPath: path.join(dir, "c.json"), offline: true, tmux: t.tmux, claudeBin: versionOnly, out: (l) => lines.push(l) });
    assert.equal(code, 1);
    assert.match(pick(/launch: claude binary/), /^PROBLEM launch: claude binary "\/nonexistent\/claude" not found/);
    assert.match(pick(/launch: roots/), /^PROBLEM launch: roots that are not folders: /);
  } finally {
    t.kill();
    s.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
