// Integration tests against real tmux, each on its own private server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { PrivateTmux, TMUX_MISSING, pidAlive, sleep, waitFor } from "../testkit";
import { buildSnapshot, Terminal } from "./terminal";
import { tmuxEnv } from "./runner";

const skip = TMUX_MISSING;

/** An ordinary client of a given size: a second control client that sets its size. */
function realClient(t: PrivateTmux, session: string, cols: number, rows: number): ChildProcess {
  const p = spawn(t.tmux.bin, [...t.tmux.args, "-C", "attach-session", "-t", session], { env: tmuxEnv(), stdio: ["pipe", "ignore", "ignore"] });
  p.stdin!.write(`refresh-client -C ${cols}x${rows}\n`);
  return p;
}

async function setup(cols = 100, rows = 30, name = "work") {
  const t = new PrivateTmux();
  t.newSession(name, cols, rows);
  const id = t.run("display-message", "-p", "-t", name, "#{session_id}").trim();
  return { t, id, name };
}

function collect(term: Terminal) {
  const st = { data: Buffer.alloc(0), snaps: [] as Buffer[], sizes: [] as string[], exit: null as string | null };
  term.onData = (d) => (st.data = Buffer.concat([st.data, d]));
  term.onSnapshot = (s) => st.snaps.push(s);
  term.onSize = (c, r) => st.sizes.push(`${c}x${r}`);
  term.onExit = (r) => (st.exit = r);
  return st;
}

test("snapshot builder: normal and alternate screen", () => {
  const s = buildSnapshot({ alt: false, cx: 3, cy: 1, cursorVisible: true, cols: 80, rows: 24 }, [Buffer.from("a"), Buffer.from("\x1b[31mb"), Buffer.alloc(0)], null).toString();
  assert.equal(s, "\x1b[?1049l\x1b[0m\x1b[H\x1b[2Ja\r\n\x1b[31mb\x1b[0m\x1b[2;4H\x1b[?25h");
  const a = buildSnapshot({ alt: true, cx: 0, cy: 0, cursorVisible: false, cols: 80, rows: 24 }, [Buffer.from("ALT")], [Buffer.from("normal")]).toString();
  assert.equal(a, "\x1b[?1049l\x1b[0m\x1b[H\x1b[2Jnormal\x1b[0m\x1b[?1049h\x1b[H\x1b[2JALT\x1b[0m\x1b[1;1H\x1b[?25l");
});

test("terminal: open gives the pane, its real size and a snapshot; output streams", { skip }, async () => {
  const { t, id, name } = await setup();
  try {
    t.run("send-keys", "-t", name, "-l", "before-open");
    t.run("send-keys", "-t", name, "Enter");
    await waitFor(() => t.run("capture-pane", "-p", "-t", name).includes("before-open"));
    const { term, snapshot } = await Terminal.open(t.tmux, id, name);
    const st = collect(term);
    assert.match(term.pane, /^%\d+$/);
    assert.equal(`${term.cols}x${term.rows}`, "100x30");
    assert.ok(snapshot.toString().includes("before-open"));
    assert.ok(snapshot.toString().endsWith("\x1b[?25h"));
    // Bytes needing escapes in control mode arrive intact.
    t.run("send-keys", "-t", name, "-l", "after\\x€");
    t.run("send-keys", "-t", name, "Enter");
    await waitFor(() => st.data.toString().includes("after\\x€\r\n"), 5000, "output");
    term.close();
  } finally {
    t.kill();
  }
});

test("terminal: wrong id/name pair or missing session is no_such_session", { skip }, async () => {
  const { t, id } = await setup();
  try {
    await assert.rejects(Terminal.open(t.tmux, id, "other-name"), { code: "no_such_session" });
    await assert.rejects(Terminal.open(t.tmux, "$999", "work"), { code: "no_such_session" });
    await sleep(200);
    assert.equal(t.clients().length, 0, "failed opens leave no client behind");
  } finally {
    t.kill();
  }
});

test("terminal: watch mode never resizes; keys + resize does; release restores the real client's size", { skip }, async () => {
  const { t, id, name } = await setup(100, 30);
  let real: ChildProcess | null = null;
  try {
    // Alone on a detached session (where ignore-size alone would NOT be enough).
    const { term } = await Terminal.open(t.tmux, id, name);
    collect(term);
    assert.equal(await term.resize(50, 10), false, "resize is not applied in watch mode");
    await sleep(300);
    assert.equal(t.windowSize(name), "100x30");
    assert.match(t.clients()[0], /read-only/);
    assert.match(t.clients()[0], /ignore-size/);

    // A real client of 120x40 attaches: it rules the size, the watcher does not interfere.
    real = realClient(t, name, 120, 40);
    await waitFor(() => t.windowSize(name) === "120x40", 5000, "real client size");
    assert.equal(await term.resize(60, 20), false);
    await sleep(300);
    assert.equal(t.windowSize(name), "120x40");

    // Keys mode: read-only cleared, ignore-size kept until a resize is asked for.
    assert.equal(await term.setMode("keys", true), "keys");
    await sleep(300);
    assert.equal(t.windowSize(name), "120x40", "taking the keys alone does not resize");
    const mine = t.clients().find((c) => c.startsWith(String(term.controlPid)))!;
    assert.doesNotMatch(mine, /read-only/);
    assert.match(mine, /ignore-size/);
    assert.equal(await term.resize(60, 20), true);
    await waitFor(() => t.windowSize(name) === "60x20", 5000, "keys-mode resize");
    assert.doesNotMatch(t.clients().find((c) => c.startsWith(String(term.controlPid)))!, /ignore-size/);

    // Release: back to read-only,ignore-size; the real client's size wins again.
    assert.equal(await term.setMode("watch", true), "watch");
    await waitFor(() => t.windowSize(name) === "120x40", 5000, "real size restored");
    assert.match(t.clients().find((c) => c.startsWith(String(term.controlPid)))!, /ignore-size,read-only/);
    term.close();
  } finally {
    real?.kill();
    t.kill();
  }
});

test("terminal: keys reach the pane in keys mode; input is dropped in watch mode; allow.keys=false", { skip }, async () => {
  const { t, id, name } = await setup();
  try {
    const { term } = await Terminal.open(t.tmux, id, name);
    const st = collect(term);
    assert.equal(term.input(Buffer.from("watch-typed\r")), false);
    assert.equal(await term.setMode("keys", false), "watch", "keys refused when the host forbids it");
    assert.equal(term.input(Buffer.from("still-watching\r")), false);
    await sleep(300);
    assert.ok(!t.run("capture-pane", "-p", "-t", name).includes("watch-typed"));
    assert.ok(!t.run("capture-pane", "-p", "-t", name).includes("still-watching"));

    assert.equal(await term.setMode("keys", true), "keys");
    assert.equal(term.input(Buffer.from("typed-\x01\x7f\x1b[A-€\r")), true);
    assert.equal(term.input(Buffer.alloc(4097, 0x41)), false, "more than 4096 bytes in one frame is dropped");
    assert.equal(term.input(Buffer.alloc(4096, 0x42)), true);
    await waitFor(() => st.data.includes(Buffer.from("typed-")), 5000, "echo");
    await waitFor(() => st.data.includes(Buffer.alloc(200, 0x42)), 5000, "big frame");
    assert.ok(t.run("capture-pane", "-p", "-S", "-", "-t", name).includes("typed-"), "in the pane (history included)");
    term.close();
  } finally {
    t.kill();
  }
});

test("terminal: close leaves no control client behind", { skip }, async () => {
  const { t, id, name } = await setup();
  try {
    const { term } = await Terminal.open(t.tmux, id, name);
    const pid = term.controlPid!;
    assert.equal(t.clients().length, 1);
    term.close();
    await waitFor(() => t.clients().length === 0, 5000, "client gone");
    await waitFor(() => !pidAlive(pid), 5000, "process gone");
    assert.equal(t.run("list-sessions", "-F", "#{session_name}").trim(), name, "the session itself is untouched");
  } finally {
    t.kill();
  }
});

test("terminal: session killed underneath ends the terminal (also with detach-on-destroy off)", { skip }, async () => {
  const { t, id, name } = await setup();
  try {
    const { term } = await Terminal.open(t.tmux, id, name);
    const st = collect(term);
    const pid = term.controlPid!;
    t.run("kill-session", "-t", name);
    await waitFor(() => st.exit !== null, 5000, "exit");
    assert.equal(st.exit, "session_ended");
    await waitFor(() => !pidAlive(pid), 5000, "process gone");

    // With detach-on-destroy off tmux moves the client to another session.
    t.newSession("victim");
    t.newSession("bystander");
    t.run("set-option", "-g", "detach-on-destroy", "off");
    const vid = t.run("display-message", "-p", "-t", "victim", "#{session_id}").trim();
    const { term: t2 } = await Terminal.open(t.tmux, vid, "victim");
    const st2 = collect(t2);
    t.run("kill-session", "-t", "victim");
    await waitFor(() => st2.exit !== null, 5000, "exit 2");
    assert.equal(st2.exit, "session_ended");
    await waitFor(() => t.clients().length === 0, 5000, "no client left on bystander");
  } finally {
    t.kill();
  }
});

test("terminal: server killed underneath ends the terminal", { skip }, async () => {
  const { t, id, name } = await setup();
  const { term } = await Terminal.open(t.tmux, id, name);
  const st = collect(term);
  t.kill();
  await waitFor(() => st.exit !== null, 5000, "exit");
});

test("terminal: alternate screen snapshot; following the active pane; resync", { skip }, async () => {
  const { t, id, name } = await setup(80, 24);
  try {
    t.run("send-keys", "-t", name, "-l", "normal-text");
    t.run("send-keys", "-t", name, "Enter");
    // cat echoes ESC[?1049h back to the pane: it enters the alternate screen.
    t.run("send-keys", "-t", name, "-H", ..."1b5b3f3130343968".match(/../g)!, "0d");
    t.run("send-keys", "-t", name, "-l", "alt-text");
    await waitFor(() => t.run("display-message", "-p", "-t", name, "#{alternate_on}").trim() === "1", 5000, "alt on");
    const { term, snapshot } = await Terminal.open(t.tmux, id, name);
    const st = collect(term);
    const s = snapshot.toString();
    assert.ok(s.indexOf("normal-text") < s.indexOf("\x1b[?1049h") && s.indexOf("\x1b[?1049h") < s.indexOf("alt-text"), "normal screen, then alternate");

    const first = term.pane;
    t.run("split-window", "-t", name, "cat");
    await waitFor(() => term.pane !== first, 5000, "follow new active pane");
    await waitFor(() => st.snaps.length > 0, 5000, "snapshot of new pane");
    assert.ok(st.sizes.length > 0, "size reported for the new pane");

    assert.equal(await term.resync(), true);
    assert.equal(st.snaps.length >= 2, true);
    term.close();
  } finally {
    t.kill();
  }
});
