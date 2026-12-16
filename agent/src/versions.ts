import * as os from "node:os";
import { claudeVersion, type HostVersions } from "./meta";
import { tmuxVersion, type Tmux } from "./tmux/runner";

export { AGENT_VERSION, claudeVersion, parseClaudeVersion, type HostVersions } from "./meta";

/** The daemon's hello versions: tmux -V and claude --version. */
export async function hostVersions(tmux: Tmux, claudeBin = "claude"): Promise<HostVersions> {
  const [t, c] = await Promise.all([tmuxVersion(tmux), claudeVersion(claudeBin)]);
  return { node: process.versions.node, os: { platform: process.platform, release: os.release() }, tmux: t, claude: c };
}
