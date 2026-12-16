// Versions that need no tmux: the agent's own, `claude --version`, and the
// `node` found on PATH. The library core imports this.
import { execFile } from "node:child_process";

export const AGENT_VERSION: string = (() => {
  try {
    return (require("../package.json") as { version: string }).version;
  } catch {
    return "0.0.0";
  }
})();

/** "2.1.3 (Claude Code)" -> "2.1.3" */
export function parseClaudeVersion(out: string): string | null {
  const m = /(\d+\.\d+\.\d+[^\s]*)/.exec(out);
  return m ? m[1] : null;
}

function output(bin: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: timeoutMs, encoding: "utf8", windowsHide: true }, (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout));
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * `claude --version`, or null. On Windows the npm-installed `claude` is a
 * .cmd shim that execFile cannot start without a shell, so this is usually
 * null there (no shell is ever used).
 */
export async function claudeVersion(bin = "claude"): Promise<string | null> {
  const out = await output(bin, ["--version"], 15_000);
  return out === null ? null : parseClaudeVersion(out);
}

/** "v22.12.0" -> "22.12.0"; anything that does not look like a version -> null. */
export function parseNodeVersion(out: string | null): string | null {
  if (!out) return null;
  const m = /^v?(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)$/.exec(out.trim());
  return m && m[1].length <= 64 ? m[1] : null;
}

/** The version of the `node` found on PATH (2 s timeout), or null. */
export async function systemNodeVersion(bin = "node", timeoutMs = 2000): Promise<string | null> {
  return parseNodeVersion(await output(bin, ["--version"], timeoutMs));
}

export interface HostVersions {
  node: string;
  os: { platform: string; release: string };
  tmux: string | null;
  claude: string | null;
}
