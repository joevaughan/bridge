import { execFile } from "node:child_process";
import * as os from "node:os";
import { tmuxVersion, type Tmux } from "./tmux/runner";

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

export function claudeVersion(bin = "claude"): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ["--version"], { timeout: 15_000, encoding: "utf8" }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(parseClaudeVersion(String(stdout)));
    });
  });
}

export interface HostVersions {
  node: string;
  os: { platform: string; release: string };
  tmux: string | null;
  claude: string | null;
}

export async function hostVersions(tmux: Tmux, claudeBin = "claude"): Promise<HostVersions> {
  const [t, c] = await Promise.all([tmuxVersion(tmux), claudeVersion(claudeBin)]);
  return { node: process.versions.node, os: { platform: process.platform, release: os.release() }, tmux: t, claude: c };
}
