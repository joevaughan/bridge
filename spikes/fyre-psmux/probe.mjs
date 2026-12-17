#!/usr/bin/env node
// Does psmux behave like tmux in the ways the Bridge host agent relies on?
//
//   node spikes/fyre-psmux/probe.mjs [--bin psmux] [--ns bridgeprobe] [--work <dir>] [--keep]
//
// It runs the agent's own tmux commands (agent/src/tmux/*.ts, bridge-agent 0.3.0)
// against <bin> and prints one row per check, then writes report.json and
// report.md into <work>. It needs Node 22+ and nothing else. No Claude Code.
//
// SAFETY: every command goes to a private server namespace (-L <ns>), so the
// sessions you already have are not touched or even listed. It creates
// sessions named probe-* there and kills only that namespace's server at the
// end (unless --keep). Scratch files go under <work> (default: a new folder in
// the temp dir). It also runs fine against real tmux on Linux/macOS: that is
// the reference column ("tmux says").
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
const BIN = opt("--bin", "psmux");
const NS = opt("--ns", "bridgeprobe");
const WORK = path.resolve(opt("--work", fs.mkdtempSync(path.join(os.tmpdir(), "bridge-probe-"))));
const KEEP = args.includes("--keep");
const NODE = process.execPath;
const REC = path.join(HERE, "recorder.mjs");
const SEP = "~|~"; // the agent's own separator (tmux prints control characters as octal escapes)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(WORK, { recursive: true });
let START_MODE = "argv"; // becomes "string" if a program cannot be started as separate arguments
let FALLBACK_NOTE = "";

/** Run <bin> -L <ns> <argv…> with no shell; never throws. */
function mux(argv, { input, cwd, timeout = 10000, raw = false } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = execFile(BIN, raw ? argv : ["-L", NS, ...argv], { cwd, timeout, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : err.killed ? "timeout" : String(err.code ?? "error")) : 0, stdout: stdout ?? "", stderr: stderr ?? "", ms: Date.now() - started });
    });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}
const rows = [];
function row(id, what, verdict, detail, expected) {
  rows.push({ id, what, verdict, detail: String(detail ?? ""), expected: expected ?? "" });
  console.log(`${verdict.padEnd(4)} ${id.padEnd(5)} ${what}${detail ? "  ->  " + String(detail).replace(/\n/g, "\\n").slice(0, 220) : ""}`);
}
const show = (r) => `exit ${r.code}${r.stdout.trim() ? " out=" + JSON.stringify(r.stdout.trim().slice(0, 160)) : ""}${r.stderr.trim() ? " err=" + JSON.stringify(r.stderr.trim().slice(0, 160)) : ""}`;
const readHex = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")[1]) : []);
const clear = (f) => fs.writeFileSync(f, "");
async function until(fn, ms = 6000, step = 150) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}
const info = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f + ".info.json", "utf8"));
  } catch {
    return null;
  }
};
const samePath = (a, b) => {
  const n = (p) => {
    let r = p;
    try {
      r = fs.realpathSync.native(p);
    } catch {}
    r = r.replace(/[\\/]+$/, "").replace(/\\/g, "/");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return n(a) === n(b);
};

/** Start a session running the recorder; returns { name, sid, pane, out }. */
async function start(name, { cwd = WORK, extra = [], env = [], bracketed = "on", draw = false } = {}) {
  const out = path.join(WORK, name + ".bytes");
  for (const f of [out, out + ".info.json"]) fs.rmSync(f, { force: true });
  const argv = ["new-session", "-d", "-s", name, "-x", "200", "-y", "50"];
  for (const e of env) argv.push("-e", e);
  argv.push(NODE, REC, "--out", out, "--bracketed", bracketed, "--echo", ...(draw ? ["--draw"] : []), ...extra);
  let r, ready;
  if (START_MODE === "argv") {
    r = await mux(argv, { cwd });
    ready = await until(() => info(out), 8000);
  }
  if (!ready && (START_MODE === "string" || name === "probe-ab")) {
    // Not how tmux behaves. Recorded as a FAIL of 1.1; used only so the remaining checks can run.
    if (START_MODE === "argv") await mux(["kill-session", "-t", "=" + name]);
    START_MODE = "string";
    const q = (x) => '"' + String(x).replace(/`/g, "``").replace(/"/g, '`"').replace(/\$/g, "`$") + '"';
    const line = "& " + [NODE, REC, "--out", out, "--bracketed", bracketed, "--echo", ...(draw ? ["--draw"] : [])].map(q).join(" ");
    const base = argv.slice(0, argv.indexOf(NODE));
    const r2 = await mux([...base, line], { cwd });
    ready = await until(() => info(out), 8000);
    r = r ?? r2;
    FALLBACK_NOTE = `as separate arguments: ${r ? show(r) : "n/a"}; as one PowerShell string: ${show(r2)} => ${ready ? "started" : "did not start"}`;
  }
  const ids = await mux(["list-panes", "-t", "=" + name + ":", "-F", "#{session_id}" + SEP + "#{pane_id}" + SEP + "#{pane_pid}"]);
  const [sid, pane, panePid] = ids.stdout.trim().split("\n")[0]?.split(SEP) ?? [];
  await sleep(400);
  return { name, out, r, ready, sid, pane, panePid: Number(panePid), ids };
}

async function main() {
  console.log(`probe: bin=${BIN} namespace=-L ${NS} work=${WORK} node=${process.version} platform=${process.platform}`);

  // ---- 0. what is installed ---------------------------------------------------------------
  const v = await mux(["-V"], { raw: true });
  row("0.1", `${BIN} -V`, v.code === 0 ? "info" : "FAIL", show(v));
  const alias = await new Promise((res) => execFile("tmux", ["-V"], { timeout: 8000, encoding: "utf8", windowsHide: true }, (e, so, se) => res(e ? "not found or failed: " + (e.code ?? e.message) : (so || se).trim())));
  row("0.2", "tmux -V (is the `tmux` on PATH the same program?)", "info", alias);
  const pre = await mux(["list-sessions"]);
  row("0.3", "private namespace is empty before we start (list-sessions on -L)", pre.stdout.trim() === "" ? "ok" : "FAIL", show(pre), "no sessions, any exit code");
  if (pre.stdout.trim() !== "") {
    console.log("\nThe namespace is not empty: refusing to continue. Use --ns <another name>.");
    return finish(false);
  }

  // ---- 1. starting a session ----------------------------------------------------------------
  const a = await start("probe-ab", { env: ["PROBE_ENV=two words; $(x) #(y)", "PROBE_LAUNCH=abc"], extra: ["arg with spaces", "semi;colon", "q'uote", "$(dollar)", "#(hash)", "%percent%"] });
  row("1.1", "new-session -d -s -x -y -e … <program> <args> starts the program directly, from separate arguments", a.r.code === 0 && a.ready && START_MODE === "argv" ? "ok" : "FAIL", START_MODE === "argv" ? show(a.r) : FALLBACK_NOTE + " (the rest of the probe uses the string form; 1.3 cannot be checked)", "exit 0, program running");
  if (!a.ready) return finish(false, "the first session did not start in either form; nothing else can be checked");
  const ai = a.ready;
  row("1.2", "ids: session id is $N, pane id is %N", /^\$\d+$/.test(a.sid ?? "") && /^%\d+$/.test(a.pane ?? "") ? "ok" : "FAIL", `sid=${a.sid} pane=${a.pane}`, "$N and %N");
  row("1.3", "arguments reach the program unchanged (no shell in between)", JSON.stringify(ai.argv.slice(5)) === JSON.stringify(["arg with spaces", "semi;colon", "q'uote", "$(dollar)", "#(hash)", "%percent%"]) ? "ok" : "FAIL", JSON.stringify(ai.argv.slice(5)), "the six arguments as given");
  row("1.4", "-e NAME=value reaches the program, value unchanged", ai.env.PROBE_ENV === "two words; $(x) #(y)" && ai.env.PROBE_LAUNCH === "abc" ? "ok" : "FAIL", JSON.stringify({ PROBE_ENV: ai.env.PROBE_ENV, PROBE_LAUNCH: ai.env.PROBE_LAUNCH }));
  row("1.5", "TMUX and TMUX_PANE are set in the pane; TMUX_PANE equals #{pane_id}", ai.env.TMUX && ai.env.TMUX_PANE === a.pane ? "ok" : "FAIL", JSON.stringify({ TMUX: ai.env.TMUX, TMUX_PANE: ai.env.TMUX_PANE, PSMUX: Object.fromEntries(Object.entries(ai.env).filter(([k]) => k.startsWith("PSMUX"))) }));
  const sock = await mux(["display-message", "-p", "-t", a.pane, "#{socket_path}"]);
  const sock0 = await mux(["display-message", "-p", "#{socket_path}"]);
  row("1.6", "#{socket_path} (with and without -t) equals the part of TMUX before the first comma", sock.stdout.trim() !== "" && sock.stdout.trim() === String(ai.env.TMUX).split(",")[0] ? "ok" : "FAIL", `with -t: ${sock.stdout.trim()} | without: ${sock0.stdout.trim()} | TMUX: ${ai.env.TMUX}`);
  row("1.7", "the program's cwd is the cwd of the command that ran new-session (no -c)", samePath(ai.cwd, WORK) ? "ok" : "FAIL", `program cwd=${ai.cwd}`, WORK);
  const pcp = await mux(["display-message", "-p", "-t", a.pane, "#{pane_id}" + SEP + "#{pane_current_path}"]);
  const [, pcpPath] = pcp.stdout.trim().split(SEP);
  row("1.8", "#{pane_current_path} is that folder", pcpPath && samePath(pcpPath, WORK) ? "ok" : "FAIL", pcp.stdout.trim().replace(SEP, " | "), WORK);
  row("1.9", "process: is #{pane_pid} the program itself, or its parent?", "info", `pane_pid=${a.panePid} program pid=${ai.pid} program ppid=${ai.ppid} => ${a.panePid === ai.pid ? "pane_pid IS the program (as tmux)" : a.panePid === ai.ppid ? "pane_pid is the program's PARENT (a shell wraps it)" : "neither"}`, "tmux: pane_pid is the program");
  const cmdn = await mux(["display-message", "-p", "-t", a.pane, "#{pane_current_command}" + SEP + "#{pane_dead}" + SEP + "#{pane_width}x#{pane_height}"]);
  row("1.10", "#{pane_current_command}, #{pane_dead}, #{pane_width}x#{pane_height}", /200x50$/.test(cmdn.stdout.trim()) ? "ok" : "FAIL", cmdn.stdout.trim().split(SEP).join(" | "), "node | 0 | 200x50");

  // an awkward folder: nothing in its name may run
  const oddBase = path.join(WORK, "odd");
  const oddName = process.platform === "win32" ? "odd name; $(New-Item PWNED-A) #(New-Item PWNED-B) & echo PWNED-C" : "odd name; $(touch PWNED-A) #(touch PWNED-B) & touch PWNED-C";
  const odd = path.join(oddBase, oddName);
  fs.mkdirSync(odd, { recursive: true });
  const o = await start("probe-odd", { cwd: odd });
  const pwned = () => [WORK, oddBase, odd, os.homedir(), process.cwd()].flatMap((d) => { try { return fs.readdirSync(d).filter((f) => f.startsWith("PWNED")).map((f) => path.join(d, f)); } catch { return []; } });
  row("1.11", "a folder named with ; $( ) #( ) & : the program starts IN it", o.ready && samePath(o.ready.cwd, odd) ? "ok" : "FAIL", o.ready ? `cwd=${o.ready.cwd}` : show(o.r), odd);
  await sleep(800);
  row("1.12", "…and nothing in the folder's name was run", pwned().length === 0 ? "ok" : "FAIL", pwned().join(", ") || "no PWNED file anywhere checked");
  const hashFmt = await mux(["display-message", "-p", "-t", a.pane, "a#(echo RAN-IT)b"]);
  row("1.13", "display-message with #(…) in the format (the agent never sends this; shows whether formats run commands)", "info", show(hashFmt), "tmux prints aRAN-ITb or ab");

  // ---- 2. listing and targets ---------------------------------------------------------------
  const ls = await mux(["list-sessions", "-F", "#{session_id}" + SEP + "#{session_name}" + SEP + "#{session_created}" + SEP + "#{session_attached}"]);
  row("2.1", "list-sessions -F with ids, names, created, attached", ls.code === 0 && ls.stdout.includes("probe-ab") && ls.stdout.includes(SEP) ? "ok" : "FAIL", ls.stdout.trim().split("\n").map((l) => l.split(SEP).join(" | ")).join(" ; "));
  const lp = await mux(["list-panes", "-a", "-F", ["#{session_name}", "#{pane_id}", "#{window_id}", "#{pane_active}", "#{pane_tty}", "#{pane_current_path}", "#{pane_current_command}", "#{pane_pid}", "#{pane_width}", "#{pane_height}"].join(SEP)]);
  row("2.2", "list-panes -a -F (the inventory's format)", lp.code === 0 && lp.stdout.includes(a.pane) ? "ok" : "FAIL", lp.stdout.trim().split("\n")[0]?.split(SEP).join(" | "));
  const hsExact = await mux(["has-session", "-t", "=probe-ab"]);
  const hsPrefix = await mux(["has-session", "-t", "=probe-a"]);
  const hsBare = await mux(["has-session", "-t", "probe-a"]);
  row("2.3", "has-session -t =probe-ab (exists) succeeds", hsExact.code === 0 ? "ok" : "FAIL", show(hsExact), "exit 0");
  row("2.4", "has-session -t =probe-a (a PREFIX of a real name) fails: '=' means exact", hsPrefix.code !== 0 ? "ok" : "FAIL", show(hsPrefix), "non-zero exit");
  row("2.5", "has-session -t probe-a without '=' (tmux matches by prefix; the agent never does this)", "info", show(hsBare), "tmux: exit 0");
  const missSid = await mux(["display-message", "-p", "-t", "$9999", "#{session_id}"]);
  const missPane = await mux(["display-message", "-p", "-t", "%9999", "#{pane_id}" + SEP + "#{pane_current_path}"]);
  row("2.6", "display-message -t on a session/pane that does not exist: error, or silently something else?", "info", `$9999: ${show(missSid)} | %9999: ${show(missPane)}`, "tmux 3.4: exit 0 with an empty or wrong line for some; the agent checks the ids it gets back");
  const capMiss = await mux(["capture-pane", "-p", "-e", "-t", "%9999"]);
  row("2.7", "capture-pane on a pane that does not exist fails", capMiss.code !== 0 ? "ok" : "FAIL", show(capMiss), "non-zero exit");

  // ---- 3. the session mark (user option) --------------------------------------------------
  const so = await mux(["set-option", "-t", a.sid, "@bridge-launch", "launch-123"]);
  const sv = await mux(["show-options", "-qv", "-t", a.sid, "@bridge-launch"]);
  const svOther = await mux(["show-options", "-qv", "-t", o.sid, "@bridge-launch"]);
  const lsf = await mux(["list-sessions", "-F", "#{session_id}" + SEP + "#{@bridge-launch}"]);
  row("3.1", "set-option -t $N @bridge-launch; show-options -qv reads it back", so.code === 0 && sv.stdout.trim() === "launch-123" ? "ok" : "FAIL", `set: ${show(so)} | show: ${show(sv)}`, "launch-123");
  row("3.2", "the mark is per session: the other session has none", svOther.stdout.trim() === "" ? "ok" : "FAIL", show(svOther), "empty");
  const markLine = lsf.stdout.trim().split("\n").find((l) => l.startsWith(a.sid + SEP));
  row("3.3", "list-sessions -F '#{session_id} #{@bridge-launch}' shows the mark on that session only", markLine === a.sid + SEP + "launch-123" && !lsf.stdout.includes(o.sid + SEP + "launch-123") ? "ok" : "FAIL", lsf.stdout.trim().split("\n").map((l) => l.split(SEP).join("=")).join(" ; "));

  // ---- 4. keys ------------------------------------------------------------------------------
  const keyCases = [
    ["Escape", ["1b"]],
    ["Enter", ["0d"]],
    ["BTab", ["1b5b5a"]],
    ["Down", ["1b5b42", "1b4f42"]],
    ["C-u", ["15"]],
  ];
  for (const [k, want] of keyCases) {
    clear(a.out);
    const r = await mux(["send-keys", "-t", a.pane, k]);
    await sleep(500);
    const got = readHex(a.out).join("");
    row("4." + (keyCases.findIndex((c) => c[0] === k) + 1), `send-keys ${k} delivers ${want.join(" or ")}`, r.code === 0 && want.includes(got) ? "ok" : "FAIL", `got ${got || "(nothing)"} ${r.code ? show(r) : ""}`, want.join(" or "));
  }
  clear(a.out);
  const hx = await mux(["send-keys", "-t", a.pane, "-H", "68", "69", "1b", "5b", "5a"]);
  await sleep(500);
  row("4.6", "send-keys -H <hex bytes> (how 'take the keys' types) delivers the bytes", readHex(a.out).join("") === "68691b5b5a" ? "ok" : "FAIL", `got ${readHex(a.out).join("") || "(nothing)"} ${hx.code ? show(hx) : ""}`, "68691b5b5a");

  // ---- 5. the paste (what sending a prompt rests on) -------------------------------------
  const text = "Line one of a prompt\nline two; $(x) #(y) 'q' \"d\" %p%\nline three \u00e9\u00f1 \u2713";
  const hexOf = (s) => Buffer.from(s, "utf8").toString("hex");
  const buf = "bridge-probe-buf";
  clear(a.out);
  const lb = await mux(["load-buffer", "-b", buf, "-"], { input: text });
  const shb = await mux(["show-buffer", "-b", buf]);
  row("5.1", "load-buffer -b <name> - reads the text from stdin", lb.code === 0 && shb.stdout.replace(/\r\n/g, "\n").trimEnd() === text ? "ok" : "FAIL", `load: ${show(lb)} | buffer holds ${JSON.stringify(shb.stdout.slice(0, 80))}`, "the three lines, unchanged");
  const pb = await mux(["paste-buffer", "-p", "-d", "-b", buf, "-t", a.pane]);
  await sleep(800);
  const got5 = readHex(a.out).join("");
  const body = got5.replace(/^1b5b3230307e/, "").replace(/1b5b3230317e$/, "");
  const wrapped = got5.startsWith("1b5b3230307e") && got5.endsWith("1b5b3230317e");
  const bodyText = Buffer.from(body, "hex").toString("utf8");
  row("5.2", "paste-buffer -p into a program that asked for bracketed paste: ESC[200~ text ESC[201~", pb.code === 0 && wrapped ? "ok" : "FAIL", pb.code ? show(pb) : `wrapped=${wrapped} chunks=${readHex(a.out).length} first bytes=${got5.slice(0, 24)} last=${got5.slice(-24)}`, "starts 1b5b3230307e, ends 1b5b3230317e");
  row("5.3", "…the text inside arrives whole (newlines may arrive as CR or LF)", bodyText.replace(/\r\n?/g, "\n") === text ? "ok" : "FAIL", JSON.stringify(bodyText.slice(0, 120)) + ` newline bytes: ${/0d0a/.test(body) ? "CRLF" : /0d/.test(body) ? "CR" : /0a/.test(body) ? "LF" : "none"}`, "the three lines; tmux sends CR");
  const lb2 = await mux(["show-buffer", "-b", buf]);
  row("5.4", "-d deleted the buffer after pasting", lb2.code !== 0 || lb2.stdout === "" ? "ok" : "FAIL", show(lb2), "no such buffer");
  // a program that did NOT ask for bracketed paste
  const nb = await start("probe-nobp", { bracketed: "off" });
  await mux(["load-buffer", "-b", buf, "-"], { input: "plain paste" });
  clear(nb.out);
  await mux(["paste-buffer", "-p", "-d", "-b", buf, "-t", nb.pane]);
  await sleep(800);
  const got55 = readHex(nb.out).join("");
  row("5.5", "paste-buffer -p into a program that did NOT ask for bracketed paste: plain text, no brackets (tmux)", "info", `got ${got55.slice(0, 60)} = ${JSON.stringify(Buffer.from(got55, "hex").toString("utf8"))}`, hexOf("plain paste"));
  // one character must still be bracketed (a lone '1' is a live choice in a permission dialog)
  await mux(["load-buffer", "-b", buf, "-"], { input: "1" });
  clear(a.out);
  await mux(["paste-buffer", "-p", "-d", "-b", buf, "-t", a.pane]);
  await sleep(600);
  row("5.6", "a one-character paste is still wrapped in the brackets", readHex(a.out).join("") === "1b5b3230307e311b5b3230317e" ? "ok" : "FAIL", `got ${readHex(a.out).join("") || "(nothing)"}`, "1b5b3230307e311b5b3230317e");
  const delb = await mux(["delete-buffer", "-b", "no-such-buffer"]);
  row("5.7", "delete-buffer on a missing buffer does not hang", delb.code !== "timeout" ? "ok" : "FAIL", show(delb));

  // ---- 6. reading the screen ------------------------------------------------------------------
  const d = await start("probe-draw", { draw: true });
  await sleep(1200);
  const cap = await mux(["capture-pane", "-p", "-e", "-t", d.pane]);
  fs.writeFileSync(path.join(WORK, "capture-draw.txt"), cap.stdout);
  const plain = cap.stdout.replace(/\x1b\[[0-9;:]*m/g, "");
  row("6.1", "capture-pane -p -e returns the screen within 1.2 s of it being drawn", cap.code === 0 && plain.includes("PROBE-SCREEN-TOP") && plain.includes("PROBE-SCREEN-BOTTOM") ? "ok" : "FAIL", `exit ${cap.code}, ${cap.ms} ms, ${cap.stdout.length} chars`);
  row("6.2", "non-ASCII survives: rules, the prompt glyph, the no-break space, mode glyphs", plain.includes("\u2500".repeat(60)) && plain.includes("\u276f\u00a0typed") && plain.includes("\u23f8 manual mode on \u00b7 ? for shortcuts") ? "ok" : "FAIL", JSON.stringify(plain.split("\n").find((l) => l.includes("typed after")) ?? "(line missing)") + " " + JSON.stringify((plain.split("\n").find((l) => l.includes("manual mode")) ?? "").trim().slice(0, 60)));
  const sgrOf = (needle) => {
    const line = cap.stdout.split("\n").find((l) => l.includes(needle)) ?? "";
    return (line.match(/\x1b\[[0-9;:]*m/g) ?? []).map((s) => s.slice(2, -1)).join(" , ");
  };
  row("6.3", "dim text keeps an attribute a program can see (SGR 2 = Claude Code's greyed suggestion)", /(^|[ ;,])2($|[ ;,])/.test(sgrOf("DIM-FAINT").replace(/38;[25];[0-9;]*/g, "")) ? "ok" : "FAIL", `SGR on the dim line: [${sgrOf("DIM-FAINT")}]`, "contains 2");
  row("6.4", "other greys as captured (bright black, 256-colour, truecolour, bold/inverse)", "info", `90: [${sgrOf("BRIGHT-BLACK")}] | 256: [${sgrOf("GREY-256")}] | rgb: [${sgrOf("GREY-TRUECOLOR")}] | bold/inverse: [${sgrOf("BOLD text")}]`);
  const chain = await mux(["capture-pane", "-p", "-e", "-t", d.pane, ";", "display-message", "-p", "-t", d.pane, "INFO" + SEP + "#{pane_id}" + SEP + "#{session_id}" + SEP + "#{pane_dead}"]);
  row("6.5", "two commands in one call, separated by a ';' argument (how the agent reads screen + ids together)", chain.code === 0 && chain.stdout.includes("PROBE-SCREEN-BOTTOM") && chain.stdout.includes("INFO" + SEP + d.pane + SEP + d.sid) ? "ok" : "FAIL", `exit ${chain.code}; last line: ${JSON.stringify(chain.stdout.trimEnd().split("\n").pop()?.split(SEP).join(" | "))}`, "screen, then INFO | %N | $N | 0");
  const lines = plain.replace(/\n+$/, "").split("\n");
  row("6.6", "shape of the capture: number of lines, longest line", "info", `${lines.length} lines, longest ${Math.max(...lines.map((l) => l.length))}, line ends ${cap.stdout.includes("\r\n") ? "CRLF" : "LF"}`, "tmux: up to 50 lines, no trailing spaces");

  // ---- 7. control mode (the Terminal view) ---------------------------------------------------
  const cm = await controlMode(a);
  row("7.1", "control mode: -C attach-session -t $N starts and answers with %begin/%end", cm.began ? "ok" : "FAIL", cm.note);
  row("7.2", "control mode: a command gets a framed reply (display-message -p '#{pane_id}')", cm.reply === a.pane ? "ok" : "FAIL", `reply=${JSON.stringify(cm.reply)}`, a.pane);
  row("7.3", "control mode: refresh-client -f read-only,ignore-size is accepted; #{client_flags} shows it", cm.flagsOk ? "ok" : "FAIL", `flags=${JSON.stringify(cm.flags)} errors=${cm.errors}`, "contains read-only");
  row("7.4", "control mode: program output arrives as %output %N …", cm.output ? "ok" : "FAIL", cm.outputSample, "%output " + a.pane + " …");
  row("7.5", "control mode: send-keys -t %N -H … from inside it reaches the program", cm.keys ? "ok" : "FAIL", cm.keysNote, "7a7a");
  row("7.6", "control mode: closing our end ends the client without ending the session", cm.sessionAlive ? "ok" : "FAIL", cm.endNote);

  // ---- 8. ending ------------------------------------------------------------------------------
  const kNone = await mux(["kill-session", "-t", "=probe-a"]);
  const stillAb = await mux(["has-session", "-t", "=probe-ab"]);
  row("8.1", "kill-session -t =probe-a (no such session) kills nothing: probe-ab is still there", kNone.code !== 0 && stillAb.code === 0 ? "ok" : "FAIL", `kill: ${show(kNone)} | probe-ab: ${show(stillAb)}`, "kill fails; probe-ab alive");
  const k = await mux(["kill-session", "-t", nb.sid]);
  const gone = await until(async () => (await mux(["has-session", "-t", "=probe-nobp"])).code !== 0, 6000);
  const pidGone = await until(() => { try { process.kill(nb.ready.pid, 0); return false; } catch { return true; } }, 8000);
  row("8.2", "kill-session -t $N ends that session and its program", k.code === 0 && gone && pidGone ? "ok" : "FAIL", `kill: ${show(k)} | session gone: ${!!gone} | program gone: ${!!pidGone}`);
  clear(a.out);
  await mux(["send-keys", "-t", a.pane, "-H", "04"]);
  const exited = await until(async () => (await mux(["has-session", "-t", "=probe-ab"])).code !== 0, 10000);
  row("8.3", "when the program exits by itself, its session goes too (as /exit ends a Claude Code session)", exited ? "ok" : "FAIL", exited ? "session gone" : "session still listed 10 s after the program exited", "session gone");
  return finish(true);
}

async function controlMode(a) {
  const res = { began: false, reply: null, flags: null, flagsOk: false, errors: 0, output: false, outputSample: "", keys: false, keysNote: "", sessionAlive: false, endNote: "", note: "" };
  let child;
  try {
    child = spawn(BIN, ["-L", NS, "-C", "attach-session", "-t", a.sid], { windowsHide: true, env: { ...process.env, PSMUX_SESSION_NAME: a.name } });
  } catch (e) {
    res.note = "could not start: " + e.message;
    return res;
  }
  let outBuf = "";
  const linesSeen = [];
  child.stdout.on("data", (b) => {
    outBuf += b.toString("utf8");
    let i;
    while ((i = outBuf.indexOf("\n")) >= 0) {
      linesSeen.push(outBuf.slice(0, i).replace(/\r$/, ""));
      outBuf = outBuf.slice(i + 1);
    }
  });
  let stderr = "";
  child.stderr.on("data", (b) => (stderr += b.toString("utf8")));
  let exitCode = null;
  child.on("exit", (c) => (exitCode = c));
  child.on("error", (e) => (res.note = "spawn error: " + e.message));
  const cmd = async (line, waitMs = 2500) => {
    const from = linesSeen.length;
    child.stdin.write(line + "\n");
    const end = Date.now() + waitMs;
    for (;;) {
      const seg = linesSeen.slice(from);
      const b = seg.findIndex((l) => l.startsWith("%begin "));
      const e = seg.findIndex((l, i) => i > b && (l.startsWith("%end ") || l.startsWith("%error ")));
      if (b >= 0 && e > b) {
        if (seg[e].startsWith("%error ")) res.errors++;
        return seg.slice(b + 1, e);
      }
      if (Date.now() > end || exitCode !== null) return null;
      await sleep(60);
    }
  };
  await until(() => linesSeen.some((l) => l.startsWith("%end ") || l.startsWith("%error ")) || exitCode !== null, 5000);
  res.began = linesSeen.some((l) => l.startsWith("%begin "));
  res.note = res.began ? `first lines: ${JSON.stringify(linesSeen.slice(0, 4))}` : `no %begin within 5 s; exit=${exitCode} stderr=${JSON.stringify(stderr.slice(0, 200))} stdout=${JSON.stringify(linesSeen.slice(0, 4))}`;
  if (res.began && exitCode === null) {
    const r = await cmd(`display-message -p '#{pane_id}'`);
    res.reply = r ? r.join("\n") : null;
    await cmd("refresh-client -f read-only,ignore-size");
    const f = await cmd(`display-message -p '#{client_flags}'`);
    res.flags = f ? f.join("\n") : null;
    res.flagsOk = !!res.flags && res.flags.includes("read-only");
    await cmd("refresh-client -f !read-only");
    clear(a.out);
    const from = linesSeen.length;
    await cmd(`send-keys -t ${a.pane} -H 7a 7a`);
    await sleep(700);
    res.keys = readHex(a.out).join("") === "7a7a";
    res.keysNote = `program got ${readHex(a.out).join("") || "(nothing)"}`;
    // the recorder answers every chunk with "got N bytes", so the keys above must have produced output
    const outLine = linesSeen.slice(from).find((l) => l.startsWith("%output ") && l.includes("got"));
    res.output = !!outLine;
    res.outputSample = outLine ? outLine.slice(0, 120) : `no %output line with the program's reply seen (${linesSeen.length - from} lines after the keys: ${JSON.stringify(linesSeen.slice(from, from + 4))})`;
  }
  try {
    child.stdin.end();
  } catch {}
  await until(() => exitCode !== null, 4000);
  if (exitCode === null) child.kill();
  await sleep(300);
  const alive = await mux(["has-session", "-t", "=" + a.name]);
  res.sessionAlive = alive.code === 0;
  res.endNote = `client exit=${exitCode}; session ${res.sessionAlive ? "still there" : "GONE"}`;
  return res;
}

async function finish(ran, why) {
  if (!KEEP) {
    const ks = await mux(["kill-server"]);
    console.log(`\ncleanup: kill-server on -L ${NS}: ${show(ks)}`);
  } else console.log(`\n--keep: sessions left in -L ${NS}; end them with: ${BIN} -L ${NS} kill-server`);
  const fails = rows.filter((r) => r.verdict === "FAIL");
  const md = [`# psmux probe: ${BIN} on ${process.platform}, ${new Date().toISOString()}`, "", why ? `**Stopped early:** ${why}` : "", `${rows.filter((r) => r.verdict === "ok").length} ok, ${fails.length} FAIL, ${rows.filter((r) => r.verdict === "info").length} info`, "", "| # | Check | Result | What happened | Expected |", "| --- | --- | --- | --- | --- |", ...rows.map((r) => `| ${r.id} | ${r.what.replace(/\|/g, "\\|")} | ${r.verdict} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 400)} | ${String(r.expected).replace(/\|/g, "\\|")} |`)].join("\n");
  fs.writeFileSync(path.join(WORK, "report.md"), md + "\n");
  fs.writeFileSync(path.join(WORK, "report.json"), JSON.stringify({ bin: BIN, platform: process.platform, node: process.version, ran, why: why ?? null, rows }, null, 1));
  console.log(`\n${rows.filter((r) => r.verdict === "ok").length} ok, ${fails.length} FAIL, ${rows.filter((r) => r.verdict === "info").length} info`);
  console.log(`report: ${path.join(WORK, "report.md")}`);
  process.exitCode = fails.length ? 2 : 0;
}

main().catch(async (e) => {
  console.error("probe crashed:", e);
  await finish(false, "the probe itself crashed: " + (e?.message ?? e));
  process.exitCode = 1;
});
