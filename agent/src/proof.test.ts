// scripts/steer-proof.mjs driven as a command line, against the stand-in on a
// "default" tmux server that is private to the test (TMUX_TMPDIR).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { TMUX_MISSING, tmpDir, waitFor } from "./testkit";
import { checkFixtures } from "./testkit-fixtures";
import { Standin } from "./testkit-steer";

const TOOL = path.resolve(__dirname, "..", "scripts", "steer-proof.mjs");

function setup() {
  const s = new Standin();
  const work = fs.realpathSync(tmpDir("bridge-proof-"));
  const tdir = path.join(work, "tmux");
  fs.mkdirSync(tdir, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tdir, STANDIN_DIR: s.dir };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const tm = (...a: string[]) => execFileSync("tmux", a, { env, encoding: "utf8" });
  const hand = (key: string, state: string) =>
    tm("new-session", "-d", "-s", `h-${key}`, "-x", "100", "-y", "40", "-P", "-F", "#{pane_id}", s.claude, "--standin-key", key, "--standin-state", state).trim();
  const run = (args: string[], input?: string) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const c = execFile(process.execPath, [TOOL, ...args], { env, encoding: "utf8", timeout: 30_000 }, (e, out, err) =>
        resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: String(out), err: String(err) }),
      );
      c.stdin?.end(input ?? "");
    });
  const tool = (...a: string[]) => run(["--i-am-testing", "--root", work, "--claude", s.claude, ...a]);
  const done = () => {
    try {
      tm("kill-server");
    } catch {
      /* none */
    }
    s.cleanup();
    fs.rmSync(work, { recursive: true, force: true });
  };
  return { s, work, env, tm, hand, run, tool, done };
}

const json = (out: string) => JSON.parse(out.slice(out.indexOf("{")));

test("steer-proof: refuses without --i-am-testing; prompt, refusals and exit codes; list and classify", { skip: TMUX_MISSING }, async () => {
  const r = setup();
  try {
    const pane = r.hand("cli1", "idle");
    await waitFor(() => fs.existsSync(path.join(r.s.dir, "cli1", "events.jsonl")), 5000);
    await new Promise((res) => setTimeout(res, 300));
    const no = await r.run(["classify", pane]);
    assert.equal(no.code, 1);
    assert.match(no.err, /--i-am-testing/);
    const c = await r.tool("classify", pane);
    assert.equal(c.code, 0, c.err);
    assert.match(c.err, /sends keys to REAL Claude Code sessions/);
    const cj = json(c.out);
    assert.deepEqual([cj.state, cj.mode, cj.inputEmpty], ["idle", "default", true]);
    assert.equal(cj.last_lines.at(-1).trim(), "⏸ manual mode on · ? for shortcuts");
    const list = await r.tool("list");
    assert.equal(list.code, 0);
    assert.deepEqual(
      JSON.parse(list.out).map((x: { pane: string; state: string }) => [x.pane, x.state]),
      [[pane, "idle"]],
    );
    const p = await r.tool("prompt", pane, "hello from the proof");
    assert.equal(p.code, 0, p.err);
    assert.deepEqual(json(p.out), { ok: true, outcome: "sent" });
    const bad = await r.tool("prompt", pane, "!ls");
    assert.equal(bad.code, 2);
    assert.match(bad.err, /refused: refused_prefix/);
    const idle = await r.tool("interrupt", pane);
    assert.equal(idle.code, 2);
    assert.equal(json(idle.out).error.code, "not_working");
    const m = await r.tool("mode", pane, "plan");
    assert.deepEqual(json(m.out), { ok: true, mode: "plan" });
    const d = await r.tool("dirs", r.work);
    assert.equal(d.code, 0);
    assert.deepEqual(json(d.out).dirs, ["tmux"]);
    assert.equal((await r.tool("dirs", "/")).code, 2, "outside the roots");
    const e = await r.tool("end", pane);
    assert.deepEqual(json(e.out), { ok: true, outcome: "ended" });
    assert.equal(r.s.received("cli1").toString(), "\x1b[200~hello from the proof\x1b[201~\r\x1b[Z\x1b[Z\x1b[200~/exit\x1b[201~\r");
    assert.equal((await r.tool("prompt", "nope", "x")).code, 1, "tool error");
  } finally {
    r.done();
  }
});

test("steer-proof: save writes both files; the fixture check skips them until verified, then compares expected", { skip: TMUX_MISSING }, async () => {
  const r = setup();
  try {
    const pane = r.hand("cli2", "permission");
    await new Promise((res) => setTimeout(res, 500));
    const fx = path.join(r.work, "fixtures");
    fs.mkdirSync(fx);
    const sv = await r.tool("save", pane, "permission-date", "--fixtures", fx);
    assert.equal(sv.code, 0, sv.err);
    const meta = JSON.parse(fs.readFileSync(path.join(fx, "real-permission-date.json"), "utf8"));
    assert.equal(meta.verified, false);
    assert.deepEqual(meta.expected, { state: "permission", mode: null, inputEmpty: false });
    assert.match(fs.readFileSync(path.join(fx, "real-permission-date.txt"), "utf8"), /Do you want to proceed\?/);
    // An unverified capture (a failed attempt) is replaced by the next save of that name.
    const again = await r.tool("save", pane, "permission-date", "--fixtures", fx);
    assert.equal(again.code, 0, again.err);
    assert.match(again.err, /replacing .*\(unverified\)/);
    let rep = checkFixtures(fx);
    assert.deepEqual([rep.checked, rep.unverified, rep.failures], [[], ["real-permission-date"], []]);
    meta.verified = true;
    fs.writeFileSync(path.join(fx, "real-permission-date.json"), JSON.stringify(meta));
    rep = checkFixtures(fx);
    assert.deepEqual([rep.checked, rep.failures], [["real-permission-date"], []]);
    // A verified one is kept unless --force.
    const keep = await r.tool("save", pane, "permission-date", "--fixtures", fx);
    assert.equal(keep.code, 1);
    assert.match(keep.err, /exists and is verified.*--force/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fx, "real-permission-date.json"), "utf8")).verified, true);
    assert.equal((await r.tool("save", pane, "permission-date", "--fixtures", fx, "--force")).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fx, "real-permission-date.json"), "utf8")).verified, false, "replaced: to be checked again");
    meta.verified = true;
    fs.writeFileSync(path.join(fx, "real-permission-date.json"), JSON.stringify(meta));
    // The operator corrects "expected": a classification that disagrees now fails.
    meta.expected.state = "question";
    fs.writeFileSync(path.join(fx, "real-permission-date.json"), JSON.stringify(meta));
    assert.match(checkFixtures(fx).failures[0], /real-permission-date: state expected "question", got "permission"/);
    assert.equal(r.s.received("cli2").length, 0, "save and classify send nothing");
  } finally {
    r.done();
  }
});

test("steer-proof: launch with the trust question answered on stdin, and by a second invocation", { skip: TMUX_MISSING }, async () => {
  const r = setup();
  try {
    for (const how of ["stdin", "second"]) {
      const dir = path.join(r.work, `fresh ${how}`);
      fs.mkdirSync(dir);
      const child = spawn(process.execPath, [TOOL, "--i-am-testing", "--root", r.work, "--claude", r.s.claude, "launch", "--cwd", dir, "--mode", "plan", "--label", "proof/run", "--prompt", "say READY"], {
        env: r.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (b) => (out += b));
      await waitFor(() => out.includes('"needs_trust"'), 10_000, "needs_trust");
      const id = /"launch": "([0-9a-f-]{36})"/.exec(out)![1];
      if (how === "stdin") child.stdin.write(`trust ${id} yes\n`);
      else assert.equal((await r.tool("trust", id, "yes")).code, 0);
      const code = await new Promise<number>((res) => child.on("exit", (c) => res(c ?? 1)));
      assert.equal(code, 0, out);
      const done = JSON.parse(out.slice(out.lastIndexOf('{\n  "done"')));
      assert.equal(done.done, "running");
      assert.match(done.tmux, /^bridge-[0-9a-f]{8}$/);
      assert.match(done.pane, /^%\d+$/);
      assert.equal(r.s.received(done.session_id).toString(), "\x1b[B\r\x1b[200~say READY\x1b[201~\r");
      r.tm("kill-session", "-t", `=${done.tmux}`);
    }
  } finally {
    r.done();
  }
});

test("steer-proof on the psmux path (forced, real tmux): --ns required; panes as <session> %N; doctor, list, prompt, refusals, save, launch", { skip: TMUX_MISSING }, async () => {
  const r = setup();
  const ns = `bridgeproof-${process.pid}`;
  const tmN = (...a: string[]) => r.tm("-L", ns, ...a);
  try {
    const no = await r.tool("--test-force-psmux", "list");
    assert.equal(no.code, 1);
    assert.match(no.err, /psmux needs --ns <namespace>/);
    const P = (...a: string[]) => r.tool("--test-force-psmux", "--ns", ns, ...a);
    const pane = tmN("new-session", "-d", "-s", "work-a", "-x", "100", "-y", "40", "-P", "-F", "#{pane_id}", r.s.claude, "--standin-key", "px", "--standin-state", "idle").trim();
    tmN("new-session", "-d", "-s", "other", "cat");
    await waitFor(() => fs.existsSync(path.join(r.s.dir, "px", "events.jsonl")), 5000);
    await new Promise((res) => setTimeout(res, 400));
    const doc = await P("doctor");
    // doctor reports what the binary is (tmux here; the psmux lines are tested in factory.test.ts with a fake psmux).
    assert.match(doc.out, /^ok {6}tmux \S+ \(tmux, namespace bridgeproof-\d+\)$/m);
    assert.match(doc.out, /^ok {6}NO_COLOR: not in the server's global environment$/m);
    assert.match(doc.err, /on psmux \S+ \(tmux\), namespace bridgeproof-/);
    const list = await P("list");
    assert.equal(list.code, 0, list.err);
    assert.deepEqual(
      JSON.parse(list.out).map((x: { pane: string; session: string; state: string; how: string; cwd: unknown }) => [x.session, x.pane, x.state, x.how, x.cwd]),
      [["work-a", pane, "idle", "root", null]],
      "decided from the process table; the folder is not known on psmux (shown as null, never a wrong one)",
    );
    assert.equal((await P("classify", pane)).code, 1, "a pane alone is not enough on psmux");
    const c = await P("classify", "work-a", pane);
    assert.equal(json(c.out).state, "idle");
    const p = await P("prompt", "work-a", pane, "hello from psmux");
    assert.deepEqual(json(p.out), { ok: true, outcome: "sent" });
    const stale = await P("--socket", `/tmp/psmux-1/${ns}`, "prompt", "work-a", pane, "not this one");
    assert.equal(stale.code, 2);
    assert.equal(json(stale.out).error.code, "not_steerable");
    const wrongNs = await P("--socket", `/tmp/psmux-1/elsewhere`, "prompt", "work-a", pane, "not this one");
    assert.equal(json(wrongNs.out).error.code, "not_claude");
    const fx = path.join(r.work, "fixtures");
    fs.mkdirSync(fx);
    assert.equal((await P("save", "work-a", pane, "win-idle", "--fixtures", fx)).code, 0);
    assert.match(JSON.parse(fs.readFileSync(path.join(fx, "real-win-idle.json"), "utf8"))._source, /of work-a %\d+ \(psmux /);
    assert.equal(r.s.received("px").toString(), "\x1b[200~hello from psmux\x1b[201~\r");
    // Launch into a trusted folder: the session's name is printed for steering.
    const dir = path.join(r.work, "proj");
    fs.mkdirSync(dir);
    r.s.trust(dir);
    const l = await P("launch", "--cwd", dir, "--mode", "plan", "--prompt", "say READY");
    assert.equal(l.code, 0, l.err);
    const done = JSON.parse(l.out.slice(l.out.lastIndexOf('{\n  "done"')));
    assert.equal(done.session, done.tmux);
    assert.match(l.err, new RegExp(`steer it as: ${done.tmux} %\\d+`));
    assert.equal(r.s.received(done.session_id).toString(), "\x1b[200~say READY\x1b[201~\r");
    assert.deepEqual(tmN("list-sessions", "-F", "#{session_name}").trim().split("\n").sort(), [done.tmux, "other", "work-a"].sort());
    assert.throws(() => r.tm("list-sessions", "-F", "#{session_name}"), "no default server was started: everything stayed in the namespace");
  } finally {
    try {
      tmN("kill-server");
    } catch {
      /* gone */
    }
    r.done();
  }
});
