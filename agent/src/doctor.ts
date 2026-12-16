import * as fs from "node:fs";
import * as path from "node:path";
import WebSocket from "ws";
import { agentEndpoint, loadConfig, looseMode, readToken, type Config } from "./config";
import { takeInventory } from "./inventory";
import { MIN_TMUX, runTmux, tmuxSupported, tmuxVersion, type Tmux } from "./tmux/runner";
import { Terminal } from "./tmux/terminal";
import { claudeVersion } from "./versions";
import { AGENT_VERSION } from "./versions";
import { SUBPROTOCOL } from "./agent";

export const MIN_NODE = [26, 15, 0];

export interface DoctorOptions {
  configPath: string;
  offline: boolean;
  tmux: Tmux;
  claudeBin?: string;
  out?: (line: string) => void;
  wsOptions?: WebSocket.ClientOptions;
}

export function nodeOk(v: string): boolean {
  const n = v.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((n[i] ?? 0) > MIN_NODE[i]) return true;
    if ((n[i] ?? 0) < MIN_NODE[i]) return false;
  }
  return true;
}

/** Look a command up on PATH, like `command -v`. */
export function which(bin: string): string | null {
  if (bin.includes("/")) return fs.existsSync(bin) ? bin : null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(50);
  }
  return cond();
}

/**
 * The terminal round trip, entirely on the host: a throwaway session
 * running `cat`, attached through the agent's own terminal code. Only this
 * session is ever touched, and it is always removed.
 */
export async function terminalRoundTrip(tmux: Tmux): Promise<{ ok: boolean; detail: string }> {
  const name = `bridge-doctor-${process.pid}`;
  const exact = `=${name}`;
  let term: Terminal | null = null;
  const cleanup = () => {
    term?.close();
    // Synchronous best effort for signals; the awaited kill below is the normal path.
    try {
      require("node:child_process").execFileSync(tmux.bin, [...tmux.args, "kill-session", "-t", exact], { stdio: "ignore", timeout: 5000 });
    } catch {
      /* already gone */
    }
  };
  const onSig = () => {
    cleanup();
    process.exit(130);
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);
  try {
    const mk = await runTmux(tmux, ["new-session", "-d", "-s", name, "-x", "80", "-y", "24", "cat"]);
    if (mk.code !== 0) return { ok: false, detail: `could not create session ${name}` };
    const inv = await takeInventory({ tmux, procs: async () => [] });
    const s = inv.tmux.find((x) => x.name === name);
    if (!s) return { ok: false, detail: `session ${name} not in the inventory` };
    let seen = Buffer.alloc(0);
    let exited: string | null = null;
    const opened = await Terminal.open(tmux, s.id, s.name, {
      onData: (d) => (seen = Buffer.concat([seen, d]).subarray(-65536)),
      onExit: (r) => (exited = r),
    });
    term = opened.term;
    if ((await term.setMode("keys", true)) !== "keys") return { ok: false, detail: "could not enter keys mode" };
    term.input(Buffer.from("hello\r"));
    if (!(await waitFor(() => seen.includes("hello"), 5000))) return { ok: false, detail: "sent hello, did not read it back" };
    const before = `${term.cols}x${term.rows}`;
    const size = async () => (await runTmux(tmux, ["display-message", "-p", "-t", s.id, "#{pane_width}x#{pane_height}"])).stdout.trim();
    if (!(await term.resize(100, 30))) return { ok: false, detail: "resize refused" };
    if (!(await waitFor(async () => (await size()) === "100x30", 5000))) return { ok: false, detail: `resize did not change the size (still ${await size()})` };
    term.close();
    term = null;
    if (exited !== null) return { ok: false, detail: "terminal ended early" };
    return { ok: true, detail: `${name}: hello echoed, resized ${before} -> 100x30, closed` };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  } finally {
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    term?.close();
    await runTmux(tmux, ["kill-session", "-t", exact]);
  }
}

/** Open the agent socket, send hello, wait for welcome, close. */
export function hubCheck(cfg: Config, token: string, tmuxV: string | null, claudeV: string | null, wsOptions?: WebSocket.ClientOptions): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    let done = false;
    const ws = new WebSocket(agentEndpoint(cfg.url), SUBPROTOCOL, {
      headers: { Authorization: `Bearer ${token}`, "X-Bridge-Host": cfg.host },
      handshakeTimeout: 10_000,
      maxPayload: 512 * 1024,
      ...wsOptions,
    });
    const finish = (ok: boolean, detail: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close(1000, "doctor done");
      } catch {
        ws.terminate();
      }
      setTimeout(() => ws.terminate(), 500).unref();
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => finish(false, "no welcome within 10 s"), 10_000);
    ws.on("unexpected-response", (req, res) => {
      const st = res.statusCode;
      res.resume();
      req.destroy();
      finish(false, st === 401 || st === 403 ? `token refused (HTTP ${st})` : `HTTP ${st} on upgrade`);
    });
    ws.on("error", (e: NodeJS.ErrnoException) => finish(false, `unreachable (${e.code ?? e.message})`));
    ws.on("close", (code) => finish(false, `closed before welcome (code ${code})`));
    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          t: "hello",
          v: 1,
          host: cfg.host,
          agent_version: AGENT_VERSION,
          node: process.versions.node,
          os: { platform: process.platform, release: require("node:os").release() },
          tmux: tmuxV,
          claude: claudeV,
          caps: ["inventory"],
        }),
      );
    });
    ws.on("message", (d) => {
      try {
        const f = JSON.parse(d.toString());
        if (f && f.t === "welcome") finish(true, "reachable, token accepted (welcome received)");
      } catch {
        /* ignore */
      }
    });
  });
}

export async function doctor(o: DoctorOptions): Promise<number> {
  const out = o.out ?? ((l: string) => process.stdout.write(l + "\n"));
  let problems = 0;
  const line = (ok: boolean, text: string) => {
    if (!ok) problems++;
    out(`${ok ? "ok" : "PROBLEM"}${" ".repeat(ok ? 6 : 1)}${text}`);
  };

  line(nodeOk(process.versions.node), `node ${process.versions.node}${nodeOk(process.versions.node) ? "" : ` (needs >= ${MIN_NODE.join(".")})`}`);

  const tmuxPath = which(o.tmux.bin);
  const tv = tmuxPath ? await tmuxVersion(o.tmux) : null;
  if (!tmuxPath || tv === null) line(false, `tmux not found on PATH`);
  else if (!tmuxSupported(tv)) line(false, `tmux ${tv} at ${tmuxPath} is too old (needs >= ${MIN_TMUX.join(".")})`);
  else line(true, `tmux ${tv} (${tmuxPath})`);

  const claudeBin = o.claudeBin ?? "claude";
  const claudePath = which(claudeBin);
  const cv = claudePath ? await claudeVersion(claudePath) : null;
  if (!claudePath) line(false, "claude not found on PATH");
  else if (cv === null) line(false, `claude at ${claudePath} did not report a version`);
  else line(true, `claude ${cv} (${claudePath})`);

  let cfg: Config | null = null;
  try {
    cfg = loadConfig(o.configPath);
    line(true, `config ${o.configPath} (host ${cfg.host}, ${cfg.url})`);
  } catch (e) {
    line(false, `config: ${(e as Error).message}`);
  }

  let token: string | null = null;
  if (cfg) {
    try {
      token = readToken(cfg.tokenFile);
      const loose = looseMode(cfg.tokenFile);
      if (loose) line(false, `token file ${cfg.tokenFile} is mode ${loose}; run: chmod 600 ${cfg.tokenFile}`);
      else line(true, `token file ${cfg.tokenFile} readable`);
    } catch (e) {
      token = null;
      line(false, (e as Error).message);
    }
  } else line(false, "token file: not checked (no valid config)");

  if (!o.offline) {
    if (cfg && token) {
      const r = await hubCheck(cfg, token, tv, cv, o.wsOptions);
      line(r.ok, `hub ${agentEndpoint(cfg.url)}: ${r.detail}`);
    } else line(false, "hub: not checked (needs a valid config and token)");
  }

  if (tv && tmuxSupported(tv)) {
    const r = await terminalRoundTrip(o.tmux);
    line(r.ok, `terminal round trip: ${r.detail}`);
  } else line(false, "terminal round trip: not run (needs tmux >= 3.2)");

  out(problems ? `doctor: ${problems} problem(s)` : "doctor: all good");
  return problems ? 1 : 0;
}
