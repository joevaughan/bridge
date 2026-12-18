// The session operations on their own (section 21, for agent-shell): given
// the multiplexer binary and the launch/steer settings, a SessionOps for
// psmux (or tmux), or null with a reason. Loaded lazily by the library entry.
import { ConfigError, parseSessionSettings } from "../config";
import type { SessionOps } from "../provider";
import { isToken, namespaceOf, noColorIn, parseFlavour, psmuxSupported, type Flavour } from "./psmux";
import { runTmux, tmuxSupported, type Tmux } from "./runner";
import { findExecutable, TmuxSessions } from "./sessions";

export interface SessionOpsOptions {
  /** The multiplexer binary: "psmux" (or "tmux"), a name on PATH or a path. */
  bin: string;
  /** Arguments before every subcommand, e.g. ["-L", "bridge"] for a private namespace. */
  args?: string[];
  /** The `launch` object of config.json (roots, modes, max, claude), validated by the same rules. */
  launch?: unknown;
  /** The `steer` object of config.json (modes). */
  steer?: unknown;
}

export type SessionOpsResult =
  | {
      ops: SessionOps;
      flavour: Flavour;
      version: string | null;
      /** Why launching is off (e.g. launch.claude is not a token on psmux), or null. Steering is unaffected. */
      launchOff: string | null;
    }
  | { ops: null; reason: string };

/** Rejects with ConfigError for bad launch/steer settings or a bad bin/args. */
export async function createSessionOps(o: SessionOpsOptions): Promise<SessionOpsResult> {
  if (!o || typeof o.bin !== "string" || o.bin === "" || /[\x00-\x1f]/.test(o.bin)) throw new ConfigError("bin must be the multiplexer's name or path");
  const args = o.args ?? [];
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string" && !/[\x00-\x1f]/.test(a))) throw new ConfigError("args must be a list of strings");
  const { launch, steer } = parseSessionSettings(o.launch, o.steer);
  const ops = new TmuxSessions({ bin: o.bin, args: [...args] }, { launch, steer });
  const m = await ops.multiplexer();
  if (!m) return { ops: null, reason: `${o.bin} was not found or did not answer -V` };
  if (!m.supported) return { ops: null, reason: m.flavour === "psmux" ? `psmux ${m.version ?? "(unknown version)"} is too old: 3.4.0 or newer is needed` : `tmux ${m.version ?? "(unknown version)"} is too old: 3.2 or newer is needed` };
  return { ops, flavour: m.flavour, version: m.version, launchOff: await ops.launchOffReason() };
}

/**
 * Doctor lines for the session operations on a multiplexer (the proof tool's
 * `doctor`): flavour and version, NO_COLOR in the server's global
 * environment (show-environment -g), launch.claude against rule 4 and PATH.
 */
export async function muxDoctor(tmux: Tmux, claude: string): Promise<{ ok: boolean; text: string }[]> {
  const out: { ok: boolean; text: string }[] = [];
  const v = await runTmux({ bin: tmux.bin, args: [...tmux.args] }, ["-V"], 5000);
  if (v.code !== 0) return [{ ok: false, text: `${tmux.bin} not found or did not answer -V` }];
  const f = parseFlavour(v.stdout);
  const ok = f.flavour === "psmux" ? psmuxSupported(f.version) : tmuxSupported(f.version);
  out.push({ ok, text: `${f.flavour} ${f.version ?? "(unknown version)"} (${tmux.bin}, namespace ${namespaceOf(tmux.args)})${ok ? "" : f.flavour === "psmux" ? ": needs 3.4.0 or newer" : ": needs 3.2 or newer"}` });
  const env = await runTmux({ ...tmux, flavour: f.flavour }, ["show-environment", "-g"], 5000);
  if (env.code !== 0) out.push({ ok: true, text: "NO_COLOR: not checked (no server running in this namespace yet)" });
  else if (noColorIn(env.stdout))
    out.push({ ok: false, text: "NO_COLOR is in the server's global environment: Claude Code draws no dim, every suggestion reads as typed text and prompts are refused input_not_empty. Start the server from a shell without NO_COLOR." });
  else out.push({ ok: true, text: "NO_COLOR: not in the server's global environment" });
  const token = isToken(claude);
  if (f.flavour === "psmux") out.push({ ok: token, text: token ? `launch.claude ${claude} passes the argument rule` : `launch.claude ${JSON.stringify(claude)} does not pass the argument rule (letters, digits and . _ : \\ / = + - only): launching is off` });
  const bin = findExecutable(claude);
  out.push({ ok: bin !== null, text: bin ? `claude binary ${bin}` : `claude binary "${claude}" not found` });
  return out;
}
