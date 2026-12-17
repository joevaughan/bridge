// Section 14 against REAL tmux (a private server per test) and the stand-in
// "claude" (testkit-standin.ts), which records every byte it receives.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PrivateTmux, TMUX_MISSING, sleep, tmpDir, waitFor } from "../testkit";
import { handSession, paneState, socketOf, Standin } from "../testkit-steer";
import type { LaunchEvent, OpResult } from "../provider";
import { TmuxSessions, type Timing } from "./sessions";

const skip = TMUX_MISSING;
const FAST: Partial<Timing> = { pollMs: 100, launchMs: 8000, trustWaitMs: 3000, settleMs: 200, endWaitMs: 3000, stepMs: 50, effectMs: 1500 };

interface Rig {
  t: PrivateTmux;
  s: Standin;
  ops: TmuxSessions;
  socket: string;
  root: string;
  events: LaunchEvent[];
  done(): Promise<void>;
}

async function rig(o: { max?: number; timing?: Partial<Timing>; steerModes?: string[] } = {}): Promise<Rig> {
  const s = new Standin();
  const t = new PrivateTmux();
  const root = fs.realpathSync(tmpDir("bridge-root-"));
  const ops = new TmuxSessions(t.tmux, {
    launch: { roots: [root], modes: ["default", "acceptEdits", "plan", "auto"], max: o.max ?? 8, claude: s.claude },
    steer: { modes: (o.steerModes ?? ["default", "acceptEdits", "plan", "auto"]) as never },
    timing: { ...FAST, ...o.timing },
    home: root,
  });
  const events: LaunchEvent[] = [];
  ops.onLaunchEvent((e) => events.push(e));
  t.newSession("keepalive", 80, 24, "cat");
  const socket = socketOf(t);
  return {
    t,
    s,
    ops,
    socket,
    root,
    events,
    async done() {
      await ops.stop();
      t.kill();
      s.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const err = (r: OpResult) => (r.ok ? "ok" : r.error.code);
const nothing = (r: Rig, key: string) => assert.equal(r.s.received(key).length, 0, `stand-in ${key} must have received zero bytes`);

test("prompt: idle → a bracketed paste, then Enter as its own call; exactly those bytes", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "p1", "idle");
    const res = await r.ops.request("session.prompt", { pane, socket: r.socket, text: "  hello\r\nworld  ", clear: false });
    assert.deepEqual(res, { ok: true, outcome: "sent" });
    assert.equal(r.s.received("p1").toString(), "\x1b[200~hello\rworld\x1b[201~\r");
    assert.deepEqual(
      r.s.events("p1").filter((e) => e.ev === "submit").map((e) => e.text),
      ["hello\nworld"],
    );
    assert.equal(r.t.run("list-buffers").trim(), "", "the paste buffer was deleted");
  } finally {
    await r.done();
  }
});

test("prompt: working → queued", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "p2", "working");
    assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "next thing" }), { ok: true, outcome: "queued" });
  } finally {
    await r.done();
  }
});

test("prompt: every dialog and unknown state is refused with zero bytes sent", { skip }, async () => {
  const r = await rig();
  try {
    for (const st of ["permission", "question", "trust", "bypass", "exit_dialog", "overlay", "garbage"]) {
      const key = `d-${st}`;
      const pane = await handSession(r.t, r.s, key, st);
      const res = await r.ops.request("session.prompt", { pane, socket: r.socket, text: "1 please approve" });
      if (st === "garbage") assert.equal(err(res), "unknown_state");
      else assert.deepEqual(res.ok ? null : [res.error.code, res.error.state], ["dialog_open", st], st);
      for (const op of ["session.interrupt", "session.mode", "session.end"]) {
        const x = await r.ops.request(op, { pane, socket: r.socket, mode: "plan", force: true });
        assert.equal(err(x), st === "garbage" ? "unknown_state" : "dialog_open", `${op} ${st}`);
      }
      nothing(r, key);
      assert.ok(!r.s.events(key).some((e) => e.ev === "approved" || e.ev === "answered" || e.ev === "hotkey"));
    }
  } finally {
    await r.done();
  }
});

test("prompt: text rules and box rules refuse with zero bytes; clear sends Ctrl-U first", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "p3", "idle");
    for (const [text, code] of [
      ["!rm -rf ~", "refused_prefix"],
      ["/exit", "refused_prefix"],
      [" \n/model", "refused_prefix"],
      ["\u200B/exit", "refused_prefix"],
      ["\uFEFF!id", "refused_prefix"],
      ["a\x1b[201~b", "bad_text"],
      ["tab\there", "bad_text"],
      ["x", "bad_text"],
      ["y".repeat(8001), "bad_text"],
      [42, "bad_text"],
    ] as [unknown, string][]) {
      assert.equal(err(await r.ops.request("session.prompt", { pane, socket: r.socket, text })), code, JSON.stringify(text).slice(0, 30));
    }
    nothing(r, "p3");
    await r.s.ctl("p3", { box: "half-typed" });
    await waitFor(async () => (await r.ops.read(pane))?.cls.inputEmpty === false, 3000, "box text");
    assert.equal(err(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "mine" })), "input_not_empty");
    nothing(r, "p3");
    assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "mine", clear: true }), { ok: true, outcome: "sent" });
    assert.equal(r.s.received("p3").toString(), "\x15\x1b[200~mine\x1b[201~\r");
    // A greyed suggestion is an empty box.
    await r.s.ctl("p3", { box: "", suggestion: "save it to memory" });
    await sleep(200);
    assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "real text" }), { ok: true, outcome: "sent" });
  } finally {
    await r.done();
  }
});

test("prompt: a dialog that appears after the paste gets no Enter; Ctrl-U and state_changed", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "p4", "idle");
    await r.s.ctl("p4", { afterPaste: "permission" });
    await sleep(150);
    const res = await r.ops.request("session.prompt", { pane, socket: r.socket, text: "do it" });
    assert.equal(err(res), "state_changed");
    const got = r.s.received("p4").toString();
    assert.equal(got, "\x1b[200~do it\x1b[201~\x15", "paste, then Ctrl-U; never Enter");
    assert.ok(!r.s.events("p4").some((e) => e.ev === "approved"));
  } finally {
    await r.done();
  }
});

test("text typed under a permission dialog (the real layout): it reads permission and every op refuses with zero bytes, --clear included", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "pt", "idle");
    await r.s.ctl("pt", { state: "permission", box: "typed under dialog" });
    await paneState(r.t, pane, "permission");
    const read = await r.ops.read(pane);
    assert.match(read!.cls.detail, /Send or clear/);
    for (const [op, extra] of [
      ["session.prompt", { text: "hello there" }],
      ["session.prompt", { text: "hello there", clear: true }],
      ["session.interrupt", {}],
      ["session.end", { force: true }],
      ["session.end", {}],
      ["session.mode", { mode: "plan" }],
    ] as [string, Record<string, unknown>][]) {
      const res = await r.ops.request(op, { pane, socket: r.socket, ...extra });
      assert.deepEqual(res.ok ? null : [res.error.code, res.error.state], ["dialog_open", "permission"], `${op} ${JSON.stringify(extra)}`);
    }
    nothing(r, "pt");
    assert.ok(!r.s.events("pt").some((e) => e.ev === "approved" || e.ev === "submit"));
  } finally {
    await r.done();
  }
});

// A `statusLine` setting draws its own lines between the box and Claude Code's
// mode line (fyre, docs/SPIKE-fyre-psmux.md). The second variant carries text
// a status script could print (a commit subject) that imitates dialog and working signs.
const STATUS_VARIANTS: [string, string[]][] = [
  ["one", ["p2  Opus 5.5  5h 22%  7d 10%"]],
  ["two", ["p2  Opus 5.5  13%  5h 23%  7d 10%  $0.44", "main  fix: Do you want to proceed? ❯ 1. Yes · esc to cancel · esc to interrupt"]],
];

test("status line (one and two lines): idle prompt sent; interrupt refused when idle; mode changed and read back", { skip }, async () => {
  const r = await rig();
  try {
    for (const [v, statusLines] of STATUS_VARIANTS) {
      const key = `sl-${v}`;
      const pane = await handSession(r.t, r.s, key, "idle");
      await r.s.ctl(key, { statusLines });
      const cap = r.t.run("capture-pane", "-p", "-t", pane);
      assert.ok(cap.includes(statusLines[0]), `${v}: the stand-in draws the status line`);
      const before = await r.ops.read(pane);
      assert.deepEqual([before?.cls.state, before?.cls.mode, before?.cls.inputEmpty], ["idle", "default", true], v);
      assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "hello there" }), { ok: true, outcome: "sent" }, v);
      assert.equal(r.s.received(key).toString(), "\x1b[200~hello there\x1b[201~\r", v);
      assert.deepEqual(r.s.events(key).filter((e) => e.ev === "submit").map((e) => e.text), ["hello there"]);
      // "esc to interrupt" in the custom line does not make an idle session working: no Esc.
      assert.equal(err(await r.ops.request("session.interrupt", { pane, socket: r.socket })), "not_working", v);
      assert.equal(r.s.received(key).toString(), "\x1b[200~hello there\x1b[201~\r", `${v}: nothing more sent`);
      assert.deepEqual(await r.ops.request("session.mode", { pane, socket: r.socket, mode: "plan" }), { ok: true, mode: "plan" }, v);
      assert.equal(r.s.received(key).toString(), "\x1b[200~hello there\x1b[201~\r" + "\x1b[Z\x1b[Z", `${v}: two Shift+Tabs`);
      const after = await r.ops.read(pane);
      assert.deepEqual([after?.cls.state, after?.cls.mode], ["idle", "plan"], v);
    }
  } finally {
    await r.done();
  }
});

test("status line (one and two lines): a permission dialog open, with or without typed text: every op refused, zero bytes", { skip }, async () => {
  const r = await rig();
  try {
    for (const [v, statusLines] of STATUS_VARIANTS) {
      for (const typed of ["", "typed under dialog"]) {
        const key = `slp-${v}-${typed ? "typed" : "plain"}`;
        const pane = await handSession(r.t, r.s, key, "idle");
        await r.s.ctl(key, { statusLines, state: "permission", box: typed });
        await paneState(r.t, pane, "permission");
        if (typed) assert.ok(r.t.run("capture-pane", "-p", "-t", pane).includes(statusLines[0]), "status lines drawn under the box");
        for (const [op, extra] of [
          ["session.prompt", { text: "1 please approve" }],
          ["session.prompt", { text: "hello there", clear: true }],
          ["session.interrupt", {}],
          ["session.mode", { mode: "plan" }],
          ["session.end", {}],
          ["session.end", { force: true }],
        ] as [string, Record<string, unknown>][]) {
          const res = await r.ops.request(op, { pane, socket: r.socket, ...extra });
          assert.deepEqual(res.ok ? null : [res.error.code, res.error.state], ["dialog_open", "permission"], `${key} ${op} ${JSON.stringify(extra)}`);
        }
        nothing(r, key);
        assert.ok(!r.s.events(key).some((e) => e.ev === "approved" || e.ev === "submit" || e.ev === "hotkey" || e.ev === "denied"));
      }
    }
  } finally {
    await r.done();
  }
});

test("status line (one and two lines): working → one Esc interrupts it", { skip }, async () => {
  const r = await rig();
  try {
    for (const [v, statusLines] of STATUS_VARIANTS) {
      const key = `slw-${v}`;
      const pane = await handSession(r.t, r.s, key, "working");
      await r.s.ctl(key, { statusLines });
      const c = await r.ops.read(pane);
      assert.deepEqual([c?.cls.state, c?.cls.mode], ["working", "default"], v);
      assert.deepEqual(await r.ops.request("session.interrupt", { pane, socket: r.socket }), { ok: true, outcome: "interrupted" }, v);
      assert.equal(r.s.received(key).toString(), "\x1b", `${v}: exactly one Esc`);
      assert.equal(r.s.events(key).filter((e) => e.ev === "interrupted").length, 1);
    }
  } finally {
    await r.done();
  }
});

test("--clear: the draft is cleared only when the send can go ahead; if it then cannot, the reply says cleared", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "cl", "idle");
    await r.s.ctl("cl", { box: "my draft" });
    // A refusal that can be known first clears nothing.
    assert.equal(err(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "!ls", clear: true })), "refused_prefix");
    nothing(r, "cl");
    // A dialog appears right after the Ctrl-U: refused, and the reply says the box was cleared.
    await r.s.ctl("cl", { box: "my draft", afterClear: "permission" });
    const res = await r.ops.request("session.prompt", { pane, socket: r.socket, text: "hello there", clear: true });
    assert.deepEqual(res.ok ? null : [res.error.code, res.error.state, res.error.cleared], ["dialog_open", "permission", true]);
    assert.equal(r.s.received("cl").toString(), "\x15", "only the Ctrl-U");
    // The normal case, with the ctrl+y hint on screen after the Ctrl-U.
    await r.s.ctl("cl", { state: "idle", box: "another draft", yankHintMs: 3000 });
    assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: "go ahead", clear: true }), { ok: true, outcome: "sent" });
  } finally {
    await r.done();
  }
});

test("long prompts: collapsed to [Pasted text #N] (paste again to expand) or not, both are sent whole", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "lp", "idle");
    const long = "word ".repeat(790) + "ENDSEEN";
    await r.s.ctl("lp", { collapseOver: 100 });
    assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: long }), { ok: true, outcome: "sent" });
    // Not collapsed: a text that wraps over several lines of the box (one that fills the screen cannot be read and is refused).
    const medium = "word ".repeat(120) + "ENDSEEN";
    await r.s.ctl("lp", { collapseOver: 100000 });
    assert.deepEqual(await r.ops.request("session.prompt", { pane, socket: r.socket, text: medium }), { ok: true, outcome: "sent" });
    const sent = r.s.events("lp").filter((e) => e.ev === "submit").map((e) => e.text);
    assert.deepEqual(sent, [long, medium]);
  } finally {
    await r.done();
  }
});

test("a failed check after the paste removes the paste (Ctrl-U) and says so", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "rm", "idle");
    await r.s.ctl("rm", { afterPaste: "garbage" });
    const res = await r.ops.request("session.prompt", { pane, socket: r.socket, text: "hello there" });
    assert.deepEqual(res, { ok: false, error: { code: "state_changed", pasted_removed: true } });
    assert.equal(r.s.received("rm").toString(), "\x1b[200~hello there\x1b[201~\x15");
  } finally {
    await r.done();
  }
});

test("check 1: not claude, another tmux server, missing pane, malformed pane ids: zero bytes", { skip }, async () => {
  const r = await rig();
  try {
    const shell = await handSession(r.t, r.s, "nc", "idle", { bin: r.s.notclaude });
    assert.equal(err(await r.ops.request("session.prompt", { pane: shell, socket: r.socket, text: "hello" })), "not_claude");
    nothing(r, "nc");
    const pane = await handSession(r.t, r.s, "ws", "idle");
    for (const socket of ["/tmp/tmux-0/default", r.socket + "x", "/"]) assert.equal(err(await r.ops.request("session.prompt", { pane, socket, text: "hello" })), "not_claude");
    for (const socket of ["relative/path", 7, ""]) assert.equal(err(await r.ops.request("session.prompt", { pane, socket, text: "hello" })), "bad_request");
    assert.equal(err(await r.ops.request("session.prompt", { pane: "%9999", socket: r.socket, text: "hello" })), "not_found");
    for (const bad of ["%1; kill-server", "=ws", "1", "%", "$0", "%1 ", "%01x", { id: 1 }])
      assert.equal(err(await r.ops.request("session.prompt", { pane: bad, socket: r.socket, text: "hello" })), "bad_request", String(bad));
    nothing(r, "ws");
    assert.ok(r.t.run("list-sessions", "-F", "#{session_name}").includes("keepalive"), "nothing was killed");
  } finally {
    await r.done();
  }
});

test("busy: two operations racing on one pane; one runs, the other is refused", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "race", "working");
    const [a, b, c] = await Promise.all([
      r.ops.request("session.prompt", { pane, socket: r.socket, text: "first" }),
      r.ops.request("session.prompt", { pane, socket: r.socket, text: "second" }),
      r.ops.request("session.interrupt", { pane, socket: r.socket }),
    ]);
    assert.equal(a.ok, true);
    assert.deepEqual([err(b), err(c)], ["busy", "busy"]);
    assert.equal(r.s.events("race").filter((e) => e.ev === "paste").length, 1);
  } finally {
    await r.done();
  }
});

test("interrupt: one Esc when working; never a second within 3 s; refused when idle", { skip }, async () => {
  const r = await rig();
  try {
    const idle = await handSession(r.t, r.s, "i0", "idle");
    assert.equal(err(await r.ops.request("session.interrupt", { pane: idle, socket: r.socket })), "not_working");
    nothing(r, "i0");
    const pane = await handSession(r.t, r.s, "i1", "working");
    assert.deepEqual(await r.ops.request("session.interrupt", { pane, socket: r.socket }), { ok: true, outcome: "interrupted" });
    assert.equal(r.s.received("i1").toString(), "\x1b");
    await r.s.ctl("i1", { state: "working" });
    await paneState(r.t, pane, "working");
    const again = await r.ops.request("session.interrupt", { pane, socket: r.socket });
    assert.equal(err(again), "too_soon");
    assert.equal(r.s.received("i1").toString(), "\x1b", "no second Esc");
  } finally {
    await r.done();
  }
});

test("mode: Shift+Tab one at a time until the pane names the target; fixed and disallowed modes refused", { skip }, async () => {
  const r = await rig({ steerModes: ["default", "acceptEdits", "plan"] });
  try {
    const pane = await handSession(r.t, r.s, "m1", "idle");
    assert.deepEqual(await r.ops.request("session.mode", { pane, socket: r.socket, mode: "plan" }), { ok: true, mode: "plan" });
    assert.equal(r.s.received("m1").toString(), "\x1b[Z\x1b[Z");
    assert.deepEqual(await r.ops.request("session.mode", { pane, socket: r.socket, mode: "plan" }), { ok: true, mode: "plan" });
    assert.equal(r.s.received("m1").length, 6, "already there: no key");
    for (const m of ["auto", "bypassPermissions", "dontAsk", "manual", 3]) assert.equal(err(await r.ops.request("session.mode", { pane, socket: r.socket, mode: m })), "bad_mode", String(m));
    assert.deepEqual(await r.ops.request("session.mode", { pane, socket: r.socket, mode: "default" }), { ok: true, mode: "default" });
    assert.equal(r.s.received("m1").toString(), "\x1b[Z".repeat(4), "plan → auto → default");
    const fixed = await handSession(r.t, r.s, "m2", "idle", { mode: "dontAsk" });
    assert.deepEqual(await r.ops.request("session.mode", { pane: fixed, socket: r.socket, mode: "plan" }), { ok: false, error: { code: "mode_fixed", mode: "dontAsk" } });
    nothing(r, "m2");
  } finally {
    await r.done();
  }
});

test("end: idle → /exit → ended; working without force → work_running; a hand-made session is never killed, force or not", { skip }, async () => {
  const r = await rig();
  try {
    const pane = await handSession(r.t, r.s, "e1", "idle", { name: "hand-e1" });
    assert.deepEqual(await r.ops.request("session.end", { pane, socket: r.socket }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received("e1").toString(), "\x1b[200~/exit\x1b[201~\r");
    assert.equal(r.t.tryRun("has-session", "-t", "=hand-e1"), null);

    const w = await handSession(r.t, r.s, "e2", "working");
    assert.deepEqual(await r.ops.request("session.end", { pane: w, socket: r.socket }), { ok: false, error: { code: "work_running" } });
    nothing(r, "e2");

    // A hand-made session with a dialog open: force does not kill it.
    const d = await handSession(r.t, r.s, "e3", "permission", { name: "hand-e3" });
    const de = await r.ops.request("session.end", { pane: d, socket: r.socket, force: true });
    assert.deepEqual(de.ok ? null : [de.error.code, de.error.state], ["dialog_open", "permission"]);
    nothing(r, "e3");
    // A hand-made session that will not exit: still_running, not killed, even with force.
    const stubborn = await handSession(r.t, r.s, "e4", "idle", { name: "hand-e4" });
    await r.s.ctl("e4", { ignoreExit: true });
    await sleep(100);
    assert.deepEqual(await r.ops.request("session.end", { pane: stubborn, socket: r.socket, force: true }), { ok: false, error: { code: "still_running" } });
    assert.notEqual(r.t.tryRun("has-session", "-t", "=hand-e4"), null, "still there");
    // A hand-made session that sets @bridge-launch globally is still not ours.
    r.t.run("set-option", "-g", "@bridge-launch", "11111111-1111-4111-8111-111111111111");
    const g = await handSession(r.t, r.s, "e5", "overlay", { name: "hand-e5" });
    assert.equal(err(await r.ops.request("session.end", { pane: g, socket: r.socket, force: true })), "dialog_open");
    assert.notEqual(r.t.tryRun("has-session", "-t", "=hand-e5"), null);
  } finally {
    await r.done();
  }
});

test("end: the exit dialog: Esc and work_running with its list; with force, Enter on 1. Exit and stop tasks", { skip }, async () => {
  const r = await rig();
  try {
    const a = await handSession(r.t, r.s, "x1", "idle");
    await r.s.ctl("x1", { exitDialog: true });
    await sleep(100);
    assert.deepEqual(await r.ops.request("session.end", { pane: a, socket: r.socket }), { ok: false, error: { code: "work_running", stops: ["shell · sleep 60"] } });
    assert.equal(r.s.received("x1").toString(), "\x1b[200~/exit\x1b[201~\r\x1b");
    const b = await handSession(r.t, r.s, "x2", "idle", { name: "hand-x2" });
    await r.s.ctl("x2", { exitDialog: true });
    await sleep(100);
    assert.deepEqual(await r.ops.request("session.end", { pane: b, socket: r.socket, force: true }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received("x2").toString(), "\x1b[200~/exit\x1b[201~\r\r");
  } finally {
    await r.done();
  }
});

const LID = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;

test("launch: the trust dialog must name the launch's folder (tmux too): another folder → trust_failed, killed, nothing pressed", { skip }, async () => {
  const r = await rig();
  try {
    const dir = path.join(r.root, "asked");
    fs.mkdirSync(dir);
    const res = await r.ops.request("session.launch", { launch: LID(40), cwd: dir, mode: "default" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    await waitFor(() => r.events.some((e) => e.state === "needs_trust"), 5000);
    const key = String(res.session_id);
    assert.equal((await r.ops.read(String(res.pane)))?.cls.folder, dir, "the reader names the folder");
    await r.s.ctl(key, { trustFolder: path.join(r.root, "other") });
    assert.deepEqual(await r.ops.request("launch.trust", { launch: LID(40), trust: true }), { ok: true });
    await waitFor(() => r.events.some((e) => e.state === "failed"), 5000, "failed");
    assert.deepEqual(r.events.at(-1), { launch: LID(40), state: "failed", code: "trust_failed" });
    assert.equal(r.s.received(key).length, 0, "nothing pressed");
    assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000040"), null, "killed: it is ours");
  } finally {
    await r.done();
  }
});

test("end --force on a working session whose prompt comes back after the interrupt: Esc, Ctrl-U, /exit; a hand-started one is never killed", { skip }, async () => {
  const r = await rig();
  try {
    const h = await handSession(r.t, r.s, "fh", "working", { name: "hand-force" });
    await r.s.ctl("fh", { restoreText: "Write a 400-word essay about glaciers." });
    assert.deepEqual(await r.ops.request("session.end", { pane: h, socket: r.socket, force: true }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received("fh").toString(), "\x1b\x15\x1b[200~/exit\x1b[201~\r");
    assert.ok(r.s.events("fh").some((e) => e.ev === "exit"), "ended by /exit, not killed");
    // Without force the restored prompt is left alone: work_running, nothing sent.
    const w = await handSession(r.t, r.s, "nf", "working", { name: "hand-noforce" });
    await r.s.ctl("nf", { restoreText: "keep me" });
    assert.deepEqual(await r.ops.request("session.end", { pane: w, socket: r.socket }), { ok: false, error: { code: "work_running" } });
    nothing(r, "nf");
    // A launched session: ends the same way.
    const dir = path.join(r.root, "l");
    fs.mkdirSync(dir);
    r.s.trust(dir);
    const res = await r.ops.request("session.launch", { launch: LID(41), cwd: dir, mode: "default" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    await waitFor(() => r.events.some((e) => e.launch === LID(41) && e.state === "running"), 8000);
    const key = String(res.session_id);
    await r.s.ctl(key, { state: "working", restoreText: "Write an essay." });
    await paneState(r.t, String(res.pane), "working");
    assert.deepEqual(await r.ops.request("session.end", { pane: res.pane, socket: r.socket, force: true }), { ok: true, outcome: "ended" });
    assert.equal(r.s.received(key).toString(), "\x1b\x15\x1b[200~/exit\x1b[201~\r");
  } finally {
    await r.done();
  }
});

test("launch: a trusted folder; no shell; label and launch reach the environment; marked as ours; first prompt sent at idle", { skip }, async () => {
  const r = await rig();
  try {
    // A folder name built to break a shell or a tmux format.
    const evil = path.join(r.root, `my proj 'q' "d" $(touch PWNED1) ; #(touch PWNED2) #{session_name} \`id\` x\nnl`);
    fs.mkdirSync(evil);
    r.s.trust(evil);
    const res = await r.ops.request("session.launch", { launch: LID(1), cwd: evil, mode: "plan", label: "bridge/lead", prompt: "  say READY  " });
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    assert.equal(res.tmux, "bridge-00000001");
    assert.match(String(res.pane), /^%\d+$/);
    assert.match(String(res.session_id), /^[0-9a-f-]{36}$/);
    await waitFor(() => r.events.some((e) => e.launch === LID(1) && e.state === "running"), 8000, "running");
    assert.deepEqual(r.events, [{ launch: LID(1), state: "running", prompt: "sent" }]);
    const key = String(res.session_id);
    const start = r.s.events(key).find((e) => e.ev === "start")!;
    assert.deepEqual(start.argv, ["--permission-mode", "plan", "--session-id", res.session_id]);
    assert.equal(start.cwd, evil);
    assert.equal(start.label, "bridge/lead");
    assert.equal(start.launch, LID(1));
    assert.deepEqual(r.s.events(key).filter((e) => e.ev === "submit").map((e) => e.text), ["say READY"]);
    const sid = r.t.run("display-message", "-p", "-t", String(res.pane), "#{session_id}").trim();
    assert.equal(r.t.run("show-options", "-qv", "-t", sid, "@bridge-launch").trim(), LID(1));
    assert.ok(!fs.readdirSync(r.root).some((f) => f.startsWith("PWNED")), "nothing ran from the folder name");
    assert.ok(!fs.readdirSync(evil).some((f) => f.startsWith("PWNED")));
    assert.ok(!fs.existsSync(path.join(process.cwd(), "PWNED2")) && !fs.existsSync(path.join(require("node:os").homedir(), "PWNED2")));
    // A launched session with a dialog open: force ends it by kill (it is ours).
    await r.s.ctl(key, { state: "permission" });
    await paneState(r.t, String(res.pane), "permission");
    assert.deepEqual(await r.ops.request("session.end", { pane: res.pane, socket: r.socket, force: true }), { ok: true, outcome: "ended", how: "killed" });
    assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000001"), null);
    assert.ok(!r.s.events(key).some((e) => e.ev === "approved"));
  } finally {
    await r.done();
  }
});

test("launch: folders ending in ; or holding tmux formats start in exactly that folder", { skip }, async () => {
  const r = await rig();
  try {
    let n = 30;
    for (const name of ["ends with;", "#{session_name}", "a#(touch PWNED3)b", "##", "x;y;"]) {
      const dir = path.join(r.root, name);
      fs.mkdirSync(dir);
      r.s.trust(dir);
      const res = await r.ops.request("session.launch", { launch: LID(n++), cwd: dir, mode: "default" });
      assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
      if (!res.ok) continue;
      await waitFor(() => r.s.events(String(res.session_id)).some((e) => e.ev === "start"), 5000);
      assert.equal(r.s.events(String(res.session_id)).find((e) => e.ev === "start")!.cwd, dir, name);
      r.t.run("kill-session", "-t", `=${res.tmux}`);
    }
    assert.ok(!fs.existsSync(path.join(r.root, "PWNED3")) && !fs.existsSync(path.join(process.cwd(), "PWNED3")));
  } finally {
    await r.done();
  }
});

test("launch: the trust dialog: needs_trust; yes → Down then Enter (each after a fresh read) → running", { skip }, async () => {
  const r = await rig();
  try {
    const dir = path.join(r.root, "fresh");
    fs.mkdirSync(dir);
    const res = await r.ops.request("session.launch", { launch: LID(2), cwd: dir, mode: "default", label: "", prompt: null });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    await waitFor(() => r.events.length > 0, 5000, "needs_trust");
    assert.deepEqual(r.events[0], { launch: LID(2), state: "needs_trust", cwd: dir });
    const key = String(res.session_id);
    assert.equal(r.s.received(key).length, 0, "nothing pressed before the answer");
    assert.equal(err(await r.ops.request("session.prompt", { pane: res.pane, socket: r.socket, text: "hi there" })), "busy", "the watcher holds the pane");
    assert.deepEqual(await r.ops.request("launch.trust", { launch: LID(2), trust: true }), { ok: true });
    await waitFor(() => r.events.some((e) => e.state === "running"), 5000, "running");
    assert.equal(r.s.received(key).toString(), "\x1b[B\r");
    assert.equal(r.s.events(key).filter((e) => e.ev === "trusted").length, 1);
    const start = r.s.events(key).find((e) => e.ev === "start")!;
    assert.equal(start.label, null, "an empty label is not set");
    assert.deepEqual(start.argv, ["--permission-mode", "manual", "--session-id", res.session_id], "default is passed as manual");
  } finally {
    await r.done();
  }
});

test("launch: trust declined, or not answered in time → declined and killed; not_waiting/not_found", { skip }, async () => {
  const r = await rig();
  try {
    for (const [n, answer] of [
      [3, false],
      [4, null],
    ] as [number, boolean | null][]) {
      const dir = path.join(r.root, `d${n}`);
      fs.mkdirSync(dir);
      const res = await r.ops.request("session.launch", { launch: LID(n), cwd: dir, mode: "auto", label: "p", prompt: "hello there" });
      assert.equal(res.ok, true);
      await waitFor(() => r.events.some((e) => e.launch === LID(n) && e.state === "needs_trust"), 5000);
      if (answer !== null) assert.deepEqual(await r.ops.request("launch.trust", { launch: LID(n), trust: answer }), { ok: true });
      await waitFor(() => r.events.some((e) => e.launch === LID(n) && e.state === "declined"), 6000, "declined");
      assert.equal(r.t.tryRun("has-session", "-t", `=bridge-${LID(n).slice(0, 8)}`), null, "killed");
      if (res.ok) assert.equal(r.s.received(String(res.session_id)).length, 0, "no key pressed");
    }
    assert.equal(err(await r.ops.request("launch.trust", { launch: LID(9), trust: true })), "not_found");
  } finally {
    await r.done();
  }
});

test("launch: refusals", { skip }, async () => {
  const r = await rig({ max: 1 });
  try {
    const ok = path.join(r.root, "ok");
    fs.mkdirSync(ok);
    fs.writeFileSync(path.join(r.root, "file"), "x");
    const outside = tmpDir("bridge-outside-");
    const L = (n: number, o: Record<string, unknown>) => r.ops.request("session.launch", { launch: LID(n), cwd: ok, mode: "default", label: "", prompt: null, ...o });
    assert.equal(err(await L(10, { cwd: "relative/x" })), "bad_cwd");
    assert.equal(err(await L(10, { cwd: path.join(r.root, "missing") })), "bad_cwd");
    assert.equal(err(await L(10, { cwd: path.join(r.root, "file") })), "bad_cwd");
    assert.equal(err(await L(10, { cwd: outside })), "outside_roots");
    fs.symlinkSync(outside, path.join(r.root, "link-out"));
    assert.equal(err(await L(10, { cwd: path.join(r.root, "link-out") })), "outside_roots", "real path checked");
    assert.equal(err(await L(10, { cwd: path.join(ok, "..", "..") })), "outside_roots");
    for (const m of ["bypassPermissions", "dontAsk", "manual", "", null]) assert.equal(err(await L(10, { mode: m })), "bad_mode", String(m));
    for (const l of ["Bad", "a b", "a;b", "a/b/c", "$(id)", "-x", "a".repeat(41), "a\nb", 5]) assert.equal(err(await L(10, { label: l })), "bad_label", String(l));
    assert.equal(err(await L(10, { prompt: "!id" })), "refused_prefix");
    assert.equal(err(await L(10, { prompt: "\x1b" + "x" })), "bad_text");
    for (const id of ["nope", LID(10).toUpperCase(), 1]) assert.equal(err(await L(10, { launch: id })), "bad_request");
    assert.equal(r.t.run("list-sessions", "-F", "#{session_name}").trim(), "keepalive", "no session was started by a refusal");
    r.s.trust(ok);
    assert.equal((await L(11, {})).ok, true);
    assert.equal(err(await L(12, {})), "too_many");
    fs.rmSync(outside, { recursive: true });
    const noClaude = new TmuxSessions(r.t.tmux, { launch: { roots: [r.root], modes: ["default"], max: 8, claude: "/nonexistent/claude" } });
    assert.equal(err(await noClaude.request("session.launch", { launch: LID(13), cwd: ok, mode: "default" })), "claude_not_found");
  } finally {
    await r.done();
  }
});

test("launch: the watcher gives up after its time and kills what it started; stop() cancels", { skip }, async () => {
  const r = await rig({ timing: { launchMs: 1500 } });
  try {
    const dir = path.join(r.root, "slow");
    fs.mkdirSync(dir);
    r.s.trust(dir);
    // The stand-in shows something that is not Claude Code's idle screen.
    fs.writeFileSync(path.join(r.s.dir, "start.json"), JSON.stringify({ state: "garbage" }));
    const res = await r.ops.request("session.launch", { launch: LID(20), cwd: dir, mode: "default" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    await waitFor(() => r.events.some((e) => e.state === "failed"), 5000, "failed");
    assert.deepEqual(r.events.at(-1), { launch: LID(20), state: "failed", code: "timeout" });
    fs.rmSync(path.join(r.s.dir, "start.json"));
    assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000020"), null);
    // Waiting for trust when the agent stops: cancelled, killed.
    const fresh = path.join(r.root, "fresh2");
    fs.mkdirSync(fresh);
    await r.ops.request("session.launch", { launch: LID(21), cwd: fresh, mode: "default" });
    await waitFor(() => r.events.some((e) => e.launch === LID(21)), 5000);
    await r.ops.stop();
    assert.deepEqual(r.events.at(-1), { launch: LID(21), state: "failed", code: "agent_stopped" });
    assert.equal(r.t.tryRun("has-session", "-t", "=bridge-00000021"), null);
  } finally {
    await r.done();
  }
});

test("fs.dirs: sub-folders only, sorted, no dot-folders unless inside one, at most 500, inside roots", { skip }, async () => {
  const r = await rig();
  try {
    for (const d of ["b", "a", ".hidden", "c d"]) fs.mkdirSync(path.join(r.root, d));
    fs.writeFileSync(path.join(r.root, "file.txt"), "");
    fs.mkdirSync(path.join(r.root, ".hidden", ".inner"));
    fs.mkdirSync(path.join(r.root, ".hidden", "x"));
    fs.symlinkSync("/", path.join(r.root, "to-root"));
    assert.deepEqual(await r.ops.request("fs.dirs", { path: r.root }), { ok: true, path: r.root, dirs: ["a", "b", "c d"], truncated: false });
    assert.deepEqual(await r.ops.request("fs.dirs", { path: path.join(r.root, ".hidden") }), { ok: true, path: path.join(r.root, ".hidden"), dirs: [".inner", "x"], truncated: false });
    assert.equal(err(await r.ops.request("fs.dirs", { path: "/" })), "outside_roots");
    assert.equal(err(await r.ops.request("fs.dirs", { path: path.join(r.root, "to-root") })), "outside_roots");
    assert.equal(err(await r.ops.request("fs.dirs", { path: "rel" })), "bad_cwd");
    assert.equal(err(await r.ops.request("fs.dirs", { path: path.join(r.root, "file.txt") })), "bad_cwd");
    const many = path.join(r.root, "many");
    fs.mkdirSync(many);
    for (let i = 0; i < 510; i++) fs.mkdirSync(path.join(many, `d${String(i).padStart(3, "0")}`));
    const m = await r.ops.request("fs.dirs", { path: many });
    assert.equal(m.ok && (m.dirs as string[]).length, 500);
    assert.equal(m.ok && m.truncated, true);
  } finally {
    await r.done();
  }
});
