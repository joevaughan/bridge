// withSessionOps: another provider's terminals plus session operations, as
// agent-shell uses it (section 21). Caps and hello through the real agent
// core and a fake hub; no tmux. Runs on Windows and Node 22/24.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withSessionOps } from "./combine";
import { createAgent } from "./core";
import type { LaunchEvent, OpResult, SessionOps, TerminalProvider } from "./provider";
import { FakeEchoProvider } from "./testfakes";
import { FakeHub } from "./testkit";

class Ops implements SessionOps {
  calls: string[] = [];
  constructor(private launchable = true) {}
  async launchInfo() {
    return this.launchable ? { modes: ["default", "plan"], default_mode: "default", roots: ["E:\\src"] } : null;
  }
  async canSteer() {
    return true;
  }
  steerModes() {
    return ["plan"];
  }
  async request(op: string, req: Record<string, unknown>): Promise<OpResult> {
    this.calls.push(`${op} ${String(req.session ?? "")}`);
    return { ok: true, outcome: "sent" };
  }
  onLaunchEvent(_cb: (e: LaunchEvent) => void) {}
  async stop() {}
}

async function hello(p: TerminalProvider, allow = { launch: true, steer: true }) {
  const hub = await FakeHub.start();
  const agent = createAgent({
    url: hub.url,
    host: "fyre",
    token: () => "t",
    terminals: p,
    allow,
    transcripts: false,
    procs: async () => [],
    systemNode: async () => null,
    versions: async () => ({ node: "26.15.0", os: { platform: "win32", release: "10" }, tmux: null, claude: null }),
    backoff: [0.05],
  });
  agent.start();
  const h = await hub.next((f) => f.t === "hello");
  return { hub, agent, h };
}

test("withSessionOps: terminals and keys from the provider, launch and steer from the operations; ops relayed with session", async () => {
  const ops = new Ops();
  const shell = new FakeEchoProvider();
  const p = withSessionOps(shell, ops);
  assert.equal(p.kind, "fake");
  assert.equal(p.sessions, ops);
  const { hub, agent, h } = await hello(p);
  try {
    assert.deepEqual(h.caps, ["inventory", "terminals", "keys", "launch", "steer"]);
    assert.equal(h.terminal_kind, "fake");
    assert.deepEqual(h.launch, { modes: ["default", "plan"], default_mode: "default", roots: ["E:\\src"] });
    assert.deepEqual(h.steer, { modes: ["plan"] });
    await hub.next((f) => f.t === "inventory");
    hub.send({ t: "req", id: 1, op: "session.prompt", pane: "%1", session: "bridge-0000abcd", socket: "/tmp/psmux-1/default", text: "hi there" });
    assert.deepEqual(await hub.next((f) => f.t === "res" && f.id === 1), { t: "res", id: 1, ok: true, outcome: "sent" });
    assert.deepEqual(ops.calls, ["session.prompt bridge-0000abcd"]);
  } finally {
    await agent.stop();
    await hub.stop();
  }
});

test("withSessionOps: terminals unavailable still leaves launch/steer; launch off leaves steer; switches off leave none", async () => {
  const shell = new FakeEchoProvider();
  const off = Object.assign(Object.create(shell) as FakeEchoProvider, { available: async () => false });
  for (const [p, allow, caps] of [
    [withSessionOps(off, new Ops()), { launch: true, steer: true }, ["inventory", "launch", "steer"]],
    [withSessionOps(shell, new Ops(false)), { launch: true, steer: true }, ["inventory", "terminals", "keys", "steer"]],
    [withSessionOps(shell, new Ops()), { launch: false, steer: false }, ["inventory", "terminals", "keys"]],
  ] as [TerminalProvider, { launch: boolean; steer: boolean }, string[]][]) {
    const { hub, agent, h } = await hello(p, allow);
    try {
      assert.deepEqual(h.caps, caps);
    } finally {
      await agent.stop();
      await hub.stop();
    }
  }
  assert.throws(() => withSessionOps({} as TerminalProvider, new Ops()), TypeError);
  assert.throws(() => withSessionOps(shell, {} as SessionOps), TypeError);
});
