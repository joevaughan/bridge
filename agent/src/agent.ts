// The daemon's agent: the library core with a TmuxProvider, configured from
// config.json exactly as in 1.3.
import type WebSocket from "ws";
import { readToken, type Config } from "./config";
import { AgentCore } from "./core";
import type { RawProc } from "./inventory";
import { log } from "./log";
import { TmuxProvider } from "./tmux/provider";
import { tmuxSupported, type Tmux } from "./tmux/runner";
import type { Timing } from "./tmux/sessions";
import { hostVersions, type HostVersions } from "./versions";

export { BACKOFF_S, MAX_FRAME, MAX_TERMINALS, SUBPROTOCOL, validTermId } from "./core";

export interface AgentOptions {
  config: Config;
  tmux: Tmux;
  projectsRoot: string;
  procs?: () => Promise<RawProc[]>;
  versions?: () => Promise<HostVersions>;
  /** seconds; tests shorten it */
  backoff?: number[];
  silenceMs?: number;
  pingMs?: number;
  /** extra ws client options (tests: e.g. a CA) */
  wsOptions?: WebSocket.ClientOptions;
  /** 2.3 waits (tests shorten them). */
  timing?: Partial<Timing>;
}

export class Agent {
  private core: AgentCore;
  readonly provider: TmuxProvider;

  constructor(opt: AgentOptions) {
    this.provider = new TmuxProvider({
      bin: opt.tmux.bin,
      args: opt.tmux.args,
      sessions: { launch: opt.config.launch, steer: opt.config.steer, procs: opt.procs, timing: opt.timing },
    });
    const tmux = this.provider.tmux;
    this.core = new AgentCore({
      // Read at every connection attempt, as in 1.3.
      get url() {
        return opt.config.url;
      },
      host: opt.config.host,
      // Read at each connection attempt; a missing file logs "cannot read the token file (...)".
      token: () => readToken(opt.config.tokenFile),
      allow: opt.config.allow,
      terminals: this.provider,
      transcripts: { projectsRoot: opt.projectsRoot },
      runtime: { name: "node", version: process.versions.node },
      log: (line) => log(line),
      procs: opt.procs,
      versions: opt.versions ?? (() => hostVersions(tmux)),
      // As in 1.3: terminals need the tmux reported in hello to be >= 3.2.
      terminalsReady: (v) => tmuxSupported(v.tmux),
      backoff: opt.backoff,
      silenceMs: opt.silenceMs,
      pingMs: opt.pingMs,
      wsOptions: opt.wsOptions,
    });
  }

  start(): void {
    this.core.start();
  }

  stop(): Promise<void> {
    return this.core.stop();
  }

  get terminalCount(): number {
    return this.core.terminalCount;
  }

  get connected(): boolean {
    return this.core.connected;
  }

  /** Control-client pids still alive (tests). */
  controlPids(): number[] {
    return this.core
      .handles()
      .map((h) => (h as { controlPid?: number }).controlPid)
      .filter((p): p is number => typeof p === "number");
  }
}
