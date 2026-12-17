#!/usr/bin/env node
// steer-proof: drive the host agent's 2.3 operations directly against the
// DEFAULT tmux server, for the proof with real Claude Code. No hub, no
// daemon, no ~/.config/bridge-agent/config.json: launch and steer are ON here,
// with roots from --root. Same code as the daemon (dist/tmux/sessions.js),
// same checks, same refusals.
//
// Build first, in agent/:   npm ci && npm run build
//
// Usage (every command needs --i-am-testing):
//   node scripts/steer-proof.mjs --i-am-testing list
//   node scripts/steer-proof.mjs --i-am-testing classify %N
//   node scripts/steer-proof.mjs --i-am-testing save %N <name>
//   node scripts/steer-proof.mjs --i-am-testing launch --cwd <dir> --mode <default|acceptEdits|plan|auto> [--label a/b] [--prompt "…"]
//   node scripts/steer-proof.mjs --i-am-testing trust <launch-id> yes|no
//   node scripts/steer-proof.mjs --i-am-testing prompt %N "<text>" [--clear]
//   node scripts/steer-proof.mjs --i-am-testing interrupt %N
//   node scripts/steer-proof.mjs --i-am-testing end %N [--force]
//   node scripts/steer-proof.mjs --i-am-testing mode %N <default|acceptEdits|plan|auto>
//   node scripts/steer-proof.mjs --i-am-testing dirs <path>
// Options: --root <dir> (repeatable; default $HOME and /tmp), --claude <bin> (default claude),
//          --fixtures <dir> (save target; default src/tmux/fixtures).
// While `launch` waits at needs_trust, answer with a line `trust <launch-id> yes|no`
// (or just `yes` / `no`) on its stdin, or by running the `trust` command above.
// Exit: 0 ok:true, 2 refused (the code is printed), 1 tool error.
import { createRequire } from "node:module";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TRUST_DIR = path.join(os.tmpdir(), "bridge-steer-proof");

function die(msg) {
  console.error(`steer-proof: ${msg}`);
  process.exit(1);
}

let dist;
try {
  dist = {
    sessions: require(path.join(AGENT, "dist", "tmux", "sessions.js")),
    runner: require(path.join(AGENT, "dist", "tmux", "runner.js")),
    procs: require(path.join(AGENT, "dist", "procs.js")),
    classify: require(path.join(AGENT, "dist", "tmux", "classify.js")),
  };
} catch {
  die("dist/ not found: run `npm ci && npm run build` in agent/ first");
}

// ---- arguments
const args = process.argv.slice(2);
const flags = { roots: [], clear: false, force: false, testing: false };
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const val = () => {
    if (i + 1 >= args.length) die(`${a} needs a value`);
    return args[++i];
  };
  if (a === "--i-am-testing") flags.testing = true;
  else if (a === "--root") flags.roots.push(val());
  else if (a === "--clear") flags.clear = true;
  else if (a === "--force") flags.force = true;
  else if (a === "--cwd") flags.cwd = val();
  else if (a === "--mode") flags.mode = val();
  else if (a === "--label") flags.label = val();
  else if (a === "--prompt") flags.prompt = val();
  else if (a === "--claude") flags.claude = val();
  else if (a === "--fixtures") flags.fixtures = val();
  else if (a.startsWith("--")) die(`unknown option ${a}`);
  else pos.push(a);
}
if (!flags.testing) die("refusing to run without --i-am-testing (this tool sends keys to real Claude Code sessions)");
console.error("steer-proof: this sends keys to REAL Claude Code sessions on the default tmux server (no hub involved).");

const roots = (flags.roots.length ? flags.roots : [os.homedir(), "/tmp"]).map((r) => path.resolve(r));
const tmux = dist.runner.defaultTmux;
const ops = new dist.sessions.TmuxSessions(tmux, {
  launch: { roots, modes: ["default", "acceptEdits", "plan", "auto"], max: 8, claude: flags.claude ?? "claude" },
  steer: { modes: ["default", "acceptEdits", "plan", "auto"] },
});

const print = (o) => console.log(JSON.stringify(o, null, 2));
function finish(res) {
  print(res);
  if (res && res.ok === true) process.exit(0);
  console.error(`refused: ${res?.error?.code ?? "?"}`);
  process.exit(2);
}

async function socket() {
  const r = await dist.runner.runTmux(tmux, ["display-message", "-p", "#{socket_path}"]);
  if (r.code !== 0) die("no tmux server is running (default socket)");
  return r.stdout.trim();
}

function needPane(p) {
  if (!/^%\d+$/.test(p ?? "")) die("a pane id like %3 is needed");
  return p;
}

function plainTail(capture, n = 12) {
  const lines = capture.split("\n").map((l) => dist.classify.stripSgr(l).replace(/\s+$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n);
}

const summary = (c) => ({ state: c.state, mode: c.mode, inputEmpty: c.inputEmpty, detail: c.detail, ...(c.pointer ? { pointer: c.pointer } : {}), ...(c.stops ? { stops: c.stops } : {}), ...(c.queued ? { queued: true } : {}), ...(c.slashMenu ? { slashMenu: true } : {}) });

const cmd = pos[0];
try {
  switch (cmd) {
    case "list": {
      const r = await dist.runner.runTmux(tmux, ["list-panes", "-a", "-F", "#{pane_id}~|~#{pane_tty}~|~#{session_name}"]);
      if (r.code !== 0) die("no tmux server is running (default socket)");
      const procs = await dist.procs.claudeProcs();
      const out = [];
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const [pane, tty, ...name] = line.split("~|~");
        const p = procs.find((x) => x.tty === tty);
        if (!p) continue;
        const read = await ops.read(pane);
        out.push({ pane, session: name.join("~|~"), pid: p.pid, cwd: p.cwd, ...(read ? summary(read.cls) : { state: "gone" }) });
      }
      print(out);
      process.exit(0);
    }
    case "classify": {
      const read = await ops.read(needPane(pos[1]));
      if (!read) die(`no such pane ${pos[1]}`);
      print({ ...summary(read.cls), last_lines: plainTail(read.capture) });
      process.exit(0);
    }
    case "save": {
      const pane = needPane(pos[1]);
      const name = pos[2];
      if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name ?? "")) die("save needs a name: lower-case letters, digits and -");
      const read = await ops.read(pane);
      if (!read) die(`no such pane ${pane}`);
      const dir = path.resolve(flags.fixtures ?? path.join(AGENT, "src", "tmux", "fixtures"));
      const txt = path.join(dir, `real-${name}.txt`);
      if (fs.existsSync(txt)) die(`${txt} exists; choose another name`);
      const got = summary(read.cls);
      const expected = { state: got.state, mode: got.mode, inputEmpty: got.inputEmpty };
      for (const k of ["pointer", "stops", "queued"]) if (k in got) expected[k] = got[k];
      fs.writeFileSync(txt, read.capture + "\n");
      fs.writeFileSync(
        path.join(dir, `real-${name}.json`),
        JSON.stringify({ _source: `real capture-pane -p -e of ${pane}, ${new Date().toISOString()}`, verified: false, expected, got }, null, 2) + "\n",
      );
      print({ saved: [txt, path.join(dir, `real-${name}.json`)], got });
      console.error('next: check the pane yourself; correct "expected" if it is wrong, then set "verified": true');
      process.exit(0);
    }
    case "trust": {
      const id = pos[1];
      const ans = pos[2];
      if (!dist.sessions.UUID_RE.test(id ?? "") || !["yes", "no"].includes(ans)) die("trust <launch-id> yes|no");
      fs.mkdirSync(TRUST_DIR, { recursive: true });
      fs.writeFileSync(path.join(TRUST_DIR, `${id}.trust`), ans);
      print({ ok: true, launch: id, trust: ans === "yes" });
      process.exit(0);
    }
    case "launch": {
      if (!flags.cwd || !flags.mode) die("launch --cwd <dir> --mode <id> [--label a/b] [--prompt \"…\"]");
      const launch = crypto.randomUUID();
      let final = null;
      ops.onLaunchEvent((e) => {
        print({ event: e });
        if (e.state === "needs_trust") console.error(`waiting: answer with a stdin line "trust ${launch} yes|no", or run: trust ${launch} yes|no`);
        if (["running", "failed", "declined"].includes(e.state)) final = e;
      });
      const res = await ops.request("session.launch", { launch, cwd: path.resolve(flags.cwd), mode: flags.mode, label: flags.label ?? "", prompt: flags.prompt ?? null });
      if (!res.ok) finish(res);
      print({ launch, ...res });
      const answer = (yes) => ops.request("launch.trust", { launch, trust: yes }).then((r) => print({ trust_answer: yes, result: r }));
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          const m = /^(?:trust\s+(\S+)\s+)?(yes|no)$/.exec(line);
          if (m && (!m[1] || m[1] === launch)) void answer(m[2] === "yes");
          else if (line) console.error(`ignored stdin line (want "trust ${launch} yes|no")`);
        }
      });
      process.stdin.on("error", () => {});
      const file = path.join(TRUST_DIR, `${launch}.trust`);
      while (!final) {
        await new Promise((r) => setTimeout(r, 200));
        if (fs.existsSync(file)) {
          const a = fs.readFileSync(file, "utf8").trim();
          fs.rmSync(file, { force: true });
          void answer(a === "yes");
        }
      }
      process.stdin.pause();
      print({ done: final.state, launch, tmux: res.tmux, pane: res.pane, session_id: res.session_id, ...(final.code ? { code: final.code } : {}) });
      process.exit(final.state === "running" ? 0 : 2);
    }
    case "prompt": {
      const text = pos[2];
      if (text === undefined) die('prompt %N "<text>" [--clear]');
      finish(await ops.request("session.prompt", { pane: needPane(pos[1]), socket: await socket(), text, clear: flags.clear }));
      break;
    }
    case "interrupt":
      finish(await ops.request("session.interrupt", { pane: needPane(pos[1]), socket: await socket() }));
      break;
    case "end":
      finish(await ops.request("session.end", { pane: needPane(pos[1]), socket: await socket(), force: flags.force }));
      break;
    case "mode":
      finish(await ops.request("session.mode", { pane: needPane(pos[1]), socket: await socket(), mode: pos[2] }));
      break;
    case "dirs":
      if (!pos[1]) die("dirs <path>");
      finish(await ops.request("fs.dirs", { path: path.resolve(pos[1]) }));
      break;
    default:
      die("commands: list, classify, save, launch, trust, prompt, interrupt, end, mode, dirs (see the header of this file)");
  }
} catch (e) {
  die(e?.message ?? String(e));
}
