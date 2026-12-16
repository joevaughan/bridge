// The library entry: `require("bridge-agent")` / `import ... from "bridge-agent"`.
// Runs on Node 22 and later and on Windows. Loading this module does not
// load any tmux code; that happens the first time TmuxProvider is used.
import type { TmuxProvider as TmuxProviderClass } from "./tmux/provider";

export { createAgent, normaliseList, reasonWord } from "./core";
export type { AgentState, BridgeAgent, CreateAgentOptions } from "./core";
export type { Mode, PaneInfo, TerminalHandle, TerminalInfo, TerminalProvider, TermErrorCode } from "./provider";
export { TERM_ERROR_CODES } from "./provider";
export { runProviderConformance, CHECKS as CONFORMANCE_CHECKS } from "./conformance";
export type { ConformanceCheck, ConformanceOptions, ConformanceResult } from "./conformance";
export { ConfigError } from "./config";
export type { Allow } from "./config";
export { AGENT_VERSION } from "./meta";
export type { TmuxProviderOptions } from "./tmux/provider";

/** The tmux provider of the daemon (tmux >= 3.2, Linux and macOS). */
export type TmuxProvider = TmuxProviderClass;
export declare const TmuxProvider: typeof TmuxProviderClass;

let tmuxProvider: typeof TmuxProviderClass | undefined;
Object.defineProperty(exports, "TmuxProvider", {
  enumerable: true,
  get: () => (tmuxProvider ??= (require("./tmux/provider") as typeof import("./tmux/provider")).TmuxProvider),
});
