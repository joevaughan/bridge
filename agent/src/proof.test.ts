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
    assert.equal((await r.tool("save", pane, "permission-date", "--fixtures", fx)).code, 1, "no overwrite");
    let rep = checkFixtures(fx);
    assert.deepEqual([rep.checked, rep.unverified, rep.failures], [[], ["real-permission-date"], []]);
    meta.verified = true;
    fs.writeFileSync(path.join(fx, "real-permission-date.json"), JSON.stringify(meta));
    rep = checkFixtures(fx);
    assert.deepEqual([rep.checked, rep.failures], [["real-permission-date"], []]);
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
