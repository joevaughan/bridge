// TmuxProvider against real tmux (private server) and the conformance harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runProviderConformance } from "../conformance";
import { PrivateTmux, TMUX_MISSING, sleep } from "../testkit";
import { TmuxProvider } from "./provider";

test("TmuxProvider passes the conformance harness (terminal running cat)", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  try {
    t.newSession("conf", 80, 24, "cat");
    t.newSession("bystander", 80, 24, "cat");
    const p = new TmuxProvider({ args: t.tmux.args });
    const r = await runProviderConformance(p, { name: "conf" });
    assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1));
    assert.match(r.checks.find((c) => c.name.startsWith("resize"))!.detail, /^applied: 85x26/);
    await sleep(300);
    assert.equal(t.run("list-sessions", "-F", "#{session_name}").trim(), "bystander", "the echo terminal ended; nothing else touched");
    assert.equal(t.clients().length, 0, "no control client left");
    assert.equal(t.windowSize("bystander"), "80x24");
  } finally {
    t.kill();
  }
});

test("TmuxProvider: list, open by name, availability", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  try {
    const p = new TmuxProvider({ args: t.tmux.args });
    assert.equal(p.kind, "tmux");
    assert.equal(await p.available(), true);
    assert.match(String(await p.version()), /^\d/);
    assert.deepEqual(await p.list(), []);
    t.newSession("one", 90, 30);
    const l = await p.list();
    assert.deepEqual(
      l.map((s) => [s.name, s.panes[0].cols, s.panes[0].rows]),
      [["one", 90, 30]],
    );
    const h = await p.open("one", { cols: 40, rows: 10 });
    assert.deepEqual([h.cols, h.rows], [90, 30]);
    assert.ok((await h.snapshot()) instanceof Uint8Array);
    h.close();
    h.close();
    await assert.rejects(p.open("nope", { cols: 80, rows: 24 }), { code: "no_such_session" });
    const old = new TmuxProvider({ bin: "/nonexistent/tmux" });
    assert.equal(await old.available(), false);
  } finally {
    t.kill();
  }
});
