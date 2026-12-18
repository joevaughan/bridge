import { execFile, execFileSync } from "node:child_process";
import { PSMUX_TARGET, type Flavour } from "./psmux";

/**
 * How to call tmux. `args` go before every subcommand (tests use
 * ["-L", "<socket>", "-f", "/dev/null"] for a private server).
 * Everything is spawned with an argv array, never through a shell.
 */
export interface Tmux {
  bin: string;
  args: string[];
  /**
   * Section 21: "psmux" makes every -t target a session-qualified one
   * (=S:.%N, =S:, =S); a bare %N would reach psmux's newest session. Absent
   * means real tmux.
   */
  flavour?: Flavour;
}

export const defaultTmux: Tmux = { bin: "tmux", args: [] };

/**
 * Environment for tmux children: no TMUX/TMUX_PANE, so nesting checks never
 * apply; and no PSMUX_* (psmux's PSMUX_TARGET_SESSION redirects commands to
 * a session, report-multi-fyre M8.e), so an agent running inside a psmux
 * pane addresses only what its own targets say.
 */
export function tmuxEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(TMUX|TMUX_PANE|PSMUX_.*)$/i.test(k)) delete env[k];
  return env;
}

/**
 * The only target forms the agent ever passes to tmux: a pane id (%N), a
 * session id ($N), or an exact session name (=name, letters, digits, . _ -).
 * A bare name would be matched by prefix; anything else is refused before
 * tmux is run.
 */
export const EXACT_TARGET = /^(?:%\d{1,9}|\$\d{1,9}|=[A-Za-z0-9._-]{1,64})$/;

export class TargetError extends Error {}

/**
 * Throws unless every `-t` in argv is followed by an exact target. Flag
 * clusters that carry a t (`-pt`, `-t%1`) are refused outright, as is an
 * argument ending in ";" (tmux would split the command there); only a lone
 * ";" (a separator the agent writes itself) passes.
 */
export function checkTargets(argv: readonly string[], flavour: Flavour = "tmux"): void {
  if (flavour !== "tmux" && flavour !== "psmux") throw new TargetError("unknown multiplexer flavour");
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== "string") throw new TargetError("tmux argument is not a string");
    if (a === "-t") {
      const v = argv[i + 1];
      if (flavour === "psmux") {
        if (typeof v !== "string" || !PSMUX_TARGET.test(v)) throw new TargetError("psmux target is not session-qualified (=S:.%N, =S: or =S)");
      } else if (typeof v !== "string" || !EXACT_TARGET.test(v)) throw new TargetError("tmux target is not exact (%N, $N or =name)");
      i++;
      continue;
    }
    if (/^-[A-Za-z]*t/.test(a)) throw new TargetError(`tmux flag cluster with -t refused: ${a.slice(0, 8)}`);
    // A lone ";" is the agent's own separator between two commands in one call.
    if (a !== ";" && a.endsWith(";")) throw new TargetError("tmux argument ending in ; refused (it would split the command)");
  }
}

/**
 * The same rule for a command line written to a control-mode client
 * (space-separated words; quoted format strings may follow -p/-F).
 */
export function checkCommandTargets(cmd: string): void {
  for (const part of cmd.split(" ; ")) {
    const words = part.split(" ");
    for (let i = 0; i < words.length; i++) {
      if (words[i] === "-t") {
        if (!EXACT_TARGET.test(words[i + 1] ?? "")) throw new TargetError("tmux target is not exact (%N, $N or =name)");
        i++;
      } else if (/^-[A-Za-z]*t/.test(words[i])) throw new TargetError("tmux flag cluster with -t refused");
    }
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** spawn failed (e.g. ENOENT), or "bad_target" when refused before running */
  error?: string;
  detail?: string;
}

/**
 * Every tmux command the agent runs (apart from control-mode clients) goes
 * through here: argv only, no shell, exact targets checked first. `input`
 * is written to tmux's stdin (load-buffer -b <name> -).
 */
export function runTmux(t: Tmux, argv: string[], timeoutMs = 10_000, input?: string, cwd?: string): Promise<RunResult> {
  try {
    checkTargets(argv, t.flavour);
  } catch (e) {
    return Promise.resolve({ code: null, stdout: "", stderr: "", error: "bad_target", detail: (e as Error).message });
  }
  return new Promise((resolve) => {
    const child = execFile(
      t.bin,
      [...t.args, ...argv],
      { env: tmuxEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", ...(cwd ? { cwd } : {}) },
      (err, stdout, stderr) => {
        if (err && typeof (err as NodeJS.ErrnoException).code === "string") {
          resolve({ code: null, stdout: "", stderr: String(stderr ?? ""), error: (err as NodeJS.ErrnoException).code as string });
          return;
        }
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    child.stdin?.on("error", () => {});
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/** Synchronous variant for clean-up on a signal (doctor). Same checks. Never throws. */
export function runTmuxSync(t: Tmux, argv: string[], timeoutMs = 5000): boolean {
  try {
    checkTargets(argv, t.flavour);
    execFileSync(t.bin, [...t.args, ...argv], { env: tmuxEnv(), stdio: "ignore", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/** "tmux 3.4" -> "3.4"; also "tmux 3.3a", "tmux next-3.6", "tmux 3.2-rc3", "tmux master". */
export function parseTmuxVersion(out: string): string | null {
  const m = /^tmux\s+(\S+)/.exec(out.trim());
  return m ? m[1] : null;
}

/** Numeric [major, minor] or null when unknown (e.g. "master"). */
export function versionNumber(v: string): [number, number] | null {
  const m = /(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export const MIN_TMUX: [number, number] = [3, 2];

/** True when the version is at least 3.2. Builds from master/next count as new enough. */
export function tmuxSupported(v: string | null): boolean {
  if (v === null) return false;
  if (/^(master|next)/.test(v) && versionNumber(v) === null) return true;
  const n = versionNumber(v);
  if (!n) return false;
  return n[0] > MIN_TMUX[0] || (n[0] === MIN_TMUX[0] && n[1] >= MIN_TMUX[1]);
}

export async function tmuxVersion(t: Tmux): Promise<string | null> {
  const r = await runTmux(t, ["-V"], 5000);
  if (r.code !== 0) return null;
  return parseTmuxVersion(r.stdout);
}
