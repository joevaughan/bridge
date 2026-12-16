import { execFile } from "node:child_process";

/**
 * How to call tmux. `args` go before every subcommand (tests use
 * ["-L", "<socket>", "-f", "/dev/null"] for a private server).
 * Everything is spawned with an argv array, never through a shell.
 */
export interface Tmux {
  bin: string;
  args: string[];
}

export const defaultTmux: Tmux = { bin: "tmux", args: [] };

/** Environment for tmux children: no TMUX/TMUX_PANE, so nesting checks never apply. */
export function tmuxEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** spawn failed (e.g. ENOENT) */
  error?: string;
}

export function runTmux(t: Tmux, argv: string[], timeoutMs = 10_000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      t.bin,
      [...t.args, ...argv],
      { env: tmuxEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err && typeof (err as NodeJS.ErrnoException).code === "string") {
          resolve({ code: null, stdout: "", stderr: String(stderr ?? ""), error: (err as NodeJS.ErrnoException).code as string });
          return;
        }
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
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
