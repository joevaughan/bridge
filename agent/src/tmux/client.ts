import { spawn, type ChildProcess } from "node:child_process";
import { ControlParser, type ControlEvent, type Reply } from "./control";
import { checkCommandTargets, checkTargets, EXACT_TARGET, tmuxEnv, type Tmux } from "./runner";

/**
 * One tmux control-mode client: `tmux -C attach-session -t <target>` over
 * pipes (no tty needed; verified on tmux 3.4). Commands are written one per
 * line; tmux answers each with a %begin/%end (or %error) block, in order.
 *
 * Command text sent here is parsed by tmux's own command parser, so callers
 * must only put fixed strings, pane ids (%N), numbers and hex bytes in it:
 * never a session name or anything that came from the hub.
 */
/** A reason as one lower-case word: "server exited" -> "server_exited"; "" -> "session_ended". */
export function exitReason(raw: string): string {
  const r = raw
    .toLowerCase()
    .replace(/[^a-z]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return r || "session_ended";
}

export class ControlClient {
  private proc: ChildProcess;
  private parser: ControlParser;
  private pending: { resolve: (r: Reply) => void }[] = [];
  private closed = false;
  private exitReason: string | null = null;
  onOutput: (pane: string, data: Buffer) => void = () => {};
  onNotification: (name: string, args: string) => void = () => {};
  onClose: (reason: string) => void = () => {};

  constructor(tmux: Tmux, target: string) {
    // target is one argv element; no shell is involved. Exact targets only.
    if (!EXACT_TARGET.test(target)) throw new Error("tmux target is not exact");
    checkTargets(["-C", "attach-session", "-t", target]);
    this.proc = spawn(tmux.bin, [...tmux.args, "-C", "attach-session", "-t", target], {
      env: tmuxEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.parser = new ControlParser((ev) => this.event(ev));
    this.proc.stdout!.on("data", (c: Buffer) => this.parser.push(c));
    // stderr (e.g. "can't find session") is drained and not used: reasons come from %exit.
    this.proc.stderr!.on("data", () => {});
    this.proc.stdin!.on("error", () => {});
    this.proc.on("error", () => this.finish("tmux_failed"));
    this.proc.on("close", () => this.finish(this.exitReason ?? "tmux_exited"));
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private event(ev: ControlEvent): void {
    switch (ev.type) {
      case "reply":
        // flags 0 is the implicit attach-session at start-up: not ours.
        if (ev.reply.flags === 0) return;
        this.pending.shift()?.resolve(ev.reply);
        return;
      case "output":
        this.onOutput(ev.pane, ev.data);
        return;
      case "exit":
        // tmux 3.4 prints a bare "%exit" when the session or server is killed.
        this.exitReason = exitReason(ev.reason);
        return;
      case "notification":
        this.onNotification(ev.name, ev.args);
        return;
    }
  }

  /** Send one command (no newlines). Resolves with its reply block. */
  command(cmd: string): Promise<Reply> {
    if (cmd.includes("\n") || cmd.includes("\r") || cmd === "") throw new Error("bad control command");
    checkCommandTargets(cmd);
    if (this.closed) return Promise.resolve({ ok: false, lines: [Buffer.from("client closed")], flags: 1 });
    return new Promise((resolve) => {
      this.pending.push({ resolve });
      this.proc.stdin!.write(cmd + "\n");
    });
  }

  /**
   * Send several commands on one line ("a ; b"); tmux runs them back to back
   * in one go, so their replies describe one consistent moment. `onDone` runs
   * synchronously when the last reply is parsed, before any later %output
   * line is handled (used to gate output around a snapshot).
   */
  commands(cmds: string[], onDone?: (replies: Reply[]) => void): Promise<Reply[]> {
    for (const c of cmds) {
      if (c.includes("\n") || c.includes("\r") || c === "") throw new Error("bad control command");
      checkCommandTargets(c);
    }
    if (this.closed) {
      const r = cmds.map(() => ({ ok: false, lines: [Buffer.from("client closed")], flags: 1 }));
      onDone?.(r);
      return Promise.resolve(r);
    }
    return new Promise((resolveAll) => {
      const replies: Reply[] = [];
      for (let i = 0; i < cmds.length; i++) {
        this.pending.push({
          resolve: (r) => {
            replies.push(r);
            if (replies.length === cmds.length) {
              onDone?.(replies);
              resolveAll(replies);
            }
          },
        });
      }
      this.proc.stdin!.write(cmds.join(" ; ") + "\n");
    });
  }

  /** Detach (empty line), then make sure the process is gone. */
  close(): void {
    if (this.closed) return;
    try {
      this.proc.stdin!.end("\n");
    } catch {
      /* ignore */
    }
    const p = this.proc;
    const t = setTimeout(() => {
      if (p.exitCode === null && p.signalCode === null) p.kill("SIGTERM");
    }, 1000);
    t.unref();
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.splice(0)) p.resolve({ ok: false, lines: [Buffer.from("client closed")], flags: 1 });
    this.onClose(reason);
  }
}
