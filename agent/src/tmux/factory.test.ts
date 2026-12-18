// createSessionOps (section 21, for agent-shell): the flavour and version
// decide whether there are operations at all. Fake psmux binaries answer -V
// only; the tmux case runs real tmux on a private server.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ConfigError } from "../config";
import { PrivateTmux, TMUX_MISSING, tmpDir } from "../testkit";
import { createSessionOps, muxDoctor } from "./factory";
import { TmuxProvider } from "./provider";

function fakeBin(dir: string, name: string, out: string): string {
  const f = path.join(dir, name);
  fs.writeFileSync(f, `#!/bin/sh\nprintf '${out}'\n`, { mode: 0o755 });
  return f;
}

test("createSessionOps: psmux 3.4.0 → operations (flavour psmux); older or missing → null with a reason; launch off without a token claude", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir();
  try {
    const ok = await createSessionOps({ bin: fakeBin(dir, "psmux", "tmux 3.4.0\\npsmux 3.4.0 (20aa1d7 2026-10-13)\\n"), args: ["-L", "bridge"], launch: { claude: "claude" } });
    assert.ok(ok.ops);
    assert.deepEqual(ok.ops && [ok.flavour, ok.version, ok.launchOff], ["psmux", "3.4.0", null]);
    assert.equal(await ok.ops!.canSteer(), true);
    // On psmux a pane alone is never enough.
    assert.deepEqual(await ok.ops!.request("session.prompt", { pane: "%1", socket: "/tmp/psmux-1/bridge", text: "hello" }), { ok: false, error: { code: "not_steerable", message: "psmux needs the session's name (the hook's tmux_session)" } });
    const spaced = await createSessionOps({ bin: path.join(dir, "psmux"), launch: { claude: "/opt/my tools/claude" } });
    assert.ok(spaced.ops);
    assert.match(String(spaced.ops && spaced.launchOff), /cannot be passed to psmux safely/);
    assert.equal(await spaced.ops!.launchInfo(), null);
    assert.equal(await spaced.ops!.canSteer(), true, "steering does not depend on launch.claude");
    const old = await createSessionOps({ bin: fakeBin(dir, "psmux-old", "tmux 3.3\\npsmux 3.3.9 (x)\\n") });
    assert.deepEqual(old, { ops: null, reason: "psmux 3.3.9 is too old: 3.4.0 or newer is needed" });
    const missing = await createSessionOps({ bin: path.join(dir, "nope") });
    assert.equal(missing.ops, null);
    await assert.rejects(createSessionOps({ bin: "psmux", launch: { modes: ["bypassPermissions"] } }), ConfigError);
    await assert.rejects(createSessionOps({ bin: "" }), ConfigError);
    await assert.rejects(createSessionOps({ bin: "psmux", args: [1 as unknown as string] }), ConfigError);
    // The daemon's terminals refuse psmux (its control mode differs; a bare %N reaches the newest session).
    assert.equal(await new TmuxProvider({ bin: path.join(dir, "psmux") }).available(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createSessionOps: real tmux → operations (flavour tmux)", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  try {
    t.newSession("keepalive");
    const r = await createSessionOps({ bin: "tmux", args: t.tmux.args });
    assert.ok(r.ops);
    assert.equal(r.ops && r.flavour, "tmux");
    assert.equal(await new TmuxProvider({ args: t.tmux.args }).available(), true);
  } finally {
    t.kill();
  }
});

test("muxDoctor: version, NO_COLOR in the server's global environment, launch.claude's rule", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  const dir = tmpDir();
  try {
    const before = await muxDoctor(t.tmux, "/nonexistent/claude");
    assert.match(before[0].text, new RegExp(`^tmux \\S+ \\(tmux, namespace ${t.socket}\\)$`));
    assert.deepEqual(before[1], { ok: true, text: "NO_COLOR: not checked (no server running in this namespace yet)" });
    assert.deepEqual(before.at(-1), { ok: false, text: 'claude binary "/nonexistent/claude" not found' });
    t.newSession("keepalive");
    assert.deepEqual((await muxDoctor(t.tmux, "claude"))[1], { ok: true, text: "NO_COLOR: not in the server's global environment" });
    t.run("set-environment", "-g", "NO_COLOR", "1");
    const nc = await muxDoctor(t.tmux, "claude");
    assert.equal(nc[1].ok, false);
    assert.match(nc[1].text, /^NO_COLOR is in the server's global environment/);
    const psmux = fakeBin(dir, "psmux", "tmux 3.4.0\\npsmux 3.4.0 (x)\\n");
    const lines = await muxDoctor({ bin: psmux, args: ["-L", "bridgeproof"] }, "C:\\Program Files\\claude.exe");
    assert.deepEqual(lines[0], { ok: true, text: `psmux 3.4.0 (${psmux}, namespace bridgeproof)` });
    assert.equal(lines.find((l) => /argument rule/.test(l.text))?.ok, false);
    assert.equal((await muxDoctor({ bin: psmux, args: [] }, "claude")).find((l) => /argument rule/.test(l.text))?.ok, true);
  } finally {
    t.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
