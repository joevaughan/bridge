// 2.3 in the agent core, with a fake provider and a fake hub (no tmux):
// caps and hello, the host's switches, op relay, launch frames across a
// reconnect. Runs on Node 22/24 and Windows (library subset).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, type CreateAgentOptions } from "./core";
import type { LaunchEvent, OpResult, SessionOps } from "./provider";
import { FakeEchoProvider, hubRefuses } from "./testfakes";
import { FakeHub, waitFor } from "./testkit";

class FakeOps implements SessionOps {
  calls: [string, Record<string, unknown>][] = [];
  cb: ((e: LaunchEvent) => void) | null = null;
  stopped = false;
  launchable = true;
  async launchInfo() {
    return this.launchable ? { modes: ["default", "plan"], default_mode: "plan", roots: ["/srv"] } : null;
  }
  async canSteer() {
    return true;
  }
  steerModes() {
    return ["default", "plan"];
  }
  async request(op: string, req: Record<string, unknown>): Promise<OpResult> {
    this.calls.push([op, req]);
    if (op === "session.prompt") return { ok: false, error: { code: "dialog_open", message: "x", state: "permission" } };
    if (op === "session.mode") return { ok: true, mode: "plan" };
    if (op === "session.end") return { ok: false, error: { code: "Not A Code!" } };
    return { ok: true, session_id: "s", tmux: "bridge-x", pane: "%1" };
  }
  onLaunchEvent(cb: (e: LaunchEvent) => void) {
    this.cb = cb;
  }
  async stop() {
    this.stopped = true;
  }
}

function provider(ops: SessionOps | null): FakeEchoProvider {
  const p = new FakeEchoProvider();
  if (ops) Object.defineProperty(p, "sessions", { value: ops });
  return p;
}

async function rig(p: FakeEchoProvider | null, over: Partial<CreateAgentOptions> = {}) {
  const hub = await FakeHub.start();
  const all: Record<string, unknown>[] = [];
  hub.wss.on("connection", (ws) => ws.on("message", (d) => all.push(JSON.parse(String(d)))));
  const agent = createAgent({
    url: hub.url,
    host: "pyra",
    token: () => "tok-secret",
    terminals: p,
    transcripts: false,
    procs: async () => [],
    systemNode: async () => null,
    versions: async () => ({ node: "26.15.0", os: { platform: "linux", release: "x" }, tmux: "3.5a", claude: null }),
    backoff: [0.05],
    ...over,
  });
  agent.start();
  await hub.next((f) => f.t === "inventory");
  return { hub, all, agent };
}

const ask = async (hub: FakeHub, id: number, op: string, extra: Record<string, unknown> = {}) => {
  hub.send({ t: "req", id, op, ...extra });
  return hub.next((f) => f.t === "res" && f.id === id);
};

test("2.3: off by default: no caps, no launch/steer in hello, every op not_allowed, provider never called", async () => {
  const ops = new FakeOps();
  const r = await rig(provider(ops));
  try {
    const hello = r.all.find((f) => f.t === "hello")!;
    assert.deepEqual(hello.caps, ["inventory", "terminals", "keys"]);
    assert.ok(!("launch" in hello) && !("steer" in hello));
    let id = 1;
    for (const op of ["session.launch", "launch.trust", "fs.dirs", "session.prompt", "session.interrupt", "session.end", "session.mode"])
      assert.equal(((await ask(r.hub, id++, op)).error as { code: string }).code, "not_allowed", op);
    assert.equal(ops.calls.length, 0);
  } finally {
    await r.agent.stop();
    await r.hub.stop();
  }
});

test("2.3: a provider without session ops: caps not advertised even when allowed; ops not_allowed", async () => {
  const r = await rig(provider(null), { allow: { launch: true, steer: true } });
  try {
    assert.deepEqual(r.all.find((f) => f.t === "hello")!.caps, ["inventory", "terminals", "keys"]);
    assert.equal(((await ask(r.hub, 1, "session.prompt", { pane: "%1" })).error as { code: string }).code, "not_allowed");
  } finally {
    await r.agent.stop();
    await r.hub.stop();
  }
});

test("2.3: allowed: caps, hello.launch and hello.steer, ops relayed with clean results", async () => {
  const ops = new FakeOps();
  const r = await rig(provider(ops), { allow: { launch: true, steer: true } });
  try {
    const hello = r.all.find((f) => f.t === "hello")!;
    assert.deepEqual(hello.caps, ["inventory", "terminals", "keys", "launch", "steer"]);
    assert.deepEqual(hello.launch, { modes: ["default", "plan"], default_mode: "plan", roots: ["/srv"] });
    assert.deepEqual(hello.steer, { modes: ["default", "plan"] });
    assert.equal(hubRefuses(hello), null);
    assert.deepEqual(await ask(r.hub, 1, "session.prompt", { pane: "%1", socket: "/tmp/s", text: "hi" }), { t: "res", id: 1, ok: false, error: { code: "dialog_open", message: "x", state: "permission" } });
    assert.deepEqual(await ask(r.hub, 2, "session.mode", { pane: "%1", mode: "plan" }), { t: "res", id: 2, ok: true, mode: "plan" });
    assert.deepEqual(await ask(r.hub, 3, "session.end", { pane: "%1" }), { t: "res", id: 3, ok: false, error: { code: "tmux_failed" } });
    assert.equal(ops.calls[0][1].text, "hi");
  } finally {
    await r.agent.stop();
    await r.hub.stop();
  }
  assert.equal(ops.stopped, true, "stop() reaches the provider's session ops");
});

test("2.3: launch not possible (old tmux): no launch cap, launch ops not_allowed, steer still on", async () => {
  const ops = new FakeOps();
  ops.launchable = false;
  const r = await rig(provider(ops), { allow: { launch: true, steer: true } });
  try {
    assert.deepEqual(r.all.find((f) => f.t === "hello")!.caps, ["inventory", "terminals", "keys", "steer"]);
    assert.equal(((await ask(r.hub, 1, "session.launch")).error as { code: string }).code, "not_allowed");
  } finally {
    await r.agent.stop();
    await r.hub.stop();
  }
});

test("2.3: launch frames: sent when connected, queued while not; an open trust question is asked again after a reconnect", async () => {
  const ops = new FakeOps();
  const r = await rig(provider(ops), { allow: { launch: true } });
  try {
    ops.cb!({ launch: "L1", state: "needs_trust", cwd: "/srv/a" });
    assert.deepEqual(await r.hub.next((f) => f.t === "launch"), { t: "launch", launch: "L1", state: "needs_trust", cwd: "/srv/a" });
    r.hub.welcome = null; // the next connection waits for welcome
    r.hub.dropAll();
    await waitFor(() => r.hub.sockets.length === 2, 5000, "reconnected");
    ops.cb!({ launch: "L2", state: "failed", code: "exited" });
    ops.cb!({ launch: "L3", state: "running" });
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(r.all.filter((f) => f.t === "launch").length, 1, "nothing sent before welcome");
    r.hub.send({ t: "welcome", v: 1, inventory_interval_s: 15, features: {} });
    await waitFor(() => r.all.filter((f) => f.t === "launch").length === 4, 5000, "flushed");
    assert.deepEqual(
      r.all.filter((f) => f.t === "launch").map((f) => [f.launch, f.state]),
      [
        ["L1", "needs_trust"],
        ["L2", "failed"],
        ["L3", "running"],
        ["L1", "needs_trust"],
      ],
    );
    ops.cb!({ launch: "L1", state: "running" });
    await r.hub.next((f) => f.t === "launch" && f.launch === "L1" && f.state === "running");
  } finally {
    await r.agent.stop();
    await r.hub.stop();
  }
});
