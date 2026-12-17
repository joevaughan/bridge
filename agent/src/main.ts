#!/usr/bin/env node
import { Agent } from "./agent";
import { ConfigError, defaultConfigPath, loadConfig, looseMode } from "./config";
import { configSummary, doctor } from "./doctor";
import { log } from "./log";
import { defaultTmux } from "./tmux/runner";
import { defaultProjectsRoot } from "./transcript";
import { AGENT_VERSION } from "./versions";

const USAGE = `usage: bridge-agent run [--config <file>]
       bridge-agent doctor [--offline] [--config <file>]
       bridge-agent check-config [--config <file>]
       bridge-agent version

config: ${"~/.config/bridge-agent/config.json"} (or BRIDGE_AGENT_CONFIG)`;

function parseArgs(argv: string[]): { cmd: string; config: string; offline: boolean } | null {
  const [cmd, ...rest] = argv;
  let config = process.env.BRIDGE_AGENT_CONFIG || defaultConfigPath();
  let offline = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--offline" && cmd === "doctor") offline = true;
    else if (rest[i] === "--config" && i + 1 < rest.length) config = rest[++i];
    else return null;
  }
  if (!cmd) return null;
  return { cmd, config, offline };
}

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2));
  if (!a) {
    process.stderr.write(USAGE + "\n");
    return 2;
  }
  switch (a.cmd) {
    case "version":
      process.stdout.write(`bridge-agent ${AGENT_VERSION}\n`);
      return 0;
    case "check-config":
      try {
        const c = loadConfig(a.config);
        process.stdout.write(`ok      config ${a.config} (${configSummary(c)})\n`);
        return 0;
      } catch (e) {
        process.stdout.write(`PROBLEM config: ${e instanceof ConfigError ? e.message : "cannot be read"}\n`);
        return 1;
      }
    case "doctor":
      return doctor({ configPath: a.config, offline: a.offline, tmux: defaultTmux });
    case "run": {
      let config;
      try {
        config = loadConfig(a.config);
      } catch (e) {
        log(e instanceof ConfigError ? `refusing to start: ${e.message}` : "refusing to start: bad config");
        return 1;
      }
      const loose = looseMode(config.tokenFile);
      if (loose) log(`warning: token file is mode ${loose}; it should be 600`);
      const agent = new Agent({ config, tmux: defaultTmux, projectsRoot: defaultProjectsRoot() });
      log(`starting ${AGENT_VERSION} for host ${config.host}`);
      agent.start();
      await new Promise<void>((resolve) => {
        const stop = () => void agent.stop().then(resolve);
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      });
      return 0;
    }
    default:
      process.stderr.write(USAGE + "\n");
      return 2;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    log("fatal error");
    process.exitCode = 1;
  },
);
