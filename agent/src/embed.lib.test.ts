// The library entry: what it exports, and that loading it (and running an
// agent with another provider) never loads the tmux code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const EMBED = path.join(__dirname, "embed.js");

function child(code: string): string {
  return execFileSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, EMBED } });
}

const tmuxLoaded = `Object.keys(require.cache).filter((k) => /[\\\\/]tmux[\\\\/]/.test(k)).length`;

test("embed: exports, and no tmux code until TmuxProvider is used", () => {
  const out = JSON.parse(
    child(`
      const m = require(process.env.EMBED);
      const before = ${tmuxLoaded};
      const a = m.createAgent({ url: "wss://bridge.example", host: "fyre", token: () => "t", terminals: null });
      const afterAgent = ${tmuxLoaded};
      const names = Object.keys(m).sort();
      const combined = m.withSessionOps({ kind: "shell", list: async () => [], open: async () => { throw new Error("x"); } }, { launchInfo: async () => null, canSteer: async () => false, request: async () => ({ ok: true }), onLaunchEvent() {}, stop: async () => {} });
      const afterCombine = ${tmuxLoaded};
      const P = m.TmuxProvider;
      const p = new P({ args: ["-L", "x"] });
      console.log(JSON.stringify({ before, afterAgent, afterCombine, combinedKind: combined.kind, after: ${tmuxLoaded}, names, kind: p.kind, start: typeof a.start, stop: typeof a.stop, on: typeof a.on, state: a.state }));
    `),
  );
  assert.equal(out.before, 0, "loading the library loads no tmux module");
  assert.equal(out.afterAgent, 0, "createAgent without a TmuxProvider loads no tmux module");
  assert.equal(out.afterCombine, 0, "withSessionOps loads no tmux module");
  assert.equal(out.combinedKind, "shell");
  assert.ok(out.after > 0, "TmuxProvider loads it on first use");
  for (const n of ["createAgent", "ConfigError", "runProviderConformance", "TmuxProvider", "TERM_ERROR_CODES", "CONFORMANCE_CHECKS", "AGENT_VERSION", "createSessionOps", "withSessionOps"]) assert.ok(out.names.includes(n), n);
  assert.equal(out.kind, "tmux");
  assert.deepEqual([out.start, out.stop, out.on], ["function", "function", "function"]);
  assert.equal(out.state.connected, false);
});

test("embed: type declarations ship with the entry", () => {
  const d = fs.readFileSync(path.join(__dirname, "embed.d.ts"), "utf8");
  for (const n of ["createAgent", "runProviderConformance", "TmuxProvider", "TerminalProvider", "TerminalHandle", "TerminalInfo", "PaneInfo", "CreateAgentOptions", "ConformanceResult", "BridgeAgent", "AgentState", "createSessionOps", "withSessionOps", "SessionOps", "SessionOpsOptions", "SessionOpsResult"]) assert.ok(d.includes(n), n);
  const provider = fs.readFileSync(path.join(__dirname, "provider.d.ts"), "utf8");
  assert.match(provider, /open\(name: string, size: \{\s*cols: number;\s*rows: number;\s*\}\): Promise<TerminalHandle>/);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.equal(pkg.exports["."].default, "./dist/embed.js");
  assert.equal(pkg.exports["."].types, "./dist/embed.d.ts");
  assert.equal(pkg.bin["bridge-agent"], "dist/main.js");
});

test("embed: createSessionOps loads the session code only when called; FORCE_PSMUX is not exported", () => {
  const out = JSON.parse(
    child(`
      const m = require(process.env.EMBED);
      const before = ${tmuxLoaded};
      m.createSessionOps({ bin: "/nonexistent/psmux" }).then((r) => {
        console.log(JSON.stringify({ before, after: ${tmuxLoaded}, r, force: Object.keys(m).filter((k) => /force/i.test(k)), symbols: Object.getOwnPropertySymbols(m).length }));
      });
    `),
  );
  assert.equal(out.before, 0);
  assert.ok(out.after > 0);
  assert.equal(out.r.ops, null);
  assert.match(out.r.reason, /was not found or did not answer -V/);
  assert.deepEqual(out.force, []);
  assert.equal(out.symbols, 0);
});
