// The agent core (createAgent) with fake providers and a fake hub. No tmux:
// runs on Node 22/24 and Windows (the library subset, *.lib.test.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, normaliseList, reasonWord, type CreateAgentOptions } from "./core";
import type { AgentState } from "./core";
import type { Mode, TerminalHandle, TerminalInfo, TerminalProvider } from "./provider";
import { FakeEchoProvider, FakeHandle, hubRefuses } from "./testfakes";
import { FakeHub, sleep, waitFor } from "./testkit";

const TOKEN = "lib-secret-token-5b2e";

interface Rig {
  hub: FakeHub;
  all: Record<string, unknown>[];
  logs: string[];
  agent: ReturnType<typeof createAgent>;
}

async function rig(terminals: TerminalProvider | null, over: Partial<CreateAgentOptions> = {}): Promise<Rig> {
  const hub = await FakeHub.start();
  const all: Record<string, unknown>[] = [];
  hub.wss.on("connection", (ws) => ws.on("message", (d) => all.push(JSON.parse(String(d)))));
  const logs: string[] = [];
  const agent = createAgent({
    url: hub.url,
    host: "fyre",
    token: () => TOKEN,
    terminals,
    transcripts: false,
    log: (l) => logs.push(l),
    procs: async () => [],
    systemNode: async () => "22.12.0",
    versions: async () => ({ node: process.versions.node, os: { platform: "win32", release: "10" }, tmux: null, claude: null }),
    backoff: [0.05, 0.1],
    openTimeoutMs: 400,
    providerTimeoutMs: 400,
    ...over,
  });
  return { hub, all, logs, agent };
}

async function done(r: Rig): Promise<void> {
  await r.agent.stop();
  await r.hub.stop();
  // Everything the agent sent is something the hub accepts, and no secret went to the log.
  for (const f of r.all) assert.equal(hubRefuses(f), null, JSON.stringify(f).slice(0, 300));
  assert.ok(!r.logs.join("\n").includes(TOKEN));
}

async function connected(r: Rig): Promise<void> {
  r.agent.start();
  await r.hub.next((f) => f.t === "inventory");
}

async function opened(r: Rig, term: string | number, session: string) {
  r.hub.send({ t: "term.open", term, session, cols: 80, rows: 24 });
  return r.hub.next((f) => f.term === term && (f.t === "term.opened" || f.t === "term.error"));
}

test("lib: options are checked (url rule, host, token function)", () => {
  const base = { url: "wss://bridge.example", host: "fyre", token: () => "t" };
  assert.doesNotThrow(() => createAgent(base));
  assert.throws(() => createAgent({ ...base, url: "ws://192.168.1.5:8080" }), /ws:\/\//);
  assert.throws(() => createAgent({ ...base, url: "http://x" }), /wss/);
  assert.throws(() => createAgent({ ...base, host: "bad host" }), /host/);
  assert.throws(() => createAgent({ ...base, token: "t" as unknown as () => string }), /token/);
});

test("lib: hello carries runtime, system_node, terminal_kind; inventory is the provider's list; state events", async () => {
  const p = new FakeEchoProvider();
  p.add("joe/dev", 100, 30);
  let calls = 0;
  const r = await rig(p, {
    runtime: { name: "electron", version: "39.2.0" },
    token: async () => {
      calls++;
      return TOKEN;
    },
  });
  const states: AgentState[] = [];
  r.agent.on("state", (s) => states.push(s));
  try {
    await connected(r);
    const hello = r.all.find((f) => f.t === "hello")!;
    assert.deepEqual(
      { runtime: hello.runtime, system_node: hello.system_node, terminal_kind: hello.terminal_kind, caps: hello.caps, node: hello.node },
      { runtime: { name: "electron", version: "39.2.0" }, system_node: "22.12.0", terminal_kind: "fake", caps: ["inventory", "terminals", "keys"], node: process.versions.node },
    );
    assert.equal(r.hub.upgrades[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(calls, 1);
    const inv = r.all.find((f) => f.t === "inventory")!;
    assert.deepEqual(inv.tmux, [
      {
        id: "0",
        created: "2026-12-16T00:00:00.000Z",
        attached: 0,
        name: "joe/dev",
        panes: [{ id: "%0", window: null, active: true, tty: null, cwd: null, command: "cat", pid: null, cols: 100, rows: 30 }],
      },
    ]);
    assert.deepEqual(inv.claude, []);
    assert.equal(r.agent.state.connected, true);
    assert.equal(r.agent.state.lastError, null);
    assert.ok(states.some((s) => s.connected));
    // A hub restart: token asked for again, state goes down and up.
    r.hub.dropAll();
    await waitFor(() => calls >= 2 && r.agent.state.connected, 5000, "reconnect");
    assert.ok(states.some((s) => !s.connected));
  } finally {
    await done(r);
  }
  assert.equal(r.agent.state.connected, false);
});

test("lib: a token function that fails or returns junk is retried, never logged", async () => {
  let n = 0;
  const r = await rig(null, {
    token: () => {
      n++;
      if (n === 1) throw new Error(`boom ${TOKEN}`);
      if (n === 2) return "two words";
      return TOKEN;
    },
  });
  try {
    await connected(r);
    assert.ok(n >= 3);
    assert.ok(r.logs.some((l) => l.startsWith("cannot get the token")));
    const hello = r.all.find((f) => f.t === "hello")!;
    assert.deepEqual(hello.caps, ["inventory"], "no provider: no terminals; transcripts off");
    assert.equal(hello.terminal_kind, null);
  } finally {
    await done(r);
  }
});

test("lib: a name not in the provider's list is never opened", async () => {
  const p = new FakeEchoProvider();
  p.add("real");
  // This provider would open anything it is asked for.
  const calls: string[] = [];
  const open = p.open.bind(p);
  p.open = async (name, size) => {
    calls.push(name);
    return open("real", size);
  };
  const r = await rig(p);
  try {
    await connected(r);
    const e = await opened(r, "g", "ghost");
    assert.equal(e.t, "term.error");
    assert.equal(e.code, "no_such_session");
    assert.deepEqual(calls, [], "provider.open was not called");
    assert.equal((await opened(r, "ok", "real")).t, "term.opened");
    assert.deepEqual(calls, ["real"]);
  } finally {
    await done(r);
  }
});

test("lib: input and resize never reach the provider outside keys mode; allow.keys=false never asks for keys", async () => {
  const p = new FakeEchoProvider();
  p.add("t1", 90, 30);
  const r = await rig(p);
  try {
    await connected(r);
    const op = await opened(r, "a", "t1");
    assert.deepEqual([op.cols, op.rows], [90, 30]);
    const h = p.opened[0];
    r.hub.send({ t: "term.input", term: "a", data: Buffer.from("x").toString("base64") });
    r.hub.send({ t: "term.resize", term: "a", cols: 50, rows: 20 });
    const sz = await r.hub.next((f) => f.t === "term.size" && f.term === "a");
    assert.deepEqual([sz.cols, sz.rows], [90, 30], "watch: the real size is reported");
    await sleep(100);
    assert.equal(h.inputs.length, 0);
    assert.equal(h.resizes.length, 0);
    r.hub.send({ t: "term.mode", term: "a", mode: "keys" });
    assert.equal((await r.hub.next((f) => f.t === "term.mode")).mode, "keys");
    r.hub.send({ t: "term.input", term: "a", data: Buffer.from("hi\r").toString("base64") });
    r.hub.send({ t: "term.input", term: "a", data: Buffer.alloc(4097, 65).toString("base64") });
    r.hub.send({ t: "term.resize", term: "a", cols: 60, rows: 20 });
    await waitFor(() => h.inputs.length === 1 && h.resizes.length === 1, 3000, "forwarded in keys");
    await waitFor(() => r.hub.termData("a").includes("hi\r\n"), 3000, "echo");
    // Leaving keys stops input at once.
    r.hub.send({ t: "term.mode", term: "a", mode: "watch" });
    r.hub.send({ t: "term.input", term: "a", data: Buffer.from("late").toString("base64") });
    assert.equal((await r.hub.next((f) => f.t === "term.mode")).mode, "watch");
    await sleep(100);
    assert.equal(h.inputs.length, 1);
  } finally {
    await done(r);
  }
  const p2 = new FakeEchoProvider();
  p2.add("t1");
  const r2 = await rig(p2, { allow: { keys: false } });
  try {
    await connected(r2);
    assert.deepEqual(r2.all.find((f) => f.t === "hello")!.caps, ["inventory", "terminals"]);
    await opened(r2, "a", "t1");
    r2.hub.send({ t: "term.mode", term: "a", mode: "keys" });
    assert.equal((await r2.hub.next((f) => f.t === "term.mode")).mode, "watch");
    r2.hub.send({ t: "term.input", term: "a", data: Buffer.from("x").toString("base64") });
    await sleep(100);
    assert.ok(!p2.opened[0].modes.includes("keys"), "setMode('keys') never called");
    assert.equal(p2.opened[0].inputs.length, 0);
  } finally {
    await done(r2);
  }
});

test("lib: data after close is dropped; at most 4 handles; every handle closed on socket drop and on stop", async () => {
  const p = new FakeEchoProvider({ leakAfterClose: true });
  for (const n of ["a", "b", "c", "d", "e"]) p.add(n);
  const r = await rig(p);
  try {
    await connected(r);
    await opened(r, "a", "a");
    r.hub.send({ t: "term.close", term: "a", reason: "browser_closed" });
    await waitFor(() => p.opened[0].closed, 2000, "closed");
    const before = r.all.filter((f) => f.term === "a").length;
    // The leaky provider keeps delivering to the closed handle.
    p.terms.get("a")!.emit("after close");
    await sleep(100);
    assert.equal(r.all.filter((f) => f.term === "a").length, before, "nothing sent for a closed terminal");
    for (const n of ["b", "c", "d", "e"]) await opened(r, n, n);
    const e = await opened(r, "f", "a");
    assert.equal(e.code, "too_many");
    assert.equal(p.opened.filter((h) => !h.closed).length, 4);
    r.hub.dropAll();
    await waitFor(() => p.opened.every((h) => h.closed), 3000, "all closed on drop");
    await waitFor(() => r.hub.sockets.length === 2 && r.agent.state.connected, 5000, "reconnected");
    await opened(r, "g", "b");
    await r.agent.stop();
    assert.ok(p.opened.every((h) => h.closed), "all closed on stop");
  } finally {
    await done(r);
  }
});

/** A provider whose handle misbehaves in the ways given. */
function badProvider(make: (h: FakeHandle) => Partial<TerminalHandle>, flags = {}): FakeEchoProvider {
  const p = new FakeEchoProvider(flags);
  p.add("t");
  const open = p.open.bind(p);
  p.open = async (name, size) => {
    const h = (await open(name, size)) as FakeHandle;
    return Object.assign(h, make(h));
  };
  return p;
}

test("lib: a provider that throws from input, resize and setMode does not break the agent", async () => {
  const boom = () => {
    throw new Error("provider bug");
  };
  const p = badProvider(() => ({ input: boom, resize: boom }));
  const r = await rig(p);
  try {
    await connected(r);
    await opened(r, "a", "t");
    r.hub.send({ t: "term.mode", term: "a", mode: "keys" });
    assert.equal((await r.hub.next((f) => f.t === "term.mode")).mode, "keys");
    r.hub.send({ t: "term.input", term: "a", data: Buffer.from("x").toString("base64") });
    r.hub.send({ t: "term.resize", term: "a", cols: 70, rows: 20 });
    const sz = await r.hub.next((f) => f.t === "term.size");
    assert.deepEqual([sz.cols, sz.rows], [80, 24], "a resize that throws is reported as declined");
  } finally {
    await done(r);
  }
  const p2 = badProvider(() => ({ setMode: (() => Promise.reject(new Error("nope"))) as (m: Mode) => Promise<Mode> }));
  const r2 = await rig(p2);
  try {
    await connected(r2);
    await opened(r2, "a", "t");
    r2.hub.send({ t: "term.mode", term: "a", mode: "keys" });
    assert.equal((await r2.hub.next((f) => f.t === "term.mode")).mode, "watch", "keys not confirmed: watch");
    r2.hub.send({ t: "term.input", term: "a", data: Buffer.from("x").toString("base64") });
    await sleep(100);
    assert.equal(p2.opened[0].inputs.length, 0);
    // A setMode that never answers times out as watch, too.
    p2.opened[0].setMode = () => new Promise<Mode>(() => {});
    r2.hub.send({ t: "term.mode", term: "a", mode: "keys" });
    assert.equal((await r2.hub.next((f) => f.t === "term.mode", 3000)).mode, "watch");
    // A provider answering "keys" when asked for watch does not keep keys.
    p2.opened[0].setMode = async () => "keys";
    r2.hub.send({ t: "term.mode", term: "a", mode: "keys" });
    assert.equal((await r2.hub.next((f) => f.t === "term.mode")).mode, "keys");
    r2.hub.send({ t: "term.mode", term: "a", mode: "watch" });
    assert.equal((await r2.hub.next((f) => f.t === "term.mode")).mode, "watch");
    r2.hub.send({ t: "term.input", term: "a", data: Buffer.from("x").toString("base64") });
    await sleep(100);
    assert.equal(p2.opened[0].inputs.length, 0);
    r2.hub.send({ t: "req", id: 1, op: "transcript.read", session_id: "aaaaaaaa-0000", after: null });
    assert.equal(((await r2.hub.next((f) => f.id === 1)).error as { code: string }).code, "not_allowed", "still answering");
  } finally {
    await done(r2);
  }
});

test("lib: an open that never resolves is a tmux_failed error; a late handle is closed", async () => {
  const p = new FakeEchoProvider();
  p.add("t");
  let release!: (h: TerminalHandle) => void;
  const late = new Promise<TerminalHandle>((res) => (release = res));
  const realOpen = p.open.bind(p);
  p.open = () => late;
  const r = await rig(p);
  try {
    await connected(r);
    const t0 = Date.now();
    const e = await opened(r, "a", "t");
    assert.deepEqual([e.t, e.code], ["term.error", "tmux_failed"]);
    assert.ok(Date.now() - t0 >= 350);
    const h = (await realOpen("t", { cols: 80, rows: 24 })) as FakeHandle;
    release(h);
    await waitFor(() => h.closed, 2000, "late handle closed");
    // The slot is free again.
    p.open = realOpen;
    assert.equal((await opened(r, "b", "t")).t, "term.opened");
    // A snapshot that never resolves counts against the same deadline.
    p.open = async (n, s) => Object.assign((await realOpen(n, s)) as FakeHandle, { snapshot: () => new Promise<Uint8Array>(() => {}) });
    assert.equal((await opened(r, "c", "t")).code, "tmux_failed");
    assert.ok(p.opened[p.opened.length - 1].closed);
  } finally {
    await done(r);
  }
});

test("lib: the default open time-out is 10 s", async () => {
  const p = new FakeEchoProvider();
  p.add("t");
  p.open = () => new Promise<TerminalHandle>(() => {});
  const r = await rig(p, { openTimeoutMs: undefined });
  try {
    await connected(r);
    const t0 = Date.now();
    r.hub.send({ t: "term.open", term: "a", session: "t", cols: 80, rows: 24 });
    const e = await r.hub.next((f) => f.term === "a", 15_000);
    const took = Date.now() - t0;
    assert.equal(e.code, "tmux_failed");
    assert.ok(took >= 9900 && took < 12_000, `took ${took} ms`);
  } finally {
    await done(r);
  }
});

test("lib: sizes out of range, bad panes, bad snapshots, odd exit reasons and error codes", async () => {
  // Handle sizes out of range: refused at open, handle closed.
  for (const [cols, rows] of [
    [0, 24],
    [80, 20_000],
    [1.5, 24],
  ]) {
    const p = badProvider(() => ({}));
    const open = p.open.bind(p);
    p.open = async (n, s) => {
      const h = (await open(n, s)) as FakeHandle;
      Object.defineProperty(h, "cols", { get: () => cols });
      Object.defineProperty(h, "rows", { get: () => rows });
      return h;
    };
    const r = await rig(p);
    try {
      await connected(r);
      assert.equal((await opened(r, "a", "t")).code, "tmux_failed", `${cols}x${rows}`);
      assert.ok(p.opened[0].closed);
    } finally {
      await done(r);
    }
  }
  // onSize out of range is not forwarded; odd exit reasons become one word; snapshots must be bytes.
  const p = new FakeEchoProvider();
  p.add("t");
  p.add("u");
  const r = await rig(p);
  try {
    await connected(r);
    await opened(r, "a", "t");
    const h = p.opened[0];
    h.sized(0, 10);
    h.sized(20_000, 10);
    h.sized(81, 25);
    const sz = await r.hub.next((f) => f.t === "term.size");
    assert.deepEqual([sz.cols, sz.rows], [81, 25]);
    h.exited("Session Ended!");
    assert.equal((await r.hub.next((f) => f.t === "term.exit")).reason, "session_ended");
    assert.ok(h.closed, "the agent closes a handle that exited");
    const open = p.open.bind(p);
    p.open = async (n, s) => Object.assign((await open(n, s)) as FakeHandle, { snapshot: async () => "text" as unknown as Uint8Array });
    assert.equal((await opened(r, "b", "u")).code, "tmux_failed");
    p.open = async () => {
      throw Object.assign(new Error("terminals are busy\nsecond line"), { code: "not_allowed" });
    };
    const e = await opened(r, "c", "u");
    assert.deepEqual([e.code, e.message], ["not_allowed", "terminals are busy second line"]);
    p.open = async () => {
      throw Object.assign(new Error("x"), { code: "my_own_code" });
    };
    assert.equal((await opened(r, "d", "u")).code, "tmux_failed", "unknown codes become tmux_failed");
  } finally {
    await done(r);
  }
  assert.equal(reasonWord(""), "ended");
  assert.equal(reasonWord(42), "ended");
  assert.equal(reasonWord("123 gone"), "gone");
  assert.equal(reasonWord("x".repeat(60)), "x".repeat(40));
});

test("lib: a provider's list() is normalised: bad entries dropped, odd fields null, limits kept", async () => {
  const list = [
    { name: "ok", id: "1", attached: 2, panes: [{ id: "%1", active: true, cwd: "C:\\Users\\joe", command: "claude", pid: 12, cols: 120, rows: 40 }] },
    { name: "ok", id: "dup", attached: 0, panes: [] },
    { name: "", id: "x", attached: 0, panes: [] },
    { name: "bad id", id: 7, attached: 0, panes: [] },
    { name: "odd", id: "2", attached: -1, created: 5, panes: [{ id: "%2", active: "yes" }, { id: "%3", active: false, cols: -5, rows: 1e9, pid: 1.5, tty: 9 }] },
    null,
    "junk",
  ];
  assert.deepEqual(normaliseList(list), [
    { id: "1", created: null, attached: 2, name: "ok", panes: [{ id: "%1", window: null, active: true, tty: null, cwd: "C:\\Users\\joe", command: "claude", pid: 12, cols: 120, rows: 40 }] },
    { id: "2", created: null, attached: 0, name: "odd", panes: [{ id: "%3", window: null, active: false, tty: null, cwd: null, command: null, pid: null, cols: null, rows: null }] },
  ]);
  assert.deepEqual(normaliseList("nope"), []);
  const many = Array.from({ length: 300 }, (_, i) => ({ name: `t${i}`, id: String(i), attached: 0, panes: [] }));
  assert.equal(normaliseList(many).length, 256);

  // A list() that throws or never answers gives an empty inventory, not a dead agent.
  const p = new FakeEchoProvider();
  p.list = () => new Promise<TerminalInfo[]>(() => {});
  const r = await rig(p);
  try {
    r.agent.start();
    const inv = await r.hub.next((f) => f.t === "inventory", 3000);
    assert.deepEqual(inv.tmux, []);
    p.list = () => {
      throw new Error("sync throw");
    };
    r.hub.send({ t: "term.open", term: "a", session: "ok", cols: 80, rows: 24 });
    assert.equal((await r.hub.next((f) => f.term === "a")).code, "no_such_session");
  } finally {
    await done(r);
  }
});

test("lib: back-pressure drops output above 1 MB and sends a fresh snapshot", async () => {
  const p = new FakeEchoProvider();
  p.add("flood");
  let snaps = 0;
  const open = p.open.bind(p);
  p.open = async (n, s) => {
    const h = (await open(n, s)) as FakeHandle;
    const snap = h.snapshot.bind(h);
    h.snapshot = async () => {
      snaps++;
      return snap();
    };
    return h;
  };
  const r = await rig(p);
  try {
    await connected(r);
    await opened(r, "f", "flood");
    const sock = (r.hub.last as unknown as { _socket: { pause(): void; resume(): void } })._socket;
    sock.pause();
    const term = p.terms.get("flood")!;
    for (let i = 0; i < 200; i++) term.emit("y".repeat(20_000));
    term.emit("FLOOD-END");
    sock.resume();
    await waitFor(() => r.hub.termData("f").includes("FLOOD-END"), 10_000, "tail");
    assert.ok(snaps >= 2, `snapshot asked again (${snaps})`);
    assert.ok(r.hub.termData("f").length < 3_000_000);
    assert.ok(r.hub.termData("f").includes("\x1b[H\x1b[2J"));
  } finally {
    await done(r);
  }
});
