#!/usr/bin/env node
// steer-proof: drive the host agent's operations directly against a tmux (or
// psmux) server, for the proofs with real Claude Code. No hub, no daemon, no
// ~/.config/bridge-agent/config.json: launch and steer are ON here, with roots
// from --root. Same code as the daemon and agent-shell (dist/tmux/sessions.js),
// same checks, same refusals.
//
// Build first, in agent/:   npm ci && npm run build
//
// Usage (every command needs --i-am-testing). <pane> is %N on tmux, and
// "<session> %N" on psmux (two words: the session's name, then the pane id):
//   node scripts/steer-proof.mjs --i-am-testing doctor
//   node scripts/steer-proof.mjs --i-am-testing list
//   node scripts/steer-proof.mjs --i-am-testing classify <pane>
//   node scripts/steer-proof.mjs --i-am-testing save <pane> <name> [--force]   (replaces an unverified capture; a verified one only with --force)
//   node scripts/steer-proof.mjs --i-am-testing launch --cwd <dir> --mode <default|acceptEdits|plan|auto> [--label a/b] [--prompt "…"]
//   node scripts/steer-proof.mjs --i-am-testing trust <launch-id> yes|no
//   node scripts/steer-proof.mjs --i-am-testing prompt <pane> "<text>" [--clear]
//   node scripts/steer-proof.mjs --i-am-testing interrupt <pane>
//   node scripts/steer-proof.mjs --i-am-testing end <pane> [--force]
//   node scripts/steer-proof.mjs --i-am-testing mode <pane> <default|acceptEdits|plan|auto>
//   node scripts/steer-proof.mjs --i-am-testing dirs <path>
// Options: --bin <tmux|psmux|path> (default tmux), --ns <namespace> (passed as -L; REQUIRED
//          with psmux, so the person's own sessions are never touched; default: the default
//          server on tmux), --root <dir> (repeatable; default the home folder and the temp folder),
//          --claude <bin> (default claude), --fixtures <dir> (save target; default src/tmux/fixtures),
//          --socket <s> (psmux: the hook's socket to present, e.g. from `echo $env:TMUX` in the
//          pane up to the first comma; default /tmp/psmux-<that session's server pid>/<ns>).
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
    factory: require(path.join(AGENT, "dist", "tmux", "factory.js")),
    psmux: require(path.join(AGENT, "dist", "tmux", "psmux.js")),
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
  else if (a === "--bin") flags.bin = val();
  else if (a === "--ns") flags.ns = val();
  else if (a === "--socket") flags.socket = val();
  // Hidden, for this tool's own tests only: the psmux code path against real tmux.
  else if (a === "--test-force-psmux") flags.forcePsmux = true;
  else if (a.startsWith("--")) die(`unknown option ${a}`);
  else pos.push(a);
}
if (!flags.testing) die("refusing to run without --i-am-testing (this tool sends keys to real Claude Code sessions)");
if (flags.ns !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(flags.ns)) die("--ns: letters, digits, . _ - only");

const bin = flags.bin ?? "tmux";
const base = { bin, args: flags.ns ? ["-L", flags.ns] : [] };
const ns = flags.ns ?? "default";
const tmpRoot = process.platform === "win32" ? os.tmpdir() : "/tmp";
const roots = (flags.roots.length ? flags.roots : [os.homedir(), tmpRoot]).map((r) => path.resolve(r));
const claudeBin = flags.claude ?? "claude";
const ops = new dist.sessions.TmuxSessions(base, {
  launch: { roots, modes: ["default", "acceptEdits", "plan", "auto"], max: 8, claude: claudeBin },
  steer: { modes: ["default", "acceptEdits", "plan", "auto"] },
  ...(flags.forcePsmux ? { [dist.sessions.FORCE_PSMUX]: true } : {}),
});
const mux = await ops.multiplexer();
if (!mux) die(`${bin} was not found or did not answer -V`);
const psmux = mux.flavour === "psmux";
if (psmux && flags.ns === undefined) die("psmux needs --ns <namespace>: this tool runs only inside a private namespace there");
const tmux = { ...base, flavour: mux.flavour };
console.error(`steer-proof: this sends keys to REAL Claude Code sessions on ${mux.flavour} ${mux.version ?? "?"} (${bin}), namespace ${ns} (no hub involved).`);

const print = (o) => console.log(JSON.stringify(o, null, 2));
function finish(res) {
  print(res);
  if (res && res.ok === true) process.exit(0);
  console.error(`refused: ${res?.error?.code ?? "?"}`);
  process.exit(2);
}

/** The socket the hook would report for the pane: tmux #{socket_path}; psmux /tmp/psmux-<server pid>/<ns> (or --socket). */
async function socket(p) {
  if (psmux) {
    if (flags.socket) return flags.socket;
    const r = await dist.runner.runTmux(tmux, ["display-message", "-p", "-t", dist.psmux.sessionTarget(p.session) + ":", "#{pid}"]);
    if (r.code !== 0) die(`no psmux session ${p.session} in namespace ${ns}`);
    return `/tmp/psmux-${r.stdout.trim()}/${ns}`;
  }
  if (flags.socket) return flags.socket;
  const r = await dist.runner.runTmux(tmux, ["display-message", "-p", "#{socket_path}"]);
  if (r.code !== 0) die(`no tmux server is running (${flags.ns ? `-L ${flags.ns}` : "default socket"})`);
  return r.stdout.trim();
}

/** <pane> at pos[i]: "%N" on tmux; "<session> %N" on psmux. Returns { pane, session, next }. */
function needPane(i) {
  if (psmux) {
    const session = pos[i];
    const pane = pos[i + 1];
    if (!dist.psmux.SESSION_NAME_RE.test(session ?? "") || !/^%\d+$/.test(pane ?? "")) die("on psmux a pane is given as <session> <%N>, e.g. bridge-1a2b3c4d %1");
    return { pane, session, next: i + 2 };
  }
  const pane = pos[i];
  if (!/^%\d+$/.test(pane ?? "")) die("a pane id like %3 is needed");
  return { pane, session: undefined, next: i + 1 };
}

const steer = async (op, p, extra = {}) => ops.request(op, { pane: p.pane, ...(p.session ? { session: p.session } : {}), socket: await socket(p), ...extra });

function plainTail(capture, n = 12) {
  const lines = capture.split("\n").map((l) => dist.classify.stripSgr(l).replace(/\s+$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n);
}

const summary = (c) => ({ state: c.state, mode: c.mode, inputEmpty: c.inputEmpty, detail: c.detail, ...(c.pointer ? { pointer: c.pointer } : {}), ...(c.stops ? { stops: c.stops } : {}), ...(c.queued ? { queued: true } : {}), ...(c.slashMenu ? { slashMenu: true } : {}) });

const cmd = pos[0];
try {
  switch (cmd) {
    case "doctor": {
      let problems = 0;
      for (const l of await dist.factory.muxDoctor(base, claudeBin)) {
        if (!l.ok) problems++;
        console.log(`${l.ok ? "ok     " : "PROBLEM"} ${l.text}`);
      }
      process.exit(problems ? 1 : 0);
    }
    case "list": {
      const r = await dist.runner.runTmux(tmux, ["list-panes", "-a", "-F", "#{pane_id}~|~#{pane_tty}~|~#{pane_pid}~|~#{pane_current_path}~|~#{session_name}"]);
      if (r.code !== 0) die(`no ${mux.flavour} server is running (${flags.ns ? `-L ${flags.ns}` : "default socket"})`);
      // psmux: decided as the agent decides it, from the pane's root process and its children (one query per pane);
      // psmux's pane_current_command/pane_current_path follow a child of Claude Code, so the folder is not known here.
      const procs = psmux ? [] : await dist.procs.claudeProcs();
      const claudeName = dist.sessions.claudeNameOf(claudeBin);
      const out = [];
      for (const line of r.stdout.split(/\r?\n/).filter(Boolean)) {
        const [pane, tty, panePid, cwd, ...name] = line.split("~|~");
        const session = name.join("~|~");
        let where;
        if (psmux) {
          if (!dist.psmux.SESSION_NAME_RE.test(session) || !/^\d{1,10}$/.test(panePid)) continue;
          const held = dist.psmux.claudeInPane(await dist.procs.paneProcs(Number(panePid)), Number(panePid), claudeName);
          if (!held.ok) continue;
          where = { pid: Number(panePid), how: held.how, cwd: null };
        } else {
          const p = procs.find((x) => x.tty === tty);
          if (!p) continue;
          where = { pid: p.pid, cwd: p.cwd };
        }
        const read = await ops.read(pane, psmux ? session : undefined);
        out.push({ pane, session, ...where, ...(read ? summary(read.cls) : { state: "gone" }) });
      }
      print(out);
      process.exit(0);
    }
    case "classify": {
      const p = needPane(1);
      const read = await ops.read(p.pane, p.session);
      if (!read) die(`no such pane ${p.session ? p.session + " " : ""}${p.pane}`);
      print({ ...summary(read.cls), last_lines: plainTail(read.capture) });
      process.exit(0);
    }
    case "save": {
      const p = needPane(1);
      const name = pos[p.next];
      if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name ?? "")) die("save needs a name: lower-case letters, digits and -");
      const read = await ops.read(p.pane, p.session);
      if (!read) die(`no such pane ${p.session ? p.session + " " : ""}${p.pane}`);
      const dir = path.resolve(flags.fixtures ?? path.join(AGENT, "src", "tmux", "fixtures"));
      const txt = path.join(dir, `real-${name}.txt`);
      const jsonFile = path.join(dir, `real-${name}.json`);
      if (fs.existsSync(txt)) {
        // An unverified capture (a failed attempt) is replaced; a verified one only with --force.
        let verified = true;
        try {
          verified = JSON.parse(fs.readFileSync(jsonFile, "utf8")).verified !== false;
        } catch {
          verified = true;
        }
        if (verified && !flags.force) die(`${txt} exists and is verified; choose another name, or add --force to replace it`);
        console.error(`replacing ${txt}${verified ? " (verified; --force)" : " (unverified)"}`);
      }
      const got = summary(read.cls);
      const expected = { state: got.state, mode: got.mode, inputEmpty: got.inputEmpty };
      for (const k of ["pointer", "stops", "queued"]) if (k in got) expected[k] = got[k];
      fs.writeFileSync(txt, read.capture + "\n");
      fs.writeFileSync(
        path.join(dir, `real-${name}.json`),
        JSON.stringify({ _source: `real capture-pane -p -e of ${p.session ? p.session + " " : ""}${p.pane} (${mux.flavour} ${mux.version ?? "?"}, ${process.platform}), ${new Date().toISOString()}`, verified: false, expected, got }, null, 2) + "\n",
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
      print({ done: final.state, launch, tmux: res.tmux, session: res.tmux, pane: res.pane, session_id: res.session_id, ...(final.code ? { code: final.code } : {}) });
      if (psmux) console.error(`steer it as: ${res.tmux} ${res.pane}`);
      process.exit(final.state === "running" ? 0 : 2);
    }
    case "prompt": {
      const p = needPane(1);
      const text = pos[p.next];
      if (text === undefined) die('prompt <pane> "<text>" [--clear]');
      finish(await steer("session.prompt", p, { text, clear: flags.clear }));
      break;
    }
    case "interrupt":
      finish(await steer("session.interrupt", needPane(1)));
      break;
    case "end":
      finish(await steer("session.end", needPane(1), { force: flags.force }));
      break;
    case "mode": {
      const p = needPane(1);
      finish(await steer("session.mode", p, { mode: pos[p.next] }));
      break;
    }
    case "dirs":
      if (!pos[1]) die("dirs <path>");
      finish(await ops.request("fs.dirs", { path: path.resolve(pos[1]) }));
      break;
    default:
      die("commands: doctor, list, classify, save, launch, trust, prompt, interrupt, end, mode, dirs (see the header of this file)");
  }
} catch (e) {
  die(e?.message ?? String(e));
}
