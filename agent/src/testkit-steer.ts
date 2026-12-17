// Test-only helpers for the 2.3 operations: the stand-in "claude" on a private tmux server.
import * as fs from "node:fs";
import * as path from "node:path";
import { classifyPane, type PaneState } from "./tmux/classify";
import { PrivateTmux, tmpDir, waitFor } from "./testkit";

let seq = 0;

export class Standin {
  readonly dir = tmpDir("bridge-standin-");
  readonly bin = path.join(this.dir, "bin");
  readonly claude = path.join(this.bin, "claude");
  readonly notclaude = path.join(this.bin, "notclaude");
  private ctlSeq = new Map<string, number>();

  constructor() {
    fs.mkdirSync(this.bin);
    const script = `#!${process.execPath}\nrequire(${JSON.stringify(path.join(__dirname, "testkit-standin.js"))});\n`;
    for (const f of [this.claude, this.notclaude]) fs.writeFileSync(f, script, { mode: 0o755 });
    // Every tmux server started after this (by this process) passes it on to its panes.
    process.env.STANDIN_DIR = this.dir;
  }

  trust(folder: string): void {
    const f = path.join(this.dir, "trusted.json");
    const list: string[] = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : [];
    list.push(fs.realpathSync(folder));
    fs.writeFileSync(f, JSON.stringify(list));
  }

  received(key: string): Buffer {
    try {
      return fs.readFileSync(path.join(this.dir, key, "received"));
    } catch {
      return Buffer.alloc(0);
    }
  }

  events(key: string): Record<string, unknown>[] {
    try {
      return fs
        .readFileSync(path.join(this.dir, key, "events.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  /** Tell the stand-in what to do; resolves once it has applied it (and redrawn). */
  ctl(key: string, o: Record<string, unknown>): Promise<void> {
    const n = (this.ctlSeq.get(key) ?? 0) + 1;
    this.ctlSeq.set(key, n);
    fs.writeFileSync(path.join(this.dir, key, "ctl.json"), JSON.stringify({ seq: n, ...o }));
    return waitFor(() => this.events(key).some((e) => e.ev === "ctl" && e.seq === n), 5000, `stand-in ${key} applied ctl ${n}`).then(() => new Promise((r) => setTimeout(r, 60)));
  }

  cleanup(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A hand-made session (no @bridge-launch) running the stand-in; returns its pane id. */
export async function handSession(t: PrivateTmux, s: Standin, key: string, state: string, opts: { bin?: string; mode?: string; name?: string } = {}): Promise<string> {
  const name = opts.name ?? `hand-${key}-${++seq}`;
  const args = [opts.bin ?? s.claude, "--standin-key", key, "--standin-state", state];
  if (opts.mode) args.push("--permission-mode", opts.mode);
  const pane = t.run("new-session", "-d", "-s", name, "-x", "100", "-y", "40", "-P", "-F", "#{pane_id}", ...args).trim();
  await waitFor(() => fs.existsSync(path.join(s.dir, key, "events.jsonl")), 5000, "stand-in started");
  await paneState(t, pane, state === "garbage" ? "unknown" : (state as PaneState));
  return pane;
}

export async function paneState(t: PrivateTmux, pane: string, want: PaneState, ms = 5000): Promise<void> {
  await waitFor(() => classifyPane(t.tryRun("capture-pane", "-p", "-e", "-t", pane) ?? "").state === want, ms, `pane ${pane} ${want}`);
}

export function socketOf(t: PrivateTmux): string {
  return t.run("display-message", "-p", "#{socket_path}").trim();
}
