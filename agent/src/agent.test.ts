import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Agent, type AgentOptions } from "./agent";
import type { Config } from "./config";
import { setLogSink } from "./log";
import { FakeHub, PrivateTmux, TMUX_MISSING, pidAlive, sleep, tmpDir, waitFor } from "./testkit";

const TOKEN = "SECRET-TOKEN-7f3a9e1d55c0";
const TERM_SECRET = "TERMSECRET-41b9";
const TRANSCRIPT_SECRET = "TRANSCRIPTSECRET-0c2e";
const SID = "3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab";

// Every log line written during this file's tests, checked at the end.
const logLines: string[] = [];
setLogSink((l) => logLines.push(l));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

interface Rig {
  dir: string;
  agent: Agent;
  t: PrivateTmux;
  opts: AgentOptions;
}

function rig(url: string, over: Partial<Config> = {}, extra: Partial<AgentOptions> = {}): Rig {
  const dir = tmpDir();
  const tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const projects = path.join(dir, "projects");
  fs.mkdirSync(path.join(projects, "-home-joe-x"), { recursive: true });
  fs.writeFileSync(
    path.join(projects, "-home-joe-x", `${SID}.jsonl`),
    [
      { type: "user", timestamp: "2026-12-16T10:00:00Z", message: { role: "user", content: `hello ${TRANSCRIPT_SECRET}` } },
      { type: "assistant", timestamp: "2026-12-16T10:00:01Z", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  const t = new PrivateTmux();
  const config: Config = { url, host: "pyra", tokenFile, allow: { transcripts: true, terminals: true, keys: true }, ...over };
  const opts: AgentOptions = {
    config,
    tmux: t.tmux,
    projectsRoot: projects,
    procs: async () => [],
    versions: async () => ({ node: process.versions.node, os: { platform: "linux", release: "test" }, tmux: "3.4", claude: "2.1.3" }),
    backoff: [0.05, 0.1, 0.2],
    ...extra,
  };
  return { dir, agent: new Agent(opts), t, opts };
}

async function teardown(r: Rig, hub?: FakeHub) {
  await r.agent.stop();
  await hub?.stop();
  r.t.kill();
  fs.rmSync(r.dir, { recursive: true, force: true });
}

test("agent: hub unreachable at start, then up: hello with headers, welcome, inventory", async () => {
  const port = await freePort();
  const r = rig(`ws://127.0.0.1:${port}`);
  r.agent.start();
  await sleep(400); // several failed attempts
  const hub = await FakeHub.start(port);
  try {
    const hello = await hub.next((f) => f.t === "hello");
    assert.equal(hub.upgrades[0].url, "/agent");
    assert.equal(hub.upgrades[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(hub.upgrades[0].headers["x-bridge-host"], "pyra");
    assert.equal(hub.upgrades[0].headers["sec-websocket-protocol"], "bridge-agent.v1");
    assert.deepEqual(
      { ...hello, agent_version: "x" },
      { t: "hello", v: 1, host: "pyra", agent_version: "x", node: process.versions.node, os: { platform: "linux", release: "test" }, tmux: "3.4", claude: "2.1.3", caps: ["inventory", "transcripts", "terminals", "keys"],
        // 1.4: three optional fields at the end (section 15.4).
        runtime: { name: "node", version: process.versions.node }, system_node: hello.system_node, terminal_kind: "tmux" },
    );
    assert.ok(hello.system_node === null || /^\d+\.\d+\.\d+/.test(String(hello.system_node)));
    const inv = await hub.next((f) => f.t === "inventory");
    assert.deepEqual(inv.tmux, []);
    assert.deepEqual(inv.claude, []);
    assert.equal(typeof inv.at, "string");
    assert.ok(logLines.some((l) => l.includes("hub unreachable (ECONNREFUSED)")));
    assert.equal(logLines.filter((l) => l.includes("hub unreachable")).length, 1, "logged once, not per attempt");
  } finally {
    await teardown(r, hub);
  }
});

test("agent: caps follow allow and tmux; inventory 'same' when nothing changed", async () => {
  const hub = await FakeHub.start();
  hub.welcome = { t: "welcome", v: 1, inventory_interval_s: 1, features: { transcripts: true, terminals: true } };
  const r = rig(hub.url, { allow: { transcripts: false, terminals: true, keys: false } });
  try {
    r.t.newSession("one");
    r.agent.start();
    const hello = await hub.next((f) => f.t === "hello");
    assert.deepEqual(hello.caps, ["inventory", "terminals"]);
    const inv = await hub.next((f) => f.t === "inventory");
    assert.deepEqual(
      (inv.tmux as { name: string }[]).map((s) => s.name),
      ["one"],
    );
    // A brand-new session can still be settling (its shell starting changes the pane's command),
    // so a full inventory or two may come first; once nothing changes, the short form must follow.
    const same = await hub.next((f) => f.t === "inventory" && f.same === true, 8000);
    assert.deepEqual(same, { t: "inventory", same: true });
    r.t.newSession("two");
    const changed = await hub.next((f) => f.t === "inventory" && Array.isArray(f.tmux) && f.tmux.length === 2, 8000);
    assert.equal((changed.tmux as unknown[]).length, 2);
  } finally {
    await teardown(r, hub);
  }
  const r2 = rig("ws://127.0.0.1:1", {}, { versions: async () => ({ node: "26.15.0", os: { platform: "linux", release: "" }, tmux: "3.1c", claude: null }) });
  const hub2 = await FakeHub.start();
  r2.opts.config.url = hub2.url;
  try {
    r2.agent.start();
    assert.deepEqual((await hub2.next((f) => f.t === "hello")).caps, ["inventory", "transcripts"], "no terminals with tmux < 3.2");
  } finally {
    await teardown(r2, hub2);
  }
});

test("agent: 401/403 on upgrade logged once, retried, then accepted", async () => {
  const hub = await FakeHub.start();
  hub.refuse = 401;
  const r = rig(hub.url);
  const before = logLines.length;
  try {
    r.agent.start();
    await waitFor(() => hub.upgrades.length >= 4, 5000, "retries");
    const mine = logLines.slice(before).filter((l) => l.includes("HTTP 401"));
    assert.equal(mine.length, 1);
    hub.refuse = 403;
    await waitFor(() => logLines.slice(before).some((l) => l.includes("HTTP 403")), 5000, "403 logged");
    hub.refuse = 0;
    await hub.next((f) => f.t === "hello", 5000);
    await hub.next((f) => f.t === "inventory");
  } finally {
    await teardown(r, hub);
  }
});

test("agent: hub restart; unknown frames ignored; silent hub dropped", async () => {
  const port = await freePort();
  let hub = await FakeHub.start(port);
  const r = rig(hub.url);
  try {
    r.agent.start();
    await hub.next((f) => f.t === "inventory");
    for (const junk of ["not json", "[]", "null", JSON.stringify({ t: "future.thing", x: 1 }), JSON.stringify({ nope: 1 }), JSON.stringify({ t: "term.input", term: "nope", data: "AAAA" })]) hub.send(junk);
    hub.last.send(Buffer.from([1, 2, 3]), { binary: true });
    hub.send({ t: "req", id: "r1", op: "transcript.read", session_id: SID, after: null, limit: 10 });
    const res = await hub.next((f) => f.t === "res" && f.id === "r1");
    assert.equal(res.ok, true, "still answering after junk");

    await hub.stop();
    await sleep(300);
    hub = await FakeHub.start(port);
    await hub.next((f) => f.t === "hello", 5000);
    const inv = await hub.next((f) => f.t === "inventory");
    assert.notEqual(inv.same, true, "a new connection starts with a full inventory");
  } finally {
    await teardown(r, hub);
  }

  // A hub that never answers pings and sends nothing is dropped after the silence limit.
  const silent = await FakeHub.start(0, false);
  silent.welcome = { t: "welcome", v: 1, inventory_interval_s: 3600, features: { transcripts: false, terminals: false } };
  const r2 = rig(silent.url, {}, { silenceMs: 400, pingMs: 100 });
  try {
    r2.agent.start();
    await silent.next((f) => f.t === "hello");
    await waitFor(() => silent.upgrades.length >= 2, 5000, "reconnect after silence");
    assert.ok(logLines.some((l) => l.includes("silent")));
  } finally {
    await teardown(r2, silent);
  }
});

test("agent: transcripts relay and their rules", async () => {
  const hub = await FakeHub.start();
  const r = rig(hub.url);
  try {
    r.agent.start();
    await hub.next((f) => f.t === "inventory");
    hub.send({ t: "req", id: 1, op: "transcript.read", session_id: SID, after: null, limit: 50 });
    const res = await hub.next((f) => f.t === "res" && f.id === 1);
    assert.equal(res.ok, true);
    assert.equal(res.found, true);
    assert.deepEqual(
      (res.items as { i: number; role: string; text: string }[]).map((x) => [x.i, x.role]),
      [
        [1, "user"],
        [2, "assistant"],
      ],
    );
    assert.equal(res.next, 2);
    hub.send({ t: "req", id: 2, op: "transcript.read", session_id: "aaaaaaaa-0000-0000-0000-000000000000", after: null, limit: 5 });
    assert.deepEqual(await hub.next((f) => f.id === 2), { t: "res", id: 2, ok: true, found: false, items: [], next: null, more: false, first: null });
    hub.send({ t: "req", id: 3, op: "transcript.read", session_id: "../../etc/passwd", after: null, limit: 5 });
    assert.deepEqual((await hub.next((f) => f.id === 3)).error, { code: "bad_request", message: "bad session_id" });
    hub.send({ t: "req", id: 4, op: "shell.run", cmd: "id" });
    assert.equal(((await hub.next((f) => f.id === 4)).error as { code: string }).code, "bad_request");
    hub.send({ t: "req", id: 5, op: "transcript.read", session_id: SID, after: -1 });
    assert.equal(((await hub.next((f) => f.id === 5)).error as { code: string }).code, "bad_request");
  } finally {
    await teardown(r, hub);
  }
  // Hub not in sign-in mode (features false): refused.
  const hub2 = await FakeHub.start();
  hub2.welcome = { t: "welcome", v: 1, inventory_interval_s: 15, features: { transcripts: false, terminals: false } };
  const r2 = rig(hub2.url);
  try {
    r2.agent.start();
    await hub2.next((f) => f.t === "inventory");
    hub2.send({ t: "req", id: "x", op: "transcript.read", session_id: SID, after: null, limit: 5 });
    assert.equal(((await hub2.next((f) => f.id === "x")).error as { code: string }).code, "not_allowed");
    hub2.send({ t: "term.open", term: "t1", session: "any", cols: 80, rows: 24 });
    assert.equal((await hub2.next((f) => f.t === "term.error")).code, "not_allowed");
  } finally {
    await teardown(r2, hub2);
  }
});

const skip = TMUX_MISSING;

test("agent: terminal open, watch, keys, input, resize, close; limits; socket drop closes every client", { skip }, async () => {
  const hub = await FakeHub.start();
  const r = rig(hub.url);
  try {
    r.t.newSession("work", 100, 30);
    for (const n of ["s2", "s3", "s4", "s5"]) r.t.newSession(n);
    r.agent.start();
    await hub.next((f) => f.t === "inventory");

    hub.send({ t: "term.open", term: "a", session: "nope", cols: 80, rows: 24 });
    assert.equal((await hub.next((f) => f.t === "term.error" && f.term === "a")).code, "no_such_session");
    hub.send({ t: "term.open", term: "b", session: "work", cols: 1, rows: 24 });
    assert.equal((await hub.next((f) => f.t === "term.error" && f.term === "b")).code, "bad_request");
    // A session that appeared after the last inventory is found by a fresh one.
    r.t.newSession("late");
    hub.send({ t: "term.open", term: "late", session: "late", cols: 80, rows: 24 });
    assert.equal((await hub.next((f) => f.term === "late")).t, "term.opened");
    hub.send({ t: "term.close", term: "late", reason: "done" });

    hub.send({ t: "term.open", term: "w", session: "work", cols: 80, rows: 24 });
    const op = await hub.next((f) => f.term === "w" && (f.t === "term.opened" || f.t === "term.error"));
    assert.equal(op.t, "term.opened");
    assert.match(String(op.pane), /^%\d+$/);
    assert.deepEqual([op.cols, op.rows], [100, 30], "the pane's real size, not the asked one (watch mode never resizes)");
    assert.equal(typeof op.snapshot, "string");
    assert.equal(r.t.windowSize("work"), "100x30");

    // Watch mode: input dropped.
    hub.send({ t: "term.input", term: "w", data: Buffer.from("dropped-input\r").toString("base64") });
    await sleep(200);
    assert.ok(!r.t.run("capture-pane", "-p", "-t", "work").includes("dropped-input"));
    hub.send({ t: "term.resize", term: "w", cols: 60, rows: 20 });
    const sz = await hub.next((f) => f.t === "term.size" && f.term === "w");
    assert.deepEqual([sz.cols, sz.rows], [100, 30]);

    // Keys mode.
    hub.send({ t: "term.mode", term: "w", mode: "keys" });
    assert.deepEqual(await hub.next((f) => f.t === "term.mode"), { t: "term.mode", term: "w", mode: "keys" });
    hub.send({ t: "term.input", term: "w", data: Buffer.from(`echo ${TERM_SECRET}\r`).toString("base64") });
    await waitFor(() => hub.termData("w").includes(TERM_SECRET), 5000, "term.data");
    await waitFor(() => r.t.run("capture-pane", "-p", "-t", "work").includes(TERM_SECRET), 5000, "in pane");
    hub.send({ t: "term.resize", term: "w", cols: 70, rows: 20 });
    await waitFor(() => r.t.windowSize("work") === "70x20", 5000, "resize");
    hub.send({ t: "term.mode", term: "w", mode: "watch" });
    assert.equal((await hub.next((f) => f.t === "term.mode")).mode, "watch");

    // Limit: 4 terminals.
    for (const n of ["s2", "s3", "s4"]) hub.send({ t: "term.open", term: n, session: n, cols: 80, rows: 24 });
    for (const n of ["s2", "s3", "s4"]) assert.equal((await hub.next((f) => f.term === n)).t, "term.opened");
    hub.send({ t: "term.open", term: "s5", session: "s5", cols: 80, rows: 24 });
    assert.equal((await hub.next((f) => f.term === "s5")).code, "too_many");
    hub.send({ t: "term.open", term: "w", session: "s5", cols: 80, rows: 24 });
    assert.equal((await hub.next((f) => f.t === "term.error" && f.term === "w")).code, "bad_request", "terminal id already in use");

    // Close one: its control client goes.
    hub.send({ t: "term.close", term: "s4", reason: "drawer closed" });
    await waitFor(() => r.agent.terminalCount === 3, 5000, "closed");
    await waitFor(() => r.t.clients().length === 3, 5000, "3 clients");

    // Session killed underneath: term.exit.
    r.t.run("kill-session", "-t", "s3");
    const ex = await hub.next((f) => f.t === "term.exit" && f.term === "s3");
    assert.equal(ex.reason, "session_ended");

    // The socket drops: every control client is closed.
    const pids = r.agent.controlPids();
    assert.equal(pids.length, 2);
    hub.welcome = null; // keep it from reconnecting fully
    hub.dropAll();
    await waitFor(() => r.agent.terminalCount === 0, 5000, "terminals closed");
    await waitFor(() => pids.every((p) => !pidAlive(p)), 5000, "control clients gone");
    await waitFor(() => r.t.clients().length === 0, 5000, "no clients on the server");
  } finally {
    await teardown(r, hub);
  }
});

test("agent: allow.terminals=false and allow.keys=false are honoured whatever the hub asks", { skip }, async () => {
  const hub = await FakeHub.start();
  const r = rig(hub.url, { allow: { transcripts: true, terminals: true, keys: false } });
  try {
    r.t.newSession("work");
    r.agent.start();
    await hub.next((f) => f.t === "inventory");
    hub.send({ t: "term.open", term: 7, session: "work", cols: 80, rows: 24 });
    assert.equal((await hub.next((f) => f.term === 7)).t, "term.opened");
    hub.send({ t: "term.mode", term: 7, mode: "keys" });
    assert.equal((await hub.next((f) => f.t === "term.mode")).mode, "watch");
    hub.send({ t: "term.input", term: 7, data: Buffer.from("nokeys\r").toString("base64") });
    await sleep(200);
    assert.ok(!r.t.run("capture-pane", "-p", "-t", "work").includes("nokeys"));
  } finally {
    await teardown(r, hub);
  }
  const hub2 = await FakeHub.start();
  const r2 = rig(hub2.url, { allow: { transcripts: true, terminals: false, keys: true } });
  try {
    r2.t.newSession("work");
    r2.agent.start();
    assert.deepEqual((await hub2.next((f) => f.t === "hello")).caps, ["inventory", "transcripts"]);
    hub2.send({ t: "term.open", term: "z", session: "work", cols: 80, rows: 24 });
    assert.equal((await hub2.next((f) => f.term === "z")).code, "not_allowed");
    assert.equal(r2.t.clients().length, 0);
  } finally {
    await teardown(r2, hub2);
  }
});

test("agent: back-pressure drops the oldest output and sends a fresh snapshot", { skip }, async () => {
  const hub = await FakeHub.start();
  const r = rig(hub.url);
  let paused: net.Socket | null = null;
  try {
    r.t.newSession("flood", 80, 24, "sh");
    r.agent.start();
    await hub.next((f) => f.t === "inventory");
    hub.send({ t: "term.open", term: "f", session: "flood", cols: 80, rows: 24 });
    await hub.next((f) => f.term === "f" && f.t === "term.opened");
    // Stall the hub side: stop reading from the socket so the agent's buffer fills.
    const sock = (hub.last as unknown as { _socket: net.Socket })._socket;
    sock.pause();
    paused = sock;
    // The marker is computed by the shell so the echoed command line does not contain it.
    r.t.run("send-keys", "-t", "flood", "-l", "yes 0123456789012345678901234567890123456789 | head -c 30000000; echo; echo FLOOD-$((40+2))");
    r.t.run("send-keys", "-t", "flood", "Enter");
    await waitFor(() => /^FLOOD-42$/m.test(r.t.run("capture-pane", "-p", "-t", "flood")), 60_000, "flood finished");
    sock.resume();
    await waitFor(() => hub.termData("f").includes("FLOOD-42"), 20_000, "tail delivered");
    const data = hub.termData("f");
    assert.ok(data.length < 20_000_000, `output was dropped while the hub was stalled (got ${data.length} bytes of ~30 MB)`);
    const snap = data.lastIndexOf("\x1b[?1049l\x1b[0m\x1b[H\x1b[2J");
    assert.ok(snap >= 0, "a fresh snapshot was sent");
    assert.ok(data.indexOf("FLOOD-42", snap) > snap, "the stream continues after the snapshot");
  } finally {
    paused?.resume();
    await teardown(r, hub);
  }
});

test("agent: logs never contain the token, terminal bytes or transcript text", () => {
  assert.ok(logLines.length > 5, "logs were captured");
  const all = logLines.join("\n");
  assert.ok(!all.includes(TOKEN), "token");
  assert.ok(!all.includes(TERM_SECRET), "terminal data");
  assert.ok(!all.includes(TRANSCRIPT_SECRET), "transcript text");
  assert.ok(!all.includes(Buffer.from(TOKEN).toString("base64")));
  for (const l of logLines) assert.match(l, /^\d{4}-\d\d-\d\dT[\d:.]+Z bridge-agent: /);
});
