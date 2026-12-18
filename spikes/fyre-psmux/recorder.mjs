#!/usr/bin/env node
// Probe helper: a small program that sits in a pane, records EXACTLY the bytes
// it receives, and draws a known screen. Used by probe.mjs. It decides nothing.
//
//   node recorder.mjs --out <file> [--bracketed on|off] [--draw] [extra args are recorded]
//
// <file>          one line per chunk received: "<ms since start> <hex>"
// <file>.info.json  pid, ppid, cwd, argv, the PROBE_* environment, whether stdin is a TTY
// It exits when it receives Ctrl-D (04) as a chunk of its own.
import fs from "node:fs";

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const out = arg("--out");
if (!out) {
  console.error("recorder: --out <file> is required");
  process.exit(2);
}
const bracketed = arg("--bracketed", "on") === "on";
const t0 = Date.now();
fs.writeFileSync(out, "");
const env = {};
for (const k of Object.keys(process.env)) if (/^(PROBE_|TMUX|PSMUX|TERM$|COLORTERM$)/.test(k)) env[k] = process.env[k];
fs.writeFileSync(
  out + ".info.json",
  JSON.stringify({ pid: process.pid, ppid: process.ppid, cwd: process.cwd(), argv, env, isTTY: !!process.stdin.isTTY, platform: process.platform }, null, 1),
);

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (b) => {
  fs.appendFileSync(out, `${Date.now() - t0} ${b.toString("hex")}\n`);
  if (b.length === 1 && b[0] === 0x04) {
    if (bracketed) process.stdout.write("\x1b[?2004l");
    process.exit(0);
  }
  if (argv.includes("--echo")) process.stdout.write(`got ${b.length} bytes\r\n`);
});

if (bracketed) process.stdout.write("\x1b[?2004h");
if (argv.includes("--draw")) {
  const rule = "\u2500".repeat(60);
  const lines = [
    "PROBE-SCREEN-TOP",
    "plain text line",
    "\x1b[2mDIM-FAINT text (SGR 2)\x1b[0m",
    "\x1b[90mBRIGHT-BLACK text (SGR 90)\x1b[0m",
    "\x1b[38;5;244mGREY-256 text (38;5;244)\x1b[0m",
    "\x1b[38;2;120;120;120mGREY-TRUECOLOR text\x1b[0m",
    "\x1b[1mBOLD text\x1b[0m \x1b[7mINVERSE text\x1b[0m",
    rule,
    "\u276f\u00a0typed after a no-break space",
    rule,
    "  \u23f8 manual mode on \u00b7 ? for shortcuts   \u23f5\u23f5 auto \u2733 \u25cf \u23bf \u2590\u259b\u2588",
    "PROBE-SCREEN-BOTTOM",
  ];
  process.stdout.write("\x1b[2J\x1b[H" + lines.join("\r\n") + "\r\n");
}
if (arg("--tag")) process.stdout.write("TAG=" + arg("--tag") + "\r\n");
process.stdout.write("RECORDER-READY\r\n");
