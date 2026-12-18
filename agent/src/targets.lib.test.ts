// Exact tmux targets: the single checker, and a scan proving every tmux call goes through it.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkCommandTargets, checkTargets, runTmux } from "./tmux/runner";

test("targets: only %N, $N and =name pass", () => {
  for (const ok of [["send-keys", "-t", "%1", "Enter"], ["kill-session", "-t", "$12"], ["has-session", "-t", "=bridge-0000abcd"], ["capture-pane", "-p", "-t", "%3", ";", "display-message", "-p", "-t", "%3", "#{pane_id}"], ["list-sessions"]])
    assert.doesNotThrow(() => checkTargets(ok), ok.join(" "));
  for (const bad of [
    ["kill-session", "-t", "bridge"],
    ["kill-session", "-t", "b"],
    ["send-keys", "-t", "=work:"],
    ["send-keys", "-t", "work:0.1"],
    ["send-keys", "-t", "%1;"],
    ["send-keys", "-t", ""],
    ["send-keys", "-t"],
    ["send-keys", "-t%1", "x"],
    ["display-message", "-pt", "%1"],
    ["new-session", "-c", "/tmp/a;", "x"],
    ["send-keys", "-t", "=a b"],
    ["send-keys", "-t", "{last}"],
    ["send-keys", "-t", "!"],
  ])
    assert.throws(() => checkTargets(bad), bad.join(" "));
  assert.doesNotThrow(() => checkCommandTargets("display-message -p -t %3 '#{pane_id}'"));
  assert.throws(() => checkCommandTargets("send-keys -t work x"));
  assert.throws(() => checkCommandTargets("capture-pane -p -t %1 ; kill-session -t main"));
});

test("targets: a non-exact target is refused before tmux runs", async () => {
  const r = await runTmux({ bin: "/nonexistent/tmux-that-would-fail-differently", args: [] }, ["kill-session", "-t", "main"]);
  assert.equal(r.error, "bad_target");
});

test("targets: every place that starts a process is known, and tmux is started only in runner.js and client.js", () => {
  const dist = path.resolve(__dirname);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".js") && !/\.test\.js$|[\\/]testkit[^\\/]*\.js$|[\\/]testfakes\.js$/.test(p)) files.push(p);
    }
  };
  walk(dist);
  const spawning: string[] = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    if (/require\("(node:)?child_process"\)/.test(src)) spawning.push(path.relative(dist, f).split(path.sep).join("/"));
  }
  assert.deepEqual(spawning.sort(), ["meta.js", "procs.js", "tmux/client.js", "tmux/runner.js"], "files that load child_process");
  const runner = fs.readFileSync(path.join(dist, "tmux", "runner.js"), "utf8");
  const client = fs.readFileSync(path.join(dist, "tmux", "client.js"), "utf8");
  // In runner.js each exec call is preceded, in its function, by checkTargets(argv).
  const runnerCalls = [...runner.matchAll(/\.(execFile|execFileSync)\)\(/g)].length;
  const runnerChecked = [...runner.matchAll(/checkTargets\(argv, t\.flavour\);[^]*?\.(execFile|execFileSync)\)\(/g)].length;
  assert.equal(runnerCalls, 2);
  assert.equal(runnerChecked, 2);
  assert.match(client, /checkTargets\)?\(\["-C", "attach-session", "-t", target\]\);[^]*?\.spawn\)\(/);
  assert.equal([...client.matchAll(/\.spawn\)\(/g)].length, 1);
  // meta.js runs node/claude --version; procs.js runs ps/lsof: neither runs tmux.
  for (const f of ["meta.js", "procs.js"]) assert.doesNotMatch(fs.readFileSync(path.join(dist, f), "utf8"), /["']tmux["']/);
  // No shell anywhere.
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /shell:\s*true|["']\/bin\/sh["']|["']-c["'],\s*\w+\.join/, f);
});
