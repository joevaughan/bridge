#!/usr/bin/env node
// Second probe: with SEVERAL sessions alive, which one does a command reach?
//
//   node spikes/fyre-psmux/probe-multi.mjs [--bin psmux] [--ns bridgeprobe3]
//
// Why: the first probe showed two sessions in one psmux namespace both owning
// a pane called %1. On tmux a pane id is unique on the whole server, and the
// host agent addresses panes by id alone. This shows where keys, captures,
// pastes and marks actually land when three sessions exist, and which target
// forms pick one session reliably. Fully automatic, about a minute, no Claude
// Code. Private namespace (-L); it ends only that namespace's server.
// Every program is started from plain arguments that need no quoting.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
const BIN = opt("--bin", "psmux");
const NS = opt("--ns", "bridgeprobe3");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "bp3-"));
fs.copyFileSync(path.join(HERE, "recorder.mjs"), path.join(WORK, "recorder.mjs"));
const SEP = "~|~";
const NAMES = ["m-a", "m-b", "m-c"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mux = (argv, { input, cwd } = {}) =>
  new Promise((resolve) => {
    const c = execFile(BIN, ["-L", NS, ...argv], { cwd, timeout: 10000, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : err.killed ? "timeout" : String(err.code ?? "error")) : 0, out: (stdout ?? "").trimEnd(), err: (stderr ?? "").trim() }),
    );
    if (input !== undefined) {
      c.stdin.on("error", () => {});
      c.stdin.end(input);
    }
  });
const show = (r) => `exit ${r.code}${r.out ? " out=" + JSON.stringify(r.out.slice(0, 200)) : ""}${r.err ? " err=" + JSON.stringify(r.err.slice(0, 160)) : ""}`;
const bytesFile = (n) => path.join(WORK, n + ".bytes");
const got = (n) => (fs.existsSync(bytesFile(n)) ? fs.readFileSync(bytesFile(n), "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")[1]).join("") : "");
const clearAll = () => NAMES.forEach((n) => fs.writeFileSync(bytesFile(n), ""));
const who = () => NAMES.filter((n) => got(n) !== "").map((n) => `${n}:${got(n)}`).join(" ") || "nobody";
const lines = [];
const say = (id, what, result) => {
  lines.push(`| ${id} | ${what} | ${String(result).replace(/\|/g, "\\|").replace(/\n/g, " ; ")} |`);
  console.log(`${id.padEnd(5)} ${what}\n      -> ${String(result).replace(/\n/g, "\n         ")}`);
};

async function main() {
  console.log(`probe-multi: bin=${BIN} -L ${NS} work=${WORK} ${process.platform} node ${process.version}`);
  const v = await new Promise((res) => execFile(BIN, ["-V"], { encoding: "utf8", windowsHide: true }, (e, so) => res((so ?? "").trim().replace(/\n/g, " / "))));
  say("M0", "version", v);
  const pre = await mux(["list-sessions"]);
  if (pre.out !== "") {
    console.log("namespace not empty; use --ns <another>");
    process.exit(1);
  }
  for (const n of NAMES) {
    const r = await mux(["new-session", "-d", "-s", n, "-x", "120", "-y", "30", "node", "recorder.mjs", "--out", n + ".bytes", "--echo", "--tag", n], { cwd: WORK });
    if (r.code !== 0) say("M0." + n, "start " + n, show(r));
  }
  await sleep(2500);
  const info = Object.fromEntries(NAMES.map((n) => { try { return [n, JSON.parse(fs.readFileSync(bytesFile(n) + ".info.json", "utf8"))]; } catch { return [n, null]; } }));
  say("M0.s", "all three programs started", NAMES.map((n) => `${n}:${info[n] ? "yes pid " + info[n].pid : "NO"}`).join(" "));
  if (NAMES.some((n) => !info[n])) return finish();

  // ---- ids ----
  const FMT = ["#{session_name}", "#{session_id}", "#{window_id}", "#{pane_id}", "#{window_index}.#{pane_index}", "#{pane_pid}", "#{pane_current_command}"].join(SEP);
  const ids = {};
  for (const n of NAMES) {
    const r = await mux(["list-panes", "-t", "=" + n + ":", "-F", FMT]);
    const f = r.out.split("\n")[0]?.split(SEP) ?? [];
    ids[n] = { sid: f[1], wid: f[2], pane: f[3], idx: f[4], panePid: f[5], cmd: f[6], rows: r.out.split("\n").length, raw: show(r) };
  }
  say("M1", "ids per session (list-panes -t =S:)  name: session window pane index pane_pid=program? command", NAMES.map((n) => `${n}: ${ids[n].sid} ${ids[n].wid} ${ids[n].pane} ${ids[n].idx} ${Number(ids[n].panePid) === info[n].pid ? "pane_pid=program" : "pane_pid=" + ids[n].panePid + " program=" + info[n].pid} ${ids[n].cmd}`).join("\n"));
  const paneIds = NAMES.map((n) => ids[n].pane);
  say("M1.u", "are pane ids unique across the three sessions? (tmux: yes)", new Set(paneIds).size === 3 ? "yes: " + paneIds.join(" ") : "NO: " + paneIds.join(" "));
  const all = await mux(["list-panes", "-a", "-F", FMT]);
  say("M1.a", "list-panes -a (does it list all three sessions?)", all.out.split("\n").map((l) => l.split(SEP).slice(0, 4).join(" ")).join("\n") || show(all));
  const ls = await mux(["list-sessions", "-F", "#{session_name}" + SEP + "#{session_id}"]);
  say("M1.l", "list-sessions -F", ls.out.split("\n").map((l) => l.split(SEP).join(" ")).join(" ; ") || show(ls));
  say("M2", "environment inside each pane", NAMES.map((n) => `${n}: TMUX=${info[n].env.TMUX} TMUX_PANE=${info[n].env.TMUX_PANE} PSMUX_SESSION=${info[n].env.PSMUX_SESSION ?? "-"} PSMUX_TARGET_SESSION=${info[n].env.PSMUX_TARGET_SESSION ?? "-"}`).join("\n"));
  for (const n of NAMES) {
    const sp = await mux(["display-message", "-p", "-t", "=" + n + ":", "#{socket_path}" + SEP + "#{pid}"]);
    say("M2." + n, `#{socket_path} and #{pid} asked of =${n}:`, sp.out.split(SEP).join(" | ") || show(sp));
  }

  // ---- where do keys land? ----
  const key = async (id, what, target, hex) => {
    clearAll();
    const r = await mux(["send-keys", "-t", target, "-H", hex]);
    await sleep(700);
    say(id, `${what}: send-keys -t ${target} -H ${hex}`, `${r.code === 0 ? "exit 0" : show(r)} -> received by: ${who()}`);
  };
  await key("M3.a", "bare pane id of m-a", ids["m-a"].pane, "61");
  await key("M3.b", "bare pane id of m-b", ids["m-b"].pane, "62");
  await key("M3.c", "bare pane id of m-c", ids["m-c"].pane, "63");
  for (const n of NAMES) await key("M4." + n, "exact session, active pane", "=" + n + ":", "64");
  const b = ids["m-b"];
  await key("M5.1", "session + pane id", `=m-b:${b.pane}`, "65");
  await key("M5.2", "session + .pane id", `=m-b:.${b.pane}`, "66");
  await key("M5.3", "session + window.pane index", `=m-b:${b.idx}`, "67");
  await key("M5.4", "session + window id + pane id", `=m-b:${b.wid}.${b.pane}`, "68");
  await key("M5.5", "session id alone", b.sid, "69");
  await key("M5.6", "session id + ':'", b.sid + ":", "6a");
  await key("M5.7", "session name without '='", "m-b:", "6b");
  await key("M5.8", "a session that does not exist", "=m-zz:", "6c");

  // ---- reading ----
  for (const [id, target] of [["M6.1", "=m-a:"], ["M6.2", "=m-b:"], ["M6.3", "=m-c:"], ["M6.4", ids["m-a"].pane], ["M6.5", `=m-b:${b.idx}`]]) {
    const c = await mux(["capture-pane", "-p", "-t", target]);
    say(id, `capture-pane -p -t ${target}: whose screen?`, c.code === 0 ? (c.out.match(/TAG=(m-[abc])/) ?? [, "no TAG line seen"])[1] : show(c));
  }
  for (const [id, target] of [["M7.1", "=m-a:"], ["M7.2", "=m-b:"], ["M7.3", ids["m-c"].pane]]) {
    const d = await mux(["display-message", "-p", "-t", target, ["#{session_name}", "#{pane_id}", "#{pane_pid}"].join(SEP)]);
    say(id, `display-message -p -t ${target}: which session answers?`, d.out.split(SEP).join(" | ") || show(d));
  }

  // ---- the paste ----
  for (const n of NAMES) {
    clearAll();
    const l = await mux(["load-buffer", "-b", "bp3", "-"], { input: "PASTE-" + n });
    const p = await mux(["paste-buffer", "-p", "-d", "-b", "bp3", "-t", "=" + n + ":"]);
    await sleep(800);
    const w = NAMES.filter((x) => got(x) !== "").map((x) => `${x}:${JSON.stringify(Buffer.from(got(x), "hex").toString("latin1"))}`).join(" ") || "nobody";
    say("M8." + n, `load-buffer (no target) then paste-buffer -p -d -t =${n}:`, `load ${show(l)} | paste ${show(p)} -> received by: ${w}`);
  }
  {
    clearAll();
    const env = { ...process.env, PSMUX_TARGET_SESSION: info["m-b"].env.PSMUX_TARGET_SESSION ?? "" };
    const l = await new Promise((resolve) => { const c = execFile(BIN, ["-L", NS, "load-buffer", "-b", "bp3t", "-"], { env, timeout: 10000, encoding: "utf8", windowsHide: true }, (e, so, se) => resolve(`exit ${e ? e.code : 0} ${(se ?? "").trim()}`)); c.stdin.on("error", () => {}); c.stdin.end("PASTE-ENV-b"); });
    const p = await mux(["paste-buffer", "-p", "-d", "-b", "bp3t", "-t", "=m-b:"]);
    await sleep(800);
    say("M8.e", "the same for m-b with PSMUX_TARGET_SESSION set for load-buffer", `load ${l} | paste ${show(p)} -> received by: ${NAMES.filter((x) => got(x) !== "").map((x) => `${x}:${JSON.stringify(Buffer.from(got(x), "hex").toString("latin1"))}`).join(" ") || "nobody"}`);
  }
  const lb = await mux(["list-buffers"]);
  say("M8.l", "list-buffers afterwards", lb.out || show(lb));

  // ---- marks ----
  const so = await mux(["set-option", "-t", "=m-b:", "@bp3", "mark-b"]);
  const so2 = await mux(["set-option", "-t", ids["m-c"].sid, "@bp3", "mark-c"]);
  const marks = [];
  for (const n of NAMES) marks.push(`${n}: ${JSON.stringify((await mux(["show-options", "-qv", "-t", "=" + n + ":", "@bp3"])).out)}`);
  say("M9", `set-option -t =m-b: @bp3 mark-b (${show(so)}); set-option -t ${ids["m-c"].sid} @bp3 mark-c (${show(so2)}); then show-options -qv -t =S: @bp3`, marks.join(" ") + " (expected: a empty, b mark-b, c mark-c)");
  const lsm = await mux(["list-sessions", "-F", "#{session_name}" + SEP + "#{@bp3}"]);
  say("M9.l", "list-sessions -F '#{session_name} #{@bp3}'", lsm.out.split("\n").map((l) => l.split(SEP).join("=")).join(" ; ") || show(lsm));

  // ---- ending one ----
  const k = await mux(["kill-session", "-t", "=m-b"]);
  await sleep(1500);
  const alive = [];
  for (const n of NAMES) {
    let prog = true;
    try { process.kill(info[n].pid, 0); } catch { prog = false; }
    alive.push(`${n}: session ${(await mux(["has-session", "-t", "=" + n])).code === 0 ? "alive" : "gone"}, program ${prog ? "alive" : "gone"}`);
  }
  say("M10", `kill-session -t =m-b (${show(k)})`, alive.join(" ; ") + " (expected: only m-b gone)");
  await key("M11", "after that, bare pane id of m-a again", ids["m-a"].pane, "6d");
  return finish();
}

async function finish() {
  const ks = await mux(["kill-server"]);
  console.log(`\ncleanup: kill-server on -L ${NS}: ${show(ks)}`);
  const md = [`# psmux multi-session probe: ${BIN} on ${process.platform}, ${new Date().toISOString()}`, "", "| # | What | Result |", "| --- | --- | --- |", ...lines].join("\n") + "\n";
  fs.writeFileSync(path.join(WORK, "report-multi.md"), md);
  console.log("report: " + path.join(WORK, "report-multi.md"));
}
main().catch(async (e) => { console.error("probe crashed:", e); await finish(); process.exitCode = 1; });
