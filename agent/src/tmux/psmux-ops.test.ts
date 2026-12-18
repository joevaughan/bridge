// Section 21 (psmux) operations, end to end against REAL tmux 3.x with the
// psmux code path forced (FORCE_PSMUX, test-only): tmux accepts =S:.%N
// targets and send-keys -H exactly as psmux does (spikes/fyre-psmux,
// reference-multi-tmux-3.4.md), and #{pid} is the server pid, so the hook's
// psmux socket can be imitated as /tmp/psmux-<tmux server pid>/<namespace>.
// What tmux cannot imitate (every session having pane %1) is covered by the
// target rules in psmux.lib.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PrivateTmux, TMUX_MISSING, sleep, tmpDir, waitFor } from "../testkit";
import { handSession, paneState, Standin } from "../testkit-steer";
import type { LaunchEvent, OpResult } from "../provider";
import { FORCE_PSMUX, TmuxSessions, type Timing } from "./sessions";
import type { Tmux } from "./runner";
import type { PaneProc } from "../procs";

const skip = TMUX_MISSING;
const FAST: Partial<Timing> = { pollMs: 100, launchMs: 8000, trustWaitMs: 3000, settleMs: 200, endWaitMs: 3000, stepMs: 50, effectMs: 1500 };
const err = (r: OpResult) => (r.ok ? "ok" : r.error.code);

interface Rig {
  t: PrivateTmux;
  s: Standin;
  ops: TmuxSessions;
  /** The hook's socket as psmux would report it for this server. */
  socket: string;
  root: string;
  dir: string;
  log: string;
  events: LaunchEvent[];
  /** Every argv the agent ran (one line each). */
  calls(): string[];
  done(): Promise<void>;
}

/** A tmux wrapper: logs each call; with failAt = N, the Nth send-keys -H call exits 1 without running tmux. */
function wrapper(dir: string, log: string, failAt = 0, lie: [string, string] | null = null, startPath: "blank" | "elsewhere" | null = null): string {
  const count = path.join(dir, "h-count");
  const f = path.join(dir, "tmux-wrapper");
  // lie: display-message answers name another session (as a confused server would).
  const lieLine = lie ? `case " $* " in *" display-message "*) tmux "$@" | sed 's/^${lie[0]}~/${lie[1]}~/'; exit $?;; esac\n` : "";
  // startPath: what #{pane_start_path} (the last field) says: nothing, or another folder.
  const spLine = startPath
    ? `case " $* " in *"pane_start_path"*) tmux "$@" | sed 's/~|~[^~]*$/~|~${startPath === "blank" ? "" : "\\/elsewhere"}/'; exit $?;; esac\n`
    : "";
  fs.writeFileSync(
    f,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case " $* " in *" -H "*)
  n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${count}'
  if [ "$n" = "${failAt}" ]; then exit 1; fi;;
esac
${lieLine}${spLine}exec tmux "$@"
`,
    { mode: 0o755 },
  );
  return f;
}

async function rig(o: { claude?: string; failAt?: number; lie?: [string, string]; startPath?: "blank" | "elsewhere"; paneProcs?: (pid: number) => Promise<PaneProc[] | null>; timing?: Partial<Timing> } = {}): Promise<Rig> {
  const s = new Standin();
  const t = new PrivateTmux();
  const root = fs.realpathSync(tmpDir("bridge-root-"));
  const dir = tmpDir("bridge-psmux-");
  const log = path.join(dir, "calls.log");
  const tmux: Tmux = { bin: wrapper(dir, log, o.failAt ?? 0, o.lie ?? null, o.startPath ?? null), args: [...t.tmux.args] };
  const ops = new TmuxSessions(tmux, {
    launch: { roots: [root], modes: ["default", "acceptEdits", "plan", "auto"], max: 8, claude: o.claude ?? s.claude },
    steer: { modes: ["default", "acceptEdits", "plan", "auto"] },
    timing: { ...FAST, ...o.timing },
    home: root,
    ...(o.paneProcs ? { paneProcs: o.paneProcs } : {}),
    [FORCE_PSMUX]: true,
  });
  const events: LaunchEvent[] = [];
  ops.onLaunchEvent((e) => events.push(e));
  t.newSession("keepalive", 80, 24, "cat");
  const pid = t.run("display-message", "-p", "#{pid}").trim();
  return {
    t,
    s,
    ops,
    socket: `/tmp/psmux-${pid}/${t.socket}`,
    root,
    dir,
    log,
    events,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    async done() {
      await ops.stop();
      t.kill();
      s.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const nothing = (r: Rig, key: string) => assert.equal(r.s.received(key).length, 0, `stand-in ${key} must have received zero bytes`);

/** Every -t the agent passed was session-qualified (=S:.%N, =S: or =S): never a bare %N or $N. */
function allQualified(r: Rig): void {
  const targets = r.calls().flatMap((l) => [...l.matchAll(/ -t (\S+)/g)].map((m) => m[1]));
  assert.ok(targets.length > 0);
  for (const tg of targets) assert.match(tg, /^=[A-Za-z0-9][A-Za-z0-9_/+-]*(?::|:\.%\d+)?$/, `target ${tg}`);
}

test("psmux path: flavour forced; an idle prompt is typed as send-keys -H bytes (no paste buffer), then Enter; every target qualified", { skip }, async () => {
  const r = await rig();
  try {
    assert.deepEqual(await r.ops.multiplexer(), { flavour: "psmux", version: (await r.ops.multiplexer())!.version, supported: true });
    const pane = await handSession(r.t, r.s, "p1", "idle", { name: "work-a" });
    const res = await r.ops.request("session.prompt", { pane, session: "work-a", socket: r.socket, text: "  héllo ✓\r\nworld  " });
    assert.deepEqual(res, { ok: true, outcome: "sent" });
    assert.equal(r.s.received("p1").toString("utf8"), "\x1b[200~héllo ✓\rworld\x1b[201~\r");
    assert.deepEqual(r.s.events("p1").filter((e) => e.ev === "submit").map((e) => e.text), ["héllo ✓\nworld"]);
    assert.ok(!r.calls().some((l) => /^(-L \S+ -f \S+ )?(load-buffer|paste-buffer)/.test(l)), "no paste buffer on psmux");
    assert.equal(r.t.run("list-buffers").trim(), "");
    allQualified(r);
  } finally {
    await r.done();
  }
});

test("psmux path: a long prompt goes in pieces of at most 1,000 bytes, in order, and arrives whole", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "lp", "idle", { name: "long" });
    await r.s.ctl("lp", { collapseOver: 100000 });
    const text = "€uro ".repeat(500) + "ENDSEEN"; // 3,507 bytes of UTF-8
    assert.deepEqual(await r.ops.request("session.prompt", { pane, session: "long", socket: r.socket, text }), { ok: true, outcome: "sent" });
    const hs = r.calls().filter((l) => l.includes(" -H "));
    assert.equal(hs.length, 4);
    for (const l of hs) assert.ok(l.split(" -H ")[1].split(" ").length <= 1000);
    assert.deepEqual(r.s.events("lp").filter((e) => e.ev === "submit").map((e) => e.text), [text]);
  } finally {
    await r.done();
  }
});

test("psmux path: a piece that fails mid-paste: ESC[201~, Ctrl-U, state_changed with pasted_removed; never Enter", { skip }, async () => {
  const r = await rig({ failAt: 2 });
  try {
    const pane = await handSession(r.t, r.s, "fp", "idle", { name: "fails" });
    await r.s.ctl("fp", { collapseOver: 100000 });
    const text = "a".repeat(2500);
    const res = await r.ops.request("session.prompt", { pane, session: "fails", socket: r.socket, text });
    assert.deepEqual(res, { ok: false, error: { code: "state_changed", pasted_removed: true } });
    const got = r.s.received("fp").toString("latin1");
    assert.equal(got, "\x1b[200~" + "a".repeat(994) + "\x1b[201~\x15", "the first piece, the closing bracket, Ctrl-U; the failed piece never arrived");
    assert.ok(!r.s.events("fp").some((e) => e.ev === "submit"));
    await sleep(200);
    assert.equal((await r.ops.read(pane, "fails"))?.cls.inputEmpty, true, "the box is empty again");
  } finally {
    await r.done();
  }
});

test("psmux path, rule 2: each check refuses before any key, in order: no session, bad name, namespace, another session, server pid, not Claude Code", { skip }, async () => {
  const r = await rig();
  try {
    const a = await handSession(r.t, r.s, "ra", "idle", { name: "sess-a" });
    await handSession(r.t, r.s, "rb", "idle", { name: "sess-b" });
    const nc = await handSession(r.t, r.s, "rn", "idle", { name: "sess-n", bin: r.s.notclaude });
    const pid = Number(/psmux-(\d+)/.exec(r.socket)![1]);
    // "no such session": psmux exits 1 (not_found); tmux 3.4 may answer exit 0 with another session's line (not_steerable). Both refuse.
    const cases: [string, Record<string, unknown>, string | RegExp][] = [
      ["no session", { pane: a, socket: r.socket }, "not_steerable"],
      ["empty session", { pane: a, session: "", socket: r.socket }, "not_steerable"],
      ["bad name (space)", { pane: a, session: "sess a", socket: r.socket }, "not_steerable"],
      ["bad name (;)", { pane: a, session: "sess-a;kill-server", socket: r.socket }, "not_steerable"],
      ["bad name (.)", { pane: a, session: "sess.a", socket: r.socket }, "not_steerable"],
      ["bad name (:)", { pane: a, session: "sess-a:", socket: r.socket }, "not_steerable"],
      ["not a psmux socket", { pane: a, session: "sess-a", socket: "/tmp/tmux-0/default" }, "bad_request"],
      ["another namespace", { pane: a, session: "sess-a", socket: `/tmp/psmux-${pid}/someone-else` }, "not_claude"],
      ["the pane of another session", { pane: a, session: "sess-b", socket: r.socket }, "not_steerable"],
      ["no such session", { pane: a, session: "sess-zz", socket: r.socket }, /^(not_found|not_steerable)$/],
      ["server pid differs", { pane: a, session: "sess-a", socket: `/tmp/psmux-${pid + 1}/${r.t.socket}` }, "not_steerable"],
      ["not Claude Code", { pane: nc, session: "sess-n", socket: r.socket }, "not_claude"],
    ];
    for (const [what, req, code] of cases) {
      for (const [op, extra] of [
        ["session.prompt", { text: "hello there" }],
        ["session.interrupt", {}],
        ["session.mode", { mode: "plan" }],
        ["session.end", { force: true }],
      ] as [string, Record<string, unknown>][]) {
        const res = await r.ops.request(op, { ...req, ...extra });
        if (typeof code === "string") assert.equal(err(res), code, `${what}: ${op}`);
        else assert.match(err(res), code, `${what}: ${op}`);
      }
    }
    for (const k of ["ra", "rb", "rn"]) nothing(r, k);
    for (const n of ["sess-a", "sess-b", "sess-n"]) assert.notEqual(r.t.tryRun("has-session", "-t", `=${n}`), null, `${n} alive`);
  } finally {
    await r.done();
  }
});

test("psmux path, rule 2: a server whose answer names another session is not steered (zero bytes)", { skip }, async () => {
  const r = await rig({ lie: ["liar", "other"] });
  try {
    const pane = await handSession(r.t, r.s, "li", "idle", { name: "liar" });
    for (const op of ["session.prompt", "session.interrupt", "session.mode", "session.end"]) {
      const res = await r.ops.request(op, { pane, session: "liar", socket: r.socket, text: "hello there", mode: "plan", force: true });
      assert.deepEqual(res.ok ? null : [res.error.code, res.error.message], ["not_steerable", "psmux answered for another session or pane"], op);
    }
    nothing(r, "li");
  } finally {
    await r.done();
  }
});

test("psmux path: a permission dialog open (with or without typed text): every op refused dialog_open, zero bytes", { skip }, async () => {
  const r = await rig();
  try {
    for (const typed of ["", "typed under dialog"]) {
      const key = `d-${typed ? "t" : "p"}`;
      const name = `dlg-${typed ? "t" : "p"}`;
      const pane = await handSession(r.t, r.s, key, "idle", { name });
      await r.s.ctl(key, { state: "permission", box: typed, statusLines: ["p2  Opus 5.5"] });
      await paneState(r.t, pane, "permission");
      for (const [op, extra] of [
        ["session.prompt", { text: "1 please approve" }],
        ["session.prompt", { text: "hello there", clear: true }],
        ["session.interrupt", {}],
        ["session.mode", { mode: "plan" }],
        ["session.end", {}],
        ["session.end", { force: true }],
      ] as [string, Record<string, unknown>][]) {
        const res = await r.ops.request(op, { pane, session: name, socket: r.socket, ...extra });
        assert.deepEqual(res.ok ? null : [res.error.code, res.error.state], ["dialog_open", "permission"], `${key} ${op}`);
      }
      nothing(r, key);
    }
  } finally {
    await r.done();
  }
});

test("psmux path: interrupt (one Esc), mode (Shift+Tab read back), end (/exit typed as bytes)", { skip }, async () => {
  const r = await rig();
  try {
    const w = await handSession(r.t, r.s, "w1", "working", { name: "busy-one" });
    assert.deepEqual(await r.ops.request("session.interrupt", { pane: w, session: "busy-one", socket: r.socket }), { ok: true, outcome: "interrupted" });
    assert.equal(r.s.received("w1").toString(), "\x1b");
    const m = await handSession(r.t, r.s, "m1", "idle", { name: "mode-one" });
    assert.deepEqual(await r.ops.request("session.mode", { pane: m, session: "mode-one", socket: r.socket, mode: "plan" }), { ok: true, mode: "plan" });
    assert.equal(r.s.received("m1").toString(), "\x1b[Z\x1b[Z");
    const e = await handSession(r.t, r.s, "e1", "idle", { name: "end-one" });
    assert.deepEqual(await r.ops.request("session.end", { pane: e, session: "end-one", socket: r.socket }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received("e1").toString(), "\x1b[200~/exit\x1b[201~\r");
    assert.equal(r.t.tryRun("has-session", "-t", "=end-one"), null);
    allQualified(r);
  } finally {
    await r.done();
  }
});

const LID = (n: number) => `${String(n).padStart(8, "0")}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`;

test("psmux path, rule 4: launch with token arguments only; start line, executable and folder verified; first prompt as bytes; force-end kills by name", { skip }, async () => {
  const r = await rig();
  try {
    const evil = path.join(r.root, `my proj 'q' "d" $(touch PWNED1) ; #(touch PWNED2) & %PATH%`);
    fs.mkdirSync(evil);
    r.s.trust(evil);
    assert.deepEqual((await r.ops.launchInfo())?.roots, [r.root]);
    const res = await r.ops.request("session.launch", { launch: LID(1), cwd: evil, mode: "plan", label: "bridge/lead", prompt: "say READY" });
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    assert.equal(res.tmux, "bridge-00000001");
    await waitFor(() => r.events.some((e) => e.state === "running"), 8000, "running");
    assert.deepEqual(r.events, [{ launch: LID(1), state: "running", prompt: "sent" }]);
    const key = String(res.session_id);
    const start = r.s.events(key).find((e) => e.ev === "start")!;
    assert.deepEqual(start.argv, ["--permission-mode", "plan", "--session-id", res.session_id]);
    assert.equal(start.cwd, evil);
    assert.equal(start.label, "bridge/lead");
    // The new-session call: every argument a token; the folder is not one of them.
    const mk = r.calls().find((l) => l.includes("new-session"))!;
    assert.ok(!mk.includes(evil) && !mk.includes("PWNED"), mk);
    assert.match(mk, /new-session -d -s bridge-00000001 -x 200 -y 50 -e BRIDGE_LAUNCH=\S+ -e BRIDGE_LABEL=bridge\/lead \S+\/claude --permission-mode plan --session-id \S+$/);
    assert.equal(r.s.received(key).toString(), "\x1b[200~say READY\x1b[201~\r");
    assert.ok(!fs.readdirSync(r.root).some((f) => f.startsWith("PWNED")) && !fs.readdirSync(evil).some((f) => f.startsWith("PWNED")));
    // A dialog open in our own session: force ends it by kill, by exact name.
    await r.s.ctl(key, { state: "permission" });
    await paneState(r.t, String(res.pane), "permission");
    assert.deepEqual(await r.ops.request("session.end", { pane: res.pane, session: res.tmux, socket: r.socket, force: true }), { ok: true, outcome: "ended", how: "killed" });
    assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000001"), null);
    assert.ok(r.calls().some((l) => / kill-session -t =bridge-00000001$/.test(l)));
    allQualified(r);
  } finally {
    await r.done();
  }
});

test("psmux path, rule 4: a launch.claude that is not a token turns launching off; a program that is not Claude Code is killed: tmux_failed", { skip }, async () => {
  const spaced = tmpDir("bridge claude ");
  const r0 = await rig({ claude: path.join(spaced, "claude") });
  try {
    assert.equal(await r0.ops.launchInfo(), null);
    assert.match(String(await r0.ops.launchOffReason()), /cannot be passed to psmux safely/);
    const dir = path.join(r0.root, "ok");
    fs.mkdirSync(dir);
    assert.equal(err(await r0.ops.request("session.launch", { launch: LID(2), cwd: dir, mode: "default" })), "not_allowed");
    assert.equal(r0.t.run("list-sessions", "-F", "#{session_name}").trim(), "keepalive", "nothing started");
  } finally {
    await r0.done();
    fs.rmSync(spaced, { recursive: true, force: true });
  }
  // A "claude" that becomes another program: the pane's root process is not Claude Code.
  const bins = tmpDir("bridge-bins-");
  try {
    const fake = path.join(bins, "claude");
    fs.writeFileSync(fake, `#!/bin/sh\nexec sleep 30\n`, { mode: 0o755 });
    const r = await rig({ claude: fake });
    try {
      const dir = path.join(r.root, "w");
      fs.mkdirSync(dir);
      const res = await r.ops.request("session.launch", { launch: LID(3), cwd: dir, mode: "default" });
      assert.equal(err(res), "tmux_failed");
      assert.match(String(!res.ok && res.error.message), /the pane runs sleep, not Claude Code/);
      assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000003"), null, "killed");
    } finally {
      await r.done();
    }
  } finally {
    fs.rmSync(bins, { recursive: true, force: true });
  }
});

test("psmux path, rule 4: #{pane_start_path}: another folder → killed, tmux_failed; empty → the launch goes on with folder: unverified", { skip }, async () => {
  const bad = await rig({ startPath: "elsewhere" });
  try {
    const dir = path.join(bad.root, "w");
    fs.mkdirSync(dir);
    bad.s.trust(dir);
    const res = await bad.ops.request("session.launch", { launch: LID(4), cwd: dir, mode: "default" });
    assert.deepEqual(res, { ok: false, error: { code: "tmux_failed", message: "Claude Code did not start in that folder" } });
    assert.equal(bad.t.tryRun("has-session", "-t", "=bridge-00000004"), null, "killed");
  } finally {
    await bad.done();
  }
  const blank = await rig({ startPath: "blank" });
  try {
    const dir = path.join(blank.root, "w");
    fs.mkdirSync(dir);
    blank.s.trust(dir);
    const res = await blank.ops.request("session.launch", { launch: LID(5), cwd: dir, mode: "default" });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.ok && res.folder, "unverified");
    await waitFor(() => blank.events.some((e) => e.state === "running"), 8000, "running");
  } finally {
    await blank.done();
  }
  // Verified (real tmux fills it): no folder field.
  const ok = await rig();
  try {
    const dir = path.join(ok.root, "w");
    fs.mkdirSync(dir);
    ok.s.trust(dir);
    const res = await ok.ops.request("session.launch", { launch: LID(6), cwd: dir, mode: "default" });
    assert.equal(res.ok, true);
    assert.ok(res.ok && !("folder" in res));
  } finally {
    await ok.done();
  }
});

test("psmux path, rule 2: Claude Code from the process table: root Claude, or a shell with exactly one Claude child; never by pane_current_command", { skip }, async () => {
  const r = await rig();
  try {
    // A person typed claude in a shell: bash is the root, the stand-in its one child. pane_current_command would say claude or bash.
    const sh = r.t
      .run("new-session", "-d", "-s", "typed-in-shell", "-x", "100", "-y", "40", "-P", "-F", "#{pane_id}", "bash", "-c", `'${r.s.claude}' --standin-key sh1 --standin-state idle; true`)
      .trim();
    await paneState(r.t, sh, "idle");
    assert.deepEqual(await r.ops.request("session.prompt", { pane: sh, session: "typed-in-shell", socket: r.socket, text: "hello there" }), { ok: true, outcome: "sent" });
    // A shell with something else in it: not Claude Code, zero bytes.
    const other = r.t.run("new-session", "-d", "-s", "just-a-shell", "-P", "-F", "#{pane_id}", "bash", "-c", "sleep 60; true").trim();
    await sleep(200);
    const res = await r.ops.request("session.prompt", { pane: other, session: "just-a-shell", socket: r.socket, text: "hello there" });
    assert.deepEqual(res.ok ? null : [res.error.code, res.error.message], ["not_claude", "the pane's bash runs no Claude Code"]);
    // A permission dialog while a command runs under Claude Code (a shell child in the foreground): dialog_open, not not_claude.
    const d = await handSession(r.t, r.s, "dlg", "idle", { name: "with-child" });
    await r.s.ctl("dlg", { childShell: true, state: "permission" });
    await paneState(r.t, d, "permission");
    const cur = r.t.run("display-message", "-p", "-t", "=with-child:", "#{pane_current_command}").trim();
    for (const op of ["session.prompt", "session.interrupt", "session.mode", "session.end"]) {
      const x = await r.ops.request(op, { pane: d, session: "with-child", socket: r.socket, text: "hello there", mode: "plan", force: true });
      assert.deepEqual(x.ok ? null : [x.error.code, x.error.state], ["dialog_open", "permission"], `${op} (pane_current_command ${cur})`);
    }
    nothing(r, "dlg");
    assert.equal(r.s.received("sh1").toString(), "\x1b[200~hello there\x1b[201~\r", "only the prompt sent to it");
  } finally {
    await r.done();
  }
});

test("psmux path, rule 2: process-table answers that are not Claude Code: refused not_claude with zero bytes", { skip }, async () => {
  const P = (pid: number, ppid: number, name: string): PaneProc => ({ pid, ppid, name, path: null });
  for (const [what, rows] of [
    ["the MCP server's python at the root", (root: number) => [P(root, 1, "python.exe")]],
    ["a shell with two Claude children", (root: number) => [P(root, 1, "pwsh.exe"), P(root + 1, root, "claude.exe"), P(root + 2, root, "claude.exe")]],
    ["a shell with none", (root: number) => [P(root, 1, "cmd.exe"), P(root + 1, root, "conhost.exe")]],
    ["the root gone", (root: number) => [P(root + 1, root, "claude.exe")]],
    ["nothing readable", () => null],
  ] as [string, (root: number) => PaneProc[] | null][]) {
    const r = await rig({ paneProcs: async (pid) => rows(pid) });
    try {
      const pane = await handSession(r.t, r.s, "pq", "idle", { name: "pq" });
      for (const op of ["session.prompt", "session.interrupt", "session.mode", "session.end"]) {
        const x = await r.ops.request(op, { pane, session: "pq", socket: r.socket, text: "hello there", mode: "plan", force: true });
        assert.equal(err(x), "not_claude", `${what}: ${op}`);
      }
      nothing(r, "pq");
    } finally {
      await r.done();
    }
  }
});

test("trust (psmux path): the dialog must name the launch's folder; another folder or a wrapped one → trust_failed, killed, nothing pressed", { skip }, async () => {
  const r = await rig();
  try {
    // Another folder named in the dialog.
    const dir = path.join(r.root, "asked");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(r.s.dir, "start.json"), JSON.stringify({ state: "trust" }));
    const res = await r.ops.request("session.launch", { launch: LID(7), cwd: dir, mode: "default" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    await waitFor(() => r.events.some((e) => e.state === "needs_trust"), 5000);
    await r.s.ctl(String(res.session_id), { trustFolder: "/somewhere/else" });
    assert.deepEqual(await r.ops.request("launch.trust", { launch: LID(7), trust: true }), { ok: true });
    await waitFor(() => r.events.some((e) => e.launch === LID(7) && e.state === "failed"), 5000, "failed");
    assert.deepEqual(r.events.at(-1), { launch: LID(7), state: "failed", code: "trust_failed" });
    assert.equal(r.s.received(String(res.session_id)).length, 0, "nothing pressed");
    assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000007"), null, "killed");
    // A path longer than the pane is wide: drawn over two lines, so never read as the folder.
    let long = r.root;
    while (long.length < 260) long = path.join(long, "a-rather-long-folder-name");
    fs.mkdirSync(long, { recursive: true });
    const res2 = await r.ops.request("session.launch", { launch: LID(8), cwd: long, mode: "default" });
    assert.equal(res2.ok, true);
    if (!res2.ok) return;
    await waitFor(() => r.events.some((e) => e.launch === LID(8) && e.state === "needs_trust"), 5000);
    const cap = r.t.run("capture-pane", "-p", "-t", String(res2.pane));
    assert.ok(!cap.split("\n").some((l) => l.trim() === long), "the path is wrapped in the dialog");
    assert.deepEqual(await r.ops.request("launch.trust", { launch: LID(8), trust: true }), { ok: true });
    await waitFor(() => r.events.some((e) => e.launch === LID(8) && e.state === "failed"), 5000, "failed");
    assert.deepEqual(r.events.at(-1), { launch: LID(8), state: "failed", code: "trust_failed" });
    assert.equal(r.s.received(String(res2.session_id)).length, 0, "nothing pressed");
    fs.rmSync(path.join(r.s.dir, "start.json"));
  } finally {
    await r.done();
  }
});

test("end (psmux path) on Claude Code typed in a shell: /exit leaves the shell and its session; ended, how exited_to_shell; then not_claude, zero bytes", { skip }, async () => {
  const r = await rig();
  try {
    const sh = r.t
      .run("new-session", "-d", "-s", "shell-host", "-x", "100", "-y", "40", "-P", "-F", "#{pane_id}", "bash", "-c", `'${r.s.claude}' --standin-key sx --standin-state idle; sleep 60; true`)
      .trim();
    await paneState(r.t, sh, "idle");
    assert.deepEqual(await r.ops.request("session.end", { pane: sh, session: "shell-host", socket: r.socket }), { ok: true, outcome: "ended", how: "exited_to_shell" });
    assert.equal(r.s.received("sx").toString(), "\x1b[200~/exit\x1b[201~\r");
    assert.notEqual(r.t.tryRun("has-session", "-t", "=shell-host"), null, "the shell's session stays");
    const res = await r.ops.request("session.prompt", { pane: sh, session: "shell-host", socket: r.socket, text: "echo SHOULD-NOT-APPEAR" });
    assert.deepEqual(res.ok ? null : res.error.code, "not_claude");
    await sleep(300);
    assert.ok(!r.t.run("capture-pane", "-p", "-t", "=shell-host:").includes("SHOULD-NOT-APPEAR"), "nothing typed into the shell");
  } finally {
    await r.done();
  }
});

test("end --force (psmux path) on a working session whose prompt comes back after the interrupt: Esc, Ctrl-U, /exit; launched or hand-started", { skip }, async () => {
  const r = await rig();
  try {
    const h = await handSession(r.t, r.s, "fh", "working", { name: "hand-force" });
    await r.s.ctl("fh", { restoreText: "Write a 400-word essay about glaciers." });
    assert.deepEqual(await r.ops.request("session.end", { pane: h, session: "hand-force", socket: r.socket, force: true }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received("fh").toString(), "\x1b\x15\x1b[200~/exit\x1b[201~\r", "Esc, Ctrl-U, /exit: never a kill");
    assert.ok(!r.calls().some((l) => /kill-session -t =hand-force/.test(l)), "a hand-started session is never killed");
    const dir = path.join(r.root, "l");
    fs.mkdirSync(dir);
    r.s.trust(dir);
    const res = await r.ops.request("session.launch", { launch: LID(9), cwd: dir, mode: "default" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    await waitFor(() => r.events.some((e) => e.launch === LID(9) && e.state === "running"), 8000);
    const key = String(res.session_id);
    await r.s.ctl(key, { state: "working", restoreText: "Write an essay." });
    await paneState(r.t, String(res.pane), "working");
    assert.deepEqual(await r.ops.request("session.end", { pane: res.pane, session: res.tmux, socket: r.socket, force: true }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received(key).toString(), "\x1b\x15\x1b[200~/exit\x1b[201~\r");
  } finally {
    await r.done();
  }
});

test("psmux path: the runner refuses a bare pane id outright (nothing runs)", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "bare", "idle", { name: "bare-one" });
    assert.equal(await r.ops.read(pane), null, "a read without the session name");
    assert.notEqual(await r.ops.read(pane, "bare-one"), null);
    const { runTmux } = await import("./runner");
    const res = await runTmux({ bin: "tmux", args: r.t.tmux.args, flavour: "psmux" }, ["send-keys", "-t", pane, "x"]);
    assert.equal(res.error, "bad_target");
    nothing(r, "bare");
  } finally {
    await r.done();
  }
});

test("psmux path: one operation at a time per (session, pane): the second is busy, the first runs", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "race", "working", { name: "racer" });
    const [a, b] = await Promise.all([
      r.ops.request("session.prompt", { pane, session: "racer", socket: r.socket, text: "first" }),
      r.ops.request("session.interrupt", { pane, session: "racer", socket: r.socket }),
    ]);
    assert.equal(a.ok, true);
    assert.equal(err(b), "busy");
    assert.equal(r.s.events("race").filter((e) => e.ev === "paste").length, 1);
  } finally {
    await r.done();
  }
});
