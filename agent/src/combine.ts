// A provider whose terminals come from one provider and whose session
// operations come from another source (agent-shell: its own terminals, plus
// the psmux operations). No tmux code here.
import type { SessionOps, TerminalProvider } from "./provider";

/**
 * `terminals`' kind, list, open, available and version, with `ops` as its
 * session operations. The agent then advertises terminals/keys from
 * `terminals` (its available()) and launch/steer from `ops` (launchInfo(),
 * canSteer()), each under the host's allow switches.
 */
export function withSessionOps(terminals: TerminalProvider, ops: SessionOps): TerminalProvider {
  if (!terminals || typeof terminals.list !== "function" || typeof terminals.open !== "function") throw new TypeError("terminals must be a TerminalProvider");
  if (!ops || typeof ops.request !== "function" || typeof ops.launchInfo !== "function" || typeof ops.canSteer !== "function") throw new TypeError("ops must be a SessionOps");
  const p: { -readonly [K in keyof TerminalProvider]: TerminalProvider[K] } = {
    kind: terminals.kind,
    list: () => terminals.list(),
    open: (name, size) => terminals.open(name, size),
    sessions: ops,
  };
  if (typeof terminals.available === "function") p.available = () => terminals.available!();
  if (typeof terminals.version === "function") p.version = () => terminals.version!();
  return p;
}
