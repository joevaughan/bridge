// Shared helpers for tests. Every tmux test uses a private server
// (`tmux -L <unique socket> -f /dev/null`), never the user's default one,
// and kills it when done.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { tmuxEnv, type Tmux } from "./tmux/runner";

export const TMUX_MISSING: string | false = (() => {
  try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return false;
  } catch {
    return "tmux is not installed: real-tmux integration tests skipped";
  }
})();

let seq = 0;

export class PrivateTmux {
  readonly socket = `bridge-test-${process.pid}-${++seq}-${Date.now().toString(36)}`;
  readonly tmux: Tmux = { bin: "tmux", args: ["-L", this.socket, "-f", "/dev/null"] };

  run(...args: string[]): string {
    return execFileSync(this.tmux.bin, [...this.tmux.args, ...args], { env: tmuxEnv(), encoding: "utf8", timeout: 10_000 });
  }

  tryRun(...args: string[]): string | null {
    try {
      return this.run(...args);
    } catch {
      return null;
    }
  }

  newSession(name: string, cols = 80, rows = 24, cmd = "cat"): void {
    this.run("new-session", "-d", "-s", name, "-x", String(cols), "-y", String(rows), cmd);
  }

  windowSize(target: string): string {
    return this.run("display-message", "-p", "-t", target, "#{window_width}x#{window_height}").trim();
  }

  clients(): string[] {
    const out = this.tryRun("list-clients", "-F", "#{client_pid} #{client_flags}");
    return out ? out.split("\n").filter(Boolean) : [];
  }

  /** Kill the private server and remove its socket file (tmux leaves it behind). */
  kill(): void {
    this.tryRun("kill-server");
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const sock = path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${uid}`, this.socket);
    try {
      if (fs.lstatSync(sock).isSocket()) fs.unlinkSync(sock);
    } catch {
      /* already gone */
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(25);
  }
  if (await cond()) return;
  throw new Error(`timed out waiting for ${what}`);
}

export function tmpDir(prefix = "bridge-agent-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers kill(0); treat it as gone.
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/\) Z /.test(st);
  } catch {
    return process.platform !== "linux";
  }
}

/** A tiny stand-in for the hub's /agent endpoint. */
export class FakeHub {
  wss: WebSocketServer;
  port = 0;
  sockets: WsSocket[] = [];
  frames: Record<string, unknown>[] = [];
  upgrades: IncomingMessage[] = [];
  /** HTTP status to refuse upgrades with, or 0 to accept */
  refuse = 0;
  welcome: Record<string, unknown> | null = { t: "welcome", v: 1, inventory_interval_s: 15, features: { transcripts: true, terminals: true } };
  private waiters: { pred: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void }[] = [];

  private constructor(port: number, autoPong: boolean) {
    this.wss = new WebSocketServer({
      port,
      autoPong,
      host: "127.0.0.1",
      handleProtocols: (protos) => (protos.has("bridge-agent.v1") ? "bridge-agent.v1" : false),
      verifyClient: (info, cb) => {
        this.upgrades.push(info.req);
        if (this.refuse) cb(false, this.refuse);
        else cb(true);
      },
    });
    this.wss.on("connection", (ws) => {
      this.sockets.push(ws);
      ws.on("message", (d) => {
        let f: Record<string, unknown>;
        try {
          f = JSON.parse(d.toString());
        } catch {
          return;
        }
        this.frames.push(f);
        if (f.t === "hello" && this.welcome) ws.send(JSON.stringify(this.welcome));
        for (const w of [...this.waiters]) {
          if (w.pred(f)) {
            this.waiters.splice(this.waiters.indexOf(w), 1);
            w.resolve(f);
          }
        }
      });
    });
  }

  static async start(port = 0, autoPong = true): Promise<FakeHub> {
    const h = new FakeHub(port, autoPong);
    await new Promise<void>((resolve, reject) => {
      h.wss.once("listening", () => resolve());
      h.wss.once("error", reject);
    });
    h.port = (h.wss.address() as { port: number }).port;
    return h;
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  get last(): WsSocket {
    return this.sockets[this.sockets.length - 1];
  }

  send(f: unknown): void {
    this.last.send(typeof f === "string" ? f : JSON.stringify(f));
  }

  next(pred: (f: Record<string, unknown>) => boolean, ms = 5000, seen = true): Promise<Record<string, unknown>> {
    if (seen) {
      const hit = this.frames.find(pred);
      if (hit) {
        this.frames.splice(this.frames.indexOf(hit), 1);
        return Promise.resolve(hit);
      }
    }
    return new Promise((resolve, reject) => {
      const w = {
        pred,
        resolve: (f: Record<string, unknown>) => {
          clearTimeout(t);
          this.frames.splice(this.frames.indexOf(f), 1);
          resolve(f);
        },
      };
      const t = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error("fake hub: timed out waiting for a frame"));
      }, ms);
      this.waiters.push(w);
    });
  }

  /** Data frames for one terminal, decoded and concatenated. */
  termData(term: unknown): Buffer {
    return Buffer.concat(this.frames.filter((f) => f.t === "term.data" && f.term === term).map((f) => Buffer.from(String(f.data), "base64")));
  }

  dropAll(): void {
    for (const s of this.sockets) s.terminate();
  }

  async stop(): Promise<void> {
    this.dropAll();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}
