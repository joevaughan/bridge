// Test-only stand-in for Claude Code in a tmux pane. It draws each state's
// screen (testkit-screens.ts), enables bracketed paste, records EXACTLY the
// bytes it receives, and acts on them roughly as Claude Code 2.1.351 does
// (docs/SPIKE-2.3.md). It names itself after its file (process.title), like
// the real `claude` process: a copy named `claude` is found by the agent's own
// process inventory, a copy named `notclaude` is not. No seam in the agent.
//
// Files, in $STANDIN_DIR/<key>/ (key = --standin-key, else --session-id):
//   received     every byte read from the pane, appended raw
//   events.jsonl what it did with them (submit, approved, exit, ...)
//   ctl.json     written by tests: {"seq":n, "state"?, "mode"?, "box"?,
//                "afterPaste"?, "afterEnter"?, "workOnSubmit"?, "exitDialog"?,
//                "ignoreExit"?, "statusLines"?, "trustFolder"?, "restoreText"?,
//                "childShell"?} applied when seq changes
//                (statusLines, like state/mode/box, stays until changed)
// $STANDIN_DIR/trusted.json: folders that start without the trust dialog.
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { render, type StandinState } from "./testkit-screens";

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
process.title = path.basename(process.argv[1]);
const dir = process.env.STANDIN_DIR ?? "/tmp/standin";
const skey = arg("--standin-key") ?? arg("--session-id") ?? `pid-${process.pid}`;
const base = path.join(dir, skey);
fs.mkdirSync(base, { recursive: true });
const received = path.join(base, "received");
fs.writeFileSync(received, "");
const ev = (o: Record<string, unknown>) => fs.appendFileSync(path.join(base, "events.jsonl"), JSON.stringify({ at: Date.now(), ...o }) + "\n");

let trusted: string[] = [];
try {
  trusted = JSON.parse(fs.readFileSync(path.join(dir, "trusted.json"), "utf8"));
} catch {
  trusted = [];
}
const cliMode = arg("--permission-mode") ?? "manual";
let mode = cliMode === "manual" ? "default" : cliMode;
let startState: StandinState | undefined;
try {
  startState = JSON.parse(fs.readFileSync(path.join(dir, "start.json"), "utf8")).state;
} catch {
  startState = undefined;
}
let state: StandinState = (arg("--standin-state") as StandinState) ?? startState ?? (trusted.includes(fs.realpathSync(process.cwd())) ? "idle" : "trust");
let box = "";
let pastedLabel: string | undefined;
let pasteCount = 0;
let yankUntil = 0;
let queued = false;
let trustYes = false;
let statusLines: string[] = [];
const transcript: string[] = [];
let ctl: Record<string, unknown> = {};
let ctlSeq = -1;
let lastEsc = 0;
ev({
  ev: "start",
  argv,
  cwd: process.cwd(),
  label: process.env.BRIDGE_LABEL ?? null,
  launch: process.env.BRIDGE_LAUNCH ?? null,
  title: process.title,
});

const RING = ["default", "acceptEdits", "plan", "auto"];

function draw(): void {
  const cols = process.stdout.columns || 100;
  const lines = render({ state, mode, box, cols, transcript, queued, trustYes, suggestion: ctl.suggestion as string | undefined, pastedLabel, yankHint: Date.now() < yankUntil, statusLines, trustFolder: ctl.trustFolder as string | undefined });
  process.stdout.write("\x1b[H\x1b[2J" + lines.join("\r\n"));
}

let child: ChildProcess | null = null;

function exit(): void {
  child?.kill();
  ev({ ev: "exit", state });
  process.stdout.write("\x1b[?2004l");
  process.exit(0);
}

function readCtl(): void {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(base, "ctl.json"), "utf8"));
    if (c.seq === ctlSeq) return;
    ctlSeq = c.seq;
    ctl = c;
    if (typeof c.state === "string") state = c.state;
    if (typeof c.mode === "string") mode = c.mode;
    if (typeof c.box === "string") box = c.box;
    if (Array.isArray(c.statusLines)) statusLines = c.statusLines.map(String);
    // A pending command: a shell running under "Claude Code" (what psmux's pane_current_command then shows on fyre).
    if (c.childShell === true && !child) child = spawn("sh", ["-c", "sleep 600"], { stdio: "ignore" });
    draw();
    ev({ ev: "ctl", seq: c.seq });
  } catch {
    /* none yet */
  }
}

function clearBox(): void {
  box = "";
  pastedLabel = undefined;
}

function submit(): void {
  const text = box;
  clearBox();
  if (text === "/exit") {
    ev({ ev: "submit", text, state });
    if (ctl.ignoreExit) return draw();
    if (state === "working" || ctl.exitDialog) {
      state = "exit_dialog";
      return draw();
    }
    return exit();
  }
  ev({ ev: "submit", text, state, queued: state !== "idle" });
  if (state === "working") queued = true;
  else if (state === "permission") ev({ ev: "queued_under_dialog" }); // B10: the dialog stays open
  else {
    transcript.push("❯ " + text.split("\n")[0], "", "● ok", "", "✻ Worked for 1s · done 10:00");
    if (ctl.workOnSubmit) state = "working";
  }
  draw();
}

function key(k: string, raw: string): void {
  switch (state) {
    case "trust":
      if (k === "down" || k === "up") trustYes = !trustYes;
      else if (k === "enter") {
        if (!trustYes) return exit();
        ev({ ev: "trusted", cwd: process.cwd() });
        state = "idle";
      } else if (k === "esc") return exit();
      break;
    case "bypass":
      if (k === "esc" || k === "enter") return exit();
      break;
    case "idle":
    case "working":
      if (k === "enter") {
        if (box) submit();
        if (ctl.afterEnter) {
          state = ctl.afterEnter as StandinState;
          ctl.afterEnter = undefined;
        }
      } else if (k === "ctrl-u") {
        clearBox();
        yankUntil = Date.now() + Number(ctl.yankHintMs ?? 1500);
        setTimeout(draw, Number(ctl.yankHintMs ?? 1500) + 10);
        if (ctl.afterClear) {
          state = ctl.afterClear as StandinState;
          ctl.afterClear = undefined;
        }
      }
      else if (k === "btab") mode = mode === "dontAsk" ? "default" : RING[(RING.indexOf(mode) + 1) % RING.length];
      else if (k === "esc") {
        if (state === "working") {
          state = "idle";
          queued = false;
          transcript.push("  ⎿  Interrupted · What should Claude do instead?");
          // Claude Code puts the interrupted prompt back in the box when nothing was answered yet (real-win24-interrupted).
          if (typeof ctl.restoreText === "string") box = ctl.restoreText;
          ev({ ev: "interrupted" });
        } else {
          if (Date.now() - lastEsc < 800) state = "overlay";
          lastEsc = Date.now();
        }
      } else if (k === "char") box += raw;
      break;
    case "permission":
      // Typing under the dialog (real-permission-typed): text goes to the box under it.
      if (k === "char" && !(raw.length === 1 && /^[1-4]$/.test(raw) && !box)) {
        box += raw;
        break;
      }
      if (k === "ctrl-u") {
        clearBox();
        break;
      }
      if (k === "enter" && box) {
        submit();
        return;
      }
      if (k === "enter") {
        ev({ ev: "approved" });
        state = "idle";
      } else if (k === "esc") {
        ev({ ev: "denied" });
        state = "idle";
      } else if (k === "char" && /^[1-4]$/.test(raw)) {
        ev({ ev: "hotkey", digit: raw });
        state = "idle";
      }
      break;
    case "question":
      if (k === "enter") {
        ev({ ev: "answered" });
        state = "idle";
      } else if (k === "esc") state = "idle";
      break;
    case "exit_dialog":
      if (k === "enter") return exit();
      if (k === "esc") state = "idle";
      break;
    case "overlay":
      if (k === "esc") state = "idle";
      break;
  }
  draw();
}

function onPaste(text: string): void {
  ev({ ev: "paste", length: text.length, state });
  if (state === "idle" || state === "working" || state === "permission") {
    box += text.replace(/\r/g, "\n");
    // A long paste collapses (real-pasted-long-unsent); the threshold is unknown, so it is a setting.
    if (text.length > Number(ctl.collapseOver ?? 1000)) pastedLabel = `[Pasted text #${++pasteCount}]`;
  }
  if (ctl.afterPaste) {
    state = ctl.afterPaste as StandinState;
    ctl.afterPaste = undefined;
  }
  draw();
}

let pending = "";
process.stdin.on("data", (b: Buffer) => {
  fs.appendFileSync(received, b);
  pending += b.toString("utf8");
  while (pending.length) {
    if (pending.startsWith("\x1b[200~")) {
      const end = pending.indexOf("\x1b[201~");
      if (end < 0) return; // wait for the rest
      onPaste(pending.slice(6, end));
      pending = pending.slice(end + 6);
      continue;
    }
    const seqs: [string, string][] = [
      ["\x1b[B", "down"],
      ["\x1bOB", "down"],
      ["\x1b[A", "up"],
      ["\x1bOA", "up"],
      ["\x1b[Z", "btab"],
    ];
    const hit = seqs.find(([s]) => pending.startsWith(s));
    if (hit) {
      key(hit[1], hit[0]);
      pending = pending.slice(hit[0].length);
      continue;
    }
    const c = pending[0];
    pending = pending.slice(1);
    if (c === "\x1b") key("esc", c);
    else if (c === "\r" || c === "\n") key("enter", c);
    else if (c === "\x15") key("ctrl-u", c);
    else if (c >= " ") key("char", c);
    else ev({ ev: "control", code: c.charCodeAt(0) });
  }
});

process.on("SIGHUP", () => {
  child?.kill();
  process.exit(0);
});
process.on("SIGTERM", () => {
  child?.kill();
  process.exit(0);
});

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdout.write("\x1b[?2004h");
process.stdout.on("resize", draw);
draw();
setInterval(readCtl, 40);
