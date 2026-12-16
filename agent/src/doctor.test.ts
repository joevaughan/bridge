import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { doctor, nodeOk } from "./doctor";
import { FakeHub, PrivateTmux, TMUX_MISSING, tmpDir } from "./testkit";

const TOKEN = "doctor-secret-token-8c1f";

function setup(url: string) {
  const dir = tmpDir();
  const tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ url, host: "feng", token_file: tokenFile }));
  const claudeBin = path.join(dir, "claude");
  fs.writeFileSync(claudeBin, '#!/bin/sh\necho "2.1.3 (Claude Code)"\n', { mode: 0o755 });
  return { dir, configPath, claudeBin, tokenFile };
}

test("doctor: node version floor", () => {
  assert.equal(nodeOk("26.15.0"), true);
  assert.equal(nodeOk("v26.16.1"), true);
  assert.equal(nodeOk("27.0.0"), true);
  assert.equal(nodeOk("26.14.9"), false);
  assert.equal(nodeOk("22.11.0"), false);
});

test("doctor --offline: all good, round trip leaves nothing behind", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  const s = setup("wss://bridge.example");
  try {
    t.newSession("someone-elses-session"); // must not be touched
    const lines: string[] = [];
    const code = await doctor({ configPath: s.configPath, offline: true, tmux: t.tmux, claudeBin: s.claudeBin, out: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.match(lines[0], /^ok {6}node /);
    assert.match(lines[1], /^ok {6}tmux \d/);
    assert.match(lines[2], /^ok {6}claude 2\.1\.3 /);
    assert.match(lines[3], /^ok {6}config /);
    assert.match(lines[4], /^ok {6}token file .* readable$/);
    assert.match(lines[5], /^ok {6}terminal round trip: bridge-doctor-\d+: hello echoed, resized 80x24 -> 100x30, closed$/);
    assert.equal(lines[6], "doctor: all good");
    assert.equal(lines.length, 7, "no hub line with --offline");
    assert.ok(!lines.join("\n").includes(TOKEN));
    assert.equal(t.run("list-sessions", "-F", "#{session_name}").trim(), "someone-elses-session");
    assert.equal(t.clients().length, 0);
  } finally {
    t.kill();
    fs.rmSync(s.dir, { recursive: true });
  }
});

test("doctor: hub check (welcome, token refused), loose token mode, too-old tmux", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  const hub = await FakeHub.start();
  const s = setup(hub.url);
  try {
    let lines: string[] = [];
    let code = await doctor({ configPath: s.configPath, offline: false, tmux: t.tmux, claudeBin: s.claudeBin, out: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.ok(lines.some((l) => /^ok {6}hub ws:\/\/127\.0\.0\.1:\d+\/agent: reachable, token accepted \(welcome received\)$/.test(l)));
    assert.equal(hub.upgrades[0].headers.authorization, `Bearer ${TOKEN}`);

    hub.refuse = 401;
    fs.chmodSync(s.tokenFile, 0o644);
    lines = [];
    code = await doctor({ configPath: s.configPath, offline: false, tmux: t.tmux, claudeBin: s.claudeBin, out: (l) => lines.push(l) });
    assert.equal(code, 1);
    assert.ok(lines.some((l) => l.startsWith("PROBLEM hub ") && l.endsWith("token refused (HTTP 401)")));
    assert.ok(lines.some((l) => l.startsWith("PROBLEM token file") && l.includes("mode 644")));
    assert.equal(lines[lines.length - 1], "doctor: 2 problem(s)");
    assert.ok(!lines.join("\n").includes(TOKEN));

    const oldTmux = path.join(s.dir, "tmux");
    fs.writeFileSync(oldTmux, '#!/bin/sh\necho "tmux 3.1c"\n', { mode: 0o755 });
    lines = [];
    code = await doctor({ configPath: path.join(s.dir, "missing.json"), offline: true, tmux: { bin: oldTmux, args: [] }, claudeBin: path.join(s.dir, "nope"), out: (l) => lines.push(l) });
    assert.equal(code, 1);
    assert.match(lines[1], /^PROBLEM tmux 3\.1c at .* is too old \(needs >= 3\.2\)$/);
    assert.match(lines[2], /^PROBLEM claude not found/);
    assert.match(lines[3], /^PROBLEM config: cannot read config/);
    assert.match(lines[5], /^PROBLEM terminal round trip: not run/);
    assert.equal(lines[lines.length - 1], "doctor: 5 problem(s)");
  } finally {
    await hub.stop();
    t.kill();
    fs.rmSync(s.dir, { recursive: true });
  }
});
